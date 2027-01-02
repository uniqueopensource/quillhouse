import assert from 'node:assert/strict';
import { createHash, createHmac, createSign, generateKeyPairSync } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';
import { SMTPServer } from 'smtp-server';
// @ts-expect-error the test directory server has no types
import ldap from 'ldapjs';
import { mailNotices, Mail } from '../src/server/outgoing.ts';
import { People } from '../src/server/core.ts';
import { totpCode } from '../src/server/signin.ts';
import { until, wiki } from './helpers.ts';

type Wiki = Awaited<ReturnType<typeof wiki>>;
const listen = async (s: Server) => { await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); return `http://127.0.0.1:${(s.address() as any).port}`; };
const body = (req: any) => new Promise<string>((r) => { let t = ''; req.on('data', (d: Buffer) => { t += d; }); req.on('end', () => r(t)); });
const b64 = (o: object | string) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');

/** A pretend sign-in provider that can also misbehave. */
async function provider() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const codes = new Map<string, any>();
  const next: any = { claims: {}, key: 'good', alg: 'RS256' };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, base);
    const json = (o: object, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(o));
    if (url.pathname === '/.well-known/openid-configuration') return json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, jwks_uri: `${base}/keys` });
    if (url.pathname === '/keys') return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig' }] });
    if (url.pathname === '/token') {
      const f = new URLSearchParams(await body(req));
      const c = codes.get(f.get('code')!);
      codes.delete(f.get('code')!);
      if (!c || createHash('sha256').update(f.get('code_verifier')!).digest('base64url') !== c.challenge || f.get('client_secret') !== 'shh' || f.get('redirect_uri') !== c.redirect) return json({ error: 'invalid_grant' }, 400);
      const now = Math.floor(Date.now() / 1000);
      const head = b64({ alg: next.alg, kid: 'k1' });
      const claims = b64({ iss: base, aud: 'wiki', sub: 'u1', iat: now, exp: now + 300, nonce: c.nonce, email: 'sam@corp.example', email_verified: true, name: 'Sam Corp', ...next.claims });
      return json({ access_token: 'x', id_token: `${head}.${claims}.${next.alg === 'none' ? '' : createSign('RSA-SHA256').update(`${head}.${claims}`).sign(next.key === 'good' ? privateKey : other).toString('base64url')}` });
    }
    return json({}, 404);
  });
  const base = await listen(server);
  return { base, server, next, approve: (authorize: string) => { const u = new URL(authorize); const code = Math.random().toString(36).slice(2); codes.set(code, { nonce: u.searchParams.get('nonce'), challenge: u.searchParams.get('code_challenge'), redirect: u.searchParams.get('redirect_uri') }); return `${u.searchParams.get('redirect_uri')}?code=${code}&state=${u.searchParams.get('state')}`; } };
}

describe('single sign-on', () => {
  let w: Wiki, p: Awaited<ReturnType<typeof provider>>, id: string;
  const setup = async (o: object = {}, only = false) => { const r = await w.owner.put('/admin/sso', { only, list: [{ id, name: 'Corp', kind: 'oidc', issuer: p.base, clientId: 'wiki', clientSecret: 'shh', join: true, domains: [], trustEmail: false, ...o }] }); assert.equal(r.status, 200, JSON.stringify(r.data)); id = (await w.owner.get('/admin')).data.sso[0].id; };
  /** Goes through the whole thing like a browser would. */
  const go = async (cookie = '', change: (back: string) => string = (x) => x, dropMemo = false) => {
    const start = await fetch(`${w.base}/api/sso/${id}`, { redirect: 'manual', headers: { cookie } });
    const memo = start.headers.getSetCookie().find((c) => c.startsWith('wk_sso='))!.split(';')[0]!;
    const back = change(p.approve(start.headers.get('location')!));
    const end = await fetch(back, { redirect: 'manual', headers: { cookie: [cookie, dropMemo ? '' : memo].filter(Boolean).join('; ') } });
    const set = end.headers.getSetCookie();
    const session = set.find((c) => c.startsWith('wikeep=') && !c.startsWith('wikeep=;'))?.split(';')[0];
    return { who: session ? w.as({ cookie: session }) : null, said: decodeURIComponent(/wk_say=([^;]*)/.exec(set.join('\n'))?.[1] ?? ''), to: end.headers.get('location') };
  };
  before(async () => { w = await wiki(); p = await provider(); await setup(); });
  after(async () => { p.server.close(); await w.stop(); });

  it('lets a new person in, and knows them the next time', async () => {
    const a = await go();
    const me = (await a.who!.get('/me')).data.user;
    assert.deepEqual([me.name, me.email, me.role, me.hasPassword], ['Sam Corp', 'sam@corp.example', 'member', false]);
    p.next.claims = { email: 'renamed@corp.example' };
    assert.equal((await (await go()).who!.get('/me')).data.user.id, me.id, 'known by their account, not their email');
    p.next.claims = {};
    assert.equal((await w.nobody.post('/login', { email: 'sam@corp.example', password: 'none' })).status, 401, 'no password means no password');
    assert.ok(!JSON.stringify((await w.owner.get('/admin')).data).includes('shh'), 'secrets never come back');
  });
  it('refuses every kind of forged identity', async () => {
    const refused = async (what: string, claims: object = {}, o: object = {}) => { p.next.claims = { sub: 'evil', email: 'evil@corp.example', ...claims }; Object.assign(p.next, o); const r = await go(); Object.assign(p.next, { claims: {}, key: 'good', alg: 'RS256' }); assert.equal(r.who, null, what); };
    await refused('signed by someone else', {}, { key: 'other' });
    await refused('not signed', {}, { alg: 'none' });
    await refused('meant for another app', { aud: 'other' });
    await refused('from another provider', { iss: 'https://evil.example' });
    await refused('expired', { exp: 1000 });
    await refused('from another sign-in', { nonce: 'other' });
    assert.equal((await go('', (b) => b.replace(/state=[^&]*/, 'state=wrong'))).who, null, 'wrong state');
    assert.equal((await go('', (b) => b, true)).who, null, 'started in another browser');
  });
  it('does not hand over an account to someone with an unproven email', async () => {
    p.next.claims = { sub: 'thief', email: 'olga@example.com', email_verified: false };
    const r = await go();
    assert.equal(r.who, null);
    assert.match(r.said, /Sign in with your password, then connect Corp/);
    // The real owner can connect it from inside, and only then does it work.
    assert.equal((await go(w.owner.cookie)).to, '/settings');
    assert.equal((await (await go()).who!.get('/me')).data.user.email, 'olga@example.com');
    p.next.claims = {};
  });
  it('follows the rules for who may join', async () => {
    p.next.claims = { sub: 'n1', email: 'new@elsewhere.example' };
    await setup({ domains: ['corp.example'] });
    assert.equal((await go()).who, null);
    p.next.claims = { sub: 'n2', email: 'fake@corp.example', email_verified: false };
    assert.equal((await go()).who, null, 'an unproven address on the list is not enough');
    await setup({ join: false });
    p.next.claims = { sub: 'n3', email: 'new@corp.example' };
    assert.match((await go()).said, /Ask for an invite/);
    p.next.claims = {};
  });
  it('can be made the only way in, without locking out the owner', async () => {
    await w.invite('Pat Password');
    await setup({}, true);
    assert.equal((await w.nobody.post('/login', { email: 'pat@example.com', password: w.password })).status, 403);
    assert.equal((await w.nobody.post('/login', { email: 'olga@example.com', password: w.password })).status, 200);
    const admin = await w.owner.get('/me');
    assert.equal(admin.status, 200);
    await setup({}, false);
  });
});

describe('company directory', () => {
  let w: Wiki, server: any, url: string;
  const seen: string[] = [];
  before(async () => {
    w = await wiki();
    server = ldap.createServer();
    const people: Record<string, { password: string; mail: string; cn: string }> = { 'uid=lee,ou=people,dc=corp': { password: 'lees password', mail: 'lee@corp.example', cn: 'Lee Directory' } };
    server.bind('cn=reader,dc=corp', (req: any, res: any, next: any) => (req.credentials === 'reader' ? (res.end(), next()) : next(new ldap.InvalidCredentialsError())));
    server.bind('ou=people,dc=corp', (req: any, res: any, next: any) => { const p = people[req.dn.toString().replace(/, /g, ',')]; if (!req.credentials || p?.password === req.credentials) { res.end(); return next(); } return next(new ldap.InvalidCredentialsError()); });
    server.search('dc=corp', (req: any, res: any, next: any) => {
      seen.push(req.filter.toString());
      for (const [dn, p] of Object.entries(people)) { const o = { dn, attributes: { uid: dn.slice(4).split(',')[0], mail: p.mail, cn: p.cn } }; if (req.filter.matches(o.attributes)) res.send(o); }
      res.end();
      return next();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `ldap://127.0.0.1:${server.port}`;
    assert.equal((await w.owner.put('/admin/directory', { on: true, url, bindDn: 'cn=reader,dc=corp', bindPassword: 'reader', base: 'dc=corp', join: true })).status, 200);
  });
  after(async () => { await new Promise<void>((r) => server.close(() => r())); await w.stop(); });

  it('signs people in with their work name and password', async () => {
    const lee = await w.session('/login', { email: 'lee', password: 'lees password' });
    assert.equal((await lee.get('/me')).data.user.name, 'Lee Directory');
    await w.session('/login', { email: 'lee@corp.example', password: 'lees password' });
    assert.equal((await w.session('/login', { email: 'olga@example.com', password: w.password })).cookie.length > 20, true, 'local accounts still work');
  });
  it('refuses wrong and empty passwords, and names that try to be clever', async () => {
    for (const [email, password] of [['lee', 'wrong'], ['lee', ''], ['*', 'lees password'], ['lee)(uid=*', 'lees password'], ['nobody', 'x']]) assert.equal((await w.nobody.post('/login', { email, password })).status, 401, email);
    assert.ok(seen.every((f) => !/\(uid=\*\)/.test(f)), 'special letters are escaped');
  });
  it('asks them for a second step too when everyone needs one, because a directory only checks a password', async () => {
    const step = () => Math.floor(Date.now() / 30_000);
    const mine = (await w.owner.post('/me/two-step/start')).data.key;
    await w.owner.post('/me/two-step', { key: mine, code: totpCode(mine, step()), password: w.password });
    await w.owner.put('/admin/rules', { twoStep: true });
    const lee = await w.session('/login', { email: 'lee', password: 'lees password' });
    assert.equal((await lee.get('/home')).status, 403);
    assert.deepEqual([(await lee.get('/me')).data.mustTwoStep, (await lee.get('/me')).data.user.byPassword], [true, true]);
    const { key } = (await lee.post('/me/two-step/start')).data;
    assert.equal((await lee.post('/me/two-step', { key, code: totpCode(key, step()) })).status, 200, 'there is no password here that could be asked for');
    assert.equal((await lee.get('/home')).status, 200);
    assert.deepEqual((await w.nobody.post('/login', { email: 'lee', password: 'lees password' })).data, { needCode: true });
    await lee.del('/me/two-step', {});
    await w.owner.put('/admin/rules', { twoStep: false });
    await w.owner.del('/me/two-step', { password: w.password });
  });
  it('says so when the directory is down', async () => {
    await w.owner.put('/admin/directory', { on: true, url: 'ldap://127.0.0.1:1', base: 'dc=corp', join: true });
    assert.equal((await w.nobody.post('/login', { email: 'lee', password: 'lees password' })).status, 502);
    await w.session('/login', { email: 'olga@example.com', password: w.password });
  });
});

describe('two-step sign-in', () => {
  let w: Wiki;
  before(async () => { w = await wiki(); });
  after(() => w.stop());
  it('needs a code, takes each code once, and has a way back in', async () => {
    assert.equal(totpCode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', Math.floor(1234567890 / 30)), '005924', 'matches the published example');
    const m = await w.invite('Tia Twostep');
    const { key } = (await m.post('/me/two-step/start')).data;
    const step = Math.floor(Date.now() / 30_000);
    assert.equal((await m.post('/me/two-step', { key, code: '000000', password: w.password })).status, 400);
    assert.equal((await m.post('/me/two-step', { key, code: totpCode(key, step), password: 'wrong' })).status, 403);
    const { codes } = (await m.post('/me/two-step', { key, code: totpCode(key, step), password: w.password })).data;
    const login = (code?: string) => w.nobody.post('/login', { email: 'tia@example.com', password: w.password, code });
    assert.deepEqual((await login()).data, { needCode: true });
    assert.equal((await login(totpCode(key, step))).status, 401, 'the code used to set it up cannot be used again');
    assert.equal((await login(totpCode(key, step + 1))).status, 200);
    assert.equal((await login(totpCode(key, step + 1))).status, 401);
    assert.equal((await login(codes[0])).status, 200);
    assert.equal((await login(codes[0])).status, 401);
    assert.equal((await w.nobody.post('/login', { email: 'tia@example.com', password: 'wrong wrong', code: codes[1] })).status, 401);
    await m.del('/me/two-step', { password: w.password });
    assert.equal((await login()).data.ok, true);
  });
});

describe('email', () => {
  let w: Wiki, server: SMTPServer;
  const got: { to: string; text: string }[] = [];
  before(async () => {
    w = await wiki();
    server = new SMTPServer({ authOptional: true, disabledCommands: ['STARTTLS'], onAuth: (a, _s, cb) => cb(a.password === 'mailpass' ? null : new Error('no'), { user: 'x' }), onData: (stream, session, cb) => { let t = ''; stream.on('data', (d) => { t += d; }); stream.on('end', () => { got.push({ to: (session.envelope.rcptTo[0] as any).address, text: t.replace(/=\r\n/g, '').replace(/=3D/g, '=') }); cb(); }); } });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    await w.owner.put('/admin/base', { base: 'https://wiki.example' });
    assert.equal((await w.owner.put('/admin/mail', { host: '127.0.0.1', port: (server.server.address() as any).port, user: 'u', password: 'mailpass', from: 'wiki@example.com' })).status, 200);
  });
  after(async () => { await new Promise<void>((r) => server.close(() => r())); await w.stop(); });

  it('sends invites, and a test to whoever asks', async () => {
    assert.equal((await w.owner.put('/admin/mailtest', {})).status, 200);
    assert.equal((await w.owner.post('/invites', { role: 'member', email: 'new@example.com' })).status, 200);
    assert.equal(got.at(-1)!.to, 'new@example.com');
    const token = /https:\/\/wiki\.example\/join\/([\w-]+)/.exec(got.at(-1)!.text)![1];
    assert.equal((await w.nobody.get(`/invite/${token}`)).status, 200);
  });
  it('resets a password once, and never says who has an account', async () => {
    const m = await w.invite('Fay Forgot');
    const n = got.length;
    const a = await w.nobody.raw('/api/forgot', { method: 'POST', body: JSON.stringify({ email: 'fay@example.com' }), headers: { 'content-type': 'application/json', 'x-forwarded-host': 'evil.example' } });
    assert.deepEqual([a.status, await a.json()], [200, (await w.nobody.post('/forgot', { email: 'ghost@example.com' })).data]);
    await until(() => got.length > n, 'reset email');
    const token = /https:\/\/wiki\.example\/reset\/([\w-]+)/.exec(got.at(-1)!.text)![1];
    assert.equal((await w.nobody.post(`/reset/${token}`, { password: 'a brand new password' })).status, 200);
    assert.equal((await w.nobody.post(`/reset/${token}`, { password: 'a brand new password' })).status, 404);
    assert.equal((await m.get('/home')).status, 401, 'signed out everywhere');
    await w.session('/login', { email: 'fay@example.com', password: 'a brand new password' });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(got.length, n + 1, 'nothing was sent to the address without an account');
  });
  it('moves an account to another address once that address has answered', async () => {
    const ida = await w.invite('Ida Move');
    const guest = await w.invite('Gus', 'guest');
    const n = got.length;
    assert.equal((await ida.post('/me/email', { email: 'ida@new.example', password: 'not my password' })).status, 403);
    assert.equal((await ida.post('/me/email', { email: 'OLGA@example.com', password: w.password })).status, 409);
    assert.deepEqual(await guest.post('/me/email', { email: 'olga@example.com', password: w.password }), { status: 200, data: { moved: false } }, 'a guest does not learn who is here');
    assert.equal((await w.owner.patch(`/people/${await w.id(ida)}`, { email: 'mine@evil.example' })).status, 400, 'nobody else can point it somewhere');
    assert.equal(got.length, n);
    assert.deepEqual((await ida.post('/me/email', { email: 'ida@new.example', password: w.password })).data, { moved: false });
    assert.equal(got.at(-1)!.to, 'ida@new.example');
    const token = /https:\/\/wiki\.example\/address\/([\w-]+)/.exec(got.at(-1)!.text)![1];
    assert.equal((await w.nobody.post(`/reset/${token}`, { password: 'a brand new password' })).status, 404, 'whoever gets that email cannot set a password with it');
    await w.session('/login', { email: 'ida@example.com', password: w.password });
    // A link for a new password is not good for this either, and stops working once the address changes.
    await w.nobody.post('/forgot', { email: 'ida@example.com' });
    await until(() => got.at(-1)!.to === 'ida@example.com', 'reset email');
    const reset = /https:\/\/wiki\.example\/reset\/([\w-]+)/.exec(got.at(-1)!.text)![1];
    assert.equal((await w.nobody.post(`/address/${reset}`)).status, 404);
    await ida.post('/me/email', { email: 'ida@new.example', password: w.password });
    const again = /https:\/\/wiki\.example\/address\/([\w-]+)/.exec(got.at(-1)!.text)![1];
    assert.equal((await w.nobody.post(`/address/${token}`)).status, 404, 'only the newest link works');
    assert.deepEqual(await w.nobody.post(`/address/${again}`), { status: 200, data: { email: 'ida@new.example' } });
    assert.equal((await w.nobody.post(`/address/${again}`)).status, 404);
    assert.equal((await w.nobody.post(`/reset/${reset}`, { password: 'a brand new password' })).status, 404);
    await until(() => got.at(-1)!.to === 'ida@example.com' && /ida@new\.example/.test(got.at(-1)!.text), 'a word to the old address');
    await w.session('/login', { email: 'ida@new.example', password: w.password });
    assert.equal((await w.nobody.post('/login', { email: 'ida@example.com', password: w.password })).status, 401);
  });
  it('emails notices people have not seen, all in one, and never leaks a lost page', async () => {
    const m = await w.invite('Nia Notice');
    const space = (await w.owner.post('/spaces', { name: 'Hidden', private: true })).data.id;
    await w.owner.put(`/spaces/${space}/members/${await w.id(m)}`, { role: 'view' });
    const secret = await w.page(w.owner, { space, title: 'Layoffs' });
    const open = await w.page(w.owner, { title: 'Picnic' });
    await m.put(`/pages/${open}/follow`, { on: true });
    for (const p of [secret, open]) await w.owner.post(`/pages/${p}/comments`, { body: 'Hi @Nia Notice' });
    await w.owner.put(`/pages/${open}/body`, { body: 'more' });
    await w.owner.put(`/spaces/${space}/members/${await w.id(m)}`, { role: null });
    const n = got.length;
    const people = new People(w.db);
    await mailNotices(w.db, w.app.pages, people, new Mail(w.db), 'https://wiki.example', -1);
    await mailNotices(w.db, w.app.pages, people, new Mail(w.db), 'https://wiki.example', -1);
    const mine = got.slice(n).filter((g) => g.to === 'nia@example.com');
    assert.equal(mine.length, 1);
    assert.match(mine[0]!.text, /mentioned you on[\s\S]*Picnic[\s\S]*|Picnic/);
    assert.ok(!mine[0]!.text.includes('Layoffs'));
  });
  it('emails why a suggestion was declined, but not in the subject', async () => {
    const m = await w.invite('Ivo Idea');
    const page = await w.page(w.owner, { title: 'Parking', body: 'Level 1' });
    const id = (await m.post(`/pages/${page}/suggest`, { body: 'Level 2' })).data.id;
    await w.owner.post(`/suggestions/${id}/decline`, { reason: 'Level 2 is closed' });
    const n = got.length;
    await mailNotices(w.db, w.app.pages, new People(w.db), new Mail(w.db), 'https://wiki.example', -1);
    const [mine] = got.slice(n).filter((g) => g.to === 'ivo@example.com');
    assert.match(mine!.text, /declined your suggestion for[\s\S]*Parking[\s\S]*Level 2 is closed/);
    assert.ok(!/^Subject:.*closed/im.test(mine!.text));
  });
});

describe('emails with notices that could not be sent', () => {
  const MINUTE = 60_000;
  let w: Wiki, server: SMTPServer, port: number, people: People, mail: Mail, calls = 0, now = 0;
  let how: 'works' | 'down' | 'refuses Ana' | 'reads it and refuses Ana' | 'takes it and hangs up' = 'works';
  let got: { to: string; text: string }[] = [];
  const member: Record<string, Awaited<ReturnType<Wiki['invite']>>> = {};
  before(async () => {
    w = await wiki();
    server = new SMTPServer({
      authOptional: true, disabledCommands: ['STARTTLS'],
      onConnect: (_s, cb) => { calls++; cb(how === 'down' ? Object.assign(new Error('Not now'), { responseCode: 421 }) : null); },
      onRcptTo: (a, _s, cb) => cb(how === 'refuses Ana' && a.address === 'ana@example.com' ? new Error('Nobody here') : null),
      onData: (stream, session, cb) => {
        let text = ''; stream.on('data', (d) => { text += d; });
        stream.on('end', () => {
          if (how === 'reads it and refuses Ana' && (session.envelope.rcptTo[0] as any).address === 'ana@example.com') return cb(Object.assign(new Error('Too busy'), { responseCode: 451 }));
          got.push({ to: (session.envelope.rcptTo[0] as any).address, text: text.replace(/=\r\n/g, '') });
          if (how === 'takes it and hangs up') for (const c of (server as any).connections) c._socket.destroy(); else cb();
        });
      },
    });
    server.on('error', () => {});
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.server.address() as any).port;
    people = new People(w.db);
    member.ana = await w.invite('Ana');
    member.ben = await w.invite('Ben');
  });
  after(async () => { await new Promise<void>((r) => server.close(() => r())); await w.stop(); });
  beforeEach(async () => {
    for (const m of Object.values(member)) await m.post('/notices/read');
    w.db.setSetting('mail', JSON.stringify({ host: '127.0.0.1', port, secure: false, user: '', password: '', from: 'wiki@example.com' }));
    mail = new Mail(w.db); how = 'works'; got = []; calls = 0; now = Date.now();
  });
  /** What the wiki does every 20 seconds, this many minutes from the start. */
  const round = (minute: number) => mailNotices(w.db, w.app.pages, people, mail, 'https://wiki.example', -MINUTE, now + minute * MINUTE);
  const mention = async (who: string, title: string, o: object = {}) => { const p = await w.page(w.owner, { title, ...o }); await w.owner.post(`/pages/${p}/comments`, { body: `Hi @${who}` }); return p; };
  const sent = () => got.map((g) => g.to.split('@')[0]);

  it('are sent once the server is back, and only once', async () => {
    await mention('Ana', 'Picnic');
    how = 'down';
    await round(0);
    assert.deepEqual([sent(), mail.trouble !== ''], [[], true]);
    how = 'works';
    await round(0.5);
    assert.deepEqual([sent(), calls], [[], 1], 'not before a minute has passed');
    await round(1);
    assert.deepEqual([sent(), mail.trouble, mail.late.size], [['ana'], '', 0]);
    assert.match(got[0]!.text, /mentioned you on[\s\S]*Picnic/);
    for (const minute of [2, 10, 1000]) await round(minute);
    assert.deepEqual(sent(), ['ana']);
  });
  it('are sent when nothing listens at first', async () => {
    await mention('Ana', 'Nobody home');
    const settings = w.db.setting('mail')!;
    const closed = createServer(); await listen(closed);
    const free = (closed.address() as any).port; await new Promise((r) => closed.close(r));
    w.db.setSetting('mail', settings.replace(`:${port}`, `:${free}`));
    await round(0);
    assert.match(mail.trouble, /ECONNREFUSED/);
    w.db.setSetting('mail', settings);
    await round(1);
    assert.deepEqual(sent(), ['ana']);
  });
  it('do not repeat what an earlier email said', async () => {
    await mention('Ana', 'First');
    await round(0);
    await mention('Ana', 'Second');
    how = 'down';
    await round(1);
    how = 'works';
    await round(2);
    assert.equal(got.length, 2);
    assert.match(got[1]!.text, /Second/);
    assert.doesNotMatch(got[1]!.text, /First/);
  });
  it('leave out what was read or taken away in the meantime', async () => {
    const space = (await w.owner.post('/spaces', { name: 'Hidden', private: true })).data.id;
    await w.owner.put(`/spaces/${space}/members/${await w.id(member.ana!)}`, { role: 'view' });
    await mention('Ana', 'Layoffs', { space });
    await mention('Ana', 'Lunch');
    await mention('Ben', 'Lunch');
    how = 'down';
    await round(0); await round(0.3);
    await w.owner.put(`/spaces/${space}/members/${await w.id(member.ana!)}`, { role: null });
    await member.ben!.post('/notices/read');
    how = 'works';
    await round(5);
    assert.deepEqual(sent(), ['ana']);
    assert.match(got[0]!.text, /Lunch/);
    assert.doesNotMatch(got[0]!.text, /Layoffs/);
  });
  it('are given up after six times, each later than the one before', async () => {
    await mention('Ana', 'Old news');
    how = 'down';
    const at: number[] = [];
    for (let minute = 0; minute < 600; minute++) {
      const before = calls;
      if (minute === 300) await mention('Ana', 'Fresh news');
      await round(minute);
      if (calls > before) at.push(minute);
    }
    assert.deepEqual(at.slice(0, 6), [0, 1, 5, 21, 85, 341]);
    assert.notEqual(mail.trouble, '', 'Settings, Health shows it');
    how = 'works';
    await round(2000);
    assert.deepEqual(sent(), ['ana']);
    assert.match(got[0]!.text, /Fresh news/, 'what came later gets its own six times');
    assert.doesNotMatch(got[0]!.text, /Old news/);
  });
  it('wait for one sign that the server works, not longer', async () => {
    await mention('Ana', 'Long night');
    how = 'down';
    for (const minute of [0, 1, 5, 21, 85]) await round(minute);
    how = 'works';
    await round(90);
    assert.deepEqual(sent(), []);
    await mail.send('olga@example.com', 'A test', ['Hello']);
    await round(90);
    assert.deepEqual(sent(), ['olga', 'ana']);
  });
  it('ask a server that is down once per round, not once per person', async () => {
    await mention('Ana', 'Both'); await mention('Ben', 'Both');
    how = 'down';
    await round(0);
    assert.equal(calls, 1);
    how = 'works';
    await round(1);
    assert.deepEqual(sent().sort(), ['ana', 'ben']);
  });
  for (const way of ['refuses Ana', 'reads it and refuses Ana'] as const) it(`do not hold up anyone else when the server ${way}`, async () => {
    await mention('Ana', 'Both'); await mention('Ben', 'Both');
    how = way;
    await round(0);
    assert.deepEqual(sent(), ['ben']);
    await round(0.3);
    assert.equal(calls, 2, 'an email that got through does not bring the refused one forward');
    how = 'works';
    await round(1);
    assert.deepEqual(sent(), ['ben', 'ana']);
  });
  it('are not sent again when the server took the email and never answered', async () => {
    await mention('Ana', 'Maybe');
    how = 'takes it and hangs up';
    await round(0);
    assert.deepEqual([sent(), mail.trouble !== ''], [['ana'], true]);
    how = 'works';
    for (const minute of [1, 5, 1000]) await round(minute);
    assert.deepEqual(sent(), ['ana']);
  });
});

describe('chat apps, webhooks and Ask', () => {
  let w: Wiki, server: Server, base: string, status = 200;
  const got: { path: string; headers: any; body: any }[] = [];
  before(async () => {
    w = await wiki();
    server = createServer(async (req, res) => {
      const t = await body(req);
      got.push({ path: req.url!, headers: req.headers, body: JSON.parse(t) });
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const piece of ['Twenty ', 'days [1].']) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(status).end();
    });
    base = await listen(server);
  });
  after(async () => { server.close(); await w.stop(); });
  const flush = async () => { w.db.run('UPDATE outbox SET due_at = 0'); await (w.app as any).hooks.flush(); };

  it('tells chat apps about changes, once per burst, and keeps private spaces private', async () => {
    const secretSpace = (await w.owner.post('/spaces', { name: 'Hidden', private: true })).data.id;
    for (const kind of ['slack', 'discord', 'teams']) assert.equal((await w.owner.post('/hooks', { kind, name: kind, url: `${base}/${kind}`, events: ['created', 'changed', 'comment'] })).status, 200);
    const hook = (await w.owner.post('/hooks', { kind: 'webhook', name: 'script', url: `${base}/script`, space: secretSpace, events: ['changed'] })).data;
    const p = await w.page(w.owner, { title: 'Plan <!channel> @everyone' });
    for (let i = 0; i < 5; i++) await w.owner.put(`/pages/${p}/body`, { body: `v${i}` });
    const s = await w.page(w.owner, { space: secretSpace, title: 'Secret plan' });
    await w.owner.put(`/pages/${s}/body`, { body: 'x' });
    got.length = 0;
    await flush();
    const to = (path: string) => got.filter((g) => g.path === path);
    assert.equal(to('/slack').length, 1, 'one message for the page and all its edits');
    assert.ok(!/<!channel>/.test(to('/slack')[0]!.body.text), 'a title cannot ping a channel');
    assert.deepEqual(to('/discord')[0]!.body.allowed_mentions, { parse: [] });
    assert.ok(!JSON.stringify([to('/slack'), to('/discord'), to('/teams')]).includes('Secret plan'));
    const mine = to('/script')[0]!;
    assert.equal(mine.body.page.title, 'Secret plan');
    assert.equal(mine.headers['x-wikeep-signature'], `sha256=${createHmac('sha256', hook.secret).update(`${mine.headers['x-wikeep-time']}.${JSON.stringify(mine.body)}`).digest('hex')}`);
  });
  it('changes a chat app or webhook without making it again', async () => {
    const made = (await w.owner.post('/hooks', { kind: 'webhook', name: 'builds', url: `${base}/first`, events: ['created'] })).data;
    const mine = async (who = w.owner) => (await who.get('/hooks')).data.find((h: any) => h.id === made.id);
    const change = (body: object, who = w.owner) => who.patch(`/hooks/${made.id}`, body);
    assert.equal((await change({ name: 'Builds', events: ['comment', 'created'] })).status, 200);
    assert.deepEqual([(await mine()).name, (await mine()).events], ['Builds', ['created', 'comment']]);
    const p = await w.page(w.owner, { title: 'News' });
    await w.owner.post(`/pages/${p}/comments`, { body: 'hello' });
    got.length = 0;
    await flush();
    assert.deepEqual(got.filter((g) => g.path === '/first').map((g) => g.body.event).sort(), ['page.comment', 'page.created']);
    assert.equal((await mine()).result, 'ok');

    assert.equal((await change({ url: `${base}/second` })).status, 200);
    assert.deepEqual([(await mine()).at, (await mine()).result], [null, ''], 'the new address has not answered yet');
    assert.equal((await w.owner.post(`/hooks/${made.id}/test`)).status, 200);
    const last = got.at(-1)!;
    assert.equal(last.path, '/second');
    assert.equal(last.headers['x-wikeep-signature'], `sha256=${createHmac('sha256', made.secret).update(`${last.headers['x-wikeep-time']}.${JSON.stringify(last.body)}`).digest('hex')}`, 'the secret stays the same');
    for (const answer of [await w.owner.get('/hooks'), await change({ url: '' })]) assert.ok(!/first|second|whsec_/.test(JSON.stringify(answer.data)), 'no address and no secret is shown');

    for (const bad of [{ url: 'ftp://example.com' }, { url: 'nonsense' }, { events: [] }, { events: ['other'] }, { name: ' ' }]) assert.equal((await change(bad)).status, 400, JSON.stringify(bad));
    assert.equal((await w.owner.patch('/hooks/nothing', { name: 'x' })).status, 404);

    const hidden = (await w.owner.post('/spaces', { name: 'Board', private: true })).data.id;
    const member = await w.invite('Moe Member');
    const admin = await w.invite('Ada Admin', 'admin');
    assert.equal((await change({ name: 'x' }, member)).status, 403);
    assert.equal((await change({ space: hidden }, admin)).status, 404, 'a private space that the admin cannot open');
    assert.equal((await change({ space: hidden })).status, 200);
    for (const body of [{ url: `${base}/stolen` }, { space: null }, { name: 'x' }]) assert.equal((await change(body, admin)).status, 403, 'news of a space the admin does not manage');
    const secret = await w.page(w.owner, { space: hidden, title: 'Board plan' });
    await flush();
    assert.ok(got.some((g) => g.path === '/second' && g.body.page.id === secret) && !got.some((g) => g.path === '/stolen'));
    const written = (await w.owner.get('/activity')).data.filter((a: any) => a.action === 'hook.changed').map((a: any) => a.detail);
    assert.deepEqual(written, ['Builds (webhook): space', 'Builds (webhook): address', 'Builds (webhook): name, events']);
    await w.owner.del(`/hooks/${made.id}`);
  });
  it('tries again later when the other side is down', async () => {
    status = 500;
    await w.owner.post(`/pages/${await w.page(w.owner)}/comments`, { body: 'hello' });
    got.length = 0;
    await flush();
    assert.ok(w.db.get<any>('SELECT count(*) c FROM outbox WHERE tries = 1').c > 0);
    status = 200;
    await flush();
    assert.equal(w.db.get<any>('SELECT count(*) c FROM outbox').c, 0);
  });
  it('answers /wiki in Slack only when Slack signed it', async () => {
    await w.owner.put('/admin/slack', { secret: 'slacksecret' });
    await w.page(w.owner, { title: 'Holiday policy', body: 'Twenty days.' });
    const send = (secret: string, time = Math.floor(Date.now() / 1000)) => { const raw = 'command=%2Fwiki&text=holiday'; return fetch(`${w.base}/api/slack/command`, { method: 'POST', body: raw, headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': String(time), 'x-slack-signature': `v0=${createHmac('sha256', secret).update(`v0:${time}:${raw}`).digest('hex')}` } }); };
    assert.match((await (await send('slacksecret')).json()).text, /Holiday policy/);
    assert.equal((await send('wrong')).status, 401);
    assert.equal((await send('slacksecret', 1000)).status, 401, 'an old request cannot be sent again');
  });
  it('finds short wiki terms but ignores common words', async () => {
    await w.page(w.owner, { title: 'Remote access', body: 'VPN client' });
    await w.page(w.owner, { title: 'Benefits', body: 'Ask HR about coverage.' });
    await w.page(w.owner, { title: 'How you use the app' });
    await w.owner.put('/admin/ask', { url: `${base}/v1`, model: 'm', key: 'aikey' });
    await w.page(w.owner, { title: 'Company handbook', body: 'Read it here.' });
    await w.page(w.owner, { title: 'Support', body: 'Contact IT.' });
    const titles = async (question: string) => {
      const r = await w.owner.raw('/api/ask', { method: 'POST', body: JSON.stringify({ question }), headers: { 'content-type': 'application/json' } });
      return JSON.parse((await r.text()).split('\n')[0]!.slice(6)).pages.map((p: { title: string }) => p.title);
    };
    assert.deepEqual(await titles('How do I use the VPN?'), ['Remote access']);
    assert.deepEqual(await titles('What does IT do?'), ['Support']);
    assert.deepEqual(await titles('Are there any holidays?'), ['Holiday policy']);
    assert.deepEqual(await titles('HR'), ['Benefits']);
    assert.deepEqual(await titles('the how you'), []);
  });

  it('answers questions from pages the asker can open, and no others', async () => {
    const hidden = (await w.owner.post('/spaces', { name: 'HR', private: true })).data.id;
    await w.page(w.owner, { space: hidden, title: 'Holiday secrets', body: 'Managers get forty days of holiday.' });
    assert.equal((await w.owner.put('/admin/ask', { url: `${base}/v1`, model: 'm', key: 'aikey' })).status, 200);
    const m = await w.invite('Ann Asker');
    got.length = 0;
    const r = await m.raw('/api/ask', { method: 'POST', body: JSON.stringify({ question: 'How many days of holiday do we get?' }), headers: { 'content-type': 'application/json' } });
    const events = (await r.text()).split('\n\n').filter(Boolean).map((l) => JSON.parse(l.slice(6)));
    assert.equal(events[0].pages[0].title, 'Holiday policy');
    assert.equal(events.filter((e) => e.text).map((e) => e.text).join(''), 'Twenty days [1].');
    const sent = JSON.stringify(got[0]!.body);
    assert.ok(sent.includes('Twenty days.') && !sent.includes('forty'));
    assert.equal(got[0]!.headers.authorization, 'Bearer aikey');
    assert.ok(!JSON.stringify((await w.owner.get('/admin')).data).includes('aikey'));
  });
  it('ends the request to the AI service when someone stops the answer or leaves', async () => {
    let asked = 0, hold = true, ended!: () => void;
    const end = new Promise<void>((r) => { ended = r; });
    const slow = createServer((_req, res) => {
      asked++;
      res.writeHead(200, { 'content-type': 'text/event-stream' }).write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Twenty ' } }] })}\n\n`);
      if (hold) res.on('close', ended); else res.end('data: [DONE]\n\n');
    });
    await w.owner.put('/admin/ask', { url: `${await listen(slow)}/v1`, model: 'm' });
    const ask = (signal?: AbortSignal) => w.owner.raw('/api/ask', { method: 'POST', body: JSON.stringify({ question: 'holiday' }), headers: { 'content-type': 'application/json' }, signal });
    try {
      const writing = new AbortController();
      const reader = (await ask(writing.signal)).body!.pipeThrough(new TextDecoderStream()).getReader();
      for (let text = ''; !text.includes('Twenty'); ) text += (await reader.read()).value;
      writing.abort();
      await end;
      assert.equal(asked, 1);

      // In a large wiki, finding the pages takes a while. Whoever leaves before that is done costs nothing at all.
      hold = false;
      const pages = w.app.pages as any, related = pages.related, looking = new AbortController();
      let found!: () => void;
      const gone = new Promise<void>((r) => w.app.server.once('request', (_req, res) => res.once('close', r)));
      const started = new Promise<void>((r) => { pages.related = async (...a: unknown[]) => { r(); await new Promise<void>((f) => { found = f; }); return related.apply(pages, a); }; });
      const left = assert.rejects(ask(looking.signal));
      await started;
      pages.related = related;
      looking.abort();
      await Promise.all([left, gone]);
      found();
      assert.match(await (await ask()).text(), /"done":true/, 'the next question works');
      assert.equal(asked, 2);
    } finally { slow.closeAllConnections(); slow.close(); }
  });
});

describe('groups, reactions and settings', () => {
  let w: Wiki;
  before(async () => { w = await wiki(); });
  after(() => w.stop());
  it('opens a space to a group, and closes it when someone leaves the group', async () => {
    const m = await w.invite('Gia Group');
    const admin = await w.invite('Abe Admin', 'admin');
    const space = (await w.owner.post('/spaces', { name: 'Finance', private: true })).data.id;
    const g = (await w.owner.post('/groups', { name: 'Finance team' })).data.id;
    const page = await w.page(w.owner, { space });
    await w.owner.put(`/spaces/${space}/groups/${g}`, { role: 'edit' });
    assert.equal((await m.get(`/pages/${page}`)).status, 404);
    assert.equal((await admin.put(`/groups/${g}/people/${await w.id(admin)}`, { on: true })).status, 403, 'an admin cannot let themselves into a private space');
    await w.owner.put(`/groups/${g}/people/${await w.id(m)}`, { on: true });
    assert.equal((await m.get(`/pages/${page}`)).data.canEdit, true);
    await w.owner.put(`/groups/${g}/people/${await w.id(m)}`, { on: false });
    assert.equal((await m.get(`/pages/${page}`)).status, 404);
  });
  it('counts reactions once per person', async () => {
    const p = await w.page(w.owner);
    const { id } = (await w.owner.post(`/pages/${p}/comments`, { body: 'x' })).data;
    for (let i = 0; i < 2; i++) assert.equal((await w.owner.put(`/comments/${id}/react`, { emoji: '👍', on: true })).status, 200);
    assert.equal((await w.owner.put(`/comments/${id}/react`, { emoji: '<b>', on: true })).status, 400);
    assert.deepEqual((await w.owner.get(`/pages/${p}/comments`)).data[0].reactions, [{ emoji: '👍', count: 1, mine: true, names: 'Olga Owner' }]);
  });
  it('keeps sign-in, AI and plugin settings to the owner', async () => {
    const admin = await w.invite('Ada Admin', 'admin');
    // Whoever sets the mail server or the address could read the links that open other accounts.
    for (const part of ['sso', 'directory', 'ask', 'css', 'slack', 'mail', 'mailtest', 'base', 'rules', 'scim']) assert.equal((await admin.put(`/admin/${part}`, {})).status, 403, part);
    assert.equal((await admin.put('/admin/copies', { daily: true, keep: 5 })).status, 200);
    assert.equal((await admin.raw('/api/plugins', { method: 'POST', body: 'x' })).status, 403);
    assert.ok(!('sso' in (await admin.get('/admin')).data));
    const member = await w.invite('Moe Member');
    for (const path of ['/admin', '/hooks']) assert.equal((await member.get(path)).status, 403);
  });
  it('makes a copy on demand and keeps only as many as asked', async () => {
    await w.owner.put('/admin/copies', { daily: true, keep: 1 });
    assert.equal((await w.owner.put('/admin/copynow', {})).status, 200);
    assert.equal((await w.owner.get('/admin')).data.copies.have.length, 1);
  });
});
