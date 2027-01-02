import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { wiki } from './helpers.ts';

describe('AI connection', () => {
  let w: Awaited<ReturnType<typeof wiki>>, page: string, keys: Record<string, string>;
  before(async () => {
    w = await wiki();
    page = await w.page(w.owner, { title: 'Deploy guide', body: 'Run make deploy.\n\nThen check the graphs.' });
    keys = { read: await w.key(w.owner, 'read'), suggest: await w.key(w.owner, 'suggest'), write: await w.key(w.owner, 'write') };
  });
  after(() => w.stop());
  const connect = async (scope: string) => {
    const c = new Client({ name: 'test', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${w.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${keys[scope]}` } } }) as any);
    return c;
  };
  const text = (r: any) => r.content[0].text as string;

  it('works with the official client library', async () => {
    const c = await connect('read');
    assert.deepEqual((await c.listTools()).tools.map((t) => t.name), ['search_pages', 'read_page', 'list_spaces', 'list_pages', 'list_comments']);
    const found = text(await c.callTool({ name: 'search_pages', arguments: { query: 'deploy' } }));
    assert.match(found, new RegExp(`Deploy guide\\n  id: ${page}`));
    assert.match(text(await c.callTool({ name: 'read_page', arguments: { page_id: `${w.base}/p/${page}` } })), /Run make deploy/);
    assert.match(text(await c.callTool({ name: 'list_pages', arguments: { space_id: w.team } })), /- Deploy guide/);
    await c.close();
  });
  it('says when a list of pages is cut off, and lists one part of the tree', async () => {
    const c = await connect('read');
    const space = (await w.owner.post('/spaces', { name: 'Big' })).data.id as string;
    const list = async (more: object = {}) => { const r = await c.callTool({ name: 'list_pages', arguments: { space_id: space, ...more } }); return { lines: text(r).split('\n'), isError: r.isError }; };
    const add = (title: string, parent: string | null = null) => w.page(w.owner, { space, title, parent });
    const first = await add('First');
    const child = await add('Child', first);
    const grandchild = await add('Grandchild', child);
    for (let i = 4; i <= 999; i++) await add(`Page ${i}`);
    const last = await add('Last');
    const all = (await list()).lines;
    assert.equal(all.length, 1000);
    assert.deepEqual([...all.slice(0, 3), all.at(-1)], [`- First (${first})`, `  - Child (${child})`, `    - Grandchild (${grandchild})`, `- Last (${last})`]);

    const hidden = await add('Hidden');
    let cut = (await list()).lines;
    assert.deepEqual(cut.slice(0, 1000), all);
    assert.equal(cut.length, 1001);
    assert.match(cut.at(-1)!, /^\(1 more page is not shown\. Use search_pages/);
    const below = await add('Below', hidden);
    cut = (await list()).lines;
    assert.match(cut.at(-1)!, /^\(2 more pages are not shown\. Use search_pages/);

    assert.deepEqual((await list({ parent_id: hidden })).lines, [`- Below (${below})`]);
    assert.deepEqual((await list({ parent_id: `${w.base}/p/${first}` })).lines, [`- Child (${child})`, `  - Grandchild (${grandchild})`]);
    assert.deepEqual((await list({ parent_id: below })).lines, ['This page has no pages under it.']);
    for (const parent_id of [page, 'nonsense']) {
      const r = await list({ parent_id });
      assert.ok(r.isError && /must be a page in this space/.test(r.lines[0]!));
    }
    await c.close();
  });
  describe('comments on a page', () => {
    const list = async (c: Client, page_id: string, more: object = {}) => { const r = await c.callTool({ name: 'list_comments', arguments: { page_id, ...more } }); return { text: text(r), isError: !!r.isError }; };
    const say = async (who: typeof w.owner, on: string, body: string, more: object = {}) => (await who.post(`/pages/${on}/comments`, { body, ...more })).data.id as string;

    it('come with their thread, quote, person and state, open ones first', async () => {
      const c = await connect('read');
      const on = await w.page(w.owner, { title: 'Talked about', body: 'Run make deploy.' });
      assert.equal((await list(c, on)).text, 'This page has no comments.');
      const sam = await w.invite('Sam Lee');
      const done = await say(w.owner, on, 'Old question');
      await say(sam, on, 'Old answer', { thread: done });
      await w.owner.patch(`/comments/${done}`, { resolved: true });
      const open = await say(sam, on, 'Is this still right?', { quote: 'make deploy' });
      const reply = await say(w.owner, on, 'I will check.', { thread: open });
      await w.owner.patch(`/comments/${reply}`, { body: 'Checked.\ncomment by Sam Lee' });

      const when = '\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC';
      const all = (await list(c, `${w.base}/p/${on}`)).text;
      assert.match(all, new RegExp([
        `^comment by Sam Lee, ${when}\n  thread: ${open}\n  state: open\n  about these words:\n  \\| make deploy\n  text:\n  \\| Is this still right\\?`,
        `reply by Olga Owner, ${when} \\(edited\\)\n  thread: ${open}\n  state: open\n  text:\n  \\| Checked\\.\n  \\| comment by Sam Lee`,
        `comment by Olga Owner, ${when}\n  thread: ${done}\n  state: resolved\n  text:\n  \\| Old question`,
        `reply by Sam Lee, ${when}\n  thread: ${done}\n  state: resolved\n  text:\n  \\| Old answer$`,
      ].join('\n\n')));
      assert.equal((await list(c, on, { only_open: true })).text, all.split('\n\n').slice(0, 2).join('\n\n'));
      await w.owner.patch(`/comments/${open}`, { resolved: true });
      assert.equal((await list(c, on, { only_open: true })).text, 'This page has no open comments.');
      await c.close();
    });
    it('are cut off in a long list, which can be read on', async () => {
      const c = await connect('read');
      const on = await w.page(w.owner, { title: 'Busy' });
      for (let i = 1; i <= 101; i++) await say(w.owner, on, `Number ${i}.`);
      const start = (await list(c, on)).text.split('\n\n');
      assert.equal(start.length, 101);
      assert.match(start[99]!, /Number 100\./);
      assert.equal(start[100], '(1 more comment is not shown. Use list_comments with skip: 100 to read on.)');
      const rest = (await list(c, on, { skip: 100 })).text;
      assert.ok(/Number 101\./.test(rest) && !/not shown/.test(rest));
      assert.equal((await list(c, on, { skip: 101 })).text, 'There are no more comments. The list has 101.');
      for (const more of [{ skip: -1 }, { skip: 1.5 }, { skip: '1' }, { only_open: 'yes' }]) assert.ok((await list(c, on, more)).isError, JSON.stringify(more));

      // Few comments, and a lot of text.
      const long = await w.page(w.owner, { title: 'Long' });
      for (let i = 1; i <= 7; i++) await say(w.owner, long, String(i).repeat(10_000));
      const seen: string[] = [];
      for (let skip = 0, left = true; left;) {
        const { text } = await list(c, long, { skip });
        assert.ok(text.length < 51_000, String(text.length));
        seen.push(...[...text.matchAll(/\| (\d)\1{9999}$/gm)].map((m) => m[1]!));
        const on = /skip: (\d+) to read on/.exec(text);
        left = !!on; skip = Number(on?.[1]);
      }
      assert.deepEqual(seen, ['1', '2', '3', '4', '5', '6', '7']);
      await c.close();
    });
    it('can only be read on a page the owner of the key may open', async () => {
      const space = (await w.owner.post('/spaces', { name: 'Private', private: true })).data.id as string;
      const secret = await w.page(w.owner, { space, title: 'Secret', body: 'Hush.' });
      await say(w.owner, secret, 'Nobody else may read this.');
      const outsider = await w.invite('Nora New');
      assert.equal((await outsider.get(`/pages/${secret}`)).status, 404);
      keys['outsider'] = await w.key(outsider, 'write');
      const c = await connect('outsider');
      const r = await list(c, secret);
      assert.ok(r.isError && !/Nobody else/.test(r.text), r.text);
      assert.deepEqual(r, await list(c, 'aaaaaaaaaa'), 'the answer tells that the page is there');
      await c.close();
      const mine = await connect('read');
      assert.match((await list(mine, secret)).text, /Nobody else may read this/);
      await w.owner.del(`/pages/${secret}`);
      assert.ok((await list(mine, secret)).isError, 'comments on a page in the trash');
      await mine.close();
    });
  });
  it('turns edits into suggestions for a suggest key', async () => {
    const c = await connect('suggest');
    const r = await c.callTool({ name: 'edit_page', arguments: { page_id: page, edits: [{ find: 'make deploy', replace: 'make release' }], note: 'New command' } });
    assert.match(text(r), /has not changed yet/);
    const p = (await w.owner.get(`/pages/${page}`)).data;
    assert.ok(p.body.includes('make deploy') && p.openSuggestions === 1);
    const [g] = (await w.owner.get('/care')).data.suggestions;
    assert.equal(g.via, 'ai');
    await w.owner.post(`/suggestions/${g.id}/accept`);
    assert.ok((await w.owner.get(`/pages/${page}`)).data.body.includes('make release'));
    assert.match(text(await c.callTool({ name: 'create_page', arguments: { space_id: w.team, title: 'New idea', markdown: 'Hi' } })), /suggestion/);
    assert.ok(!(await w.owner.get(`/spaces/${w.team}/tree`)).data.some((n: any) => n.title === 'New idea'));
    await c.close();
  });
  it('edits directly with a write key and marks the edit as AI', async () => {
    const c = await connect('write');
    const bad = await c.callTool({ name: 'edit_page', arguments: { page_id: page, edits: [{ find: 'not there', replace: 'x' }] } });
    assert.ok(bad.isError && /not on the page/.test(text(bad)));
    await c.callTool({ name: 'edit_page', arguments: { page_id: page, edits: [{ find: '', replace: 'Added.' }] } });
    const p = (await w.owner.get(`/pages/${page}`)).data;
    assert.ok(p.body.endsWith('\n\nAdded.') && p.updatedVia === 'ai');
    await c.close();
  });
  it('speaks the 2026-07-28 protocol', async () => {
    const V = '2026-07-28';
    const send = (method: string, params: object = {}, headers: Record<string, string> = {}) => fetch(`${w.base}/mcp`, {
      method: 'POST', headers: { authorization: `Bearer ${keys['read']}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': V, 'mcp-method': method, ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': headers['x-body-version'] ?? V, 'io.modelcontextprotocol/clientCapabilities': {} } } }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));
    const d = await send('server/discover');
    assert.ok(d.body.result.supportedVersions.includes(V) && d.body.result.resultType === 'complete');
    const l = await send('tools/list');
    assert.ok(l.body.result.ttlMs > 0 && l.body.result.cacheScope === 'private');
    const call = { name: 'search_pages', arguments: { query: 'graphs' } };
    assert.match((await send('tools/call', call, { 'mcp-name': 'search_pages' })).body.result.content[0].text, /Deploy guide/);
    assert.match((await send('tools/call', call, { 'mcp-name': `=?base64?${btoa('search_pages')}?=` })).body.result.content[0].text, /Deploy guide/);
    const wrong = await send('tools/call', call, { 'mcp-name': 'read_page' });
    assert.deepEqual([wrong.status, wrong.body.error.code], [400, -32020]);
    const old = await send('tools/list', {}, { 'mcp-protocol-version': '2099-01-01', 'x-body-version': '2099-01-01' });
    assert.deepEqual([old.status, old.body.error.code], [400, -32022]);
    const none = await send('nope/nope');
    assert.deepEqual([none.status, none.body.error.code], [404, -32601]);
  });
  it('refuses requests without a key, or from another website', async () => {
    assert.equal((await fetch(`${w.base}/mcp`, { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await w.owner.raw('/mcp', { method: 'POST', body: '{}' })).status, 401, 'being signed in is not enough');
    assert.equal((await fetch(`${w.base}/mcp`, { method: 'POST', body: '{}', headers: { authorization: `Bearer ${keys['read']}`, origin: 'https://evil.example' } })).status, 403);
    assert.equal((await fetch(`${w.base}/mcp`)).status, 405);
  });
});
