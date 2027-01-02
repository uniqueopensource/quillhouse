import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { marked, type Tokens } from 'marked';
import WebSocket from 'ws';
import { Db } from '../src/server/db.ts';
import { Files, backup } from '../src/server/files.ts';
import { merge } from '../src/server/pages.ts';
import { freshness, headingId, headingIds, pageLinks, snippet, uniqueHeadingId, setTask, smallestEdit } from '../src/shared/text.ts';
import { Typist, type Who, until, wiki } from './helpers.ts';

type Wiki = Awaited<ReturnType<typeof wiki>>;

describe('getting in', () => {
  let w: Wiki;
  before(async () => { w = await wiki(); });
  after(() => w.stop());

  it('can only be set up once, and only with the code', async () => {
    assert.equal((await w.nobody.post('/setup', { code: w.app.setupCode, team: 'x', name: 'x', email: 'x@x', password: 'long enough password' })).status, 409);
  });
  it('keeps everyone else out', async () => {
    for (const p of ['/home', '/people', `/spaces/${w.team}/tree`, '/search?q=page', '/stream', '/activity', '/keys']) assert.equal((await w.nobody.get(p)).status, 401, p);
    const { plugins: _p, ...me } = (await w.nobody.get('/me')).data;
    assert.deepEqual(me, { team: 'Test', signedOut: true, ways: [], passwords: true, directory: false, canReset: false, css: '' });
  });
  it('gives the same answer for a wrong password and an unknown email', async () => {
    const a = await w.nobody.post('/login', { email: 'olga@example.com', password: 'wrong wrong wrong' });
    const b = await w.nobody.post('/login', { email: 'ghost@example.com', password: 'wrong wrong wrong' });
    assert.equal(a.status, 401);
    assert.deepEqual(a, b);
  });
  it('slows down password guessing', async () => {
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await w.nobody.post('/login', { email: 'guess@example.com', password: `guess number ${i}` })).status;
    assert.equal(last, 429);
  });
  it('refuses changes sent from another website', async () => {
    const r = await w.owner.raw('/api/pages', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', origin: 'https://evil.example' } });
    assert.equal(r.status, 403);
    await assert.rejects(new Typist(w.base, await w.page(w.owner), w.owner.cookie, 'https://evil.example').ready, /403/);
  });
  it('answers HEAD like GET, but without a body and without changing anything', async () => {
    const ask = async (who: Who, path: string, method: string) => { const r = await who.raw(path, { method }); return { status: r.status, type: r.headers.get('content-type'), body: await r.text() }; };
    const page = await w.page(w.owner);
    const file = (await (await w.owner.raw(`/api/pages/${page}/files?name=a.txt`, { method: 'POST', body: 'some text' })).json()).url;
    const reader = w.as({ authorization: `Bearer ${await w.key(w.owner, 'read')}` });
    for (const [who, path, status] of [
      [w.nobody, '/healthz', 200], [w.nobody, '/custom.css', 200], [w.nobody, '/api/me', 200], [w.nobody, '/api/shared/nothing', 404],
      [w.nobody, '/api/home', 401], [w.nobody, file, 401],
      [w.owner, '/api/home', 200], [w.owner, `/api/pages/${page}/history`, 200], [w.owner, file, 200], [reader, '/api/home', 200],
    ] as const) {
      const get = await ask(who, path, 'GET');
      const before = w.db.get('SELECT total_changes() n');
      assert.equal(get.status, status, path);
      assert.deepEqual(await ask(who, path, 'HEAD'), { ...get, body: '' }, path);
      assert.deepEqual(w.db.get('SELECT total_changes() n'), before, path);
    }
    const before = w.db.get('SELECT total_changes() n');
    for (const path of [`/api/pages/${page}`, `/api/spaces/${w.team}/export`, '/api/stream', '/api/sso/any', '/api/sso/any/back', '/api/logout']) assert.equal((await w.owner.raw(path, { method: 'HEAD' })).status, 404, path);
    assert.deepEqual(w.db.get('SELECT total_changes() n'), before);
    assert.equal((await w.owner.get('/me')).status, 200, 'still signed in');
  });
  it('uses each invite once', async () => {
    const { data } = await w.owner.post('/invites', { role: 'member' });
    const token = data.link.split('/').pop();
    assert.equal((await w.nobody.post(`/invite/${token}`, { name: 'One', email: 'one@example.com', password: w.password })).status, 200);
    assert.equal((await w.nobody.post(`/invite/${token}`, { name: 'Two', email: 'two@example.com', password: w.password })).status, 404);
  });
  it('signs a removed person out everywhere, at once', async () => {
    const them = await w.invite('Rita Removed');
    const page = await w.page(them);
    const typist = new Typist(w.base, page, them.cookie);
    await typist.ready;
    const key = w.as({ authorization: `Bearer ${await w.key(them, 'write')}` });
    assert.equal((await key.get('/home')).status, 200);
    await w.owner.patch(`/people/${await w.id(them)}`, { disabled: true });
    assert.equal(await typist.closed, 4401);
    assert.equal((await them.get('/home')).status, 401);
    assert.equal((await key.get('/home')).status, 401);
    assert.equal((await w.nobody.post('/login', { email: 'rita@example.com', password: w.password })).status, 401);
  });
  it('does not let admins touch the owner, or members use admin tools', async () => {
    const admin = await w.invite('Adam Admin', 'admin');
    const member = await w.invite('Mia Member');
    const ownerId = await w.id(w.owner);
    assert.equal((await admin.patch(`/people/${ownerId}`, { disabled: true })).status, 403);
    assert.equal((await admin.patch(`/people/${await w.id(member)}`, { role: 'admin' })).status, 403);
    assert.equal((await admin.post('/invites', { role: 'admin' })).status, 403);
    for (const [m, p] of [['get', '/activity'], ['get', '/invites'], ['post', '/invites']] as const) assert.equal((await member[m](p, m === 'post' ? { role: 'member' } : undefined)).status, 403, p);
  });
});

describe('who can see what', () => {
  let w: Wiki, member: Who, admin: Who, guest: Who, secretSpace: string, secret: string, file: string, open: string;
  before(async () => {
    w = await wiki();
    [member, admin, guest] = [await w.invite('Mia Member'), await w.invite('Adam Admin', 'admin'), await w.invite('Gus Guest', 'guest')];
    secretSpace = (await w.owner.post('/spaces', { name: 'Board', private: true })).data.id;
    open = await w.page(w.owner, { title: 'Open page' });
    secret = await w.page(w.owner, { space: secretSpace, title: 'Zebra salaries', body: `hippopotamus numbers, see [open](/p/${open})` });
    file = (await (await w.owner.raw(`/api/pages/${secret}/files?name=pay.png`, { method: 'POST', body: 'fake' })).json()).url;
  });
  after(() => w.stop());

  it('only previews pages that are templates and that you can open', async () => {
    const id = await w.page(w.owner, { space: secretSpace, body: 'By {{name}}' });
    const path = `/templates/${id}`;
    assert.equal((await w.owner.get(path)).status, 404);
    await w.owner.patch(`/pages/${id}`, { template: true });
    assert.deepEqual((await w.owner.get(path)).data, { body: 'By {{name}}' });
    assert.equal((await member.get(path)).status, 404);
  });
  it('hides a private space from everyone who was not added, admins included', async () => {
    for (const who of [member, admin, guest]) {
      assert.ok(!(await who.get('/me')).data.spaces.some((s: any) => s.id === secretSpace));
      for (const p of [`/pages/${secret}`, `/pages/${secret}/history`, `/pages/${secret}/comments`, `/pages/${secret}/suggestions`, `/spaces/${secretSpace}/tree`, `/spaces/${secretSpace}/members`, `/spaces/${secretSpace}/export`]) assert.equal((await who.get(p)).status, 404, p);
      assert.equal((await who.raw(file)).status, 404);
      assert.deepEqual((await who.get('/search?q=hippopotamus')).data, []);
      assert.deepEqual((await who.get('/search?q=zebra')).data, []);
      assert.ok(!JSON.stringify((await who.get('/home')).data).includes('Zebra'));
      assert.ok(!JSON.stringify((await who.get('/care')).data).includes('Zebra'));
      await assert.rejects(new Typist(w.base, secret, who.cookie).ready, /404/);
      for (const r of [await who.patch(`/pages/${secret}`, { title: 'x' }), await who.del(`/pages/${secret}`), await who.put(`/pages/${secret}/body`, { body: 'x' }), await who.post(`/pages/${secret}/comments`, { body: 'x' }), await who.post(`/pages/${secret}/move`, { space: w.team }), await who.post('/pages', { space: secretSpace, title: 'x' }), await who.post('/pages', { space: w.team, title: 'x', from: secret })]) assert.notEqual(r.status, 200);
    }
    assert.deepEqual((await member.get(`/pages/${open}`)).data.linkedFrom, []);
    assert.equal((await w.owner.get(`/pages/${open}`)).data.linkedFrom.length, 1);
  });
  it('shows a guest only the spaces they were added to', async () => {
    assert.deepEqual((await guest.get('/me')).data.spaces, []);
    assert.equal((await guest.get(`/pages/${open}`)).status, 404);
    await w.owner.put(`/spaces/${w.team}/members/${await w.id(guest)}`, { role: 'view' });
    assert.equal((await guest.get(`/pages/${open}`)).data.canEdit, false);
    assert.equal((await guest.patch(`/pages/${open}`, { title: 'x' })).status, 403);
    assert.equal((await guest.post('/spaces', { name: 'x' })).status, 403);
  });
  it('takes effect the moment access is removed', async () => {
    const id = await w.id(member);
    await w.owner.put(`/spaces/${secretSpace}/members/${id}`, { role: 'edit' });
    assert.equal((await member.get('/search?q=hippopotamus')).data.length, 1);
    const typist = new Typist(w.base, secret, member.cookie);
    await typist.ready;
    await w.owner.put(`/spaces/${secretSpace}/members/${id}`, { role: null });
    assert.equal(await typist.closed, 4403);
    assert.deepEqual((await member.get('/search?q=hippopotamus')).data, []);
    assert.equal((await member.raw(file)).status, 404);
  });
  it('ignores typing from people who can only read', async () => {
    const typist = new Typist(w.base, open, guest.cookie);
    await typist.ready;
    typist.text.insert(0, 'VANDAL ');
    await new Promise((r) => setTimeout(r, 1000));
    assert.ok(!(await w.owner.get(`/pages/${open}`)).data.body.includes('VANDAL'));
    typist.stop();
  });
  it('always leaves someone in charge of a space', async () => {
    assert.equal((await w.owner.put(`/spaces/${secretSpace}/members/${await w.id(w.owner)}`, { role: null })).status, 400);
    assert.equal((await w.owner.get(`/spaces/${secretSpace}/tree`)).status, 200);
  });
});

describe('pages', () => {
  let w: Wiki;
  before(async () => { w = await wiki(); });
  after(() => w.stop());
  const titles = async (parent: string | null) => (await w.owner.get(`/spaces/${w.team}/tree`)).data.filter((n: any) => n.parent === parent).map((n: any) => n.title);

  it('moves a whole branch without touching the pages under it', async () => {
    const a = await w.page(w.owner, { title: 'A' });
    const b = await w.page(w.owner, { title: 'B' });
    w.db.tx(() => { for (let i = 0; i < 3000; i++) w.app.pages.create({ user: w.db.get<any>('SELECT * FROM users LIMIT 1'), via: 'web', scope: 'full' }, { space: w.team, parent: a, title: `Child ${i}` }); });
    const before = w.db.get<any>('SELECT max(updated_at) t, count(*) c FROM pages WHERE parent_id = ?', a);
    const rows = () => w.db.get<any>('SELECT total_changes() c')!.c as number;
    const written = rows();
    assert.equal((await w.owner.post(`/pages/${a}/move`, { parent: b })).status, 200);
    assert.ok(rows() - written < 100, `moving 3,000 pages wrote ${rows() - written} rows`);
    assert.deepEqual(w.db.get<any>('SELECT max(updated_at) t, count(*) c FROM pages WHERE parent_id = ?', a), before);
    assert.equal((await w.owner.post(`/pages/${b}/move`, { parent: a })).status, 400, 'not inside itself');
    assert.equal((await w.owner.post(`/pages/${b}/move`, { parent: b })).status, 400);
  });
  it('keeps the order you drag pages into, however often', async () => {
    const top = await w.page(w.owner, { title: 'Order' });
    const ids = [];
    for (const t of ['1', '2', '3', '4']) ids.push(await w.page(w.owner, { title: t, parent: top }));
    await w.owner.post(`/pages/${ids[3]}/move`, { parent: top, before: ids[0] });
    assert.deepEqual(await titles(top), ['4', '1', '2', '3']);
    for (let i = 0; i < 70; i++) await w.owner.post(`/pages/${ids[i % 2 ? 1 : 2]}/move`, { parent: top, before: ids[i % 2 ? 2 : 1] });
    assert.deepEqual(await titles(top), ['4', '1', '2', '3']);
  });
  it('trashes and puts back a branch, leaving earlier trash alone', async () => {
    const a = await w.page(w.owner, { title: 'Top' });
    const b = await w.page(w.owner, { title: 'Mid', parent: a });
    const c = await w.page(w.owner, { title: 'Old', parent: b });
    await w.owner.del(`/pages/${c}`);
    await w.owner.del(`/pages/${a}`);
    assert.deepEqual((await w.owner.get('/search?q=Mid')).data, []);
    await w.owner.post(`/pages/${a}/restore`);
    assert.deepEqual(await titles(a), ['Mid']);
    assert.deepEqual(await titles(b), []);
    await w.owner.del(`/pages/${a}`);
    assert.equal((await w.owner.del(`/pages/${a}/forever`)).status, 200);
    assert.equal((await w.owner.get(`/pages/${b}`)).status, 404);
  });
  it('keeps every version and can go back', async () => {
    const p = await w.page(w.owner, { body: 'one' });
    await w.owner.put(`/pages/${p}/body`, { body: 'two' });
    await w.owner.put(`/pages/${p}/body`, { body: 'three' });
    const h = (await w.owner.get(`/pages/${p}/history`)).data;
    assert.equal(h.length, 3);
    await w.owner.post(`/pages/${p}/history/${h[2].id}`);
    assert.equal((await w.owner.get(`/pages/${p}`)).data.body, 'one');
    assert.equal((await w.owner.get(`/pages/${p}/history`)).data.length, 4);
  });
  it('goes back to the old title too, and can undo that', async () => {
    const p = await w.page(w.owner, { title: 'Old name', body: 'one' });
    const history = async () => (await w.owner.get(`/pages/${p}/history`)).data;
    const version = async (n: number) => (await w.owner.get(`/pages/${p}/history/${(await history())[n].id}`)).data;
    const now = async () => { const { title, body } = (await w.owner.get(`/pages/${p}`)).data; return [title, body]; };
    const later = () => w.db.raw.exec('UPDATE revisions SET saved_at = saved_at - 3600000, started_at = started_at - 3600000');
    later();
    await w.owner.patch(`/pages/${p}`, { title: 'New name' });
    const renamed = await version(0);
    assert.deepEqual([renamed.titleBefore, renamed.title, renamed.before, renamed.body], ['Old name', 'New name', 'one', 'one']);

    // Only the title differs.
    await w.owner.post(`/pages/${p}/history/${(await history())[1].id}`);
    assert.deepEqual(await now(), ['Old name', 'one']);
    assert.match((await history())[0].note, /^Went back/);
    assert.equal((await version(0)).titleBefore, 'New name');
    const found = async (q: string) => (await w.owner.get(`/search?q=${q}`)).data.some((r: any) => r.id === p);
    assert.deepEqual([await found('Old'), await found('New')], [true, false]);

    // The title and the text differ, and one version has both.
    await w.owner.post(`/pages/${p}/history/${(await history())[1].id}`);
    assert.deepEqual(await now(), ['New name', 'one']);
    await w.owner.put(`/pages/${p}/body`, { body: 'two' });
    const before = (await history()).length;
    await w.owner.post(`/pages/${p}/history/${(await history()).at(-1).id}`);
    assert.deepEqual(await now(), ['Old name', 'one']);
    assert.equal((await history()).length, before + 1);
    await w.owner.post(`/pages/${p}/history/${(await history())[1].id}`);
    assert.deepEqual(await now(), ['New name', 'two'], 'going back can be undone');
    assert.equal((await version(1)).titleBefore, 'New name');
    assert.equal((await history()).length, before + 2);
  });
  it('finds words in any language, short words, tags and near misses', async () => {
    const p = await w.page(w.owner, { title: '会議の議事録', body: '来週の予定について話し合いました。Über große Größe. Go is fun.' });
    await w.page(w.owner, { title: 'Onboarding checklist', body: '100% "quoted" AND (odd) * text:' });
    const find = async (q: string) => (await w.owner.get(`/search?q=${encodeURIComponent(q)}`)).data.map((r: any) => r.title);
    assert.deepEqual(await find('議事録'), ['会議の議事録']);
    assert.deepEqual(await find('予定に'), ['会議の議事録']);
    assert.deepEqual(await find('会議'), ['会議の議事録']);
    assert.deepEqual(await find('GRÖSSE'.toLowerCase()), []);
    assert.deepEqual(await find('GROßE'), ['会議の議事録']);
    assert.deepEqual(await find('onbaording checklst'), ['Onboarding checklist'], 'typing mistakes');
    for (const nasty of ['"', '*', 'a" OR title:"b', 'NEAR(', '100%', '(odd)', 'text:', "'; DROP TABLE pages; --", '\\', '_'.repeat(5)]) assert.equal((await w.owner.get(`/search?q=${encodeURIComponent(nasty)}`)).status, 200, nasty);
    assert.deepEqual(await find('100%'), ['Onboarding checklist']);
    await w.owner.patch(`/pages/${p}`, { tags: ['#Weekly', 'weekly', 'notes'] });
    assert.deepEqual((await w.owner.get('/search?tag=weekly')).data.map((r: any) => r.title), ['会議の議事録']);
  });
  it('finds composed and decomposed accents without rewriting the page', async () => {
    const find = async (q: string) => (await w.owner.get(`/search?q=${encodeURIComponent(q)}`)).data;
    for (const [stored, query] of [['é', 'e\u0301'], ['e\u0301', 'é']] as const) {
      const title = `📌 Caf${stored}`;
      const body = `Th${stored} and canap${stored}`;
      const p = await w.page(w.owner, { title, body });
      const name = `menu-sal${stored}`;
      const upload = await w.owner.raw(`/api/pages/${p}/files?name=${encodeURIComponent(name)}`, { method: 'POST', body: 'menu' });
      assert.equal(upload.status, 200);
      const [byTitle] = await find(`Caf${query}`);
      assert.equal(byTitle.id, p);
      assert.equal(byTitle.title, '📌 Café');
      assert.deepEqual(byTitle.titleMarks, [[3, 7]]);
      const [byText] = await find(`canap${query}`);
      assert.equal(byText.id, p);
      assert.equal(byText.hit.text, 'Thé and canapé');
      assert.deepEqual(byText.hit.marks, [[8, 14]]);
      const [byFile] = await find(`l${query}`);
      assert.equal(byFile.id, p);
      assert.equal(byFile.file, 'menu-salé');
      const saved = (await w.owner.get(`/pages/${p}`)).data;
      assert.equal(saved.title, title);
      assert.equal(saved.body, body);
      assert.equal((await w.owner.del(`/pages/${p}`)).status, 200);
    }
  });
  it('finds words with or without accents and marks the original spelling', async () => {
    const find = async (q: string) => (await w.owner.get(`/search?q=${encodeURIComponent(q)}`)).data[0];
    const id = await w.page(w.owner, { title: '📌 Café', body: 'नमस्ते がっこう ' + 'word '.repeat(40) + 'resume' });
    const page = await find('cafe');
    assert.equal(page.id, id);
    assert.equal(page.title, '📌 Café');
    assert.deepEqual(page.titleMarks, [[3, 7]]);
    assert.deepEqual((await find('fe')).titleMarks, [[5, 7]]);
    const { hit } = await find('résumé');
    assert.equal(hit.text.slice(...hit.marks[0]), 'resume');
    for (const word of ['नमस्ते', 'がっこう']) {
      const { hit } = await find(word);
      assert.equal(hit.text.slice(...hit.marks[0]), word);
    }
    await w.owner.patch(`/pages/${id}`, { title: 'cafe' });
    assert.equal((await find('Café')).title, 'cafe');
    assert.deepEqual((await find('fé')).titleMarks, [[2, 4]]);
    await w.owner.del(`/pages/${id}`);
  });
  it('finds pages for questions in scripts that write vowels as marks', async () => {
    await w.page(w.owner, { title: 'छुट्टी नीति', body: 'हर साल बीस दिन।' });
    await w.page(w.owner, { title: 'ছুটির নিয়ম', body: 'বছরে কুড়ি দিন।' });
    await w.page(w.owner, { title: 'วันลาพักร้อน', body: 'ปีละยี่สิบวัน' });
    await w.page(w.owner, { title: '休暇のルール', body: '年に二十日です。' });
    await w.page(w.owner, { title: 'Holiday rules', body: 'Twenty days a year.' });
    const actor = { user: (await w.owner.get('/me')).data.user, via: 'web' as const, scope: 'full' as const };
    const best = (question: string) => w.app.pages.related(actor, question, 6)[0]?.title;
    assert.equal(best('छुट्टी कितने दिन की है?'), 'छुट्टी नीति');
    assert.equal(best('ছুটির নিয়ম কী?'), 'ছুটির নিয়ম');
    assert.equal(best('วันลาพักร้อนมีกี่วัน'), 'วันลาพักร้อน');
    assert.equal(best('休暇は何日ですか'), '休暇のルール');
    assert.equal(best('How many holidays do we get?'), 'Holiday rules');
  });
  it('reports links that go nowhere, and shows who links here', async () => {
    const target = await w.page(w.owner, { title: 'Target' });
    const from = await w.page(w.owner, { title: 'From', body: `[t](/p/${target}) and [[Target]] and [[Nowhere Land]] and \`[[code]]\`` });
    assert.deepEqual((await w.owner.get(`/pages/${target}`)).data.linkedFrom.map((l: any) => l.id), [from]);
    const broken = async () => (await w.owner.get('/care')).data.broken.find((b: any) => b.id === from)?.missing;
    assert.deepEqual(await broken(), ['Nowhere Land']);
    await w.owner.del(`/pages/${target}`);
    assert.equal((await broken()).length, 3);
  });
  it('ignores links in HTML comments but keeps links after code examples', async () => {
    const target = await w.page(w.owner, { title: 'Hidden target' });
    const body = [
      '<!-- [[Hidden target]] --> <!-- [[Old page]] -->',
      '<!-- hidden', `[direct](/p/${target})`, '[[Still hidden]] -->',
      '`<!--` [[Visible]] `-->`', '```html', '<!--', '```', '[[Also visible]]', '<!-- [[Gone]] -->',
    ].join('\n');
    const from = await w.page(w.owner, { title: 'Comments', body });
    assert.deepEqual((await w.owner.get(`/pages/${target}`)).data.linkedFrom, []);
    const broken = (await w.owner.get('/care')).data.broken.find((b: any) => b.id === from);
    assert.deepEqual(broken.missing.sort(), ['Also visible', 'Visible']);
  });
  it('finds a page with a # in its title, and still leads to a heading', async () => {
    const guide = await w.page(w.owner, { title: 'C# guide' });
    const handbook = await w.page(w.owner, { title: 'Handbook' });
    const from = await w.page(w.owner, { title: 'Languages', body: '[[c# Guide]] and [[Handbook#Holidays]] and [[Handbook#Leave]] and [[Lost#One]] and [[lost#Two]] and [[#Here]]' });
    const see = async (id: string) => (await w.owner.get(`/pages/${id}`)).data;
    const missing = async () => (await w.owner.get('/care')).data.broken.find((b: any) => b.id === from)?.missing;
    const leadsTo = async () => (await w.owner.get(`/spaces/${w.team}/map`)).data.links.filter((l: any) => l.a === from).map((l: any) => l.b).sort();
    assert.deepEqual((await see(from)).links, { 'c# guide': guide, handbook, lost: null });
    assert.deepEqual((await missing()).map((m: string) => m.toLowerCase()), ['lost']);
    assert.deepEqual((await see(guide)).linkedFrom.map((l: any) => l.id), [from]);
    assert.deepEqual((await see(handbook)).linkedFrom.map((l: any) => l.id), [from]);
    assert.deepEqual(await leadsTo(), [guide, handbook].sort());

    // A page called "C" does not take the link away, until the page with the whole title is gone.
    const c = await w.page(w.owner, { title: 'C' });
    assert.equal((await see(from)).links['c# guide'], guide);
    assert.deepEqual((await see(c)).linkedFrom, []);
    await w.owner.del(`/pages/${guide}`);
    assert.deepEqual((await see(from)).links, { c, handbook, lost: null });
    assert.deepEqual((await see(c)).linkedFrom.map((l: any) => l.id), [from]);
    assert.deepEqual(await leadsTo(), [c, handbook].sort());
    await w.owner.del(`/pages/${c}`);
    assert.deepEqual((await missing()).map((m: string) => m.toLowerCase()).sort(), ['c', 'lost']);
  });
  it('still opens a page by a [[link]] with the title it had before', async () => {
    const see = async (id: string, who = w.owner) => (await who.get(`/pages/${id}`)).data;
    const ids = (list: { id: string }[]) => list.map((l) => l.id);
    const leadsTo = async (space = w.team) => (await w.owner.get(`/spaces/${space}/map`)).data.links.filter((l: any) => l.a === from).map((l: any) => l.b).sort();
    const missing = async (who = w.owner) => (await who.get('/care')).data.broken.find((b: any) => b.id === from)?.missing;
    const rename = async (id: string, title: string, minutesLater = 1) => {
      w.db.raw.prepare('UPDATE pages SET named_at = named_at - ?').run(minutesLater * 60_000);
      w.db.raw.prepare('UPDATE old_titles SET at = at - ?').run(minutesLater * 60_000);
      await w.owner.patch(`/pages/${id}`, { title });
    };
    const body = 'See [[Rulebook]], [[rulebook#Leave|our rules]] and [[F# rules]]';
    const first = await w.page(w.owner, { title: 'Rulebook' });
    const sharp = await w.page(w.owner, { title: 'F# rules' });
    const from = await w.page(w.owner, { title: 'Start', body });

    await rename(first, 'Team rulebook');
    await rename(first, 'All our rules');
    await rename(sharp, 'F sharp');
    const f = await w.page(w.owner, { title: 'F' });
    assert.deepEqual((await see(from)).links, { rulebook: first, 'f# rules': sharp });
    assert.equal((await see(from)).body, body, 'the text stays as it was written');
    assert.deepEqual(ids((await see(first)).linkedFrom), [from]);
    assert.deepEqual(ids((await see(sharp)).linkedFrom), [from]);
    assert.deepEqual((await see(f)).linkedFrom, [], 'the page "F" does not take the link of "F# rules"');
    assert.deepEqual(await leadsTo(), [first, sharp].sort());
    assert.equal(await missing(), undefined);

    // A page that has the title now comes first, and gives the link back when it is gone.
    const second = await w.page(w.owner, { title: 'Rulebook' });
    assert.equal((await see(from)).links.rulebook, second);
    assert.deepEqual(ids((await see(second)).linkedFrom), [from]);
    assert.deepEqual((await see(first)).linkedFrom, []);
    assert.deepEqual(await leadsTo(), [second, sharp].sort());
    await w.owner.del(`/pages/${second}`);
    assert.equal((await see(from)).links.rulebook, first);
    await w.owner.post(`/pages/${second}/restore`);
    await rename(second, 'Old rules');
    assert.equal((await see(from)).links.rulebook, second, 'of two pages that had the title, the last one');
    assert.deepEqual(await leadsTo(), [second, sharp].sort());
    assert.deepEqual((await see(first)).linkedFrom, []);

    // A page in another space that has the title does not take the links of this space. Links in its own space are its own.
    const space = (await w.owner.post('/spaces', { name: 'Elsewhere', private: true })).data.id;
    const other = await w.page(w.owner, { space, title: 'Rulebook' });
    const near = await w.page(w.owner, { space, title: 'Near', body: '[[Rulebook]]' });
    assert.equal((await see(from)).links.rulebook, second);
    assert.equal((await see(near)).links.rulebook, other);
    assert.ok(!ids((await see(second)).linkedFrom).includes(near));

    // Nobody learns of a page they may not open.
    await rename(other, 'Secret plan');
    assert.deepEqual(await leadsTo(), [second, sharp].sort());
    assert.equal((await see(near)).links.rulebook, other);
    const member = await w.invite('Rita Reader');
    const asks = await w.page(w.owner, { title: 'Asks', body: '[[Secret plan]] [[Only there]]' });
    await rename(near, 'Only there');
    await rename(near, 'Somewhere');
    assert.equal((await see(asks)).links['only there'], near);
    assert.deepEqual((await see(asks, member)).links, { 'secret plan': null, 'only there': null });
    assert.deepEqual((await member.get('/care')).data.broken.find((b: any) => b.id === asks).missing.sort(), ['Only there', 'Secret plan']);

    await w.owner.del(`/pages/${second}`);
    assert.deepEqual(await leadsTo(), [first, sharp].sort());
    await w.owner.del(`/pages/${first}`);
    assert.deepEqual((await missing(member)), ['Rulebook'], 'a page in the trash is not found by its old title');
  });
  it('follows a title that was given back, and one from an old version', async () => {
    const later = () => { w.db.raw.exec('UPDATE pages SET named_at = named_at - 3600000; UPDATE old_titles SET at = at - 3600000; UPDATE revisions SET started_at = started_at - 3600000, saved_at = saved_at - 3600000'); };
    const rename = async (id: string, title: string) => { later(); await w.owner.patch(`/pages/${id}`, { title }); };
    const lunch = await w.page(w.owner, { title: 'Menu' });
    const from = await w.page(w.owner, { title: 'Hungry', body: '[[Menu]] and [[Food]]' });
    const links = async () => (await w.owner.get(`/pages/${from}`)).data.links;
    await rename(lunch, 'Food');
    const drinks = await w.page(w.owner, { title: 'Menu' });
    await rename(drinks, 'Drinks');
    assert.deepEqual(await links(), { menu: drinks, food: lunch });
    await rename(lunch, 'Menu');
    await rename(lunch, 'Dishes');
    assert.deepEqual(await links(), { menu: lunch, food: lunch });

    later();
    const versions = (await w.owner.get(`/pages/${lunch}/history`)).data as { id: number }[];
    await w.owner.post(`/pages/${lunch}/history/${versions.at(-1)!.id}`);
    assert.equal((await w.owner.get(`/pages/${lunch}`)).data.title, 'Menu');
    const more = await w.page(w.owner, { title: 'More', body: '[[Dishes]]' });
    assert.deepEqual((await w.owner.get(`/pages/${more}`)).data.links, { dishes: lunch });
  });
  it('does not keep half a title, or "Untitled"', async () => {
    const page = await w.page(w.owner, { title: '' });
    const from = await w.page(w.owner, { title: 'Hopes', body: '[[Untitled]] [[Trav]] [[Travel ru]] [[Travel rules]] [[Trips]]' });
    for (const title of ['Trav', 'Travel ru', 'Travel rules']) await w.owner.patch(`/pages/${page}`, { title });
    w.db.raw.prepare('UPDATE pages SET named_at = named_at - 60000').run();
    for (const title of ['Tri', 'Trips']) await w.owner.patch(`/pages/${page}`, { title });
    assert.deepEqual((await w.owner.get(`/pages/${from}`)).data.links, { untitled: null, trav: null, 'travel ru': null, 'travel rules': page, trips: page });
  });
  it('stamps pages, and reminds the person who looks after them', async () => {
    const member = await w.invite('Kai Keeper');
    const p = await w.page(w.owner, { title: 'Policy' });
    await w.owner.patch(`/pages/${p}`, { owner: await w.id(member), reviewDays: 30 });
    assert.equal((await w.owner.get(`/pages/${p}`)).data.fresh.state, 'ok');
    w.db.run('UPDATE pages SET checked_at = ? WHERE id = ?', Date.now() - 31 * 86_400_000, p);
    w.app.pages.remind();
    w.app.pages.remind();
    assert.deepEqual((await member.get('/notices')).data.map((n: any) => n.kind), ['due'], 'told once');
    assert.ok((await w.owner.get('/care')).data.due.some((d: any) => d.id === p));
    await member.post(`/pages/${p}/check`);
    assert.equal((await w.owner.get(`/pages/${p}`)).data.fresh.state, 'ok');
  });
  it('marks a single notice in its owner’s inbox without changing the others', async () => {
    const mia = await w.invite('Mia Inbox', 'member', 'mia-inbox@example.com');
    const nia = await w.invite('Nia Inbox', 'member', 'nia-inbox@example.com');
    const page = await w.page(w.owner);
    await w.owner.post(`/pages/${page}/comments`, { body: 'First @Mia Inbox @Nia Inbox' });
    await w.owner.post(`/pages/${page}/comments`, { body: 'Again @Mia Inbox' });
    const list = async (who: Who) => (await who.get('/notices')).data;
    const unread = async (who: Who) => (await who.get('/me')).data.unread;
    const [last, first] = await list(mia);
    const mark = (who: Who, read: unknown) => who.patch(`/notices/${last.id}`, { read });
    assert.equal(await unread(mia), 2);
    assert.equal((await mark(mia, true)).status, 200);
    assert.equal((await mark(mia, true)).status, 200);
    assert.deepEqual((await list(mia)).map((n: any) => [n.id, n.read]), [[last.id, true], [first.id, false]]);
    assert.equal(await unread(mia), 1);
    assert.equal((await mark(nia, false)).status, 404);
    assert.equal((await mark(mia, 'false')).status, 400);
    assert.equal((await mark(mia, false)).status, 200);
    assert.equal(await unread(mia), 2);
    assert.equal(await unread(nia), 1);
    assert.equal((await mia.post('/notices/read')).status, 200);
    assert.equal(await unread(mia), 0);
    assert.equal(await unread(nia), 1);
  });
  it('counts and clears unread notices beyond the latest 50', async () => {
    const recipient = await w.invite('Robin Archive', 'member', 'robin-archive@example.com');
    const user = await w.id(recipient);
    const page = await w.page(w.owner);
    for (let i = 0; i < 51; i++) w.app.pages.tell(user, 'due', page, null);
    assert.equal((await recipient.get('/notices')).data.length, 50);
    assert.equal((await recipient.get('/me')).data.unread, 51);
    await recipient.post('/notices/read');
    assert.equal((await recipient.get('/me')).data.unread, 0);
  });
  it('reads only visible notices for the opened page, not on background page reads', async () => {
    const mia = await w.invite('Mia Open', 'member', 'mia-open@example.com');
    const nia = await w.invite('Nia Open', 'member', 'nia-open@example.com');
    const a = await w.page(w.owner);
    const b = await w.page(w.owner);
    for (const p of [a, a, b]) await w.owner.post(`/pages/${p}/comments`, { body: 'For @Mia Open and @Nia Open' });
    const unread = async (who: Who) => (await who.get('/me')).data.unread;
    await mia.get(`/pages/${a}`);
    assert.equal(await unread(mia), 3);
    const opened = () => mia.post(`/pages/${a}/notices/read`);
    assert.equal((await opened()).status, 200);
    assert.equal((await opened()).status, 200);
    assert.equal(await unread(mia), 1);
    assert.equal(await unread(nia), 3);
    const [onB] = (await mia.get('/notices')).data;
    assert.equal(onB.page, b);
    assert.equal(onB.read, false);
    await w.owner.del(`/pages/${b}`);
    assert.equal(await unread(mia), 0, 'a notice on a trashed page is not in the inbox');
    assert.equal((await mia.patch(`/notices/${onB.id}`, { read: true })).status, 404);
    assert.equal((await mia.post(`/pages/${b}/notices/read`)).status, 404);
    await w.owner.post(`/pages/${b}/restore`);
    assert.equal(await unread(mia), 1, 'the trashed notice was not changed');
    await w.owner.put(`/pages/${b}/limits`, { closed: 2, people: [], groups: [] });
    assert.equal(await unread(mia), 0);
    assert.equal((await mia.patch(`/notices/${onB.id}`, { read: true })).status, 404);
    await mia.post('/notices/read');
    await w.owner.put(`/pages/${b}/limits`, { closed: 0, people: [], groups: [] });
    assert.equal(await unread(mia), 1, 'mark all did not silently change an inaccessible notice');
  });
  it('mentions people in comments, and only their author can edit them', async () => {
    const m = await w.invite('Noor Najjar');
    const p = await w.page(w.owner);
    const { data } = await w.owner.post(`/pages/${p}/comments`, { body: 'Hey @Noor Najjar, look', quote: 'some words' });
    assert.equal((await m.get('/notices')).data[0].kind, 'mention');
    assert.equal((await m.patch(`/comments/${data.id}`, { body: 'changed' })).status, 403);
    await m.post(`/pages/${p}/comments`, { body: 'Reply', thread: data.id });
    assert.equal((await w.owner.get('/notices')).data[0].kind, 'reply');
  });
  it('notifies people added in a comment edit only once and only if they have access', async () => {
    const author = await w.invite('Ari Writer');
    const first = await w.invite('Jin Park');
    const added = await w.invite('Mia Cole');
    const guest = await w.invite('Gus Guest', 'guest');
    const p = await w.page(w.owner);
    assert.equal((await guest.get(`/pages/${p}`)).status, 404);
    const { data } = await author.post(`/pages/${p}/comments`, { body: 'Ask @Jin Park' });
    const edit = async (body: string) => assert.equal((await author.patch(`/comments/${data.id}`, { body })).status, 200);
    const notices = async (who: Who) => w.db.all<{ kind: string }>('SELECT kind FROM notices WHERE user_id = ? AND page_id = ? ORDER BY id', await w.id(who), p).map((n) => n.kind);
    const body = 'Ask @jin park, @Mia Cole, @Mia Cole, @Ari Writer, @Gus Guest and @Olga Owner';
    assert.equal((await first.patch(`/comments/${data.id}`, { body })).status, 403);
    assert.deepEqual(await notices(added), []);
    await Promise.all([edit(body), edit(body)]);
    assert.deepEqual(await notices(added), ['mention']);
    // Notices sent before the update have no comment id. Retaining a name must still be quiet.
    w.db.run('UPDATE notices SET comment_id = NULL WHERE user_id = ? AND page_id = ?', await w.id(first), p);
    await edit('Still asking @Jin Park and @Mia Cole');
    assert.deepEqual(await notices(first), ['mention']);
    assert.deepEqual(await notices(author), []);
    assert.deepEqual(await notices(guest), []);
    assert.deepEqual(await notices(w.owner), ['comment']);
    await edit('Ask later');
    assert.equal((await w.owner.put(`/spaces/${w.team}/members/${await w.id(guest)}`, { role: 'view' })).status, 200);
    await edit('Ask @Mia Cole and @Gus Guest again');
    assert.deepEqual(await notices(guest), ['mention']);
    assert.deepEqual(await notices(added), ['mention']);
    assert.equal((await author.post(`/pages/${p}/comments`, { body: 'Another question for @Mia Cole' })).status, 200);
    assert.deepEqual(await notices(added), ['mention', 'mention']);
    assert.equal((await author.del(`/comments/${data.id}`)).status, 200);
    assert.deepEqual(await notices(added), ['mention', 'mention']);
  });
});

describe('writing together', () => {
  let w: Wiki, member: Who;
  before(async () => { w = await wiki(); member = await w.invite('Mia Member'); });
  after(() => w.stop());

  it('merges what two people type at the same moment', async () => {
    const p = await w.page(w.owner, { body: 'start\nend' });
    const [a, b] = [new Typist(w.base, p, w.owner.cookie), new Typist(w.base, p, member.cookie)];
    await Promise.all([a.ready, b.ready]);
    for (let i = 0; i < 40; i++) { a.text.insert(0, 'a'); b.text.insert(b.text.length, 'b'); if (i % 7 === 0) await new Promise((r) => setTimeout(r, 1)); }
    await until(() => a.text.toString() === b.text.toString() && a.text.length === 89, 'both see the same');
    await until(async () => (w.db.get<any>('SELECT x.body FROM pages p JOIN texts x ON x.n = p.n WHERE p.id = ?', p)).body === a.text.toString(), 'stored');
    assert.equal(a.text.toString(), `${'a'.repeat(40)}start\nend${'b'.repeat(40)}`);
    a.stop(); b.stop();
  });
  it('lets a script change a page while someone types, without losing a letter', async () => {
    const p = await w.page(w.owner, { body: 'first line\nmiddle\nlast line' });
    const a = new Typist(w.base, p, w.owner.cookie);
    await a.ready;
    const key = w.as({ authorization: `Bearer ${await w.key(member, 'write')}` });
    a.text.insert(0, 'typed ');
    await until(async () => (await key.get(`/pages/${p}`)).data.body.startsWith('typed'), 'typing arrives');
    const now = (await key.get(`/pages/${p}`)).data.body;
    await key.put(`/pages/${p}/body`, { body: now.replace('last line', 'LAST LINE') });
    a.text.insert(a.text.toString().indexOf('middle'), 'more ');
    await until(() => a.text.toString() === 'typed first line\nmore middle\nLAST LINE', 'both changes are there');
    a.stop();
    await until(async () => (w.db.get<any>('SELECT x.body FROM pages p JOIN texts x ON x.n = p.n WHERE p.id = ?', p)).body.includes('more'), 'stored');
    const via = (await w.owner.get(`/pages/${p}/history`)).data.map((h: any) => h.via);
    assert.ok(via.includes('api') && via.includes('web'));
  });
  it('tells the editor when its words are stored', async () => {
    const p = await w.page(w.owner);
    const a = new Typist(w.base, p, w.owner.cookie);
    await a.ready;
    a.text.insert(0, 'hello');
    await until(() => a.saved > 0, 'saved message');
    assert.equal(w.db.get<any>('SELECT x.body FROM pages p JOIN texts x ON x.n = p.n WHERE p.id = ?', p).body, 'hello');
    a.stop();
  });
  it('disconnects editors when the page is trashed', async () => {
    const p = await w.page(w.owner);
    const a = new Typist(w.base, p, member.cookie);
    await a.ready;
    await w.owner.del(`/pages/${p}`);
    assert.equal(await a.closed, 4403);
  });
});

describe('suggestions', () => {
  let w: Wiki, ai: Who;
  before(async () => { w = await wiki(); ai = w.as({ authorization: `Bearer ${await w.key(w.owner, 'suggest')}` }); });
  after(() => w.stop());

  it('changes nothing until a person accepts, and keeps edits made since', async () => {
    const p = await w.page(w.owner, { body: 'alpha\n\nbeta\n\ngamma\n\ndelta\n\nepsilon' });
    assert.equal((await ai.put(`/pages/${p}/body`, { body: 'x' })).status, 403);
    const s = await ai.post(`/pages/${p}/suggestions`, { body: 'alpha\n\nBETA\n\ngamma\n\ndelta\n\nepsilon', note: 'Louder' });
    assert.equal(s.status, 200);
    assert.ok((await w.owner.get(`/pages/${p}`)).data.body.includes('beta'));
    await w.owner.put(`/pages/${p}/body`, { body: 'alpha\n\nbeta\n\ngamma\n\ndelta\n\nepsilon and more' });
    assert.equal((await ai.post(`/suggestions/${s.data.id}/accept`)).status, 403, 'a key cannot accept its own idea');
    assert.equal((await w.owner.post(`/suggestions/${s.data.id}/accept`)).status, 200);
    assert.equal((await w.owner.get(`/pages/${p}`)).data.body, 'alpha\n\nBETA\n\ngamma\n\ndelta\n\nepsilon and more');
  });
  it('says so when the same words have changed since', async () => {
    const p = await w.page(w.owner, { body: 'the old line' });
    const s = await ai.post(`/pages/${p}/suggestions`, { body: 'the suggested line' });
    await w.owner.put(`/pages/${p}/body`, { body: 'a very different line' });
    assert.equal((await w.owner.post(`/suggestions/${s.data.id}/accept`)).status, 409);
    assert.equal((await w.owner.get(`/pages/${p}`)).data.body, 'a very different line');
    assert.equal((await w.owner.post(`/suggestions/${s.data.id}/decline`)).status, 200);
  });
  it('keeps keys to what they may do', async () => {
    const p = await w.page(w.owner);
    const read = w.as({ authorization: `Bearer ${await w.key(w.owner, 'read')}` });
    const write = w.as({ authorization: `Bearer ${await w.key(w.owner, 'write')}` });
    assert.equal((await read.get(`/pages/${p}`)).status, 200);
    for (const r of [await read.post(`/pages/${p}/suggestions`, { body: 'x' }), await read.post(`/pages/${p}/comments`, { body: 'x' }), await write.post('/invites', { role: 'member' }), await write.post('/keys', { name: 'x', scope: 'write' }), await write.patch(`/spaces/${w.team}`, { name: 'x' }), await write.post(`/pages/${p}/shares`, {}), await write.post(`/pages/${p}/check`), await write.get('/activity'), await write.patch('/me', { name: 'x' })]) assert.equal(r.status, 403);
    assert.equal((await w.as({ authorization: 'Bearer wk_nope' }).get('/home')).status, 401);
  });
  it('ends a key on its last day, and says so', async () => {
    const p = await w.page(w.owner);
    const make = async (days?: unknown) => (await w.owner.post('/keys', { name: `for ${days} days`, scope: 'read', days })).data.key as string;
    const [month, always] = [await make(30), await make()];
    const as = (key: string) => w.as({ authorization: `Bearer ${key}` });
    const mcp = (key: string) => as(key).raw('/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' } });
    const listed = async () => Object.fromEntries((await w.owner.get('/keys')).data.map((k: any) => [k.name, k.ends]));
    const { 'for 30 days': ends, 'for undefined days': never } = await listed();
    assert.ok(Math.abs(ends - Date.now() - 30 * 86_400_000) < 60_000);
    assert.equal(never, null);
    const later = (ms: number) => w.db.run('UPDATE tokens SET expires_at = ? WHERE name = ?', Date.now() + ms, 'for 30 days');
    later(60_000);
    assert.equal((await as(month).get(`/pages/${p}`)).status, 200, 'the last minute');
    assert.equal((await mcp(month)).status, 200);
    later(-1);
    const r = await as(month).get(`/pages/${p}`);
    assert.deepEqual([r.status, r.data.error], [401, 'This access key has ended. Make a new one in Settings.']);
    assert.equal((await as(month).get('/me')).status, 401);
    const m = await mcp(month);
    assert.deepEqual([m.status, m.headers.get('www-authenticate'), /has ended/.test(await m.text())], [401, 'Bearer', true]);
    assert.equal((await as(always).get(`/pages/${p}`)).status, 200);
    for (const bad of [0, -5, 1.5, 4000, '30', 'x']) assert.equal((await w.owner.post('/keys', { name: 'x', scope: 'read', days: bad })).status, 400, String(bad));
    const socket = new WebSocket(`${w.base.replace('http', 'ws')}/live/${p}`, { headers: { authorization: `Bearer ${month}`, origin: w.base } });
    assert.equal(await new Promise((done) => { socket.on('unexpected-response', (_q, res) => done(res.statusCode)); socket.on('error', () => {}); }), 401);
    assert.equal((await as(always).get(`/pages/${p}`)).status, 200, 'and the wiki is still running');
  });
});

describe('files, public links, import and export', () => {
  let w: Wiki;
  before(async () => { w = await wiki({ maxUploadMb: 1 }); });
  after(() => w.stop());
  const upload = async (page: string, name: string, body: string | Uint8Array<ArrayBuffer>) => w.owner.raw(`/api/pages/${page}/files?name=${encodeURIComponent(name)}`, { method: 'POST', body });

  it('never lets an uploaded file run as part of the site', async () => {
    const p = await w.page(w.owner);
    const svg = await (await upload(p, 'x.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')).json();
    const r = await w.owner.raw(svg.url);
    assert.match(r.headers.get('content-security-policy')!, /^sandbox; default-src 'none'/);
    const html = await (await upload(p, '../../evil.html', '<script>alert(1)</script>')).json();
    assert.ok(!html.url.includes('..'));
    const h = await w.owner.raw(html.url);
    assert.equal(h.headers.get('content-type'), 'application/octet-stream');
    assert.match(h.headers.get('content-disposition')!, /^attachment/);
    assert.equal(h.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await upload(p, 'big.bin', new Uint8Array(1_100_000))).status, 413);
  });
  it('sends the part of a file that a player asks for', async () => {
    const p = await w.page(w.owner);
    const f = await (await upload(p, 'talk.mp4', '0123456789')).json();
    const share = (await w.owner.post(`/pages/${p}/shares`, {})).data.link.split('/').pop();
    const ask = async (headers: Record<string, string> = {}, init: RequestInit = {}, who: Who = w.owner, url = f.url) => {
      const r = await who.raw(url, { ...init, headers });
      return [r.status, await r.text(), r.headers.get('content-range'), r.headers.get('content-length')];
    };
    const whole = [200, '0123456789', null, '10'];
    assert.deepEqual(await ask({ range: 'bytes=2-4' }), [206, '234', 'bytes 2-4/10', '3']);
    assert.deepEqual(await ask({ range: 'bytes=5-' }), [206, '56789', 'bytes 5-9/10', '5']);
    assert.deepEqual(await ask({ range: 'bytes=-3' }), [206, '789', 'bytes 7-9/10', '3']);
    assert.deepEqual(await ask({ range: 'bytes=8-99' }), [206, '89', 'bytes 8-9/10', '2']);
    assert.deepEqual(await ask({ range: 'bytes=-99' }), [206, '0123456789', 'bytes 0-9/10', '10']);
    assert.deepEqual(await ask({ range: 'bytes=0-0' }), [206, '0', 'bytes 0-0/10', '1']);
    for (const range of ['bytes=10-', 'bytes=20-30', 'bytes=-0']) assert.deepEqual((await ask({ range })).slice(0, 3), [416, '', 'bytes */10'], range);
    assert.deepEqual(await ask(), whole);
    for (const range of ['bytes=4-2', 'bytes=0-1,3-4', 'bytes=-', 'lines=1-2', 'bytes=a-b']) assert.deepEqual(await ask({ range }), whole, range);
    assert.deepEqual(await ask({ range: 'bytes=2-4', 'if-range': `"${f.id}"` }), [206, '234', 'bytes 2-4/10', '3']);
    assert.deepEqual(await ask({ range: 'bytes=2-4', 'if-range': '"older"' }), whole);
    assert.deepEqual(await ask({ range: 'bytes=2-4' }, { method: 'HEAD' }), [200, '', null, '10']);
    assert.deepEqual(await ask({ range: 'bytes=2-4' }, {}, w.nobody, `/s/${share}${f.url}`), [206, '234', 'bytes 2-4/10', '3']);
    assert.deepEqual(await ask({}, {}, w.nobody, `/s/${share}${f.url}`), whole);
  });
  it('closes the file when a download is cancelled', async (t) => {
    const big = await wiki(); // room for a file that does not fit in the buffers of a connection
    try {
      const f = await (await big.owner.raw(`/api/pages/${await big.page(big.owner)}/files?name=talk.mp4`, { method: 'POST', body: new Uint8Array(20_000_000) })).json();
      const open = t.mock.method(Files.prototype, 'open');
      for (const range of [undefined, 'bytes=5-']) {
        await new Promise<void>((done, fail) => {
          const r = get(big.base + f.url, { headers: { cookie: big.owner.cookie, ...(range && { range }) } }, (res) => { res.once('data', () => { res.destroy(); done(); }); });
          r.on('error', fail);
        });
        const file = open.mock.calls.at(-1)!.result!;
        await until(() => file.closed, 'the file to close');
        assert.ok(file.bytesRead < 20_000_000 - 5, 'stopped early');
      }
      assert.equal(open.mock.callCount(), 2);
      assert.equal((await (await big.owner.raw(f.url)).arrayBuffer()).byteLength, 20_000_000, 'the next download is whole');
    } finally { await big.stop(); }
  });
  it('shares exactly what was shared', async () => {
    const top = await w.page(w.owner, { title: 'Public', body: 'hello world' });
    const kid = await w.page(w.owner, { title: 'Kid', parent: top });
    const other = await w.page(w.owner, { title: 'Private' });
    const mine = await (await upload(top, 'a.png', 'x')).json();
    const theirs = await (await upload(other, 'b.png', 'x')).json();
    const one = (await w.owner.post(`/pages/${top}/shares`, {})).data.link.split('/').pop();
    assert.equal((await w.nobody.get(`/shared/${one}`)).data.page.body, 'hello world');
    assert.equal((await w.nobody.get(`/shared/${one}?page=${kid}`)).status, 404, 'subpages were not included');
    const all = (await w.owner.post(`/pages/${top}/shares`, { subpages: true })).data.link.split('/').pop();
    assert.equal((await w.nobody.get(`/shared/${all}?page=${kid}`)).status, 200);
    assert.equal((await w.nobody.get(`/shared/${all}?page=${other}`)).status, 404);
    assert.equal((await w.nobody.raw(`/s/${all}${mine.url}`)).status, 200);
    assert.equal((await w.nobody.raw(`/s/${all}${theirs.url}`)).status, 404);
    assert.equal((await w.nobody.raw(mine.url)).status, 401);
    assert.deepEqual((await w.owner.get(`/pages/${top}/shares`)).data.map((s: any) => [s.id, s.subpages, s.password, s.by]).sort(), [[one, false, false, 'Olga Owner'], [all, true, false, 'Olga Owner']].sort());
    await w.owner.del(`/shares/${one}`);
    assert.equal((await w.nobody.get(`/shared/${one}`)).status, 404);
    w.db.run('UPDATE shares SET expires_at = 1 WHERE id = ?', all);
    assert.equal((await w.nobody.get(`/shared/${all}`)).status, 404, 'expired');
  });
  it('moves the end of a link that still works', async () => {
    const day = 86_400_000;
    const p = await w.page(w.owner, { title: 'Ends later', body: 'for a while' });
    const make = async (body: object) => (await w.owner.post(`/pages/${p}/shares`, body)).data.link.split('/').pop();
    const ends = async (id: string) => (await w.owner.get(`/pages/${p}/shares`)).data.find((s: any) => s.id === id)?.expires;
    const change = (id: string, at: unknown, who = w.owner) => who.patch(`/shares/${id}`, { ends: at });

    const chosen = Date.now() + 12 * day;
    const id = await make({ ends: chosen });
    assert.equal(await ends(id), chosen, 'any day can be chosen for a new link');
    const later = Date.now() + 19 * day;
    assert.deepEqual((await change(id, later)).data, { ends: later });
    assert.equal(await ends(id), later);
    assert.equal((await w.nobody.get(`/shared/${id}`)).status, 200);
    assert.ok((await w.owner.get('/activity')).data.some((a: any) => a.action === 'share.changed' && a.detail === 'Ends later'));

    const open = await make({});
    assert.equal(await ends(open), null);
    assert.equal((await change(open, later)).status, 200, 'a link without an end can get one');
    assert.equal(await ends(open), later);

    for (const bad of [undefined, null, '', String(later), later + 0.5, Date.now() - 1000, Date.now() + 3651 * day]) assert.equal((await change(id, bad)).status, 400, String(bad));
    assert.equal((await w.owner.post(`/pages/${p}/shares`, { ends: Date.now() - 1000 })).status, 400);
    assert.equal((await change(id, later, w.nobody)).status, 401);
    assert.equal((await change('nothing', later)).status, 404);
    assert.equal(await ends(id), later, 'a refused change leaves the end alone');

    w.db.run('UPDATE shares SET expires_at = 1 WHERE id = ?', id);
    assert.equal((await change(id, later)).status, 409);
    assert.equal((await w.nobody.get(`/shared/${id}`)).status, 404, 'a link that has ended stays ended');
  });
  it('asks for the password first', async () => {
    const p = await w.page(w.owner, { body: 'classified' });
    const id = (await w.owner.post(`/pages/${p}/shares`, { password: 'open sesame' })).data.link.split('/').pop();
    const locked = await w.nobody.get(`/shared/${id}`);
    assert.equal(locked.status, 401);
    assert.ok(!JSON.stringify(locked.data).includes('classified'));
    assert.equal((await w.nobody.post(`/shared/${id}`, { password: 'wrong' })).status, 401);
    const r = await w.nobody.raw(`/api/shared/${id}`, { method: 'POST', body: '{"password":"open sesame"}', headers: { 'content-type': 'application/json' } });
    assert.equal((await w.as({ cookie: r.headers.get('set-cookie')!.split(';')[0]! }).get(`/shared/${id}`)).data.page.body, 'classified');
    assert.equal((await w.as({ cookie: `wk_share_${id}=guess` }).get(`/shared/${id}`)).status, 401);
  });
  it('keeps tags on a copy and on a page made from a template', async () => {
    for (const template of [false, true]) {
      const source = await w.page(w.owner, { title: 'Meeting notes' });
      await w.owner.patch(`/pages/${source}`, { template, tags: ['weekly', 'meeting'] });
      assert.equal((await w.owner.get(`/pages/${source}`)).data.template, template);
      const copy = await w.page(w.owner, { title: 'Monday', from: source });
      await w.owner.patch(`/pages/${source}`, { tags: ['changed'] });
      assert.deepEqual((await w.owner.get(`/pages/${copy}`)).data.tags, ['meeting', 'weekly']);
    }
  });
  it('fills in the date and name when a page starts from a template', async () => {
    const body = 'Date: {{date}}\nBy: {{name}}\nIn code: `{{date}}` and {{ something }}\n```\n{{name}}\n```\n````md\n```\n{{name}}\n```\n````';
    const template = await w.page(w.owner, { title: 'Meeting', body });
    await w.owner.patch(`/pages/${template}`, { template: true });
    const inZone = () => new Intl.DateTimeFormat('de-DE', { dateStyle: 'long', timeZone: 'Pacific/Kiritimati' }).format(new Date());
    const before = inZone();
    const made = await w.page(w.owner, { title: 'Meeting notes', from: template, fromTemplate: true, locale: 'de-DE', timeZone: 'Pacific/Kiritimati' });
    const filled = (await w.owner.get(`/pages/${made}`)).data.body as string;
    assert.ok(filled.includes(`Date: ${before}`) || filled.includes(`Date: ${inZone()}`), filled);
    assert.ok(filled.includes('By: Olga Owner'), filled);
    assert.ok(filled.includes('In code: `{{date}}` and {{ something }}'), filled);
    assert.ok(filled.includes('```\n{{name}}\n```'), filled);
    assert.ok(filled.endsWith('````md\n```\n{{name}}\n```\n````'), filled);
    assert.equal((await w.owner.get(`/pages/${template}`)).data.body, body, 'the template still shows the placeholders');
    const copy = await w.page(w.owner, { title: 'Meeting (copy)', from: template });
    assert.equal((await w.owner.get(`/pages/${copy}`)).data.body, body, 'a plain copy is not filled in');
  });
  it('gives a copied page its own pictures and files', async () => {
    const reader = await w.invite('Rita Reader');
    const secret = (await w.owner.post('/spaces', { name: 'Secret', private: true })).data.id;
    const first = await w.page(w.owner, { space: secret, title: 'Plan' });
    const hidden = await w.page(w.owner, { space: secret, title: 'Hidden' });
    const [pic, doc, , other] = await Promise.all([[first, 'cat.png', 'PNG'], [first, 'plan.txt', 'text'], [first, 'spare.txt', 'x'], [hidden, 'own.png', 'OWN']].map(async ([p, n, b]) => (await upload(p!, n!, b!)).json()));
    await w.owner.put(`/pages/${first}/body`, { body: `![cat](${pic.url}) [plan](${doc.url}) ![again](${pic.url}) ![other](${other.url}) https://elsewhere.example${pic.url} /files/0000000000000000/gone.png` });
    assert.equal((await reader.raw(pic.url)).status, 404, 'Rita cannot open the first page');

    const copy = await w.page(w.owner, { title: 'Plan (copy)', from: first });
    const { body, files } = (await w.owner.get(`/pages/${copy}`)).data;
    const [cat, plan, again, own, away, gone] = body.match(/\/files\/\w+\/[\w.]+/g);
    assert.deepEqual(files.map((f: any) => [f.name, f.size]).sort(), [['cat.png', 3], ['own.png', 3], ['plan.txt', 4]], 'only the files it uses, once each');
    assert.ok(cat === again && cat !== pic.url && plan !== doc.url && own !== other.url);
    assert.deepEqual([away, gone], [pic.url, '/files/0000000000000000/gone.png']);
    const onDisk = (url: string) => statSync(join(w.dir, 'files', url.split('/')[2]!));
    assert.equal(onDisk(cat).ino, onDisk(pic.url).ino, 'stored once');
    assert.equal(await (await reader.raw(cat)).text(), 'PNG', 'everyone who can open the copy sees its pictures');
    const share = (await w.owner.post(`/pages/${copy}/shares`, {})).data.link.split('/').pop();
    assert.equal(await (await w.nobody.raw(`/s/${share}${cat}`)).text(), 'PNG');

    assert.equal((await w.owner.del(`/pages/${first}`)).status, 200);
    assert.equal((await w.owner.del(`/pages/${first}/forever`)).status, 200);
    assert.equal((await w.owner.raw(pic.url)).status, 404);
    assert.equal(await (await w.owner.raw(cat)).text(), 'PNG', 'the copy keeps its picture');
  });
  it('does not open a file through a copy to someone who could not open it', async () => {
    const rob = await w.invite('Rob Reader');
    const secret = (await w.owner.post('/spaces', { name: 'Closed', private: true })).data.id;
    const f = await (await upload(await w.page(w.owner, { space: secret }), 'pay.txt', 'salaries')).json();
    const open = await w.page(w.owner, { title: 'Open', body: `[pay](${f.url})` });
    const copy = await w.page(rob, { title: 'Copy', from: open });
    const page = (await rob.get(`/pages/${copy}`)).data;
    assert.equal(page.body, `[pay](${f.url})`);
    assert.deepEqual(page.files, []);
    assert.equal((await rob.raw(f.url)).status, 404);
  });
  it('brings in a folder of notes with its links and pictures', async () => {
    const space = (await w.owner.post('/spaces', { name: 'Imported' })).data.id;
    const zip = zipSync({
      'Vault/Home.md': strToU8('# Home\n\nSee [guide](Guides/Setup%20Guide.md), [[Setup Guide|the guide]], [[Missing]] and ![pic](img/cat.png)\n'),
      'Vault/img/cat.png': strToU8('PNG'),
      'Vault/Guides/index.md': strToU8('All guides'),
      'Vault/Guides/Setup Guide.md': strToU8('---\ntitle: "Setup Guide"\ntags: [ops, how-to]\n---\nBack to [home](../Home.md#top)\n'),
      'Vault/Tasks 0123456789abcdef0123456789abcdef.md': strToU8('- [ ] one'),
      '__MACOSX/Vault/Home.md': strToU8('junk'),
    });
    const r = await w.owner.raw(`/api/spaces/${space}/import`, { method: 'POST', body: zip as Uint8Array<ArrayBuffer> });
    assert.deepEqual(await r.json(), { pages: 4, files: 1, skipped: [] });
    const tree = (await w.owner.get(`/spaces/${space}/tree`)).data;
    const at = (t: string) => tree.find((n: any) => n.title === t);
    assert.equal(at('Setup Guide').parent, at('Guides').id);
    assert.ok(at('Tasks'));
    const home = (await w.owner.get(`/pages/${at('Home').id}`)).data;
    assert.match(home.body, new RegExp(`^See \\[guide\\]\\(/p/${at('Setup Guide').id}\\), \\[the guide\\]\\(/p/${at('Setup Guide').id}\\), \\[\\[Missing\\]\\] and !\\[pic\\]\\(/files/\\w+/cat.png\\)`));
    assert.deepEqual((await w.owner.get(`/pages/${at('Setup Guide').id}`)).data.tags, ['how-to', 'ops']);

    const out = unzipSync(new Uint8Array(await (await w.owner.raw(`/api/spaces/${space}/export`)).arrayBuffer()));
    assert.ok(out['Guides/Setup Guide.md']);
    const again = (await w.owner.post('/spaces', { name: 'Again' })).data.id;
    await w.owner.raw(`/api/spaces/${again}/import`, { method: 'POST', body: zipSync(out) as Uint8Array<ArrayBuffer> });
    const second = (await w.owner.get(`/spaces/${again}/tree`)).data;
    assert.deepEqual(second.map((n: any) => n.title).sort(), tree.map((n: any) => n.title).sort());
    const home2 = (await w.owner.get(`/pages/${second.find((n: any) => n.title === 'Home').id}`)).data.body;
    assert.match(home2, new RegExp(`\\(/p/${second.find((n: any) => n.title === 'Setup Guide').id}\\).*!\\[pic\\]\\(/files/`));
  });
  it('gives pages file names that Windows allows', async () => {
    const space = (await w.owner.post('/spaces', { name: 'Windows' })).data.id;
    const long = 'x'.repeat(119);
    const names: Record<string, string> = {
      Con: 'Con_', 'nul.2026': 'nul_.2026', 'AUX .old': 'AUX_.old', LPT9: 'LPT9_', 'com¹': 'com¹_', // Kept by Windows for devices, with any ending
      Con_: 'Con_ 2', CON: 'CON_ 3', // Already taken
      Console: 'Console', COM10: 'COM10', 'My con': 'My con', 'Null.': 'Null',
      [`${long} y`]: long, [`${long}.y`]: `${long} 2`, [`${long}😀`]: `${long} 3`, // Cut after 120 characters
    };
    const ids: Record<string, string> = {};
    for (const title of Object.keys(names)) ids[title] = await w.page(w.owner, { space, title, body: 'x' });
    await w.page(w.owner, { space, title: 'Inside', parent: ids.Con, body: `[up](/p/${ids.Con}) [side](/p/${ids['nul.2026']}) [emoji](/p/${ids[`${long}😀`]})` });
    const r = await w.owner.raw(`/api/spaces/${space}/export`);
    const out = unzipSync(new Uint8Array(await r.arrayBuffer()));
    assert.deepEqual(Object.keys(out).sort(), [...Object.values(names), 'Con_/Inside'].map((n) => `${n}.md`).sort());
    for (const [title, name] of Object.entries(names)) assert.match(strFromU8(out[`${name}.md`]!), new RegExp(`^---\\ntitle: ${JSON.stringify(title).replace(/[.]/g, '\\.')}\\n`));
    assert.match(strFromU8(out['Con_/Inside.md']!), /\[up\]\(\.\.\/Con_\.md\) \[side\]\(\.\.\/nul_\.2026\.md\) \[emoji\]\(\.\.\/x{119}%203\.md\)/);

    const again = (await w.owner.post('/spaces', { name: 'Windows again' })).data.id;
    await w.owner.raw(`/api/spaces/${again}/import`, { method: 'POST', body: zipSync(out) as Uint8Array<ArrayBuffer> });
    const tree = (await w.owner.get(`/spaces/${again}/tree`)).data;
    assert.deepEqual(tree.map((n: any) => n.title).sort(), [...Object.keys(names), 'Inside'].sort());
    const at = (t: string) => tree.find((n: any) => n.title === t);
    assert.equal(at('Inside').parent, at('Con').id);
    assert.equal((await w.owner.get(`/pages/${at('Inside').id}`)).data.body.trim(), `[up](/p/${at('Con').id}) [side](/p/${at('nul.2026').id}) [emoji](/p/${at(`${long}😀`).id})`);
  });
  it('reads tags on one line and in a list', async () => {
    const space = (await w.owner.post('/spaces', { name: 'Tags' })).data.id;
    const notes: Record<string, [string, string[]]> = {
      'One line': ['tags: [finance, "#payroll"]', ['finance', 'payroll']],
      'Spaces in brackets': ['tags: [project alpha, beta]', ['beta', 'project alpha']],
      'Quotes in brackets': ['tags: [\'project alpha\', "#beta", gamma]', ['beta', 'gamma', 'project alpha']],
      'No brackets': ['tags: one two', ['one', 'two']],
      'List': ['tags:\n  - finance\n  - payroll', ['finance', 'payroll']],
      'Quotes and hashes': ['tags:\n- "#finance"\n- \'payroll\'  \nicon: 💶', ['finance', 'payroll']],
      'Between other lists': ['aliases:\n  - money\ntags:\n  - finance\nauthors:\n  - mia', ['finance']],
      'No tags': ['tags:\naliases:\n  - money', []],
      'Empty lists': ['tags: []', []],
      'Empty item': ['tags:\n  -\naliases:\n  - money', []],
    };
    const zip = zipSync(Object.fromEntries(Object.entries(notes).map(([name, [head]]) => [`${name}.md`, strToU8(`---\n${head}\n---\nText`)])));
    await w.owner.raw(`/api/spaces/${space}/import`, { method: 'POST', body: zip as Uint8Array<ArrayBuffer> });
    const tree = (await w.owner.get(`/spaces/${space}/tree`)).data;
    assert.equal(tree.length, Object.keys(notes).length);
    for (const n of tree) assert.deepEqual((await w.owner.get(`/pages/${n.id}`)).data.tags, notes[n.title]![1], n.title);
  });
  it('refuses a zip it cannot read, and changes nothing', async () => {
    const n = w.db.get<any>('SELECT count(*) c FROM pages').c;
    for (const body of ['not a zip', zipSync({ 'a.txt': strToU8('x') }) as Uint8Array<ArrayBuffer>]) assert.equal((await w.owner.raw(`/api/spaces/${w.team}/import`, { method: 'POST', body })).status, 400);
    assert.equal(w.db.get<any>('SELECT count(*) c FROM pages').c, n);
  });
  it('keeps the heading in an imported [[link]]', async () => {
    const space = (await w.owner.post('/spaces', { name: 'Headings' })).data.id;
    const links = ['[[Handbook#Holidays]]', '[[Handbook#Time off (paid)|time off]]', '[[Handbook]]', '[[Handbook#Leave#Größere Pausen]]', '[[Handbook#^a1b2c3]]', '[[Missing#Part]]'];
    const zip = zipSync({ 'Handbook.md': strToU8('## Holidays'), 'Links.md': strToU8(links.join('\n')) });
    await w.owner.raw(`/api/spaces/${space}/import`, { method: 'POST', body: zip as Uint8Array<ArrayBuffer> });
    const tree = (await w.owner.get(`/spaces/${space}/tree`)).data;
    const at = (t: string) => tree.find((n: any) => n.title === t).id;
    const to = `/p/${at('Handbook')}`;
    assert.deepEqual((await w.owner.get(`/pages/${at('Links')}`)).data.body.trim().split('\n'), [
      `[Handbook](${to}#holidays)`, `[time off](${to}#time-off-paid)`, `[Handbook](${to})`, `[Handbook](${to}#größere-pausen)`, `[Handbook](${to})`, '[[Missing#Part]]',
    ]);
  });
  it('makes a backup that opens as a complete wiki', async () => {
    const p = await w.page(w.owner, { body: 'keep me' });
    const f = await (await upload(p, 'keep.txt', 'file text')).json();
    const dir = join(mkdtempSync(join(tmpdir(), 'wk-b-')), 'copy');
    backup(w.db, dir);
    assert.throws(() => backup(w.db, dir), /already holds a backup/);
    const copy = new Db(dir);
    assert.equal(copy.get<any>('SELECT x.body FROM pages p JOIN texts x ON x.n = p.n WHERE p.id = ?', p).body, 'keep me');
    assert.equal(copy.all<any>("SELECT rowid FROM pages_fts WHERE pages_fts MATCH ?", '"keep me"').length, 1);
    assert.equal(readFileSync(join(dir, 'files', f.id), 'utf8'), 'file text');
    copy.close();
    rmSync(join(dir, '..'), { recursive: true });
  });
});

describe('small parts', () => {
  it('gives every heading an address of its own, in any script', () => {
    for (const [heading, id] of [
      ['Time off (paid)', 'time-off-paid'], ['Größere Pausen & Urlaub', 'größere-pausen-urlaub'], ['❤️ Our <em>values</em>', 'our-values'], ['1️⃣ First step', '1-first-step'],
      ['किताब', 'किताब'], ['कल', 'कल'], ['काल', 'काल'], ['วันหยุดที่บริษัท', 'วันหยุดที่บริษัท'],
    ] as const) assert.equal(headingId(heading), id);
    const used = new Set<string>();
    assert.deepEqual(['Step', 'Step', 'Step 1'].map((h) => uniqueHeadingId(h, used)), ['step', 'step-1', 'step-1-1']);
    assert.equal(headingId('Größe'.normalize('NFD')), headingId('Größe'), 'typed as one letter or as two');
  });
  it('leaves where a link leads out of the address of a heading, and keeps the old address', () => {
    const ids = (md: string) => headingIds(marked.lexer(md).filter((x) => x.type === 'heading') as Tokens.Heading[]);
    for (const [heading, id, was] of [
      ['See [the plan](https://x.com/abc)', 'see-the-plan', 'see-the-planhttpsxcomabc'],
      ['See **[the *plan*](https://x.com/abc "Plan")** now', 'see-the-plan-now', 'see-the-planhttpsxcomabc-plan-now'],
      ['See [the plan][1]', 'see-the-plan', 'see-the-plan1'],
      ['![Our logo](/files/a1.png) Brand', 'brand', 'our-logofilesa1png-brand'],
      ['![Our logo](/files/a1.png)', 'section', 'our-logofilesa1png'],
      ['[![Logo](/files/a1.png) Home](/p/abc)', 'home', 'logofilesa1png-homepabc'],
      ['The `<div>` tag', 'the-div-tag', 'the-tag'],
      ['About <https://x.com>', 'about-httpsxcom', 'about'],
    ]) assert.deepEqual(ids(`## ${heading}\n\n[1]: https://x.com/abc`), [{ id, was }], heading);
    for (const heading of ['Time off (paid)', 'Run `npm test` **now**', 'Our <em>values</em>', 'A &amp; B \\* C', 'snake_case and ~~old~~', 'Go to https://x.com/abc', '1 < 2 and 3 > 2', '❤️ किताब']) {
      assert.deepEqual(ids(`## ${heading}`), [{ id: headingId(heading) }], heading);
    }
    // No heading takes an address that led to another one before.
    assert.deepEqual(ids('## [Step](/a)\n\n## Step\n\n## [Step](/a)\n\n## [Step](/b)\n\n## [Stepa](/c)'), [
      { id: 'step-1', was: 'stepa' }, { id: 'step' }, { id: 'step-2', was: 'stepa-1' }, { id: 'step-3', was: 'stepb' }, { id: 'stepa-2', was: 'stepac' },
    ]);
  });
  it('finds the smallest edit, never cutting an emoji in half', () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    const alphabet = ['a', 'b', '😀', '😁', '\n', '日'];
    for (let i = 0; i < 5000; i++) {
      const mk = () => Array.from({ length: rnd(8) }, () => alphabet[rnd(alphabet.length)]).join('');
      const [x, y] = [mk(), mk()];
      const e = smallestEdit(x, y);
      const out = e ? x.slice(0, e.at) + e.insert + x.slice(e.at + e.remove) : x;
      assert.equal(out, y);
      if (e) for (const part of [e.insert, x.slice(0, e.at), x.slice(e.at + e.remove)]) assert.ok(part.isWellFormed(), JSON.stringify([x, y, e]));
    }
  });
  it('finds page links but not ones inside code', () => {
    assert.deepEqual(pageLinks('[a](/p/abc) [[Title#part|label]] [a](/p/abc)\n```\n[[no]]\n```\n`[[nor this]]` [[Yes]]'), [{ id: 'abc' }, { title: 'Title', whole: 'Title#part' }, { title: 'Yes' }]);
  });
  it('shows and marks words with signs inside them, but not emphasis signs', () => {
    const marked = (body: string, word: string) => {
      const hit = snippet(body, [word]);
      return { text: hit.text, marks: hit.marks.map(([a, b]) => hit.text.slice(a, b)) };
    };
    const around = marked(`${'filler words here. '.repeat(10)}Set MAX_SIZE before you start. ${'more filler. '.repeat(10)}`, 'MAX_SIZE');
    assert.ok(around.text.includes('Set MAX_SIZE before'), around.text);
    assert.deepEqual(around.marks, ['MAX_SIZE']);
    for (const word of ['a*b', 'a#b', 'a|b', 'user__name', 'कि_ताब']) assert.deepEqual(marked(`the setting ${word} is on`, word).marks, [word], word);
    const emphasis = marked('this is _emphasis_ and **bold**', 'emphasis');
    assert.equal(emphasis.text, 'this is emphasis and bold');
    assert.deepEqual(emphasis.marks, ['emphasis']);
  });
  it('ticks the right task, skipping ones inside code', () => {
    const md = '- [ ] a\n```\n- [ ] code\n```\n> 1. [x] b\n  - [ ] c';
    assert.equal(setTask(md, 1, false), md.replace('[x]', '[ ]'));
    assert.equal(setTask(md, 2, true), md.replace(/\[ \] c$/, '[x] c'));
    assert.equal(setTask(md, 3, true), null);
  });
  it('ticks only visible tasks after hidden Markdown examples', () => {
    const md = '<!--\n- [ ] hidden\n-->\n\n    - [ ] indented code\n\n- [ ] visible';
    assert.equal(setTask(md, 0, true), md.replace('- [ ] visible', '- [x] visible'));
    assert.equal(setTask(md, 1, true), null);
  });
  it('knows when a page is due', () => {
    const d = 86_400_000;
    const at = (days: number, age: number) => freshness({ review_days: days, checked_at: 0, created_at: 0 }, age * d).state;
    assert.deepEqual([at(30, 1), at(30, 24), at(30, 30)], ['ok', 'soon', 'due']);
    assert.equal(freshness({ review_days: null, checked_at: null, created_at: 0 }).state, 'none');
  });
  it('merges edits to different parts and refuses to guess', () => {
    assert.equal(merge('a\nb\nc\nd\ne\nf\ng', 'a\nB\nc\nd\ne\nf\ng', 'a\nb\nc\nd\ne\nf\nG'), 'a\nB\nc\nd\ne\nf\nG');
    assert.throws(() => merge('a\nb\nc', 'a\nB\nc', 'x\ny\nz'), /changed since/);
  });
});
