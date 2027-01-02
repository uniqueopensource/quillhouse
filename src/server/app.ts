import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { pipeline } from 'node:stream';
import { promisify } from 'node:util';
import { brotliCompressSync, constants, gzip, gzipSync } from 'node:zlib';
import { WebSocketServer } from 'ws';
import { GONE, dataAbout, erase, handOver, keepGroups, leftSpaces, readdress } from './accounts.ts';
import { Access, type Actor, Fail, People, type Rules, checkPassword, goodEmail, goodPassword, goodText, hashPassword, log, notFound, secret, sha } from './core.ts';
import { type Db, newId } from './db.ts';
import { join as joinPath } from 'node:path';
import { type AskSettings, NO_ASK, ask } from './ask.ts';
import { type Away, NO_AWAY, awayFromEnv } from './away.ts';
import { Copies } from './copies.ts';
import { Files, byteRange, exportSpace, importZip, store } from './files.ts';
import { Live } from './live.ts';
import { Mcp } from './mcp.ts';
import { Events } from './events.ts';
import { Pages, Ready } from './pages.ts';
import { Readers } from './readers.ts';
import { Scim } from './scim.ts';
import { Network } from './network.ts';
import { Tunnel } from './tunnel.ts';
import { Work, knownZone } from './work.ts';
import { Health } from './health.ts';
import { Metrics } from './metrics.ts';
import * as report from './report.ts';
import { HOOK_EVENTS, Hooks, Mail, type MailSettings, NO_MAIL, mailNotices, message, slackCommand } from './outgoing.ts';
import { Plugins } from './plugins.ts';
import { type Directory, NO_DIRECTORY, type Provider, SignOn, askDirectory, checkSecondStep, newRecoveryCodes, newTotpSecret, totpCode, welcome } from './signin.ts';
import { WELCOME } from './welcome.ts';
import { ZipWriter } from './zip.ts';
import { setTask } from '../shared/text.ts';

export interface Options {
  publicDir: string;
  pluginDir?: string;
  version: string;
  /** The address people use, such as https://wiki.example.com. Needed behind a proxy. */
  publicUrl?: string;
  tunnel?: Tunnel;
  /** Finds the addresses of this computer in its network. */
  nearby?: () => string[];
  trustProxy?: boolean;
  maxUploadMb?: number;
  /** The program itself, which makes full copies in a process of its own. */
  program?: string;
  /** The thread that answers heavy questions. */
  reader?: URL;
  /** Whoever knows this may read /metrics. Without it there is nothing there. */
  metricsKey?: string;
  /** Writes a line to the log for every request. */
  logRequests?: boolean;
}
interface Ctx { req: IncomingMessage; res: ServerResponse; url: URL; p: string[]; actor: Actor; ip: string; base: string }
type Handler = (c: Ctx) => unknown | Promise<unknown>;

const DAY = 86_400_000;
const KEY_PACE = 1200;
const MAX_IMPORT = 4 * 1024 * 1024 * 1024;
const COOKIE = 'wikeep';
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' https:; font-src 'self' data:; connect-src 'self'; frame-src https://www.youtube-nocookie.com https://player.vimeo.com https://www.loom.com https://www.figma.com https://docs.google.com https://miro.com https://codepen.io; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export function createApp(db: Db, opts: Options) {
  const access = new Access(db);
  const people = new People(db);
  const live = new Live(db, access);
  const pages = new Pages(db, access, live);
  const work = new Work(db, access, pages, people);
  const files = new Files(db, access);
  const readers = new Readers(pages, db, opts.reader);
  const mcp = new Mcp(db, access, pages, live, readers, opts.version);
  const scim = new Scim(db, people, (id) => signOut(id), () => pages.emit({ type: 'spaces' }));
  const signOn = new SignOn(db);
  const mail = new Mail(db);
  const plugins = new Plugins(db, opts.pluginDir ?? joinPath(opts.publicDir, '..', 'plugins'));
  /** The address used in emails and chat messages. Only the owner can set it, because links for a new password start with it.
   *  The address in the owner's own browser is a good first guess. They can change it in Settings. */
  const noteAddress = (c: Ctx) => { if (c.req.headers.origin && !opts.publicUrl && !db.setting('base') && (!c.actor || c.actor.user.role === 'owner')) db.setSetting('base', new URL(c.base).origin); };
  const tunnel = opts.tunnel ?? new Tunnel();
  const HERE = /^http:\/\/(localhost|127\.|\[::1\])/;
  const home = () => { const set = opts.publicUrl ?? db.setting('base') ?? 'http://localhost:4600'; return (tunnel.address || (HERE.test(set) && network.address) || set).replace(/\/+$/, ''); };
  const hooks = new Hooks(db, home);
  pages.happened = (...a) => hooks.happened(...a);
  const maxUpload = (opts.maxUploadMb ?? 50) * 1024 * 1024;
  const copies = new Copies(db, opts.program);
  const metrics = new Metrics();
  const health = new Health({ db, live, copies, mail, metrics, version: opts.version, home, trustProxy: !!opts.trustProxy });
  /** For things that are on their way in. Whatever a crash left there is of no use. */
  const waiting = join(db.dir, 'tmp');
  rmSync(waiting, { recursive: true, force: true });
  mkdirSync(waiting);
  files.remove(pages.dropBatch());
  if (!db.setting('key')) db.setSetting('key', randomBytes(32).toString('hex'));
  const signingKey = db.setting('key')!;

  // ---------- first start ----------
  const empty = () => !db.get('SELECT 1 FROM users LIMIT 1');
  /** Only someone who can see the server's own output can claim a brand-new wiki. */
  const setupCode = secret().slice(0, 12);

  const events = new Events(db, access, people, pages, () => live.recheck((id) => people.byId(id)));
  pages.emit = (e) => events.emit(e);

  // ---------- things that happen by themselves ----------
  /** A job that fails says so in the log and is tried again next time. It never stops the wiki. */
  const every = (ms: number, what: string, run: () => unknown) => {
    let busy = false;
    const t = setInterval(() => {
      if (busy) return;
      busy = true;
      void (async () => run())().catch((e) => report.problem(`${what} did not work this time: ${(e as Error).message}`)).finally(() => { busy = false; });
    }, ms);
    t.unref();
    return t;
  };
  const timers = [
    every(3_600_000, 'Reminding people about checks', () => pages.remind()),
    every(20_000, 'Telling people about tasks', () => work.tell()),
    every(20_000, 'Sending messages', () => Promise.all([hooks.flush(), mailNotices(db, pages, people, mail, home())])),
    every(1_800_000, 'The daily copy', () => copies.daily()),
    every(6 * 3_600_000, 'Tidying up', async () => {
      db.raw.exec('PRAGMA optimize');
      if (people.rules.trashDays) files.remove(pages.emptyTrash(people.rules.trashDays));
      files.remove(files.check().spare);
      await pages.versions.pack();
    }),
    every(DAY, 'Looking for a newer version', () => health.askForUpdate()),
  ];
  const firstReminder = setTimeout(() => { try { pages.remind(); } catch (e) { report.problem('Reminding people about checks did not work.', e); } }, 5_000);
  firstReminder.unref();

  // ---------- long jobs, such as an import ----------
  interface Job { id: string; user: string; done: number; total: number; result?: unknown; error?: string; ended?: number; wait: Promise<unknown> }
  const jobs = new Map<string, Job>();
  const startJob = (user: string, run: (say: (done: number, total: number) => void) => Promise<unknown>): Job => {
    for (const [k, j] of jobs) if (j.ended && Date.now() - j.ended > 3_600_000) jobs.delete(k);
    const job: Job = { id: newId(16), user, done: 0, total: 0, wait: Promise.resolve() };
    job.wait = run((done, total) => { job.done = Math.round(done); job.total = total; }).then((r) => { job.result = r; return r; }, (e) => {
      if (!(e instanceof Fail)) report.problem('A long job did not work.', e);
      job.error = e instanceof Fail ? e.message : 'Something went wrong on the server. The details are in its log.';
      throw e;
    }).finally(() => { job.ended = Date.now(); });
    job.wait.catch(() => {});
    jobs.set(job.id, job);
    return job;
  };

  // ---------- limits on guessing ----------
  const tries = new Map<string, { n: number; until: number }>();
  const limit = (key: string, max: number, ms = 15 * 60_000) => {
    const now = Date.now();
    if (tries.size > 10_000) for (const [k, v] of tries) if (v.until < now) tries.delete(k);
    const t = tries.get(key);
    if (!t || t.until < now) { tries.set(key, { n: 1, until: now + ms }); return; }
    if (++t.n > max) throw new Fail(429, 'Too many tries. Wait 15 minutes, then try again.');
  };

  /** A script gone wild should not slow the wiki down for people. */
  const pace = (res: ServerResponse, key: string) => {
    const now = Date.now();
    const t = tries.get(`pace:${key}`);
    if (!t || t.until < now) { tries.set(`pace:${key}`, { n: 1, until: now + 60_000 }); return; }
    if (++t.n > KEY_PACE) { res.setHeader('retry-after', Math.ceil((t.until - now) / 1000)); throw new Fail(429, `This key is asking too often. The limit is ${KEY_PACE} requests a minute.`); }
  };

  // ---------- request helpers ----------
  const read = (req: IncomingMessage, max: number) => new Promise<Buffer>((done, fail) => {
    if (Number(req.headers['content-length'] ?? 0) > max) return fail(new Fail(413, `That is too large. The limit is ${Math.floor(max / 1048576)} MB.`));
    const parts: Buffer[] = [];
    let size = 0;
    req.on('data', (d: Buffer) => { size += d.length; if (size > max) { fail(new Fail(413, `That is too large. The limit is ${Math.floor(max / 1048576)} MB.`)); req.destroy(); } else parts.push(d); });
    req.on('end', () => done(Buffer.concat(parts)));
    req.on('error', fail);
  });
  const json = async (c: Ctx): Promise<any> => {
    const raw = await read(c.req, 8 * 1024 * 1024);
    if (!raw.length) return {};
    if (!/^application\/json\b/i.test(c.req.headers['content-type'] ?? '')) throw new Fail(415, 'Send JSON.');
    let v: unknown;
    try { v = JSON.parse(raw.toString('utf8')); } catch { throw new Fail(400, 'That is not valid JSON.'); }
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Fail(400, 'Send a JSON object.');
    return v;
  };
  const cookies = (req: IncomingMessage) => Object.fromEntries((req.headers.cookie ?? '').split(/;\s*/).filter(Boolean).map((c) => { const i = c.indexOf('='); return [c.slice(0, i), c.slice(i + 1)]; }));
  /** Whether this came in over the link for the internet. Only cloudflared on this computer can say so. */
  const fromAfar = (req: IncomingMessage) => !!tunnel.address && req.headers.host === new URL(tunnel.address).host && /^(::ffff:)?127\.|^::1$/.test(req.socket.remoteAddress ?? '');
  /** The address to put in a link for someone else. "localhost" would only work on this computer. */
  const outside = (c: Ctx) => tunnel.address || (HERE.test(c.base) && network.address) || c.base;
  const isHttps = (req: IncomingMessage) => fromAfar(req) || opts.publicUrl?.startsWith('https:') || (opts.trustProxy && String(req.headers['x-forwarded-proto']).split(',')[0] === 'https');
  const setCookie = (c: Ctx, name: string, value: string, days: number) => c.res.appendHeader('set-cookie', `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.round(days * 86400)}${isHttps(c.req) ? '; Secure' : ''}`);
  const baseUrl = (req: IncomingMessage) => fromAfar(req) ? tunnel.address : opts.publicUrl?.replace(/\/+$/, '') ?? `${isHttps(req) ? 'https' : 'http'}://${req.headers.host ?? 'localhost'}`;
  const sameSite = (req: IncomingMessage) => {
    const origin = req.headers.origin;
    if (!origin) return req.headers['sec-fetch-site'] === undefined || ['same-origin', 'none'].includes(String(req.headers['sec-fetch-site']));
    try { return new URL(origin).host === new URL(baseUrl(req)).host; } catch { return false; }
  };
  const identify = (req: IncomingMessage): Actor | null => {
    const key = /^Bearer (wk_\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (key) { const t = people.fromKey(key); return t ? { user: t.user, via: 'api', scope: t.scope, key: t.id } : null; }
    const session = cookies(req)[COOKIE];
    const s = session && people.fromSession(session, ipOf(req));
    return s ? { user: s.user, via: 'web', scope: 'full', session: s.hash, way: s.way, ...(s.renewed ? { renew: session } : {}) } : null;
  };
  /** Someone who signed in with only a password, here or from the company directory, on a wiki that asks everyone for a second step. They can set that up and nothing else. */
  const mustTwoStep = (a: Actor) => a.via === 'web' && (a.way === 'password' || a.way === 'directory') && people.rules.twoStep && !db.get<{ totp: string | null }>('SELECT totp FROM users WHERE id = ?', a.user.id)?.totp;
  const isAdmin = (a: Actor) => a.user.role === 'owner' || a.user.role === 'admin';
  const mayMakeSpaces = (a: Actor) => a.user.role !== 'guest' && (people.rules.spaces === 'everyone' || isAdmin(a));
  const full = (a: Actor) => { if (a.scope !== 'full') throw new Fail(403, 'Access keys cannot do that. Sign in instead.'); };
  const signIn = (c: Ctx, userId: string, way = 'password') => setCookie(c, COOKIE, people.startSession(userId, { ip: c.ip, agent: String(c.req.headers['user-agent'] ?? ''), way }), people.rules.signOutDays);
  /** Signs someone out everywhere, or only where they used one particular sign-in. */
  const signOut = (userId: string, hash?: string) => {
    if (hash) db.run('DELETE FROM sessions WHERE hash = ? AND user_id = ?', hash, userId); else db.run('DELETE FROM sessions WHERE user_id = ?', userId);
    live.dropUser(userId, hash);
    events.drop(userId, hash);
  };
  const flag = (v: unknown) => v === true;
  const owner = (a: Actor) => { full(a); if (a.user.role !== 'owner') throw new Fail(403, 'Only the owner can do that.'); };
  const directory = () => db.json<Directory>('directory', NO_DIRECTORY);
  const ssoOnly = () => db.setting('ssoOnly') === '1' && signOn.list().length > 0;
  const outsideWays = () => ({ ways: signOn.list().map((p) => ({ id: p.id, name: p.name })), passwords: !ssoOnly(), directory: directory().on, canReset: mail.on });
  const mine = (id: string) => { const u = db.get<any>("SELECT lang, zone, email_notices, totp, password FROM users WHERE id = ?", id)!; return { lang: u.lang as string, zone: u.zone as string, emailNotices: !!u.email_notices, twoStep: !!u.totp, hasPassword: u.password !== 'none' }; };
  const look = () => ({ plugins: plugins.active(), css: db.setting('css') ? sha(db.setting('css')!).slice(0, 8) : '' });

  // ---------- routes ----------
  // HEAD gets the answer of GET without the body. Not here, because asking for these does something
  // (starts or ends a sign-in, remembers a visit, writes in the log) or gives an answer that never ends.
  const GET_ONLY = new Set(['/api/sso/:id', '/api/sso/:id/back', '/api/pages/:id', '/api/spaces/:id/export', '/api/stream']);
  const routes: { method: string; path: string; head: boolean; test: RegExp; open: boolean; run: Handler }[] = [];
  const on = (method: string, path: string, run: Handler, open = false) => routes.push({ method, path, head: method === 'GET' && !GET_ONLY.has(path), test: new RegExp(`^${path.replace(/:\w+/g, '([A-Za-z0-9_-]+)')}$`), open, run });
  const anyone = (method: string, path: string, run: Handler) => on(method, path, run, true);

  anyone('GET', '/healthz', () => { db.get('SELECT 1'); return live.trouble ? { ok: true, saving: false } : { ok: true }; });
  if (opts.metricsKey) anyone('GET', '/metrics', (c) => {
    const given = /^Bearer (\S+)$/i.exec(c.req.headers.authorization ?? '')?.[1] ?? '';
    if (!timingSafeEqual(Buffer.from(sha(given)), Buffer.from(sha(opts.metricsKey!)))) { limit(`metrics:${c.ip}`, 100); throw new Fail(401, 'The key is missing or wrong.'); }
    c.res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' }).end(metrics.text(health.readings()));
  });

  anyone('GET', '/api/me', (c) => {
    if (empty()) return { setup: true };
    const a = identify(c.req);
    const team = db.setting('team') ?? 'Wikeep';
    if (!a) return { team, signedOut: true, ...outsideWays(), ...look() };
    const levels = access.spaces(a.user);
    return {
      team, version: opts.version, user: { ...a.user, disabled: undefined, ...mine(a.user.id), byPassword: a.way === 'password' || a.way === 'directory' }, base: baseUrl(c.req), maxUpload, ...look(), canAsk: !!db.json('ask', NO_ASK).model, canMail: mail.on,
      spaces: db.all<any>('SELECT id, name, icon, about, private, team_role FROM spaces ORDER BY position, name').filter((s) => levels.has(s.id)).map((s) => ({ id: s.id, name: s.name, icon: s.icon, about: s.about, private: !!s.private, teamRole: s.team_role, level: levels.get(s.id) })),
      unread: pages.unreadNotices(a.user), tasksDue: work.due(a.user),
      ...(mustTwoStep(a) ? { mustTwoStep: true, spaces: [], unread: 0, tasksDue: 0 } : {}),
      rules: { publicLinks: people.rules.publicLinks, canMakeSpaces: mayMakeSpaces(a), exports: people.rules.exports, trashDays: people.rules.trashDays },
    };
  });

  anyone('POST', '/api/setup', async (c) => {
    limit(`setup:${c.ip}`, 10);
    const b = await json(c);
    if (!empty()) throw new Fail(409, 'This wiki is already set up. Sign in instead.');
    if (String(b.code ?? '') !== setupCode) throw new Fail(403, 'That setup code is not right. Copy the full link from the window where Wikeep is running.');
    const [email, name, team] = [goodEmail(b.email), goodText(b.name, 'Your name', 60), goodText(b.team, 'Team name', 60)];
    const password = await hashPassword(goodPassword(b.password));
    const user = db.tx(() => {
      if (!empty()) throw new Fail(409, 'This wiki is already set up. Sign in instead.');
      const u = people.add(email, name, password, 'owner');
      db.setSetting('team', team);
      noteAddress(c);
      const space = newId(8);
      db.run('INSERT INTO spaces (id, name, icon, about, created_at) VALUES (?, ?, ?, ?, ?)', space, 'Team', '🏡', 'Things everyone should know', Date.now());
      db.run('INSERT INTO space_members VALUES (?, ?, ?)', space, u.id, 'manage');
      const actor: Actor = { user: u, via: 'web', scope: 'full' };
      const ids: Record<string, string> = {};
      for (const p of WELCOME) {
        ids[p.key] = pages.create(actor, { space, parent: p.under ? ids[p.under] : null, title: p.title, icon: p.icon, template: p.template, body: p.body.replace(/\{(\w+)\}/g, (m, k) => (ids[k] ? `/p/${ids[k]}` : m)) });
      }
      return u;
    });
    signIn(c, user.id);
    return { ok: true };
  });

  anyone('POST', '/api/login', async (c) => {
    const b = await json(c);
    const name = goodText(b.email, 'Email', 200);
    const password = String(b.password ?? '');
    const mine = `login:${c.ip}:${name.toLowerCase()}`;
    limit(`login:${c.ip}`, 40);
    limit(mine, 10);
    limit(`login:${name.toLowerCase()}`, 200);
    const row = db.get<any>('SELECT id, password, disabled FROM users WHERE email = ?', name);
    // Check a password even when the account does not exist, so the reply takes the same time either way.
    const ok = await checkPassword(password, row && row.password !== 'none' ? row.password : 's1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=');
    let user = row && ok && !row.disabled ? people.byId(row.id) : undefined;
    let way = 'password';
    const d = directory();
    if (!user && d.on) {
      let found = null;
      try { found = await askDirectory(d, name, password); } catch (e) { if (e instanceof Fail) throw e; report.problem(`The company directory did not answer: ${(e as Error).message}`); throw new Fail(502, 'The company directory is not answering. Try again soon.'); }
      if (found) { user = welcome(db, people, found, { join: d.join, domains: [], name: 'the company directory' }, null, c.ip); way = 'directory'; if (found.groups) keepGroups(db, user.id, 'directory', found.groups); }
    }
    if (!user) { log(db, null, 'login.failed', name, c.ip); throw new Fail(401, d.on ? 'That name and password do not match.' : 'That email and password do not match.'); }
    if (ssoOnly() && user.role !== 'owner') throw new Fail(403, `Sign in with ${signOn.list()[0]!.name} instead.`);
    const totp = db.get<{ totp: string | null }>('SELECT totp FROM users WHERE id = ?', user.id)!.totp;
    if (totp) {
      if (!b.code) return { needCode: true };
      if (!checkSecondStep(db, user.id, totp, String(b.code))) { log(db, { user }, 'login.failed', 'wrong code', c.ip); throw new Fail(401, 'That code is not right. Codes change every 30 seconds.'); }
    }
    tries.delete(mine);
    log(db, { user }, 'login', '', c.ip);
    signIn(c, user.id, way);
    return { ok: true };
  });

  // single sign-on
  const back = (c: Ctx, id: string) => `${c.base}/api/sso/${id}/back`;
  const problem = (c: Ctx, e: unknown) => {
    if (!(e instanceof Fail)) report.problem(`Single sign-on failed: ${(e as Error).message}`);
    c.res.appendHeader('set-cookie', `wk_say=${encodeURIComponent(e instanceof Fail ? e.message : 'Signing in did not work. The details are in the server log.')}; Path=/; SameSite=Lax; Max-Age=60`);
    c.res.writeHead(302, { location: '/' }).end();
  };
  anyone('GET', '/api/sso/:id', async (c) => {
    limit(`sso:${c.ip}`, 60);
    try {
      const { url, memo } = await signOn.begin(signOn.find(c.p[0]!), back(c, c.p[0]!));
      setCookie(c, 'wk_sso', memo, 1 / 144);
      c.res.writeHead(302, { location: url }).end();
    } catch (e) { problem(c, e); }
  });
  anyone('GET', '/api/sso/:id/back', async (c) => {
    limit(`sso:${c.ip}`, 60);
    const memo = cookies(c.req)['wk_sso'] ?? '';
    setCookie(c, 'wk_sso', '', 0);
    try {
      const p = signOn.find(c.p[0]!);
      if (empty()) throw new Fail(409, 'Set up the wiki first.');
      const who = await signOn.finish(p, back(c, p.id), c.url.searchParams, memo);
      const here = identify(c.req);
      const user = welcome(db, people, who, p, here?.scope === 'full' ? here.user : null, c.ip);
      if (who.groups) { keepGroups(db, user.id, p.id, who.groups); pages.emit({ type: 'spaces' }); }
      if (here) { c.res.writeHead(302, { location: '/settings' }).end(); return; }
      log(db, { user }, 'login', p.name, c.ip);
      signIn(c, user.id, p.name);
      c.res.writeHead(302, { location: '/' }).end();
    } catch (e) { problem(c, e); }
  });

  // forgotten passwords
  anyone('POST', '/api/forgot', async (c) => {
    limit(`forgot:${c.ip}`, 10);
    const email = goodEmail((await json(c)).email);
    limit(`forgot:${email.toLowerCase()}`, 3, 3_600_000);
    if (!mail.on) throw new Fail(400, 'This wiki cannot send email. Ask whoever runs it to set a new password for you.');
    const u = db.get<any>("SELECT id, name, email FROM users WHERE email = ? AND disabled = 0 AND password <> 'none'", email);
    if (u) {
      const token = secret();
      db.run('DELETE FROM resets WHERE user_id = ? OR expires_at < ?', u.id, Date.now());
      db.run('INSERT INTO resets (hash, user_id, expires_at) VALUES (?, ?, ?)', sha(token), u.id, Date.now() + 3_600_000);
      // Not awaited, so the reply takes the same time whether or not the account exists.
      void mail.send(u.email, 'Set a new password', [`Hello ${u.name},`, `Someone asked to set a new password for your account on ${db.setting('team')}.`, 'If it was not you, ignore this email. Nothing has changed.'], { text: 'Set a new password', url: `${home()}/reset/${token}` }, 'This link works once, for one hour.').catch((e) => report.problem(`Could not send a password email: ${e.message}`));
    }
    return { ok: true };
  });
  anyone('POST', '/api/reset/:token', async (c) => {
    limit(`reset:${c.ip}`, 20);
    const r = db.get<any>('SELECT user_id FROM resets WHERE hash = ? AND expires_at > ? AND email IS NULL', sha(c.p[0]!), Date.now());
    if (!r) throw new Fail(404, 'This link has expired or was already used. Ask for a new one.');
    const hash = await hashPassword(goodPassword((await json(c)).password));
    if (!db.run('DELETE FROM resets WHERE hash = ?', sha(c.p[0]!)).changes) throw new Fail(404, 'This link has expired or was already used. Ask for a new one.');
    db.run('UPDATE users SET password = ? WHERE id = ?', hash, r.user_id);
    signOut(r.user_id);
    log(db, { user: { id: r.user_id } }, 'password.changed', 'by email', c.ip);
    return { ok: true };
  });

  // moving an account to another address, which has to answer first
  on('POST', '/api/me/email', async (c) => {
    full(c.actor);
    const b = await json(c);
    const me = c.actor.user;
    const email = goodEmail(b.email);
    if (!mail.on && !isAdmin(c.actor)) throw new Fail(400, 'Ask an admin to change your address.');
    await prove(c.actor, b.password);
    if (!mail.on) { readdress(db, me, email, c.actor, c.ip); return { moved: true }; }
    limit(`email:${me.id}`, 5, 3_600_000);
    const taken = !!db.get('SELECT 1 FROM users WHERE email = ? AND id <> ?', email, me.id);
    // Guests do not see who else is here, so they do not learn it this way either.
    if (taken && me.role !== 'guest') throw new Fail(409, 'Someone here already uses that address.');
    if (taken) return { moved: false };
    const token = secret();
    db.run('DELETE FROM resets WHERE (user_id = ? AND email IS NOT NULL) OR expires_at < ?', me.id, Date.now());
    db.run('INSERT INTO resets (hash, user_id, expires_at, email) VALUES (?, ?, ?, ?)', sha(token), me.id, Date.now() + 24 * 3_600_000, email);
    await mail.send(email, 'Confirm your address', [`Hello ${me.name},`, `Open the link to use this address for your account on ${db.setting('team')}.`, 'If it was not you, ignore this email. Nothing has changed.'], { text: 'Use this address', url: `${home()}/address/${token}` }, 'This link works once, for one day.')
      .catch((e) => { throw new Fail(502, `The email was not sent: ${String(e.message).slice(0, 200)}`); });
    return { moved: false };
  });
  anyone('POST', '/api/address/:token', (c) => {
    limit(`reset:${c.ip}`, 20);
    const r = db.get<any>('SELECT user_id, email FROM resets WHERE hash = ? AND expires_at > ? AND email IS NOT NULL', sha(c.p[0]!), Date.now());
    const them = r && people.byId(r.user_id);
    if (!them || them.disabled) throw new Fail(404, 'This link has expired or was already used. Ask for a new one.');
    readdress(db, them, r.email, { user: them }, c.ip);
    // The old address hears about it, in case it was somebody else.
    if (mail.on) void mail.send(them.email, 'Your address was changed', [`Hello ${them.name},`, `Your account on ${db.setting('team')} now uses ${r.email}.`, 'If it was not you, tell an admin right away.']).catch((e) => report.problem(`Could not email ${them.email}: ${e.message}`));
    pages.emit({ type: 'spaces' });
    return { email: r.email };
  });

  anyone('POST', '/api/logout', (c) => {
    const a = identify(c.req);
    if (a?.session) signOut(a.user.id, a.session);
    setCookie(c, COOKIE, '', 0);
    // Whoever uses this browser next should find nothing of what was open.
    c.res.setHeader('clear-site-data', '"cache"');
    return { ok: true };
  });

  const invite = (token: string) => {
    const i = db.get<any>('SELECT i.id, i.role, i.many, u.name by_name FROM invites i JOIN users u ON u.id = i.created_by WHERE i.hash = ? AND i.expires_at > ?', sha(token), Date.now());
    if (!i) throw new Fail(404, 'This invite has expired or was already used. Ask for a new one.');
    return i;
  };
  anyone('GET', '/api/invite/:token', (c) => { limit(`invite:${c.ip}`, 60); const i = invite(c.p[0]!); return { team: db.setting('team'), role: i.role, from: i.by_name }; });
  anyone('POST', '/api/invite/:token', async (c) => {
    limit(`invite:${c.ip}`, 60);
    const b = await json(c);
    invite(c.p[0]!);
    const [email, name] = [goodEmail(b.email), goodText(b.name, 'Your name', 60)];
    const password = await hashPassword(goodPassword(b.password));
    const user = db.tx(() => {
      const i = invite(c.p[0]!);
      const u = people.add(email, name, password, i.role);
      if (!i.many) db.run('DELETE FROM invites WHERE id = ?', i.id);
      return u;
    });
    log(db, { user }, 'person.joined', user.email, c.ip);
    signIn(c, user.id);
    return { ok: true };
  });

  on('PATCH', '/api/me', async (c) => {
    full(c.actor);
    const b = await json(c);
    const me = c.actor.user;
    if (b.name !== undefined) db.run('UPDATE users SET name = ? WHERE id = ?', goodText(b.name, 'Your name', 60), me.id);
    if (b.color !== undefined) { if (!/^#[0-9a-f]{6}$/i.test(b.color)) throw new Fail(400, 'Choose a color.'); db.run('UPDATE users SET color = ? WHERE id = ?', b.color, me.id); }
    if (b.lang !== undefined) db.run('UPDATE users SET lang = ? WHERE id = ?', /^[a-z]{2}$/.test(b.lang) ? b.lang : '', me.id);
    if (b.zone !== undefined) db.run('UPDATE users SET zone = ? WHERE id = ?', knownZone(b.zone) ? b.zone : '', me.id);
    if (b.emailNotices !== undefined) db.run('UPDATE users SET email_notices = ? WHERE id = ?', flag(b.emailNotices) ? 1 : 0, me.id);
    if (b.password !== undefined) {
      limit(`password:${me.id}`, 10);
      if (!(await checkPassword(String(b.current ?? ''), db.get<any>('SELECT password FROM users WHERE id = ?', me.id)!.password))) throw new Fail(403, 'Your current password is not right.');
      db.run('UPDATE users SET password = ? WHERE id = ?', await hashPassword(goodPassword(b.password)), me.id);
      signOut(me.id);
      log(db, c.actor, 'password.changed', '', c.ip);
      signIn(c, me.id);
    }
    return { ok: true };
  });

  // two-step sign-in
  const prove = async (a: Actor, given: unknown) => {
    limit(`password:${a.user.id}`, 10);
    const { password } = db.get<any>('SELECT password FROM users WHERE id = ?', a.user.id)!;
    if (password !== 'none' && !(await checkPassword(String(given ?? ''), password))) throw new Fail(403, 'Your current password is not right.');
  };
  on('POST', '/api/me/two-step/start', (c) => { full(c.actor); const key = newTotpSecret(); return { key, uri: `otpauth://totp/${encodeURIComponent(`${db.setting('team')}:${c.actor.user.email}`)}?secret=${key}&issuer=${encodeURIComponent(db.setting('team') ?? 'Wikeep')}` }; });
  on('POST', '/api/me/two-step', async (c) => {
    full(c.actor);
    const b = await json(c);
    await prove(c.actor, b.password);
    if (!/^[A-Z2-7]{32}$/.test(String(b.key))) throw new Fail(400, 'Start again.');
    const now = Math.floor(Date.now() / 30_000);
    const code = String(b.code ?? '').replace(/\s/g, '');
    const step = [now, now - 1, now + 1].find((x) => totpCode(b.key, x) === code);
    if (step === undefined) throw new Fail(400, 'That code is not right. Codes change every 30 seconds.');
    db.run('UPDATE users SET totp = ?, totp_step = ? WHERE id = ?', b.key, step, c.actor.user.id);
    log(db, c.actor, 'twostep.on', '', c.ip);
    return { codes: newRecoveryCodes(db, c.actor.user.id) };
  });
  on('DELETE', '/api/me/two-step', async (c) => {
    full(c.actor);
    await prove(c.actor, (await json(c)).password);
    db.run('UPDATE users SET totp = NULL WHERE id = ?', c.actor.user.id);
    db.run('DELETE FROM recovery_codes WHERE user_id = ?', c.actor.user.id);
    log(db, c.actor, 'twostep.off', '', c.ip);
    return { ok: true };
  });
  on('GET', '/api/me/links', (c) => { full(c.actor); const have = db.all<{ provider: string }>('SELECT provider FROM identities WHERE user_id = ?', c.actor.user.id).map((i) => i.provider); return signOn.list().map((p) => ({ id: p.id, name: p.name, on: have.includes(p.id) })); });
  on('DELETE', '/api/me/links/:id', (c) => {
    full(c.actor);
    const others = db.get<{ c: number }>('SELECT count(*) c FROM identities WHERE user_id = ? AND provider <> ?', c.actor.user.id, c.p[0]!)!.c;
    if (!others && db.get<any>('SELECT password FROM users WHERE id = ?', c.actor.user.id)!.password === 'none') throw new Fail(400, 'This is your only way to sign in.');
    db.run('DELETE FROM identities WHERE user_id = ? AND provider = ?', c.actor.user.id, c.p[0]!);
    return { ok: true };
  });

  // where someone is signed in
  on('GET', '/api/me/sessions', (c) => { full(c.actor); return people.sessions(c.actor.user.id).map(({ hash, ...s }) => ({ id: s.id, made: s.made_at, seen: s.seen_at, ip: s.ip, agent: s.agent, way: s.way, here: hash === c.actor.session })); });
  on('DELETE', '/api/me/sessions/:id', (c) => {
    full(c.actor);
    const s = people.sessions(c.actor.user.id).find((x) => x.id === c.p[0]);
    if (!s) throw notFound('That device');
    signOut(c.actor.user.id, s.hash);
    log(db, c.actor, 'device.out', '', c.ip);
    return { ok: true };
  });
  on('DELETE', '/api/me/sessions', (c) => {
    full(c.actor);
    for (const s of people.sessions(c.actor.user.id)) if (s.hash !== c.actor.session) signOut(c.actor.user.id, s.hash);
    log(db, c.actor, 'device.out', 'all others', c.ip);
    return { ok: true };
  });
  // Only for the person it is about. It names pages in private spaces, which admins must not see.
  on('GET', '/api/me/data', (c) => {
    full(c.actor);
    c.res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-disposition': 'attachment; filename="my-wikeep-data.json"' }).end(JSON.stringify(dataAbout(db, c.actor.user.id), null, 2));
  });

  // people
  on('GET', '/api/people/:id', (c) => pages.person(c.actor, c.p[0]!, c.url.searchParams.get('zone') ?? undefined));
  on('GET', '/api/people', (c) => {
    const everyone = c.actor.user.role !== 'guest';
    const admin = isAdmin(c.actor);
    const linked = new Set(admin ? db.all<{ user_id: string }>('SELECT user_id FROM identities').map((i) => i.user_id) : []);
    return db.all<any>('SELECT id, name, email, color, role, disabled, outside, totp, password FROM users WHERE erased = 0 ORDER BY name COLLATE NOCASE').filter((u) => admin || !u.disabled)
      .filter((u) => everyone || pages.maySee(c.actor, u.id))
      .map((u) => ({ id: u.id, name: u.name, color: u.color, role: u.role, ...(everyone ? { email: u.email } : {}), ...(admin ? { disabled: !!u.disabled, twoStep: !!u.totp, passwordOnly: !u.totp && (u.password !== 'none' || !linked.has(u.id)) } : {}) }));
  });
  on('PATCH', '/api/people/:id', async (c) => {
    access.admin(c.actor);
    const b = await json(c);
    const them = people.byId(c.p[0]!);
    if (!them) throw notFound('That person');
    if (them.id === c.actor.user.id) throw new Fail(400, 'You cannot change your own role. Ask another admin.');
    if (them.role === 'owner') throw new Fail(403, 'The owner cannot be changed.');
    if (b.role !== undefined) {
      if (!['admin', 'member', 'guest'].includes(b.role)) throw new Fail(400, 'Choose admin, member or guest.');
      if ((b.role === 'admin' || them.role === 'admin') && c.actor.user.role !== 'owner') throw new Fail(403, 'Only the owner can add or remove admins.');
      db.run('UPDATE users SET role = ? WHERE id = ?', b.role, them.id);
      log(db, c.actor, 'person.role', `${them.email}: ${them.role} to ${b.role}`, c.ip);
    }
    if (b.disabled !== undefined) {
      if (them.role === 'admin' && c.actor.user.role !== 'owner') throw new Fail(403, 'Only the owner can add or remove admins.');
      db.run('UPDATE users SET disabled = ? WHERE id = ?', flag(b.disabled) ? 1 : 0, them.id);
      if (flag(b.disabled)) signOut(them.id);
      log(db, c.actor, flag(b.disabled) ? 'person.removed' : 'person.returned', them.email, c.ip);
    }
    if (b.email !== undefined) {
      if (them.role === 'admin' && c.actor.user.role !== 'owner') throw new Fail(403, 'Only the owner can add or remove admins.');
      // Where email works, a link for a new password would go to the address an admin types here, and open what is private to that person.
      if (mail.on) throw new Fail(400, 'They can change it themselves, in Settings.');
      readdress(db, them, goodEmail(b.email), c.actor, c.ip);
    }
    pages.emit({ type: 'spaces' });
    return { ok: true };
  });
  on('POST', '/api/people/:id/signout', (c) => {
    access.admin(c.actor);
    const them = people.byId(c.p[0]!);
    if (!them) throw notFound('That person');
    if (them.role === 'owner' && c.actor.user.role !== 'owner') throw new Fail(403, 'The owner cannot be changed.');
    signOut(them.id);
    log(db, c.actor, 'person.out', them.email, c.ip);
    return { ok: true };
  });
  on('POST', '/api/people/:id/owner', async (c) => {
    owner(c.actor);
    const them = people.byId(c.p[0]!);
    if (!them) throw notFound('That person');
    await prove(c.actor, (await json(c)).password);
    handOver(db, c.actor.user, them, c.ip);
    pages.emit({ type: 'spaces' });
    return { ok: true };
  });
  on('DELETE', '/api/people/:id', (c) => {
    access.admin(c.actor);
    const them = people.byId(c.p[0]!);
    if (!them || them.name === GONE) throw notFound('That person');
    if (them.role === 'admin' && c.actor.user.role !== 'owner') throw new Fail(403, 'Only the owner can add or remove admins.');
    erase(db, them, c.actor.user, c.ip);
    pages.emit({ type: 'spaces' });
    return { ok: true };
  });
  on('GET', '/api/invites', (c) => { access.admin(c.actor); return db.all('SELECT i.id, i.role, i.many, i.created_at at, i.expires_at expires, u.name by FROM invites i JOIN users u ON u.id = i.created_by WHERE i.expires_at > ? ORDER BY i.created_at DESC', Date.now()); });
  on('POST', '/api/invites', async (c) => {
    access.admin(c.actor);
    const b = await json(c);
    if (!['admin', 'member', 'guest'].includes(b.role)) throw new Fail(400, 'Choose admin, member or guest.');
    if (b.role === 'admin' && c.actor.user.role !== 'owner') throw new Fail(403, 'Only the owner can add or remove admins.');
    const email = b.email ? goodEmail(b.email) : '';
    const many = flag(b.many) && !email;
    if (many && b.role === 'admin') throw new Fail(400, 'Admins are invited one by one.');
    const token = secret();
    db.run('INSERT INTO invites (id, hash, role, created_by, created_at, expires_at, many) VALUES (?, ?, ?, ?, ?, ?, ?)', newId(), sha(token), b.role, c.actor.user.id, Date.now(), Date.now() + 7 * DAY, many ? 1 : 0);
    if (email) await mail.send(email, `Join ${db.setting('team')}`, [`${c.actor.user.name} invited you to ${db.setting('team')}, the team wiki.`], { text: 'Join', url: `${home()}/join/${token}` }, 'This link works once, for 7 days.').catch((e) => { report.problem(`Could not send an invite: ${e.message}`); throw new Fail(502, 'The email could not be sent. Check the email settings, or send the link yourself.'); });
    log(db, c.actor, 'invite.created', `${b.role} ${many ? '(many people)' : email}`.trim(), c.ip);
    return { link: `${outside(c)}/join/${token}`, sent: email };
  });
  on('DELETE', '/api/invites/:id', (c) => { access.admin(c.actor); db.run('DELETE FROM invites WHERE id = ?', c.p[0]!); return { ok: true }; });
  on('PATCH', '/api/team', async (c) => { access.admin(c.actor); db.setSetting('team', goodText((await json(c)).name, 'Team name', 60)); return { ok: true }; });
  /** The activity list, newest first. `who`, `action`, `from` and `to` limit it, and `before` goes on after the last entry someone has. */
  const activity = (q: URLSearchParams, max: number, before = Number(q.get('before')) || 0) => {
    const limits: [string, string | number][] = [];
    if (before) limits.push(['a.id < ?', before]);
    if (q.get('who')) limits.push(['a.user_id = ?', q.get('who')!]);
    if (q.get('action')) limits.push(['a.action = ?', q.get('action')!]);
    if (Number(q.get('from'))) limits.push(['a.at >= ?', Number(q.get('from'))]);
    if (Number(q.get('to'))) limits.push(['a.at < ?', Number(q.get('to'))]);
    const where = limits.length ? `WHERE ${limits.map(([sql]) => sql).join(' AND ')}` : '';
    return db.all<{ id: number; at: number; action: string; detail: string; ip: string; who: string | null }>(`SELECT a.id, a.at, a.action, a.detail, a.ip, u.name who FROM activity a LEFT JOIN users u ON u.id = a.user_id ${where} ORDER BY a.id DESC LIMIT ?`, ...limits.map(([, value]) => value), max);
  };
  on('GET', '/api/activity', (c) => { access.admin(c.actor); return activity(c.url.searchParams, 300); });
  on('GET', '/api/activity/csv', async (c) => {
    access.admin(c.actor);
    // A spreadsheet runs a cell that starts with one of these as a formula. A mark in front makes it text.
    const cell = (v: string) => `"${(/^\s*[=+\-@]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`;
    c.res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': 'attachment; filename="activity.csv"' });
    c.res.write('\ufeffWhen,Who,What,Details,Address\r\n');
    let before = 0;
    for (;;) {
      const rows = activity(c.url.searchParams, 1000, before);
      if (!rows.length || c.res.destroyed) break;
      before = rows.at(-1)!.id;
      const more = c.res.write(rows.map((r) => `${[new Date(r.at).toISOString(), r.who ?? '', r.action, r.detail, r.ip].map(cell).join(',')}\r\n`).join(''));
      // Others get a turn between two parts, and a slow reader is waited for.
      await new Promise<void>((done) => { if (more) setImmediate(done); else { const on = () => { c.res.off('drain', on); c.res.off('close', on); done(); }; c.res.on('drain', on); c.res.on('close', on); } });
    }
    c.res.end();
  });

  // groups
  on('GET', '/api/groups', (c) => {
    if (c.actor.user.role === 'guest') return [];
    return db.all<any>('SELECT id, name, outside FROM groups ORDER BY name').map((g) => ({ ...g, people: db.all<any>('SELECT u.id, u.name, u.color FROM group_members m JOIN users u ON u.id = m.user_id WHERE m.group_id = ? AND u.disabled = 0 ORDER BY u.name COLLATE NOCASE', g.id) }));
  });
  on('POST', '/api/groups', async (c) => {
    access.admin(c.actor);
    const name = goodText((await json(c)).name, 'Name', 60);
    if (db.get('SELECT 1 FROM groups WHERE name = ?', name)) throw new Fail(409, 'There is already a group with that name.');
    const id = newId(8);
    db.run('INSERT INTO groups (id, name, created_at) VALUES (?, ?, ?)', id, name, Date.now());
    log(db, c.actor, 'group.created', name, c.ip);
    return { id };
  });
  const group = (id: string) => { const g = db.get<any>('SELECT id, name, outside FROM groups WHERE id = ?', id); if (!g) throw notFound('That group'); return g; };
  on('DELETE', '/api/groups/:id', (c) => { access.admin(c.actor); const g = group(c.p[0]!); db.run('DELETE FROM groups WHERE id = ?', g.id); log(db, c.actor, 'group.deleted', g.name, c.ip); pages.emit({ type: 'spaces' }); return { ok: true }; });
  on('PUT', '/api/groups/:id/people/:user', async (c) => {
    access.admin(c.actor);
    const g = group(c.p[0]!);
    if (g.outside) throw new Fail(400, 'This group is kept up to date by your company. Change it there.');
    const them = people.byId(c.p[1]!);
    if (!them) throw notFound('That person');
    // A group can open private spaces, so its members may only be changed by someone who could already open them.
    for (const s of db.all<{ space_id: string }>('SELECT g.space_id FROM space_groups g JOIN spaces s ON s.id = g.space_id WHERE g.group_id = ? AND s.private = 1', g.id)) if (access.space(c.actor.user, s.space_id) < 3) throw new Fail(403, 'This group opens a private space that you do not manage. Ask someone who does.');
    const yes = flag((await json(c)).on);
    if (yes) db.run('INSERT OR IGNORE INTO group_members VALUES (?, ?)', g.id, them.id); else db.run('DELETE FROM group_members WHERE group_id = ? AND user_id = ?', g.id, them.id);
    log(db, c.actor, 'group.member', `${g.name}: ${them.email} ${yes ? 'added' : 'removed'}`, c.ip);
    pages.emit({ type: 'spaces' });
    return { ok: true };
  });

  // access keys
  on('GET', '/api/keys', (c) => { full(c.actor); return db.all('SELECT id, name, scope, created_at at, used_at used, expires_at ends FROM tokens WHERE user_id = ? ORDER BY created_at DESC', c.actor.user.id); });
  on('POST', '/api/keys', async (c) => {
    full(c.actor);
    const b = await json(c);
    if (!['read', 'suggest', 'write'].includes(b.scope)) throw new Fail(400, 'Choose what the key may do.');
    const days = b.days ?? null;
    if (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 3650)) throw new Fail(400, 'Choose between 1 and 3650 days.');
    const key = secret('wk_');
    const now = Date.now();
    const ends = days === null ? null : now + days * DAY;
    db.run('INSERT INTO tokens (id, user_id, name, hash, scope, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)', newId(), c.actor.user.id, goodText(b.name, 'Name', 60), sha(key), b.scope, now, ends);
    log(db, c.actor, 'key.created', `${b.name} (${b.scope}${ends ? `, ends ${new Date(ends).toISOString().slice(0, 10)}` : ''})`, c.ip);
    return { key, ends };
  });
  on('DELETE', '/api/keys/:id', (c) => { full(c.actor); db.run('DELETE FROM tokens WHERE id = ? AND user_id = ?', c.p[0]!, c.actor.user.id); log(db, c.actor, 'key.removed', '', c.ip); return { ok: true }; });

  // spaces
  on('POST', '/api/spaces', async (c) => {
    full(c.actor);
    if (c.actor.user.role === 'guest') throw new Fail(403, 'Guests cannot create spaces.');
    if (!mayMakeSpaces(c.actor)) throw new Fail(403, 'Only admins can create spaces here.');
    const b = await json(c);
    const id = newId(8);
    db.tx(() => {
      const last = db.get<{ m: number | null }>('SELECT max(position) m FROM spaces')!.m ?? 0;
      db.run('INSERT INTO spaces (id, name, icon, about, private, team_role, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', id, goodText(b.name, 'Space name', 60), String(b.icon ?? '').slice(0, 16), String(b.about ?? '').slice(0, 200), flag(b.private) ? 1 : 0, b.teamRole === 'view' ? 'view' : 'edit', last + 1, Date.now());
      db.run('INSERT INTO space_members VALUES (?, ?, ?)', id, c.actor.user.id, 'manage');
    });
    log(db, c.actor, 'space.created', b.name, c.ip);
    pages.emit({ type: 'spaces' });
    return { id };
  });
  on('GET', '/api/spaces/left', (c) => { owner(c.actor); return leftSpaces(db); });
  on('POST', '/api/spaces/:id/adopt', (c) => {
    owner(c.actor);
    const s = leftSpaces(db).find((x) => x.id === c.p[0]);
    if (!s) throw notFound('That space');
    db.run("INSERT INTO space_members VALUES (?, ?, 'manage') ON CONFLICT DO UPDATE SET role = 'manage'", s.id, c.actor.user.id);
    log(db, c.actor, 'space.adopted', s.name, c.ip);
    pages.emit({ type: 'spaces' });
    return { ok: true };
  });
  on('PATCH', '/api/spaces/:id', async (c) => {
    const id = c.p[0]!;
    access.needSpace(c.actor, id, 3);
    const b = await json(c);
    if (b.name !== undefined) db.run('UPDATE spaces SET name = ? WHERE id = ?', goodText(b.name, 'Space name', 60), id);
    if (b.icon !== undefined) db.run('UPDATE spaces SET icon = ? WHERE id = ?', String(b.icon).slice(0, 16), id);
    if (b.about !== undefined) db.run('UPDATE spaces SET about = ? WHERE id = ?', String(b.about).slice(0, 200), id);
    if (b.teamRole !== undefined) db.run('UPDATE spaces SET team_role = ? WHERE id = ?', b.teamRole === 'view' ? 'view' : 'edit', id);
    if (b.private !== undefined) {
      db.tx(() => {
        // Whoever makes a space private must still be able to open it.
        db.run("INSERT INTO space_members VALUES (?, ?, 'manage') ON CONFLICT DO UPDATE SET role = 'manage'", id, c.actor.user.id);
        db.run('UPDATE spaces SET private = ? WHERE id = ?', flag(b.private) ? 1 : 0, id);
      });
      log(db, c.actor, flag(b.private) ? 'space.private' : 'space.open', id, c.ip);
    }
    pages.emit({ type: 'spaces' });
    return { ok: true };
  });
  on('DELETE', '/api/spaces/:id', async (c) => {
    const id = c.p[0]!;
    access.needSpace(c.actor, id, 3);
    const name = db.get<any>('SELECT name FROM spaces WHERE id = ?', id)!.name;
    if ((await json(c)).name !== name) throw new Fail(400, 'Type the name of the space to delete it.');
    const gone = db.all<{ id: string }>('SELECT f.id FROM files f JOIN pages p ON p.id = f.page_id WHERE p.space_id = ?', id).map((f) => f.id);
    db.run('DELETE FROM spaces WHERE id = ?', id);
    files.remove(gone);
    log(db, c.actor, 'space.deleted', name, c.ip);
    pages.emit({ type: 'spaces' });
    return { ok: true };
  });
  on('GET', '/api/spaces/:id/members', (c) => {
    access.needSpace(c.actor, c.p[0]!, 1);
    return db.all('SELECT u.id, u.name, u.color, u.role team, m.role FROM space_members m JOIN users u ON u.id = m.user_id WHERE m.space_id = ? AND u.disabled = 0 ORDER BY u.name COLLATE NOCASE', c.p[0]!);
  });
  /** Everyone who can open a space, for choosing someone. */
  on('GET', '/api/spaces/:id/people', (c) => {
    access.needSpace(c.actor, c.p[0]!, 1);
    return db.all(`SELECT u.id, u.name, u.color FROM users u WHERE u.disabled = 0 AND ((u.role <> 'guest' AND EXISTS (SELECT 1 FROM spaces WHERE id = ? AND private = 0))
      OR u.id IN (SELECT user_id FROM space_members WHERE space_id = ?) OR u.id IN (SELECT m.user_id FROM space_groups g JOIN group_members m ON m.group_id = g.group_id WHERE g.space_id = ?)) ORDER BY u.name COLLATE NOCASE`, c.p[0]!, c.p[0]!, c.p[0]!);
  });
  on('PUT', '/api/spaces/:id/members/:user', async (c) => {
    const [id, userId] = c.p as [string, string];
    access.needSpace(c.actor, id, 3);
    const { role } = await json(c);
    const them = people.byId(userId);
    if (!them || them.disabled) throw notFound('That person');
    if (role === null) db.run('DELETE FROM space_members WHERE space_id = ? AND user_id = ?', id, userId);
    else {
      if (!['view', 'edit', 'manage'].includes(role)) throw new Fail(400, 'Choose view, edit or manage.');
      if (role === 'manage' && them.role === 'guest') throw new Fail(400, 'Guests cannot manage spaces.');
      db.run('INSERT INTO space_members VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET role = excluded.role', id, userId, role);
    }
    if (!db.get("SELECT 1 FROM space_members WHERE space_id = ? AND role = 'manage'", id)) {
      db.run("INSERT INTO space_members VALUES (?, ?, 'manage') ON CONFLICT DO UPDATE SET role = 'manage'", id, c.actor.user.id);
      throw new Fail(400, 'A space needs at least one person who manages it.');
    }
    log(db, c.actor, 'space.member', `${them.email}: ${role ?? 'removed'}`, c.ip);
    pages.emit({ type: 'spaces' });
    return { ok: true };
  });
  on('GET', '/api/spaces/:id/groups', (c) => { access.needSpace(c.actor, c.p[0]!, 1); return db.all('SELECT g.id, g.name, s.role, (SELECT count(*) FROM group_members m WHERE m.group_id = g.id) size FROM space_groups s JOIN groups g ON g.id = s.group_id WHERE s.space_id = ? ORDER BY g.name', c.p[0]!); });
  on('PUT', '/api/spaces/:id/groups/:group', async (c) => {
    access.needSpace(c.actor, c.p[0]!, 3);
    const g = group(c.p[1]!);
    const { role } = await json(c);
    if (role === null) db.run('DELETE FROM space_groups WHERE space_id = ? AND group_id = ?', c.p[0]!, g.id);
    else {
      if (!['view', 'edit', 'manage'].includes(role)) throw new Fail(400, 'Choose view, edit or manage.');
      db.run('INSERT INTO space_groups VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET role = excluded.role', c.p[0]!, g.id, role);
    }
    log(db, c.actor, 'space.member', `${g.name}: ${role ?? 'removed'}`, c.ip);
    pages.emit({ type: 'spaces' });
    return { ok: true };
  });
  on('GET', '/api/spaces/:id/map', (c) => readers.map(c.actor, c.p[0]!));
  on('GET', '/api/spaces/:id/tree', (c) => pages.treeAnswer(c.actor, c.p[0]!));
  on('GET', '/api/spaces/:id/trash', (c) => pages.trashed(c.actor, c.p[0]!));
  on('DELETE', '/api/spaces/:id/trash', (c) => { full(c.actor); files.remove(pages.eraseAll(c.actor, c.p[0]!, Number(c.url.searchParams.get('until')) || undefined)); return { ok: true }; });
  on('GET', '/api/spaces/:id/export', async (c) => {
    if (access.needSpace(c.actor, c.p[0]!, 1) < 3 && people.rules.exports === 'managers') throw new Fail(403, 'Only people who manage this space can export it.');
    const name = db.get<any>('SELECT name FROM spaces WHERE id = ?', c.p[0]!)!.name;
    log(db, c.actor, 'space.exported', name, c.ip);
    c.res.writeHead(200, { 'content-type': 'application/zip', 'cache-control': 'no-store', 'content-disposition': `attachment; filename="export.zip"; filename*=UTF-8''${encodeURIComponent(name)}.zip` });
    const zip = new ZipWriter(async (part) => {
      if (c.res.destroyed) throw new Fail(400, 'The download was stopped.');
      if (!c.res.write(part)) await new Promise<void>((r) => { const on = () => { c.res.off('drain', on); c.res.off('close', on); r(); }; c.res.on('drain', on); c.res.on('close', on); });
    });
    for await (const e of exportSpace(db, files, c.p[0]!, access.filter(c.actor.user))) if (e.file) await zip.file(e.path, files.open(e.file.id), e.file.size, e.at); else await zip.text(e.path, e.text!, e.at);
    await zip.end();
    c.res.end();
  });
  on('POST', '/api/spaces/:id/import', async (c) => {
    const parent = c.url.searchParams.get('parent');
    if (parent) access.page(c.actor, parent, 2); else access.needSpace(c.actor, c.p[0]!, 2);
    const from = join(waiting, `${newId(16)}.zip`);
    try { await store(c.req, from, Math.max(maxUpload, MAX_IMPORT)); } catch (e) { rmSync(from, { force: true }); throw e; }
    const job = startJob(c.actor.user.id, (say) => importZip(db, pages, files, { ...c.actor, via: 'import' }, c.p[0]!, parent, from, say).finally(() => rmSync(from, { force: true })));
    return c.url.searchParams.has('later') ? { job: job.id } : job.wait;
  });
  on('GET', '/api/jobs/:id', (c) => {
    const j = jobs.get(c.p[0]!);
    if (!j || j.user !== c.actor.user.id) throw notFound('That job');
    return { done: j.done, total: j.total, ended: !!j.ended, result: j.result, error: j.error };
  });

  // pages
  on('POST', '/api/pages', async (c) => { const b = await json(c); return { id: pages.create(c.actor, { space: String(b.space ?? ''), parent: b.parent, title: b.title, body: typeof b.body === 'string' ? b.body : '', icon: typeof b.icon === 'string' ? b.icon : '', from: b.from, fromTemplate: b.fromTemplate === true, locale: typeof b.locale === 'string' ? b.locale.slice(0, 35) : undefined, timeZone: typeof b.timeZone === 'string' ? b.timeZone.slice(0, 64) : undefined, files: (page, body) => files.copyInto(c.actor, page, body) }) }; });
  on('GET', '/api/pages/:id', (c) => { const p = pages.read(c.actor, c.p[0]!); if (c.actor.via === 'web' && !p.trashedAt) pages.visited(c.actor, p.id); return p; });
  on('PATCH', '/api/pages/:id', async (c) => { pages.details(c.actor, c.p[0]!, await json(c)); return { ok: true }; });
  on('PUT', '/api/pages/:id/body', async (c) => { const b = await json(c); if (typeof b.body !== 'string') throw new Fail(400, 'Send the page text as "body".'); pages.write(c.actor, c.p[0]!, () => b.body, typeof b.note === 'string' ? b.note.slice(0, 500) : ''); return { ok: true }; });
  on('POST', '/api/pages/:id/task', async (c) => {
    const b = await json(c);
    pages.write(c.actor, c.p[0]!, (now) => { const next = setTask(now, Number(b.index), flag(b.on), typeof b.text === 'string' ? b.text : undefined); if (next === null) throw new Fail(409, 'The page has changed since you opened it. Try again.'); return next; });
    return { ok: true };
  });
  on('POST', '/api/pages/:id/move', async (c) => { const b = await json(c); pages.move(c.actor, c.p[0]!, { space: b.space, parent: b.parent ?? null, before: b.before ?? null }); return { ok: true }; });
  on('DELETE', '/api/pages/:id', (c) => { pages.trash(c.actor, c.p[0]!); return { ok: true }; });
  on('POST', '/api/pages/:id/restore', (c) => { pages.restore(c.actor, c.p[0]!); return { ok: true }; });
  on('DELETE', '/api/pages/:id/forever', (c) => { full(c.actor); files.remove(pages.erase(c.actor, c.p[0]!)); return { ok: true }; });
  on('GET', '/api/pages/:id/limits', (c) => pages.limits(c.actor, c.p[0]!));
  on('PUT', '/api/pages/:id/limits', async (c) => ({ links: pages.setLimits(c.actor, c.p[0]!, await json(c), c.ip) }));
  on('POST', '/api/pages/:id/check', (c) => { pages.stamp(c.actor, c.p[0]!); return { ok: true }; });
  on('PUT', '/api/pages/:id/star', async (c) => {
    access.page(c.actor, c.p[0]!);
    if (flag((await json(c)).on)) db.run('INSERT OR IGNORE INTO stars VALUES (?, ?)', c.actor.user.id, c.p[0]!); else db.run('DELETE FROM stars WHERE user_id = ? AND page_id = ?', c.actor.user.id, c.p[0]!);
    return { ok: true };
  });
  on('PUT', '/api/pages/:id/follow', async (c) => {
    access.page(c.actor, c.p[0]!);
    if (flag((await json(c)).on)) db.run('INSERT OR IGNORE INTO follows VALUES (?, ?)', c.actor.user.id, c.p[0]!); else db.run('DELETE FROM follows WHERE user_id = ? AND page_id = ?', c.actor.user.id, c.p[0]!);
    return { ok: true };
  });
  on('GET', '/api/pages/:id/branch', (c) => pages.branch(c.actor, c.p[0]!, c.url.searchParams.get('below') === '1'));
  on('GET', '/api/pages/:id/history', (c) => pages.history(c.actor, c.p[0]!, Number(c.url.searchParams.get('before')) || undefined));
  on('GET', '/api/pages/:id/history/:rev', (c) => pages.version(c.actor, c.p[0]!, Number(c.p[1])));
  on('POST', '/api/pages/:id/history/:rev', (c) => { pages.goBack(c.actor, c.p[0]!, Number(c.p[1])); return { ok: true }; });
  on('DELETE', '/api/pages/:id/history/:rev', (c) => { full(c.actor); pages.dropVersion(c.actor, c.p[0]!, Number(c.p[1])); return { ok: true }; });
  on('POST', '/api/pages/:id/files', async (c) => {
    const f = await files.receive(c.actor, c.p[0]!, c.url.searchParams.get('name') ?? 'file', c.req, maxUpload);
    pages.finder.now(c.p[0]!);
    return f;
  });
  on('GET', '/api/pages/:id/comments', (c) => pages.comments(c.actor, c.p[0]!));
  on('POST', '/api/pages/:id/comments', async (c) => ({ id: pages.comment(c.actor, c.p[0]!, await json(c)) }));
  on('PUT', '/api/comments/:id/react', async (c) => { const b = await json(c); pages.react(c.actor, c.p[0]!, b.emoji, flag(b.on)); return { ok: true }; });
  on('PATCH', '/api/comments/:id', async (c) => { pages.changeComment(c.actor, c.p[0]!, await json(c)); return { ok: true }; });
  on('DELETE', '/api/comments/:id', (c) => { pages.changeComment(c.actor, c.p[0]!, null); return { ok: true }; });
  on('GET', '/api/pages/:id/suggestions', (c) => pages.suggestions(c.actor, c.p[0]!));
  on('POST', '/api/pages/:id/suggestions', async (c) => { const b = await json(c); if (typeof b.body !== 'string') throw new Fail(400, 'Send the page text as "body".'); return { id: pages.suggest(c.actor, { page: c.p[0]!, body: b.body, note: b.note }) }; });
  on('POST', '/api/suggestions/:id/:decision', (c) => { if (c.p[1] !== 'accept' && c.p[1] !== 'decline') throw notFound('That suggestion'); return { page: pages.decide(c.actor, c.p[0]!, c.p[1] === 'accept') }; });

  on('POST', '/api/ask', async (c) => {
    limit(`ask:${c.actor.user.id}`, 60);
    const b = await json(c);
    const before = Array.isArray(b.before) ? b.before.filter((x: any) => typeof x?.q === 'string' && typeof x?.a === 'string') : [];
    await ask(db, readers, c.actor, goodText(b.question, 'Question', 2000), before, c.res);
  });

  // chat apps and webhooks
  on('GET', '/api/hooks', (c) => { access.admin(c.actor); return db.all<any>('SELECT h.id, h.kind, h.name, h.events, h.last_at at, h.last_result result, h.space_id space, s.name space_name, s.private FROM hooks h LEFT JOIN spaces s ON s.id = h.space_id ORDER BY h.created_at').map((h) => ({ ...h, space_name: h.private && !access.space(c.actor.user, h.space) ? 'A private space' : h.space_name, events: h.events.split(',') })); });
  const hookUrl = (given: unknown): string => {
    let url: URL;
    try { url = new URL(String(given)); } catch { throw new Fail(400, 'That address does not look right.'); }
    if (!/^https?:$/.test(url.protocol)) throw new Fail(400, 'That address does not look right.');
    return url.href;
  };
  const hookEvents = (given: unknown): string => {
    const events = HOOK_EVENTS.filter((e) => Array.isArray(given) && given.includes(e));
    if (!events.length) throw new Fail(400, 'Choose at least one thing to send.');
    return events.join(',');
  };
  on('POST', '/api/hooks', async (c) => {
    access.admin(c.actor);
    noteAddress(c);
    const b = await json(c);
    if (!['slack', 'mattermost', 'discord', 'teams', 'webhook'].includes(b.kind)) throw new Fail(400, 'Choose where to send messages.');
    const url = hookUrl(b.url);
    const events = hookEvents(b.events);
    if (b.space) access.needSpace(c.actor, b.space, 3);
    const key = b.kind === 'webhook' ? secret('whsec_') : '';
    const id = newId();
    db.run('INSERT INTO hooks (id, kind, name, url, secret, space_id, events, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', id, b.kind, goodText(b.name, 'Name', 60), url, key, b.space || null, events, Date.now());
    log(db, c.actor, 'hook.created', `${b.name} (${b.kind})`, c.ip);
    return { id, secret: key };
  });
  on('PATCH', '/api/hooks/:id', async (c) => {
    access.admin(c.actor);
    const b = await json(c);
    const h = db.get<any>('SELECT id, kind, name, url, space_id, events FROM hooks WHERE id = ?', c.p[0]!);
    if (!h) throw notFound('That');
    // Otherwise an admin could send the news of a private space to an address of their own.
    if (h.space_id && access.space(c.actor.user, h.space_id) < 3) throw new Fail(403, 'This connection is about a space that you do not manage. Ask someone who does.');
    const next = {
      name: b.name === undefined ? h.name : goodText(b.name, 'Name', 60),
      events: b.events === undefined ? h.events : hookEvents(b.events),
      space: b.space === undefined ? h.space_id : b.space || null,
      url: b.url ? hookUrl(b.url) : h.url,
    };
    if (next.space && next.space !== h.space_id) access.needSpace(c.actor, next.space, 3);
    const changed = [next.name !== h.name && 'name', next.events !== h.events && 'events', next.space !== h.space_id && 'space', next.url !== h.url && 'address'].filter(Boolean);
    if (!changed.length) return { ok: true };
    db.run('UPDATE hooks SET name = ?, events = ?, space_id = ?, url = ? WHERE id = ?', next.name, next.events, next.space, next.url, h.id);
    // What the old address answered says nothing about the new one.
    if (next.url !== h.url) db.run("UPDATE hooks SET last_at = NULL, last_result = '' WHERE id = ?", h.id);
    log(db, c.actor, 'hook.changed', `${next.name} (${h.kind}): ${changed.join(', ')}`, c.ip);
    return { ok: true };
  });
  on('POST', '/api/hooks/:id/test', async (c) => {
    access.admin(c.actor);
    limit(`hooktest:${c.actor.user.id}`, 20);
    const h = db.get<any>('SELECT id, kind, url, secret FROM hooks WHERE id = ?', c.p[0]!);
    if (!h) throw notFound('That');
    const result = await hooks.post(h, message(h.kind, { event: 'changed', page: '', title: 'A test from Wikeep', space: db.setting('team') ?? '', who: c.actor.user.name, via: 'web', text: '', at: Date.now() }, home()));
    db.run('UPDATE hooks SET last_at = ?, last_result = ? WHERE id = ?', Date.now(), result, h.id);
    if (result !== 'ok') throw new Fail(502, result);
    return { ok: true };
  });
  on('DELETE', '/api/hooks/:id', (c) => { access.admin(c.actor); db.run('DELETE FROM hooks WHERE id = ?', c.p[0]!); log(db, c.actor, 'hook.removed', '', c.ip); return { ok: true }; });
  anyone('POST', '/api/slack/command', async (c) => { limit(`slack:${c.ip}`, 600); return slackCommand(readers, db.setting('slackSecret') ?? '', c.req.headers, (await read(c.req, 100_000)).toString('utf8'), home()); });

  // running the wiki
  const hidden = (o: any, ...keys: string[]) => ({ ...o, ...Object.fromEntries(keys.flatMap((k) => [[k, undefined], [`${k}Set`, !!o[k]]])) });
  on('GET', '/api/admin', (c) => {
    access.admin(c.actor);
    const isOwner = c.actor.user.role === 'owner';
    return {
      copies: { ...copies.settings, have: copies.list(), where: copies.where, busy: !!copies.busy, trouble: copies.trouble, away: copies.away.on ? { ...copies.awayState, sending: copies.sending, to: `${new URL(copies.away.endpoint).host}/${copies.away.bucket}` } : null },
      ...(isOwner ? { away: { ...hidden(copies.away, 'secret', 'phrase'), fixed: !!awayFromEnv(process.env) }, base: home(), baseFixed: !!opts.publicUrl, mail: hidden(mail.settings, 'password'), sso: signOn.list().map((p) => hidden(p, 'clientSecret')), ssoOnly: ssoOnly(), directory: hidden(directory(), 'bindPassword'), ask: hidden(db.json('ask', NO_ASK), 'key'), slack: !!db.setting('slackSecret'), css: db.setting('css') ?? '', plugins: plugins.list(), rules: people.rules, scim: { on: scim.on, address: `${home()}/scim/v2` } } : {}),
      counts: db.get('SELECT (SELECT count(*) FROM pages WHERE trashed_at IS NULL) pages, (SELECT count(*) FROM users WHERE disabled = 0) people, (SELECT count(*) FROM files) files, (SELECT coalesce(sum(size), 0) FROM files) bytes, (SELECT count(*) FROM revisions) versions, (SELECT count(DISTINCT user_id) FROM visits WHERE at > ?) active', Date.now() - 30 * DAY),
    };
  });
  const text = (v: unknown, max = 500) => String(v ?? '').trim().slice(0, max);
  const loopback = () => /^(127\.|::1$)/.test((server.address() as { address: string } | null)?.address ?? '127.');
  const reach = () => { const wifi = network.address; const way = tunnel.address ? 'internet' : wifi || !loopback() ? 'wifi' : 'here'; return { reach: way, address: tunnel.address || wifi, found: !!tunnel.address || tunnel.found(), possible: !opts.publicUrl, always: !loopback() }; };
  /** Opens the wiki to this computer only, to the network it is in, or to the internet. */
  async function setReach(to: string) {
    if (!['here', 'wifi', 'internet'].includes(to)) throw new Fail(400, 'Choose who can reach the wiki.');
    if (opts.publicUrl) throw new Fail(400, 'This wiki has an address already.');
    const { port } = server.address() as { port: number };
    if (to === 'internet') await tunnel.open(port).catch((e) => { throw new Fail(502, (e as Error).message); }); else tunnel.close();
    if (to === 'wifi' && loopback()) await network.open(port).catch((e) => { network.close(); throw new Fail(400, (e as Error).message); }); else network.close();
    // The network stays open after a restart. The internet has to be opened anew, because its link is new too.
    db.setSetting('reach', to === 'wifi' ? 'wifi' : 'here');
    return reach();
  }
  on('GET', '/api/admin/reach', (c) => { owner(c.actor); return reach(); });
  on('PUT', '/api/admin/reach', async (c) => {
    owner(c.actor);
    const to = String((await json(c)).reach);
    const now = await setReach(to);
    log(db, c.actor, 'reach', to, c.ip);
    return now;
  });
  on('GET', '/api/admin/health', (c) => { access.admin(c.actor); return health.look(); });
  on('PUT', '/api/admin/:part', async (c) => {
    const part = c.p[0]!;
    // Links for a new password go out through the mail server and start with the address, so whoever sets those could open any account.
    if (part === 'copies' || part === 'copynow') access.admin(c.actor); else owner(c.actor);
    noteAddress(c);
    const b = await json(c);
    let made = '';
    const address = (v: unknown, local = true) => { const t = text(v); let u: URL; try { u = new URL(t); } catch { throw new Fail(400, 'That address does not look right.'); } if (!/^https?:$/.test(u.protocol) || (!local && u.protocol !== 'https:' && !/^(localhost|127\.|\[::1\])/.test(u.hostname))) throw new Fail(400, 'That address must start with https://'); return t.replace(/\/+$/, ''); };
    if (part === 'base') db.setSetting('base', new URL(address(b.base)).origin);
    else if (part === 'mail') {
      const old = mail.settings;
      const next: MailSettings = { host: text(b.host), port: Number(b.port) || 587, secure: flag(b.secure), user: text(b.user), password: b.password ? String(b.password) : text(b.host) === old.host ? old.password : '', from: text(b.from) };
      if (next.host && !/^[\w.-]+$/.test(next.host)) throw new Fail(400, 'That server name does not look right.');
      if (next.host && !/@/.test(next.from)) throw new Fail(400, 'Say which address emails come from.');
      db.setSetting('mail', JSON.stringify(next.host ? next : NO_MAIL));
    } else if (part === 'mailtest') {
      await mail.send(c.actor.user.email, 'A test from Wikeep', ['If you can read this, email works.']).catch((e) => { throw new Fail(502, `The email was not sent: ${String(e.message).slice(0, 200)}`); });
    } else if (part === 'copies') {
      const keep = Number(b.keep);
      if (!Number.isInteger(keep) || keep < 1 || keep > 365) throw new Fail(400, 'Keep between 1 and 365 copies.');
      db.setSetting('copies', JSON.stringify({ daily: flag(b.daily), keep }));
    } else if (part === 'copynow') await copies.make().catch((e) => { throw new Fail(500, `The copy failed: ${(e as Error).message}`); });
    else if (part === 'rules') {
      const old = people.rules;
      const days = Number(b.signOutDays ?? old.signOutDays);
      if (!Number.isInteger(days) || days < 1 || days > 365) throw new Fail(400, 'Choose between 1 and 365 days.');
      const next: Rules = {
        twoStep: b.twoStep === undefined ? old.twoStep : flag(b.twoStep), signOutDays: days, publicLinks: b.publicLinks === undefined ? old.publicLinks : flag(b.publicLinks),
        trashDays: b.trashDays === undefined ? old.trashDays : [0, 30, 90, 365].includes(b.trashDays) ? b.trashDays : 0,
        spaces: b.spaces === undefined ? old.spaces : b.spaces === 'admins' ? 'admins' : 'everyone', exports: b.exports === undefined ? old.exports : b.exports === 'managers' ? 'managers' : 'readers',
      };
      // Nobody should lock themselves out of their own settings.
      if (next.twoStep && !old.twoStep && c.actor.way === 'password' && !mine(c.actor.user.id).twoStep) throw new Fail(400, 'Turn on two-step sign-in for yourself first.');
      db.setSetting('rules', JSON.stringify(next));
      pages.emit({ type: 'spaces' });
    } else if (part === 'away') {
      if (awayFromEnv(process.env)) throw new Fail(400, 'This is set where the wiki is started, so it can only be changed there.');
      const old = db.json<Away>('away', NO_AWAY);
      const endpoint = flag(b.on) || text(b.endpoint) ? address(b.endpoint) : '';
      const next: Away = { on: flag(b.on), endpoint, region: text(b.region, 60) || 'us-east-1', bucket: text(b.bucket, 100), folder: text(b.folder, 100).replace(/^\/+|\/+$/g, ''), keyId: text(b.keyId, 200), secret: b.secret ? String(b.secret).trim() : endpoint === old.endpoint ? old.secret : '', phrase: flag(b.unlock) ? '' : b.phrase ? String(b.phrase) : old.phrase, keep: Math.min(3650, Math.max(1, Math.round(Number(b.keep)) || 30)) };
      if (next.on) {
        if (!next.bucket || !next.keyId || !next.secret) throw new Fail(400, 'The bucket, the key and its secret are all needed.');
        if (next.phrase && next.phrase.length < 10) throw new Fail(400, 'Use at least 10 characters.');
        await copies.test(next).catch((e) => { throw new Fail(400, (e as Error).message); });
      }
      db.setSetting('away', JSON.stringify(next));
      if (!next.on) db.run("DELETE FROM settings WHERE key = 'awayState'");
    } else if (part === 'updates') {
      db.setSetting('updates', flag(b.on) ? '1' : '0');
      if (flag(b.on)) await health.askForUpdate().catch(() => { throw new Fail(502, 'GitHub did not answer. It is tried again tomorrow.'); });
    } else if (part === 'scim') {
      if (flag(b.on)) { made = secret('wks_'); db.setSetting('scimKey', sha(made)); } else db.run("DELETE FROM settings WHERE key = 'scimKey'");
    } else if (part === 'sso') {
      const old = signOn.list();
      const list: Provider[] = (Array.isArray(b.list) ? b.list : []).slice(0, 10).map((p: any) => {
        const was = old.find((x) => x.id === p.id);
        const kind = p.kind === 'github' ? 'github' : 'oidc';
        const issuer = kind === 'github' ? '' : address(p.issuer, false);
        const clientSecret = p.clientSecret ? String(p.clientSecret).trim() : was && was.issuer === issuer && was.kind === kind ? was.clientSecret : '';
        if (!text(p.clientId) || !clientSecret) throw new Fail(400, 'The client ID and secret are both needed.');
        return { id: was?.id ?? newId(6), name: goodText(p.name, 'Name', 40), kind, issuer, clientId: text(p.clientId), clientSecret, join: flag(p.join), trustEmail: flag(p.trustEmail), groups: kind === 'oidc' ? text(p.groups, 60) : '', domains: (Array.isArray(p.domains) ? p.domains : []).map((d: any) => text(d, 100).replace(/^@/, '').toLowerCase()).filter(Boolean) } as Provider;
      });
      for (const p of list) if (p.kind === 'oidc') await signOn.discover(p.issuer).catch(() => { throw new Fail(400, `Could not find a sign-in provider at ${p.issuer}`); });
      db.setSetting('sso', JSON.stringify({ list }));
      db.setSetting('ssoOnly', flag(b.only) && list.length ? '1' : '0');
    } else if (part === 'directory') {
      const old = directory();
      const next: Directory = { on: flag(b.on), url: text(b.url), bindDn: text(b.bindDn), bindPassword: b.bindPassword ? String(b.bindPassword) : text(b.url) === old.url ? old.bindPassword : '', base: text(b.base), loginAttr: text(b.loginAttr, 60) || 'uid', emailAttr: text(b.emailAttr, 60) || 'mail', nameAttr: text(b.nameAttr, 60) || 'cn', groupAttr: text(b.groupAttr, 60), startTls: flag(b.startTls), join: flag(b.join) };
      if (next.on && (!/^ldaps?:\/\/[^/]+$/.test(next.url) || !next.base)) throw new Fail(400, 'Give an address like ldaps://directory.example.com and the place to look for people.');
      for (const a of [next.loginAttr, next.emailAttr, next.nameAttr, next.groupAttr || 'memberOf']) if (!/^[\w-]+$/.test(a)) throw new Fail(400, 'Field names can only have letters, numbers and dashes.');
      db.setSetting('directory', JSON.stringify(next));
    } else if (part === 'ask') {
      const old = db.json<AskSettings>('ask', NO_ASK);
      const url = text(b.url) ? address(b.url) : '';
      db.setSetting('ask', JSON.stringify(url ? { url, model: goodText(b.model, 'Model', 100), key: b.key ? String(b.key).trim() : url === old.url ? old.key : '' } : NO_ASK));
      pages.emit({ type: 'spaces' });
    } else if (part === 'slack') db.setSetting('slackSecret', text(b.secret, 200));
    else if (part === 'css') { if (String(b.css ?? '').length > 100_000) throw new Fail(413, 'That is too long.'); db.setSetting('css', String(b.css ?? '')); pages.emit({ type: 'spaces' }); } else throw notFound('That setting');
    if (!['mailtest', 'copynow'].includes(part)) log(db, c.actor, 'settings.changed', part, c.ip);
    return made ? { ok: true, key: made } : { ok: true };
  });
  on('POST', '/api/plugins', async (c) => { owner(c.actor); const id = plugins.add(await read(c.req, 25 * 1024 * 1024)); log(db, c.actor, 'plugin.added', id, c.ip); return { id }; });
  on('PATCH', '/api/plugins/:id', async (c) => { owner(c.actor); const yes = flag((await json(c)).on); plugins.set(c.p[0]!, yes); log(db, c.actor, yes ? 'plugin.on' : 'plugin.off', c.p[0]!, c.ip); return { ok: true }; });
  on('DELETE', '/api/plugins/:id', (c) => { owner(c.actor); plugins.remove(c.p[0]!); log(db, c.actor, 'plugin.removed', c.p[0]!, c.ip); return { ok: true }; });
  anyone('GET', '/plugins/:id/[\\w-]+\\.(js|css|svg|png)', (c) => {
    const name = c.url.pathname.split('/').pop()!;
    const body = plugins.file(c.p[0]!, name);
    if (!body) throw notFound('That file');
    c.res.writeHead(200, { 'content-type': MIME[extname(name)]!, 'content-length': body.length, 'cache-control': c.url.searchParams.has('v') ? 'public, max-age=31536000, immutable' : 'no-cache' }).end(body);
  });
  anyone('GET', '/custom.css', (c) => { c.res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': c.url.searchParams.has('v') ? 'public, max-age=31536000, immutable' : 'no-cache' }).end(db.setting('css') ?? ''); });

  // finding things
  on('GET', '/api/search', (c) => { const q = c.url.searchParams; return readers.search(c.actor, q.get('q') ?? '', { space: q.get('space') ?? undefined, tag: q.get('tag') ?? undefined, limit: Number(q.get('limit')) || 20 }); });
  on('GET', '/api/home', (c) => ({ ...pages.home(c.actor), toRead: work.toRead(c.actor.user) }));
  on('POST', '/api/search/missed', async (c) => { const q = String((await json(c)).q ?? ''); limit(`missed:${c.actor.user.id}`, 60); if (q.trim() && !(await readers.search(c.actor, q, { limit: 1 })).length) work.missed(q); return { ok: true }; });
  on('GET', '/api/tasks', (c) => { const q = c.url.searchParams; return work.tasks(c.actor, { who: q.get('who') ?? '', done: q.get('done') === '1', space: q.get('space') ?? undefined }); });
  on('GET', '/api/list', (c) => { const q = c.url.searchParams; return work.pagesFor(c.actor, { under: q.get('under') ?? undefined, space: q.get('space') ?? undefined, tag: q.get('tag') ?? undefined, sort: q.get('sort') ?? undefined, limit: Number(q.get('limit')) || undefined }); });
  on('GET', '/api/spaces/:id/insights', (c) => work.insights(c.actor, c.p[0]!));
  on('GET', '/api/pages/:id/ask', (c) => work.readers(c.actor, c.p[0]!));
  on('GET', '/api/pages/:id/ask/csv', (c) => {
    const readers = work.readers(c.actor, c.p[0]!);
    if (!readers) throw notFound('That request');
    // Quoting protects CSV structure, but not spreadsheet formulas. Prefix
    // formula starters (even behind whitespace/control marks) as text.
    const cell = (v: string) => `"${(/^[\s\p{Cc}\p{Cf}]*[=+\-@]/u.test(v) || /^[\t\r\n]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`;
    const rows = readers.people.map((p) => [p.name, p.at === null ? 'Pending' : 'Confirmed', p.at === null ? '' : new Date(p.at).toISOString()].map(cell).join(','));
    c.res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': 'attachment; filename="readers.csv"' });
    c.res.end('\ufeffName,State,Time\r\n' + rows.map((row) => row + '\r\n').join(''));
  });
  on('PUT', '/api/pages/:id/ask', async (c) => { const b = await json(c); work.ask(c.actor, c.p[0]!, b.off === true ? null : b, c.ip); return { ok: true }; });
  on('POST', '/api/pages/:id/confirm', (c) => { work.confirm(c.actor, c.p[0]!); return { ok: true }; });
  on('POST', '/api/pages/:id/suggest', async (c) => { const b = await json(c); if (typeof b.body !== 'string') throw new Fail(400, 'Send the new text of the page.'); return { id: pages.suggest(c.actor, { page: c.p[0]!, body: b.body, note: text(b.note, 500) }) }; });
  on('GET', '/api/care', (c) => readers.care(c.actor));
  on('GET', '/api/templates', (c) => {
    const can = access.filter(c.actor.user);
    return db.all(`SELECT p.id, p.title, p.icon FROM pages p INDEXED BY pages_templates WHERE p.is_template = 1 AND p.trashed_at IS NULL AND ${can.sql} ORDER BY p.title`, ...can.args);
  });
  on('GET', '/api/templates/:id', (c) => {
    const page = access.page(c.actor, c.p[0]!);
    if (!page.is_template) throw notFound();
    return { body: live.text(page.id) };
  });
  on('GET', '/api/notices', (c) => pages.notices(c.actor.user));
  on('PATCH', '/api/notices/:id', async (c) => {
    const { read } = await json(c);
    if (typeof read !== 'boolean') throw new Fail(400, 'Choose read or unread.');
    pages.markNotice(c.actor, c.p[0]!, read);
    return { ok: true };
  });
  on('POST', '/api/notices/read', (c) => { pages.readNotices(c.actor); return { ok: true }; });
  on('POST', '/api/pages/:id/notices/read', (c) => ({ changed: pages.readNotices(c.actor, c.p[0]!) }));
  on('GET', '/api/stream', (c) => {
    full(c.actor);
    c.res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    c.res.write('retry: 2000\n\n');
    events.add(c.res, c.actor.user.id, c.actor.session ?? '');
  });

  // public links
  on('GET', '/api/pages/:id/shares', (c) => {
    access.page(c.actor, c.p[0]!, 2);
    return db.all<any>('SELECT s.id, s.subpages, s.password, s.expires_at expires, s.created_at at, u.name by FROM shares s LEFT JOIN users u ON u.id = s.created_by WHERE s.page_id = ? AND (s.expires_at IS NULL OR s.expires_at > ?) ORDER BY s.created_at DESC', c.p[0]!, Date.now()).map((s) => ({ ...s, subpages: !!s.subpages, password: !!s.password, link: `${c.base}/s/${s.id}` }));
  });
  const shareEnd = (at: unknown) => { const now = Date.now(); if (!(Number.isInteger(at) && Number(at) > now && Number(at) <= now + 3650 * DAY)) throw new Fail(400, 'Choose a day in the next ten years.'); return Number(at); };
  on('POST', '/api/pages/:id/shares', async (c) => {
    full(c.actor);
    if (!people.rules.publicLinks) throw new Fail(403, 'Public links are switched off for this wiki.');
    const page = access.page(c.actor, c.p[0]!, 2);
    const b = await json(c);
    const days = b.days ? Number(b.days) : null;
    if (days !== null && !(days > 0 && days <= 3650)) throw new Fail(400, 'Choose between 1 and 3650 days.');
    const ends = b.ends != null ? shareEnd(b.ends) : days ? Date.now() + days * DAY : null;
    const password = b.password ? await hashPassword(goodText(b.password, 'Password', 200, 4)) : null;
    const id = secret().slice(0, 24);
    db.run('INSERT INTO shares VALUES (?, ?, ?, ?, ?, ?, ?)', id, page.id, flag(b.subpages) ? 1 : 0, password, ends, c.actor.user.id, Date.now());
    log(db, c.actor, 'share.created', pages.publicName(page), c.ip);
    return { link: `${outside(c)}/s/${id}` };
  });
  on('PATCH', '/api/shares/:id', async (c) => {
    full(c.actor);
    const ends = shareEnd((await json(c)).ends);
    if (!people.rules.publicLinks) throw new Fail(403, 'Public links are switched off for this wiki.');
    const s = db.get<any>('SELECT page_id, expires_at FROM shares WHERE id = ?', c.p[0]!);
    if (!s) throw notFound('That link');
    const page = access.page(c.actor, s.page_id, 2);
    if (s.expires_at !== null && s.expires_at <= Date.now()) throw new Fail(409, 'This link has ended. Make a new one.');
    db.run('UPDATE shares SET expires_at = ? WHERE id = ?', ends, c.p[0]!);
    log(db, c.actor, 'share.changed', pages.publicName(page), c.ip);
    return { ends };
  });
  on('DELETE', '/api/shares/:id', (c) => {
    full(c.actor);
    const s = db.get<any>('SELECT page_id FROM shares WHERE id = ?', c.p[0]!);
    if (!s) throw notFound('That link');
    const page = access.page(c.actor, s.page_id, 2, true);
    db.run('DELETE FROM shares WHERE id = ?', c.p[0]!);
    log(db, c.actor, 'share.removed', pages.publicName(page), c.ip);
    return { ok: true };
  });

  /** Shows that this browser gave the right password. The password of a link never changes, so its id is enough. */
  const shareProof = (s: any) => createHmac('sha256', signingKey).update(`share:${s.id}`).digest('base64url');
  const openShare = (req: IncomingMessage, id: string, checkLock = true) => {
    const s = db.get<any>('SELECT s.*, p.space_id, p.guard FROM shares s JOIN pages p ON p.id = s.page_id WHERE s.id = ? AND (s.expires_at IS NULL OR s.expires_at > ?) AND p.trashed_at IS NULL', id, Date.now());
    if (!s || !people.rules.publicLinks) throw new Fail(404, 'This link has expired or was turned off.');
    if (checkLock && s.password) {
      const given = Buffer.from(cookies(req)[`wk_share_${id}`] ?? '');
      const want = Buffer.from(shareProof(s));
      if (given.length !== want.length || !timingSafeEqual(given, want)) throw new Fail(401, 'This page needs a password.');
    }
    return s;
  };
  /** The shared page and what is inside it, but never a page inside that only some people may open. */
  const SHARED = 'WITH RECURSIVE d(id) AS (SELECT ? UNION SELECT p.id FROM pages p JOIN d ON p.parent_id = d.id WHERE p.trashed_at IS NULL AND p.guard IS ?)';
  const inShare = (s: any, pageId: string) => pageId === s.page_id || (!!s.subpages && !!db.get(`${SHARED} SELECT 1 FROM d WHERE id = ?`, s.page_id, s.guard, pageId));
  anyone('GET', '/api/shared/:id', (c) => {
    limit(`shared:${c.ip}`, 600);
    const s = openShare(c.req, c.p[0]!);
    const id = c.url.searchParams.get('page') || s.page_id;
    if (!inShare(s, id)) throw notFound();
    const p = db.get<any>('SELECT id, title, icon, updated_at FROM pages WHERE id = ? AND trashed_at IS NULL', id);
    if (!p) throw notFound();
    const tree = s.subpages ? db.all<any>(`${SHARED} SELECT p.id, p.title, p.icon, p.parent_id parent FROM d CROSS JOIN pages p ON p.id = d.id ORDER BY p.position, p.n`, s.page_id, s.guard).map((x) => ({ ...x, parent: x.id === s.page_id ? null : x.parent })) : [];
    return { team: db.setting('team'), ...look(), root: s.page_id, tree, page: { id: p.id, title: p.title, icon: p.icon, updatedAt: p.updated_at, body: live.text(p.id) } };
  });
  anyone('POST', '/api/shared/:id', async (c) => {
    limit(`share:${c.p[0]}:${c.ip}`, 10);
    limit(`share:${c.p[0]}`, 100);
    const s = openShare(c.req, c.p[0]!, false);
    if (s.password && !(await checkPassword(String((await json(c)).password ?? ''), s.password))) throw new Fail(401, 'That password is not right.');
    if (s.password) setCookie(c, `wk_share_${s.id}`, shareProof(s), 1);
    return { ok: true };
  });

  const sendFile = (c: Ctx, id: string) => {
    const f = files.info(id)!;
    if (!files.exists(id)) throw notFound('That file');
    const inline = /^(image|video|audio)\//.test(f.type) || f.type === 'application/pdf';
    const headers: Record<string, string | number> = {
      'content-type': f.type, 'cache-control': 'private, max-age=31536000, immutable', 'accept-ranges': 'bytes',
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      // A file someone uploaded must never be able to run code as this site.
      'content-security-policy': f.type === 'application/pdf' ? "default-src 'none'; object-src 'self'; frame-ancestors 'self'" : "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'self'",
    };
    if (c.req.headers['if-none-match'] === `"${id}"`) { c.res.writeHead(304).end(); return; }
    headers.etag = `"${id}"`;
    // If the browser kept a part of an older file, it gets the whole new one.
    const same = [undefined, headers.etag].includes(c.req.headers['if-range'] as string | undefined);
    const part = c.req.method === 'GET' && same ? byteRange(c.req.headers.range, f.size) : null;
    if (part === 'outside') { c.res.writeHead(416, { 'content-range': `bytes */${f.size}` }).end(); return; }
    if (part) c.res.writeHead(206, { ...headers, 'content-length': part.end - part.start + 1, 'content-range': `bytes ${part.start}-${part.end}/${f.size}` });
    else c.res.writeHead(200, { ...headers, 'content-length': f.size });
    if (c.req.method === 'HEAD') { c.res.end(); return; }
    pipeline(files.open(id, part ?? undefined), c.res, () => {}); // closes the file too when the browser stops early
  };
  on('GET', '/files/:id/.*', (c) => { const f = files.info(c.p[0]!); if (!f) throw notFound('That file'); access.page(c.actor, f.page_id, 1, true); sendFile(c, f.id); });
  anyone('GET', '/s/:share/files/:id/.*', (c) => { const s = openShare(c.req, c.p[0]!); const f = files.info(c.p[1]!); if (!f || !inShare(s, f.page_id)) throw notFound('That file'); sendFile(c, f.id); });

  anyone('POST', '/mcp', async (c) => {
    const askForKey = () => { limit(`mcp:${c.ip}`, 300); c.res.setHeader('www-authenticate', 'Bearer'); };
    let a: Actor | null;
    try { a = identify(c.req); } catch (e) { askForKey(); throw e; }
    if (!a || a.via !== 'api') {
      askForKey();
      throw new Fail(401, 'Send an access key from Settings as "Authorization: Bearer <key>".');
    }
    let msg: unknown;
    try { msg = JSON.parse((await read(c.req, 8 * 1024 * 1024)).toString('utf8')); } catch (e) { if (e instanceof Fail) throw e; msg = null; }
    const out = await mcp.handle({ ...a, via: 'ai' }, c.req.headers, msg, c.base);
    if (out.body) c.res.writeHead(out.status, { 'content-type': 'application/json' }).end(JSON.stringify(out.body)); else c.res.writeHead(out.status).end();
  });
  for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) anyone(m, '/scim/v2/.*', async (c) => {
    c.res.setHeader('content-type', 'application/scim+json');
    const say = (status: number, body?: object) => { c.res.writeHead(status, { 'cache-control': 'no-store' }).end(body ? JSON.stringify(body) : undefined); };
    const refuse = (status: number, detail: string) => say(status, { schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], status: String(status), detail });
    if (!scim.allowed(c.req.headers.authorization)) { limit(`scim:${c.ip}`, 100); c.res.setHeader('www-authenticate', 'Bearer'); return refuse(401, 'The key is missing or wrong.'); }
    let body: any = {};
    const raw = await read(c.req, 8 * 1024 * 1024);
    if (raw.length) try { body = JSON.parse(raw.toString('utf8')); } catch { return refuse(400, 'That is not valid JSON.'); }
    if (!body || typeof body !== 'object') return refuse(400, 'Send a JSON object.');
    const a = scim.handle(m, c.url.pathname.slice('/scim/v2'.length), c.url.searchParams, body, home());
    if (a.location) c.res.setHeader('location', a.location);
    say(a.status, a.body);
  });
  anyone('GET', '/robots.txt', (c) => { c.res.writeHead(200, { 'content-type': 'text/plain' }).end('User-agent: *\nDisallow: /\n'); });
  for (const m of ['GET', 'DELETE']) anyone(m, '/mcp', (c) => { c.res.writeHead(405, { allow: 'POST' }).end(); });

  // ---------- the app's own files ----------
  const packed = new Map<string, { type: string; raw: Buffer; br?: Buffer; gz?: Buffer }>();
  const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
  const asset = (path: string) => {
    let a = packed.get(path);
    if (!a) {
      const file = normalize(join(opts.publicDir, path));
      if (!file.startsWith(normalize(opts.publicDir) + sep) || !existsSync(file) || !statSync(file).isFile()) return null;
      const raw = readFileSync(file);
      const type = MIME[extname(file)] ?? 'application/octet-stream';
      a = { type, raw };
      if (/text|json|svg/.test(type) && raw.length > 1000) {
        a.br = brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 6, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } });
        a.gz = gzipSync(raw);
      }
      packed.set(path, a);
    }
    return a;
  };
  const sendAsset = (req: IncomingMessage, res: ServerResponse, path: string, forever: boolean) => {
    const a = asset(path);
    if (!a) return false;
    const accepts = String(req.headers['accept-encoding'] ?? '');
    const [body, coding] = a.br && /\bbr\b/.test(accepts) ? [a.br, 'br'] : a.gz && /\bgzip\b/.test(accepts) ? [a.gz, 'gzip'] : [a.raw, ''];
    res.writeHead(200, { 'content-type': a.type, 'content-length': body.length, vary: 'accept-encoding', 'cache-control': forever ? 'public, max-age=31536000, immutable' : 'no-cache', ...(coding ? { 'content-encoding': coding } : {}) });
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  };

  const ipOf = (req: IncomingMessage) => (fromAfar(req) && String(req.headers['cf-connecting-ip'] ?? '').trim()) || (opts.trustProxy && String(req.headers['x-forwarded-for'] ?? '').split(',').pop()?.trim()) || req.socket.remoteAddress || '';

  /** Answers with JSON, packed when it is long enough to be worth it. */
  async function sendJson(req: IncomingMessage, res: ServerResponse, value: unknown) {
    const ready = value instanceof Ready ? value : null;
    const text = ready ? ready.text : JSON.stringify(value);
    const head = { 'content-type': 'application/json', 'cache-control': 'no-store' };
    if (text.length < 1400 || !/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) { res.writeHead(200, head).end(text); return; }
    const body = ready ? (ready.packed ??= gzipSync(text)) : text.length < 60_000 ? gzipSync(text, { level: 2 }) : await promisify<string, object, Buffer>(gzip)(text, { level: 2 });
    if (!res.destroyed) res.writeHead(200, { ...head, 'content-encoding': 'gzip', 'content-length': body.length, vary: 'accept-encoding' }).end(body);
  }

  /** Requests that are meant to take long, so they are no sign of trouble. */
  const SLOW = /^\/(api\/(stream|ask|import|admin|sso)|mcp)\b|\/(export|files|import|print)\b/;
  async function answer(req: IncomingMessage, res: ServerResponse) {
    const began = performance.now();
    let route = 'other';
    let who = '';
    res.once('close', () => {
      const ms = performance.now() - began;
      if (route !== '/api/stream') metrics.answered(req.method ?? 'GET', route, res.statusCode, ms);
      const path = (req.url ?? '').split('?')[0]!;
      if (opts.logRequests) report.info(`${req.method} ${path} ${res.statusCode} ${Math.round(ms)} ms`, { method: req.method, route, status: res.statusCode, ms: Math.round(ms), ip: ipOf(req), ...(who ? { user: who } : {}) });
      else if (ms > 3000 && res.writableFinished && !SLOW.test(route)) report.info(`Slow: ${req.method} ${route} took ${(ms / 1000).toFixed(1)} s`, { route, ms: Math.round(ms) });
    });
    if (!opts.trustProxy && req.headers['x-forwarded-for'] && !fromAfar(req)) health.proxySeen = true;
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'same-origin');
    res.setHeader('content-security-policy', CSP);
    res.setHeader('cross-origin-opener-policy', 'same-origin');
    res.setHeader('cross-origin-resource-policy', 'same-origin');
    res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    res.setHeader('x-robots-tag', 'noindex, nofollow');
    if (isHttps(req)) res.setHeader('strict-transport-security', 'max-age=31536000');
    let url: URL;
    try { url = new URL(req.url ?? '/', 'http://x'); } catch { res.writeHead(400).end(); return; }
    const method = req.method ?? 'GET';
    const isApi = url.pathname.startsWith('/api/') || url.pathname === '/mcp';
    try {
      db.look();
      if (method !== 'GET' && method !== 'HEAD' && !sameSite(req)) throw new Fail(403, 'That request came from another website.');
      for (const r of routes) {
        if (r.method !== method && !(method === 'HEAD' && r.head)) continue;
        const m = r.test.exec(url.pathname);
        if (!m) continue;
        route = r.path;
        const actor = r.open ? null : identify(req);
        who = actor?.user.id ?? '';
        if (!r.open && !actor) throw new Fail(401, 'Sign in to continue.');
        if (actor && mustTwoStep(actor) && !/^\/api\/me\/two-step(\/start)?$/.test(url.pathname)) throw new Fail(403, 'Set up two-step sign-in first.');
        if (actor?.key) pace(res, actor.key);
        if (actor?.renew) res.appendHeader('set-cookie', `${COOKIE}=${actor.renew}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${people.rules.signOutDays * 86400}${isHttps(req) ? '; Secure' : ''}`);
        if (actor?.scope === 'read' && method !== 'GET' && method !== 'HEAD') throw new Fail(403, 'This access key can only read.');
        const out = await r.run({ req, res, url, p: m.slice(1), actor: actor!, ip: ipOf(req), base: baseUrl(req) });
        if (!res.headersSent && !res.writableEnded) {
          await sendJson(req, res, out ?? { ok: true });
        }
        return;
      }
      if (isApi) throw new Fail(404, 'There is nothing at this address.');
      if (method !== 'GET' && method !== 'HEAD') throw new Fail(405, 'That does not work here.');
      if (url.pathname !== '/' && url.pathname !== '/index.html' && sendAsset(req, res, url.pathname.slice(1), url.pathname.startsWith('/app/'))) { route = 'app files'; return; }
      if (/\.\w{2,5}$/.test(url.pathname) || !sendAsset(req, res, 'index.html', false)) throw new Fail(404, 'There is nothing at this address.');
    } catch (e) {
      // They closed the tab or lost their connection. Nobody is left to answer.
      if (/^(ECONNRESET|ERR_STREAM_PREMATURE_CLOSE|EPIPE)$/.test((e as any)?.code)) { res.destroy(); return; }
      // A full or failing disk is not the visitor's fault, and not a mystery either.
      const known = e instanceof Fail ? e : /database or disk is full|disk I\/O error|readonly database|ENOSPC|EROFS/.test((e as Error)?.message) ? new Fail(507, 'The server cannot save this right now. Its disk may be full.') : null;
      // The person gets a short code, and whoever runs the wiki finds the whole story in the log under it.
      const ref = known ? undefined : randomBytes(3).toString('hex');
      if (known !== e) report.problem(`${method} ${route} did not work${ref ? ` (${ref})` : ''}.`, e, { route, ...(ref ? { ref } : {}) });
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(known?.status ?? 500, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: known?.message ?? 'Something went wrong on the server. The details are in its log.', ref }));
    }
  }

  const server: Server = createServer((req, res) => { void answer(req, res); });
  // A slow connection may take as long as it needs for a large file. Only one that has gone quiet is closed.
  server.requestTimeout = 0;
  server.headersTimeout = 90_000;
  server.setTimeout(600_000);
  // Proxies keep connections open for a minute or so. If we close first, someone gets an error for no reason.
  server.keepAliveTimeout = 85_000;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const refuse = (line: string) => { socket.end(`HTTP/1.1 ${line}\r\nconnection: close\r\n\r\n`); };
    socket.on('error', () => socket.destroy());
    const news = req.url === '/api/stream';
    const id = /^\/live\/([a-z0-9]+)$/.exec(req.url ?? '')?.[1];
    if (!id && !news) return refuse('404 Not Found');
    if (!req.headers.origin || !sameSite(req)) return refuse('403 Forbidden');
    db.look();
    let actor: Actor | null = null;
    try { actor = identify(req); } catch { /* a key that has ended */ }
    if (!actor || actor.scope !== 'full' || mustTwoStep(actor)) return refuse('401 Unauthorized');
    if (news) {
      // The same news as from GET /api/stream, for connections that hold back an answer until it is complete.
      sockets.handleUpgrade(req, socket, head, (ws) => events.add({ write: (text) => ws.send(text), end: () => ws.close(), destroy: () => ws.terminate(), on: (_e, run) => ws.on('close', run), get writableLength() { return ws.bufferedAmount; } }, actor.user.id, actor.session ?? ''));
      return;
    }
    if (!id) return;
    try { access.page(actor, id); } catch { return refuse('404 Not Found'); }
    sockets.handleUpgrade(req, socket, head, (ws) => { try { live.join(ws, actor, id); } catch { ws.close(1011); } });
  });

  const network = new Network(server, opts.nearby);

  return {
    server, tunnel, setReach, setupCode, needsSetup: empty, pages, access, live, hooks, work,
    async close() {
      tunnel.close();
      network.close();
      timers.forEach(clearInterval);
      clearTimeout(firstReminder);
      live.stop();
      pages.stop();
      await readers.stop();
      events.stop();
      metrics.stop();
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      db.close();
    },
  };
}
