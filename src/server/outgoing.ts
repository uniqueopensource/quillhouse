import { createHmac, timingSafeEqual } from 'node:crypto';
import { createTransport } from 'nodemailer';
import { type Actor, Fail, type People, type User } from './core.ts';
import type { Db } from './db.ts';
import type { Pages } from './pages.ts';
import type { Readers } from './readers.ts';
import * as report from './report.ts';

// ---------- email ----------

export interface MailSettings { host: string; port: number; secure: boolean; user: string; password: string; from: string }
export const NO_MAIL: MailSettings = { host: '', port: 587, secure: false, user: '', password: '', from: '' };

const html = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export class Mail {
  /** What went wrong with the last email, until one can be sent again. */
  trouble = '';
  /** Who an email could not be sent to, when to try again, how often each notice was in an email that failed, and whether only their email was refused. */
  late = new Map<string, { at: number; tries: Map<number, number>; refused: boolean }>();
  constructor(private db: Db) {}
  get settings() { return this.db.json('mail', NO_MAIL); }
  get on() { return !!this.settings.host && !!this.settings.from; }

  async send(to: string, subject: string, lines: string[], button?: { text: string; url: string }, footer = '') {
    const m = this.settings;
    if (!this.on) throw new Fail(400, 'Email is not set up.');
    // Once the server has the whole message and then goes silent, nobody can know whether it will deliver it.
    let handedOver = false;
    const quiet = () => {};
    const logger = { trace: quiet, debug: quiet, warn: quiet, error: quiet, fatal: quiet, info: (e: { tnx?: string }) => { if (e.tnx === 'message') handedOver = true; } };
    const t = createTransport({ logger, host: m.host, port: m.port, secure: m.secure, ...(m.user ? { auth: { user: m.user, pass: m.password } } : {}), connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000 });
    try {
      await t.sendMail({
        from: m.from, to, subject,
        text: [...lines, ...(button ? ['', `${button.text}: ${button.url}`] : []), ...(footer ? ['', '--', footer] : [])].join('\n'),
        html: `<!DOCTYPE html><html><body style="margin:0;padding:32px 16px;background:#f4f4f2;font:16px/1.6 Inter,Helvetica,Arial,sans-serif;color:#151515"><div style="max-width:520px;margin:0 auto;padding:32px;background:#fff;border:1px solid #dcdcd8;border-radius:8px">${lines.map((l) => (l ? `<p style="margin:0 0 14px">${html(l)}</p>` : '')).join('')}${button ? `<p style="margin:24px 0 0"><a href="${html(button.url)}" style="display:inline-block;padding:12px 20px;border-radius:3px;background:#151515;color:#fff;font-weight:600;text-decoration:none">${html(button.text)}</a></p>` : ''}${footer ? `<p style="margin:26px 0 0;font-size:13px;color:#626260">${html(footer)}</p>` : ''}</div></body></html>`,
      });
      this.trouble = '';
      // The server works again, so whoever was waiting for that does not have to wait longer.
      for (const l of this.late.values()) if (!l.refused) l.at = 0;
    } catch (e) {
      this.trouble = (e as Error).message;
      const { code, responseCode } = e as { code?: string; responseCode?: number };
      throw Object.assign(e as Error, { refused: code === 'EENVELOPE' || code === 'EMESSAGE', mayArrive: handedOver && !responseCode });
    } finally { t.close(); }
  }
}

const SAY: Record<string, (who: string, title: string) => string> = {
  mention: (w, t) => `${w} mentioned you on “${t}”`, reply: (w, t) => `${w} replied to you on “${t}”`, comment: (w, t) => `${w} commented on “${t}”`,
  suggestion: (w, t) => `${w} suggested an edit to “${t}”`, changed: (w, t) => `${w} changed “${t}”, which you follow`, due: (_w, t) => `It is time to check that “${t}” is still correct`,
  task: (w, t) => `${w} gave you a task on “${t}”`, taskdue: (_w, t) => `A task for you on “${t}” is due`, read: (w, t) => `${w} asks you to read “${t}”`,
  accepted: (w, t) => `${w} accepted your suggestion for “${t}”`, declined: (w, t) => `${w} declined your suggestion for “${t}”`,
};

/** Emails people about notices they have not seen, a few minutes later and all in one message. What could not be sent is tried again five more times. */
export async function mailNotices(db: Db, pages: Pages, people: People, mail: Mail, base: string, wait = 180_000, now = Date.now()) {
  if (!mail.on) return;
  const waiting = db.all<{ user_id: string }>('SELECT DISTINCT n.user_id FROM notices n INDEXED BY notices_waiting JOIN users u ON u.id = n.user_id WHERE n.read = 0 AND n.mailed = 0 AND n.at < ? AND u.email_notices = 1 AND u.disabled = 0', now - wait);
  for (const { user_id } of waiting) {
    const late = mail.late.get(user_id);
    if (late && late.at > now) continue;
    const user = people.byId(user_id)!;
    // Access is checked again now: a title must not reach someone who has since lost the page.
    const list = pages.notices(user).filter((n) => !n.read && !n.mailed);
    // Before sending, so that nobody gets an email twice when the wiki stops halfway.
    db.run('UPDATE notices SET mailed = 1 WHERE user_id = ? AND read = 0', user_id);
    mail.late.delete(user_id);
    if (!list.length) continue;
    const say = (n: (typeof list)[number]) => (SAY[n.kind] ?? ((_w: string, t: string) => t))(n.who?.name ?? 'Someone', n.title);
    const lines = list.slice(0, 15).map((n) => say(n) + (n.note ? `: ${n.note}` : ''));
    if (list.length > 15) lines.push(`And ${list.length - 15} more.`);
    try {
      await mail.send(user.email, say(list[0]!), lines, { text: list.length === 1 ? 'Open the page' : 'See them all', url: list.length === 1 ? `${base}/p/${list[0].page}` : `${base}/notices` }, 'You can turn these emails off in Settings.');
    } catch (e) {
      const { message, refused, mayArrive } = e as Error & { refused: boolean; mayArrive: boolean };
      const tries = new Map<number, number>();
      if (!mayArrive) for (const n of list) { const before = late?.tries.get(n.id) ?? 0; if (before < 5) tries.set(n.id, before + 1); }
      for (const id of tries.keys()) db.run('UPDATE notices SET mailed = 0 WHERE id = ?', id);
      if (tries.size) mail.late.set(user_id, { at: now + 60_000 * 4 ** (Math.max(...tries.values()) - 1), tries, refused });
      report.problem(`Could not email ${user.email}: ${message}. ${tries.size ? 'It is tried again later.' : mayArrive ? 'It may still arrive, so it is not sent again.' : 'It was tried six times and is not sent again.'}`);
      // With the server in trouble nobody else's email gets through either, and waiting for each would hold up the messages to chat apps.
      if (!refused) return;
    }
  }
}

// ---------- chat apps and webhooks ----------

export type HookEvent = 'created' | 'changed' | 'comment' | 'suggestion' | 'due';
export const HOOK_EVENTS: HookEvent[] = ['created', 'changed', 'comment', 'suggestion', 'due'];
interface Happening { event: HookEvent; page: string; title: string; space: string; who: string; via: string; text: string; at: number }

const TELL: Record<HookEvent, string> = { created: 'added', changed: 'changed', comment: 'commented on', suggestion: 'suggested an edit to', due: 'It is time to check' };

export function message(kind: string, h: Happening, url: string): object {
  const who = `${h.who}${h.via === 'ai' ? ' (using AI)' : ''}`;
  const lead = h.event === 'due' ? `${TELL.due} ` : `${who} ${TELL[h.event]} `;
  const extra = h.text.replace(/\s+/g, ' ').slice(0, 300);
  if (kind === 'slack' || kind === 'mattermost') {
    // Escaping keeps a page title from pinging a whole channel.
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/@(?=(here|channel|all|everyone)\b)/g, '@\u200b');
    const link = kind === 'slack' ? `<${url}|${esc(h.title).replace(/\|/g, '¦')}>` : `[${esc(h.title).replace(/[[\]]/g, '')}](${url})`;
    return { text: `${esc(lead)}${link} in ${esc(h.space)}${extra ? `\n> ${esc(extra)}` : ''}` };
  }
  if (kind === 'discord') return { content: `${lead}**[${h.title.replace(/[[\]*]/g, '')}](<${url}>)** in ${h.space}${extra ? `\n> ${extra}` : ''}`.slice(0, 1900), allowed_mentions: { parse: [] } };
  if (kind === 'teams') {
    const md = (s: string) => s.replace(/([\\*_[\]()#])/g, '\\$1');
    return { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4', body: [{ type: 'TextBlock', wrap: true, text: `${md(lead)}[${md(h.title)}](${url}) in ${md(h.space)}` }, ...(extra ? [{ type: 'TextBlock', wrap: true, isSubtle: true, text: md(extra) }] : [])] } }] };
  }
  return { event: `page.${h.event}`, at: new Date(h.at).toISOString(), page: { id: h.page, title: h.title, url }, space: h.space, person: h.who, using_ai: h.via === 'ai', text: h.text };
}

export class Hooks {
  constructor(private db: Db, private base: () => string) {}

  /** Queues a message for every hook that wants it. Private spaces are only sent where someone chose that space by name. */
  happened(event: HookEvent, pageId: string, who: string, via: string, text = '') {
    const p = this.db.get<any>('SELECT p.title, p.space_id, p.guard, s.name space, s.private FROM pages p JOIN spaces s ON s.id = p.space_id WHERE p.id = ?', pageId);
    // A page that only some people can open is never told to a whole channel.
    if (!p || p.guard || via === 'import') return;
    for (const h of this.db.all<any>('SELECT id, events, space_id FROM hooks WHERE space_id = ? OR (space_id IS NULL AND ? = 0)', p.space_id, p.private)) {
      if (!h.events.split(',').includes(event)) continue;
      const data: Happening = { event, page: pageId, title: p.title, space: p.space, who, via, text, at: Date.now() };
      if (event === 'changed') {
        // People type for a while. Send one message when they are done, not one per pause.
        const waiting = this.db.all<{ id: number; event: string }>('SELECT id, event FROM outbox WHERE hook_id = ? AND tries = 0', h.id).find((o) => { const e = JSON.parse(o.event) as Happening; return e.page === pageId && (e.event === 'changed' || e.event === 'created'); });
        if (waiting) { this.db.run('UPDATE outbox SET due_at = ? WHERE id = ?', Date.now() + 120_000, waiting.id); continue; }
      }
      this.db.run('INSERT INTO outbox (hook_id, event, due_at) VALUES (?, ?, ?)', h.id, JSON.stringify(data), Date.now() + (event === 'changed' || event === 'created' ? 120_000 : 0));
    }
  }

  async flush(now = Date.now()) {
    for (const o of this.db.all<any>('SELECT o.id, o.event, o.tries, h.id hook, h.kind, h.url, h.secret FROM outbox o JOIN hooks h ON h.id = o.hook_id WHERE o.due_at <= ? ORDER BY o.id LIMIT 50', now)) {
      const h = JSON.parse(o.event) as Happening;
      const p = this.db.get<{ title: string; trashed_at: number | null; guard: string | null }>('SELECT title, trashed_at, guard FROM pages WHERE id = ?', h.page);
      if (!p || p.trashed_at || p.guard) { this.db.run('DELETE FROM outbox WHERE id = ?', o.id); continue; }
      h.title = p.title;
      const result = await this.post(o, message(o.kind, h, `${this.base()}/p/${h.page}`));
      this.db.run('UPDATE hooks SET last_at = ?, last_result = ? WHERE id = ?', Date.now(), result, o.hook);
      if (result === 'ok' || o.tries >= 5) this.db.run('DELETE FROM outbox WHERE id = ?', o.id);
      else this.db.run('UPDATE outbox SET tries = tries + 1, due_at = ? WHERE id = ?', Date.now() + 60_000 * 4 ** o.tries, o.id);
    }
  }

  async post(h: { url: string; secret: string; kind: string }, body: object): Promise<string> {
    const text = JSON.stringify(body);
    const at = String(Math.floor(Date.now() / 1000));
    try {
      const r = await fetch(h.url, {
        method: 'POST', body: text, signal: AbortSignal.timeout(10_000), redirect: 'error',
        headers: { 'content-type': 'application/json', 'user-agent': 'wikeep', ...(h.kind === 'webhook' ? { 'x-wikeep-time': at, 'x-wikeep-signature': `sha256=${createHmac('sha256', h.secret).update(`${at}.${text}`).digest('hex')}` } : {}) },
      });
      return r.ok ? 'ok' : `The other side answered ${r.status}`;
    } catch (e) { return (e as Error).name === 'TimeoutError' ? 'The other side did not answer in time' : 'Could not connect'; }
  }
}

/** Answers "/wiki some words" typed in Slack. Only finds pages in spaces that are open to the whole team. */
export async function slackCommand(readers: Readers, secret: string, headers: Record<string, any>, raw: string, base: string): Promise<object> {
  const time = String(headers['x-slack-request-timestamp'] ?? '');
  const want = Buffer.from(`v0=${createHmac('sha256', secret).update(`v0:${time}:${raw}`).digest('hex')}`);
  const given = Buffer.from(String(headers['x-slack-signature'] ?? ''));
  if (!secret || Math.abs(Date.now() / 1000 - Number(time)) > 300 || given.length !== want.length || !timingSafeEqual(given, want)) throw new Fail(401, 'That request did not come from Slack.');
  const q = (new URLSearchParams(raw).get('text') ?? '').trim();
  if (!q) return { response_type: 'ephemeral', text: 'Type some words to look for, like: `/wiki holiday policy`' };
  const team: Actor = { via: 'api', scope: 'read', user: { id: '', email: '', name: 'Slack', role: 'member', color: '', disabled: 0, created_at: 0 } as User };
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const found = await readers.search(team, q, { limit: 5 });
  return { response_type: 'ephemeral', text: found.length ? found.map((f) => `*<${base}/p/${f.id}|${esc(f.title).replace(/\|/g, '¦')}>*\n${esc(f.hit.text)}`).join('\n\n') : `No page matches “${esc(q)}”.` };
}
