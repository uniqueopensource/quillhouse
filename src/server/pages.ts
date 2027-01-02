import { applyPatch, createTwoFilesPatch, parsePatch } from 'diff';
import { type Access, type Actor, Fail, type PageRow, People, type User, dayIn, goodText, knownZone, log, notFound } from './core.ts';
import { type Db, LIST, marks, newId } from './db.ts';
import { type Live, MAX_BODY, type SaveOptions } from './live.ts';
import { Search } from './search.ts';
import { Versions } from './versions.ts';
import { type Fresh, freshness, pageLinks, withoutCode } from '../shared/text.ts';

/** Something changed that open browsers may be showing. Who is told is worked out at the moment of telling, because that can change too. */
export type Event =
  | { type: 'tree'; space: string; pages?: string[] } // without a list of pages, anything in the space may have changed
  | { type: 'page' | 'presence' | 'comments'; page: string }
  | { type: 'suggestions'; space: string; page: string | null }
  | { type: 'spaces' }
  | { type: 'notices'; user: string };

interface Linking { id: string; title: string; icon: string }
export interface TreeNode { id: string; parent: string | null; at: number; title: string; icon: string; fresh: Fresh; template: boolean; closed: 0 | 1 | 2 }
type Whole = { made: number; nodes: TreeNode[]; guards: Map<string, string>; ready?: Ready };
/** An answer that was already made for someone else. */
export class Ready { packed?: Buffer; constructor(readonly text: string) {} }

const SESSION = 10 * 60_000; // edits by one person within this window are one history entry
const TOGETHER = 30_000; // people who type this close to each other share one
const PERSON = (alias: string, col: string) => `(SELECT json_object('id', u.id, 'name', u.name, 'color', u.color) FROM users u WHERE u.id = ${alias}.${col})`;
const person = (json: string | null) => (json ? JSON.parse(json) as { id: string; name: string; color: string } : null);
const NODE = 'id, parent_id, position, title, icon, review_days, checked_at, created_at, is_template, closed, guard';
const node = (p: any, now: number): TreeNode => ({ id: p.id, parent: p.parent_id, at: p.position, title: p.title, icon: p.icon, fresh: freshness(p, now).state, template: !!p.is_template, closed: p.closed });

/** Fills {{date}} and {{name}} in a template, leaving code as it is. The date is in the person's language and time zone. */
function fillTemplate(body: string, name: string, locale?: string, timeZone?: string): string {
  let date: string;
  try { date = new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone }).format(new Date()); }
  catch { date = new Intl.DateTimeFormat(undefined, { dateStyle: 'long' }).format(new Date()); }
  let out = ''; let at = 0;
  for (const m of withoutCode(body).matchAll(/\{\{ ?(date|name) ?\}\}/g)) { out += body.slice(at, m.index) + (m[1] === 'date' ? date : name); at = m.index + m[0].length; }
  return out + body.slice(at);
}

export class Pages {
  emit: (e: Event) => void = () => {};
  /** Told about things that other services may want to hear of. */
  happened: (event: 'created' | 'changed' | 'comment' | 'suggestion' | 'due', page: string, who: string, via: string, text?: string) => void = () => {};
  /** Whether someone asked this person to read a page. */
  asked: (actor: Actor, id: string) => unknown = () => null;
  readonly finder: Search;
  readonly versions: Versions;
  private live: Live;
  private people: People;
  private trees = new Map<string, Whole>();
  private seen = new Map<string, [user: string, page: string, at: number]>();
  private seenTimer: NodeJS.Timeout | undefined;
  private name(id: string | null) { return (id && this.people.byId(id)?.name) || 'Someone'; }

  /** Without `live` it can only answer questions, which is all the reading thread does. */
  constructor(private db: Db, private access: Access, live: Live | null) {
    this.finder = new Search(db, access);
    this.versions = new Versions(db);
    this.people = new People(db);
    this.live = live!;
    if (!live) return;
    live.onSaved = (id, body, by, opts) => this.saved(id, body, by, opts);
    live.onClosed = (id) => this.finder.settled(id);
    live.onPresence = (id) => this.emit({ type: 'presence', page: id });
    this.finder.start();
  }
  stop() { this.versions.stop(); this.finder.stop(); this.storeVisits(); }

  private treeChanged(space: string, pages?: string[]) {
    this.db.after(() => this.trees.delete(space));
    this.emit({ type: 'tree', space, ...(pages && pages.length <= 200 ? { pages } : {}) });
  }

  // ---------- reading ----------

  private whole(space: string): Whole {
    let t = this.trees.get(space);
    // Pages come due for a check as time passes, so the list is made again now and then.
    if (!t || Date.now() - t.made > 600_000) {
      const now = Date.now();
      const rows = this.db.all<any>(`SELECT ${NODE} FROM pages WHERE space_id = ? AND trashed_at IS NULL ORDER BY position, n`, space);
      t = { made: now, nodes: rows.map((p) => node(p, now)), guards: new Map(rows.filter((p) => p.guard).map((p) => [p.id, p.guard])) };
      if (this.trees.size > 500) this.trees.clear();
      this.trees.set(space, t);
    }
    return t;
  }
  tree(actor: Actor, space: string): TreeNode[] {
    this.access.needSpace(actor, space, 1);
    const { nodes, guards } = this.whole(space);
    const { views } = this.access.reach(actor.user);
    return guards.size ? nodes.filter((n) => { const g = guards.get(n.id); return !g || views.has(g); }) : nodes;
  }
  /** The list as an answer. While no page in it is limited, everyone gets the same one, so it is only made once. */
  treeAnswer(actor: Actor, space: string): Ready | TreeNode[] {
    const nodes = this.tree(actor, space);
    const t = this.whole(space);
    return t.guards.size ? nodes : (t.ready ??= new Ready(JSON.stringify(nodes)));
  }
  /** The current place and name of a few pages, for browsers that already have the rest of the list. */
  nodes(space: string, ids: string[]) {
    const now = Date.now();
    return this.db.all<any>(`SELECT ${NODE} FROM pages WHERE id IN ${LIST} AND space_id = ? AND trashed_at IS NULL`, JSON.stringify(ids), space).map((p) => ({ node: node(p, now), guard: p.guard as string | null }));
  }

  /** The chain of pages above this one, nearest last. */
  above(parent: string | null): { id: string; title: string; icon: string }[] {
    if (!parent) return [];
    return this.db.all<any>(`WITH RECURSIVE up(id, parent_id, title, icon, d) AS (
      SELECT id, parent_id, title, icon, 0 FROM pages WHERE id = ? UNION ALL
      SELECT p.id, p.parent_id, p.title, p.icon, d + 1 FROM pages p JOIN up ON p.id = up.parent_id WHERE d < 100)
      SELECT id, title, icon FROM up ORDER BY d DESC`, parent);
  }

  read(actor: Actor, id: string) {
    const p = this.access.page(actor, id, 1, true);
    const level = this.access.level(actor.user, p);
    const space = this.db.get<any>('SELECT id, name, icon FROM spaces WHERE id = ?', p.space_id);
    const who = this.db.get<any>(`SELECT ${PERSON('p', 'created_by')} a, ${PERSON('p', 'updated_by')} b, ${PERSON('p', 'owner_id')} c FROM pages p WHERE p.id = ?`, id)!;
    const body = this.live.text(id);
    return {
      id: p.id, title: p.title, icon: p.icon, body, space, parent: p.parent_id, above: this.above(p.parent_id),
      template: !!p.is_template, canEdit: level >= 2, canManage: level >= 3, trashedAt: p.trashed_at, closed: p.guard ? 2 : p.lock ? 1 : 0,
      createdAt: p.created_at, createdBy: person(who.a), updatedAt: p.updated_at, updatedBy: person(who.b), updatedVia: p.updated_via,
      owner: person(who.c), reviewDays: p.review_days, checkedAt: p.checked_at, fresh: freshness(p),
      stamps: this.db.all<any>(`SELECT s.at, ${PERSON('s', 'user_id')} who FROM stamps s WHERE page_id = ? ORDER BY id DESC LIMIT 6`, id).map((s) => ({ at: s.at, who: person(s.who) })),
      tags: this.db.all<{ tag: string }>('SELECT tag FROM tags WHERE page_id = ? ORDER BY tag', id).map((t) => t.tag),
      starred: !!this.db.get('SELECT 1 FROM stars WHERE user_id = ? AND page_id = ?', actor.user.id, id),
      following: !!this.db.get('SELECT 1 FROM follows WHERE user_id = ? AND page_id = ?', actor.user.id, id),
      seenBy: this.db.get<{ c: number }>('SELECT count(*) c FROM visits WHERE page_id = ?', id)!.c,
      files: this.db.all<any>('SELECT id, name, size, created_at at FROM files WHERE page_id = ? ORDER BY created_at DESC LIMIT 200', id),
      linkedFrom: this.linkedFrom(actor, p), links: this.wikiLinks(actor, p.space_id, body),
      editing: this.live.editors(id),
      openComments: this.db.get<{ c: number }>('SELECT count(*) c FROM comments WHERE page_id = ? AND thread_id IS NULL AND resolved = 0', id)!.c,
      openSuggestions: this.db.get<{ c: number }>("SELECT count(*) c FROM suggestions WHERE page_id = ? AND status = 'open'", id)!.c,
      ask: this.asked(actor, id),
    };
  }
  /** Notes that someone opened a page. Kept in memory for a moment, so reading does not cost a write to the disk each time. */
  visited(actor: Actor, id: string) {
    this.seen.set(`${actor.user.id} ${id}`, [actor.user.id, id, Date.now()]);
    this.seenTimer ??= setTimeout(() => this.storeVisits(), 3000);
  }
  private storeVisits() {
    clearTimeout(this.seenTimer);
    this.seenTimer = undefined;
    const list = [...this.seen.values()];
    if (!list.length) return;
    try {
      // A page or person may have been deleted in the meantime, so each row checks that both are still there.
      this.db.tx(() => { for (const [user, page, at] of list) this.db.run('INSERT INTO visits SELECT ?, id, ? FROM pages WHERE id = ? AND EXISTS (SELECT 1 FROM users WHERE id = ?) ON CONFLICT DO UPDATE SET at = excluded.at', user, at, page, user); });
      this.seen.clear();
    } catch (e) { if (this.seen.size > 50_000) this.seen.clear(); this.seenTimer = setTimeout(() => this.storeVisits(), 30_000); void e; }
  }

  private linkedFrom(actor: Actor, page: PageRow) {
    const [can, x] = [this.access.filter(actor.user), this.access.filter(actor.user, 1, 'x')];
    // [[C# guide]] belongs to the page with that title. Only when there is none, it belongs to the page "C".
    const now = this.db.all<Linking>(`SELECT p.id, p.title, p.icon FROM (SELECT from_id FROM links WHERE to_id = ? UNION SELECT from_id FROM links WHERE to_id IS NULL AND whole = ? COLLATE NOCASE
        UNION SELECT k.from_id FROM links k WHERE k.to_id IS NULL AND k.to_title = ? COLLATE NOCASE AND (k.whole IS NULL OR NOT EXISTS (SELECT 1 FROM pages x WHERE x.title = k.whole COLLATE NOCASE AND x.trashed_at IS NULL AND ${unindexed(x.sql, 'x')})
          AND NOT EXISTS (SELECT 1 FROM old_titles o CROSS JOIN pages x ON x.id = o.page_id WHERE o.title = k.whole AND x.trashed_at IS NULL AND ${unindexed(x.sql, 'x')}))) l CROSS JOIN pages p ON p.id = l.from_id
      WHERE p.id <> ? AND p.trashed_at IS NULL AND ${can.sql} ORDER BY p.title LIMIT 50`, page.id, page.title, page.title, ...x.args, ...x.args, page.id, ...can.args);
    // A link with an old title counts when it still leads here, and not to another page that has that title now.
    const old = this.db.all<Linking & { space: string; wanted: string; whole: string | null }>(`SELECT DISTINCT p.id, p.title, p.icon, p.space_id space, k.to_title wanted, k.whole FROM old_titles o CROSS JOIN links k ON k.to_id IS NULL AND (k.to_title = o.title COLLATE NOCASE OR k.whole = o.title COLLATE NOCASE) CROSS JOIN pages p ON p.id = k.from_id
      WHERE o.page_id = ? AND p.id <> ? AND p.trashed_at IS NULL AND ${unindexed(can.sql)} ORDER BY p.title LIMIT 500`, page.id, page.id, ...can.args)
      .filter((l) => this.leads(actor, l.space, { title: l.wanted, whole: l.whole ?? undefined })?.id === page.id);
    return [...new Map([...now, ...old].map((l) => [l.id, { id: l.id, title: l.title, icon: l.icon }])).values()].sort((a, b) => (a.title < b.title ? -1 : 1)).slice(0, 50);
  }

  /** Where each [[Page title]] in this page leads, for this reader. */
  private wikiLinks(actor: Actor, space: string, body: string): Record<string, string | null> {
    const out: Record<string, string | null> = {};
    if (body.includes('[[')) for (const l of pageLinks(body)) {
      const to = this.leads(actor, space, l);
      if (to?.whole) out[l.whole!.toLowerCase()] = to.id;
      else if (l.title) out[l.title.toLowerCase()] = to?.id ?? null;
    }
    return out;
  }
  private leads(actor: Actor, space: string, l: { title?: string; whole?: string }): { id: string; whole: boolean } | undefined {
    const whole = l.whole && this.byTitle(actor, l.whole, space);
    const to = whole || (l.title && this.byTitle(actor, l.title, space));
    return to ? { id: to.id, whole: !!whole } : undefined;
  }

  /** The page with this title. In each space, a page that has the title now comes before one that had it earlier, and the last one that had it before the others. */
  private byTitle(actor: Actor, title: string, space: string): { id: string } | undefined {
    const can = this.access.filter(actor.user);
    const may = `p.trashed_at IS NULL AND ${unindexed(can.sql)}`;
    return this.db.get<{ id: string }>(`SELECT id FROM (SELECT p.id, p.space_id, 0 old, p.n k FROM pages p WHERE p.title = ? COLLATE NOCASE AND ${may}
      UNION ALL SELECT p.id, p.space_id, 1, -o.at FROM old_titles o CROSS JOIN pages p ON p.id = o.page_id WHERE o.title = ? AND ${may}) ORDER BY space_id = ? DESC, old, k LIMIT 1`, title, ...can.args, title, ...can.args, space);
  }

  search(actor: Actor, q: string, opts: { space?: string; tag?: string; limit?: number } = {}) {
    return this.finder.find(actor, q, opts).map((r) => ({ ...r, above: this.above(r.parent).map((a) => a.title) }));
  }
  related(actor: Actor, question: string, limit: number) { return this.finder.related(actor, question, limit); }

  /** A page and everything under it, in reading order, for printing and presenting. */
  branch(actor: Actor, id: string, below: boolean) {
    const top = this.access.page(actor, id);
    const can = this.access.filter(actor.user);
    const out: { id: string; title: string; icon: string; depth: number; body: string; links: Record<string, string | null> }[] = [];
    const walk = (p: any, depth: number) => {
      if (out.length >= 500) return;
      const body = this.live.text(p.id);
      out.push({ id: p.id, title: p.title, icon: p.icon, depth, body, links: this.wikiLinks(actor, top.space_id, body) });
      if (below) for (const c of this.db.all<any>(`SELECT p.id, p.title, p.icon FROM pages p WHERE p.parent_id = ? AND p.trashed_at IS NULL AND ${unindexed(can.sql)} ORDER BY p.position, p.n`, p.id, ...can.args)) walk(c, depth + 1);
    };
    walk(top, 0);
    return { space: this.db.get<any>('SELECT name FROM spaces WHERE id = ?', top.space_id)!.name, updatedAt: top.updated_at, pages: out };
  }

  /** Every page in a space and the links between them. */
  map(actor: Actor, spaceId: string) {
    const pages = this.tree(actor, spaceId).slice(0, 1500).map((p) => ({ id: p.id, title: p.title, icon: p.icon, parent: p.parent }));
    const here = new Set(pages.map((p) => p.id));
    const old = (name: string) => `(SELECT x.id FROM old_titles o CROSS JOIN pages x ON x.id = o.page_id WHERE l.to_id IS NULL AND o.title = l.${name} AND x.space_id = p.space_id AND x.trashed_at IS NULL ORDER BY o.at DESC LIMIT 1)`;
    const links = this.db.all<any>(`SELECT DISTINCT l.from_id a, coalesce(l.to_id, w.id, ${old('whole')}, t.id, ${old('to_title')}) b FROM pages p CROSS JOIN links l ON l.from_id = p.id
      LEFT JOIN pages w ON l.to_id IS NULL AND w.title = l.whole COLLATE NOCASE AND +w.space_id = p.space_id AND w.trashed_at IS NULL
      LEFT JOIN pages t ON l.to_id IS NULL AND t.title = l.to_title COLLATE NOCASE AND +t.space_id = p.space_id AND t.trashed_at IS NULL
      WHERE p.space_id = ? AND p.trashed_at IS NULL`, spaceId).filter((l) => l.b);
    return { pages, links: links.filter((l) => here.has(l.a) && here.has(l.b) && l.a !== l.b) };
  }

  /** What one person has been working on, limited to pages the reader may open. */
  person(actor: Actor, userId: string, zone?: string, now = Date.now()) {
    const them = this.db.get<any>('SELECT id, name, color, role, created_at at FROM users WHERE id = ?', userId);
    if (!them || !this.maySee(actor, userId)) throw notFound('That person');
    const can = this.access.filter(actor.user);
    const mine = `FROM revisions r CROSS JOIN pages p ON p.id = r.page_id JOIN spaces s ON s.id = p.space_id WHERE r.user_id = ? AND r.saved_at > ? AND ${unindexed(can.sql)}`;
    const since = now - 366 * 86_400_000;
    const pages = this.db.all<any>(`SELECT p.id, p.title, p.icon, s.name space, max(r.saved_at) at ${mine} AND p.trashed_at IS NULL GROUP BY p.id ORDER BY at DESC LIMIT 20`, userId, since, ...can.args);
    const inZone = zone && knownZone(zone) ? zone : this.db.get<{ zone: string }>('SELECT zone FROM users WHERE id = ?', actor.user.id)?.zone ?? '';
    const counts = new Map<string, number>();
    for (const r of this.db.all<{ saved_at: number }>(`SELECT r.saved_at ${mine} ORDER BY r.saved_at`, userId, since, ...can.args)) {
      const d = dayIn(inZone, r.saved_at);
      counts.set(d, (counts.get(d) ?? 0) + 1);
    }
    const days = [...counts].map(([day, c]) => ({ day, c }));
    return { ...them, pages, days, looksAfter: this.list(actor, 'p.trashed_at IS NULL AND p.owner_id = ?', [userId], 'p.title', 50) };
  }
  /** Guests only learn about people they share a space with. */
  maySee(actor: Actor, userId: string): boolean {
    if (actor.user.role !== 'guest' || userId === actor.user.id) return true;
    const them = this.people.byId(userId);
    return !!them && [...this.access.spaces(actor.user).keys()].some((s) => this.access.space(them, s) > 0);
  }

  recent(actor: Actor, limit = 12) { return this.list(actor, 'p.trashed_at IS NULL', [], 'p.updated_at DESC', limit); }
  list(actor: Actor, where: string, args: any[], order: string, limit: number, from = 'pages p') {
    const can = this.access.filter(actor.user);
    return this.db.all<any>(`SELECT p.id, p.title, p.icon, p.updated_at, p.updated_via, p.review_days, p.checked_at, p.created_at, p.trashed_at, s.name space_name, ${PERSON('p', 'updated_by')} who, ${PERSON('p', 'owner_id')} own
      FROM ${from} CROSS JOIN spaces s ON s.id = p.space_id WHERE ${where} AND ${unindexed(can.sql)} ORDER BY ${order} LIMIT ${limit}`, ...args, ...can.args)
      .map((p) => ({ id: p.id as string, title: p.title as string, icon: p.icon as string, space: p.space_name as string, updatedAt: p.updated_at as number, updatedVia: p.updated_via as string, updatedBy: person(p.who), owner: person(p.own), fresh: freshness(p), trashedAt: p.trashed_at as number | null }));
  }
  home(actor: Actor) {
    if (this.seen.size) this.storeVisits();
    return {
      recent: this.recent(actor),
      visited: this.list(actor, 'p.trashed_at IS NULL AND v.user_id = ?', [actor.user.id], 'v.at DESC', 6, 'visits v CROSS JOIN pages p ON p.id = v.page_id'),
      starred: this.list(actor, 'p.trashed_at IS NULL AND st.user_id = ?', [actor.user.id], 'p.title', 30, 'stars st CROSS JOIN pages p ON p.id = st.page_id'),
    };
  }

  /** Pages that need someone's attention: overdue for a check, or with links that go nowhere. */
  care(actor: Actor) {
    const now = Date.now();
    const due = this.list(actor, 'p.trashed_at IS NULL AND p.review_days > 0 AND coalesce(p.checked_at, p.created_at) + p.review_days * 86400000 < ?', [now + 7 * 86_400_000], 'coalesce(p.checked_at, p.created_at) + p.review_days * 86400000', 100)
      .filter((p) => p.fresh.state !== 'ok');
    return { due, broken: this.broken(actor), suggestions: this.suggestions(actor) };
  }
  /** Links to pages that are gone, in the trash, or were never written. A title this reader may not know is not told. */
  private broken(actor: Actor) {
    const [from, to, x] = [this.access.filter(actor.user), this.access.filter(actor.user, 1, 't'), this.access.filter(actor.user, 1, 'x')];
    return this.db.all<any>(`SELECT p.id, p.title, p.icon, s.name space, json_group_array(m.name) missing FROM (
        SELECT l.from_id, CASE WHEN ${unindexed(to.sql, 't')} THEN t.title ELSE 'a deleted page' END name FROM pages t CROSS JOIN links l ON l.to_id = t.id WHERE t.trash_root IS NOT NULL
        UNION ALL
        SELECT l.from_id, 'a deleted page' FROM gone g CROSS JOIN links l ON l.to_id = g.id
        UNION ALL
        SELECT l.from_id, l.to_title FROM links l WHERE l.to_id IS NULL AND l.to_title <> '' AND NOT EXISTS (SELECT 1 FROM pages x WHERE x.title COLLATE NOCASE IN (l.to_title, l.whole) AND x.trashed_at IS NULL AND ${unindexed(x.sql, 'x')})
          AND NOT EXISTS (SELECT 1 FROM old_titles o CROSS JOIN pages x ON x.id = o.page_id WHERE o.title IN (l.to_title, l.whole) AND x.trashed_at IS NULL AND ${unindexed(x.sql, 'x')}) GROUP BY l.from_id, l.to_title COLLATE NOCASE
      ) m CROSS JOIN pages p ON p.id = m.from_id JOIN spaces s ON s.id = p.space_id WHERE p.trashed_at IS NULL AND ${unindexed(from.sql)} GROUP BY p.id ORDER BY p.title LIMIT 100`, ...to.args, ...x.args, ...x.args, ...from.args)
      .map((b) => ({ ...b, missing: JSON.parse(b.missing) as string[] }));
  }

  // ---------- writing ----------

  create(actor: Actor, input: { space: string; parent?: string | null; title?: unknown; body?: string; icon?: string; from?: string; fromTemplate?: boolean; locale?: string; timeZone?: string; template?: boolean; files?: (page: string, body: string) => string }): string {
    // Someone who may edit one page in a space they can otherwise only read may also add pages inside it.
    const above = input.parent ? this.access.page(actor, input.parent, 2) : null;
    if (above) { if (above.space_id !== input.space) throw new Fail(400, 'The parent page is in a different space.'); } else this.access.needSpace(actor, input.space, 2);
    let { body = '', icon = '' } = input;
    if (input.from) { const t = this.access.page(actor, input.from); body = this.live.text(t.id); icon ||= t.icon; if (input.fromTemplate && t.is_template) body = fillTemplate(body, actor.user.name, input.locale, input.timeZone); }
    if (body.length > MAX_BODY) throw new Fail(413, 'That page is too long. Split it into smaller pages.');
    const title = cleanTitle(input.title ?? '');
    const id = newId();
    const now = Date.now();
    body = body.replace(/\r\n?/g, '\n');
    this.db.tx(() => {
      const last = this.db.get<{ m: number | null }>('SELECT max(position) m FROM pages WHERE space_id = ? AND parent_id IS ? AND trashed_at IS NULL', input.space, above?.id ?? null)!.m ?? 0;
      const { lastInsertRowid: n } = this.db.run(`INSERT INTO pages (id, space_id, parent_id, position, title, icon, is_template, created_by, updated_by, updated_via, created_at, updated_at, guard, lock) VALUES (${marks(14)})`,
        id, input.space, above?.id ?? null, last + 1024, title, icon.slice(0, 16), input.template ? 1 : 0, actor.user.id, actor.user.id, actor.via, now, now, above?.guard ?? null, above?.lock ?? null);
      if (input.from) {
        this.db.run('INSERT INTO tags (page_id, tag) SELECT ?, tag FROM tags WHERE page_id = ?', id, input.from);
        if (input.files) body = input.files(id, body);
      }
      this.db.run('INSERT INTO texts (n, body) VALUES (?, ?)', n, body);
      this.db.run('INSERT INTO revisions (page_id, title, body, user_id, via, started_at, saved_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, title, body, actor.user.id, actor.via, now, now);
      if (actor.via !== 'import') this.finder.now(id);
    });
    this.treeChanged(input.space, [id]);
    this.happened('created', id, actor.user.name, actor.via);
    return id;
  }

  /** Adds many pages for an import. They sit in a trash of their own until they are all there, so nobody sees half of them. */
  beginBatch(actor: Actor, batch: string, space: string, parent: string | null) {
    const check = () => { const p = parent ? this.access.page(actor, parent, 2) : null; if (p) { if (p.space_id !== space) throw new Fail(400, 'The parent page is in a different space.'); } else this.access.needSpace(actor, space, 2); return p; };
    const above = check();
    const now = Date.now();
    let position = this.db.get<{ m: number | null }>('SELECT max(position) m FROM pages WHERE space_id = ? AND parent_id IS ? AND trashed_at IS NULL', space, parent)!.m ?? 0;
    return {
      add: (p: { id: string; parent: string | null; title: string; icon: string; tags: string[] }) => {
        this.db.run(`INSERT INTO pages (id, space_id, parent_id, position, title, icon, created_by, updated_by, updated_via, created_at, updated_at, guard, lock, trashed_at, trash_root) VALUES (${marks(15)})`,
          p.id, space, p.parent, position += 1024, cleanTitle(p.title), p.icon.slice(0, 16), actor.user.id, actor.user.id, 'import', now, now, above?.guard ?? null, above?.lock ?? null, now, batch);
        for (const t of p.tags) this.db.run('INSERT OR IGNORE INTO tags VALUES (?, ?)', p.id, t);
      },
      fill: (id: string, title: string, body: string) => {
        const text = body.slice(0, MAX_BODY);
        this.db.run('INSERT INTO texts (n, body) SELECT n, ? FROM pages WHERE id = ?', text, id);
        this.db.run('INSERT INTO revisions (page_id, title, body, user_id, via, started_at, saved_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, cleanTitle(title), text, actor.user.id, 'import', now, now);
      },
      show: () => {
        this.db.tx(() => {
          const p = check(); // a large import leaves time for things to change
          this.db.run('UPDATE pages SET trashed_at = NULL, trash_root = NULL, guard = ?, lock = ? WHERE trash_root = ?', p?.guard ?? null, p?.lock ?? null, batch);
        });
        this.finder.soon(20);
        this.treeChanged(space);
        this.emit({ type: 'spaces' });
      },
    };
  }
  /** Clears away an import that did not finish, and says which files it had added. */
  dropBatch(batch?: string): string[] {
    return this.db.all<{ root: string }>(batch ? 'SELECT DISTINCT trash_root root FROM pages WHERE trash_root = ?' : "SELECT DISTINCT trash_root root FROM pages WHERE trash_root > ? AND trash_root < 'import!'", batch ?? 'import ').flatMap((b) => this.eraseNow(b.root));
  }

  private saved(id: string, body: string, by: { userId: string; via: Actor['via'] }, opts: SaveOptions) {
    const now = Date.now();
    const page = this.db.get<{ title: string; space_id: string; guard: string | null; lock: string | null }>('SELECT title, space_id, guard, lock FROM pages WHERE id = ?', id);
    if (!page) return;
    this.db.run('UPDATE pages SET updated_at = ?, updated_by = ?, updated_via = ? WHERE id = ?', now, by.userId, by.via, id);
    if (opts.title !== undefined && opts.title !== page.title) this.rename(id, opts.title, now);
    const fresh = this.remember(id, opts.title ?? page.title, body, by, opts, now);
    if (opts.typing || by.via === 'import') this.finder.soon(); else this.finder.now(id);
    this.emit({ type: 'page', page: id });
    this.happened('changed', id, this.name(by.userId), by.via);
    if (fresh) for (const f of this.db.all<{ user_id: string }>('SELECT user_id FROM follows WHERE page_id = ? AND user_id <> ?', id, by.userId)) {
      const waiting = this.db.get("SELECT 1 FROM notices WHERE user_id = ? AND page_id = ? AND kind = 'changed' AND read = 0", f.user_id, id);
      if (!waiting && this.canOpen(f.user_id, page)) this.tell(f.user_id, 'changed', id, by.userId);
    }
  }

  /** Keeps the title a page had, so links with it still open the page. The title is saved at every pause in typing, so one that was given just now is half a title. */
  private rename(id: string, title: string, now: number) {
    this.db.run("INSERT INTO old_titles SELECT title, id, ? FROM pages WHERE id = ? AND title <> 'Untitled' AND named_at < ? ON CONFLICT DO UPDATE SET at = excluded.at", now, id, now - 10_000);
    this.db.run('UPDATE pages SET title = ?, named_at = ? WHERE id = ?', title, now, id);
  }

  /** Adds to the history. People typing at the same time share one entry with all their names on it, instead of one for every change of hands. */
  private remember(id: string, title: string, body: string, by: { userId: string; via: string }, opts: { newRevision: boolean; note: string }, now: number): boolean {
    const last = this.db.get<any>('SELECT id, user_id, others, via, note, saved_at, started_at FROM revisions WHERE page_id = ? ORDER BY id DESC LIMIT 1', id);
    if (last && !opts.newRevision && !last.note && last.via === by.via && now - last.started_at < 6 * SESSION) {
      const others: string[] = JSON.parse(last.others);
      const known = last.user_id === by.userId || others.includes(by.userId);
      if (now - last.saved_at < (known ? SESSION : TOGETHER)) {
        if (!known) others.push(by.userId);
        this.db.run('UPDATE revisions SET title = ?, body = ?, saved_at = ?, others = ? WHERE id = ?', title, body, now, JSON.stringify(others), last.id);
        return false;
      }
    }
    this.db.run('INSERT INTO revisions (page_id, title, body, user_id, via, note, started_at, saved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', id, title, body, by.userId, by.via, opts.note, now, now);
    return true;
  }

  write(actor: Actor, id: string, make: (now: string) => string, note = ''): string {
    this.access.page(actor, id, 2);
    return this.live.change(id, actor, make, note);
  }

  details(actor: Actor, id: string, input: any) {
    const p = this.access.page(actor, id, 2);
    this.db.tx(() => {
      if (input.title !== undefined) {
        const title = cleanTitle(input.title);
        if (title !== p.title) {
          const now = Date.now();
          this.rename(id, title, now);
          this.db.run('UPDATE pages SET updated_at = ?, updated_by = ?, updated_via = ? WHERE id = ?', now, actor.user.id, actor.via, id);
          this.remember(id, title, this.live.text(id), { userId: actor.user.id, via: actor.via }, { newRevision: false, note: '' }, now);
          if (actor.via !== 'import') this.finder.now(id);
        }
      }
      if (input.icon !== undefined) this.db.run('UPDATE pages SET icon = ? WHERE id = ?', String(input.icon ?? '').slice(0, 16), id);
      if (input.template !== undefined) this.db.run('UPDATE pages SET is_template = ? WHERE id = ?', input.template ? 1 : 0, id);
      if (input.owner !== undefined) {
        if (input.owner !== null && !this.canOpen(String(input.owner), p)) throw new Fail(400, 'That person cannot open this page, so they cannot look after it.');
        this.db.run('UPDATE pages SET owner_id = ? WHERE id = ?', input.owner, id);
      }
      if (input.reviewDays !== undefined) {
        const days = input.reviewDays === null ? null : Number(input.reviewDays);
        if (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)) throw new Fail(400, 'Choose between 1 and 3650 days.');
        this.db.run('UPDATE pages SET review_days = ?, reminded_at = NULL, checked_at = coalesce(checked_at, CASE WHEN ? IS NULL THEN NULL ELSE ? END) WHERE id = ?', days, days, Date.now(), id);
      }
      if (input.tags !== undefined) {
        if (!Array.isArray(input.tags) || input.tags.length > 30) throw new Fail(400, 'A page can have at most 30 tags.');
        this.db.run('DELETE FROM tags WHERE page_id = ?', id);
        for (const t of input.tags) { const tag = goodText(t, 'Tag', 40).replace(/^#+/, ''); if (tag) this.db.run('INSERT OR IGNORE INTO tags VALUES (?, ?)', id, tag); }
      }
    });
    this.treeChanged(p.space_id, [id]);
    this.emit({ type: 'page', page: id });
  }

  /** What a page is called in the activity list. Admins read that list, and may not be able to open every page. */
  publicName(p: Pick<PageRow, 'title' | 'space_id' | 'guard'>): string {
    return p.guard || this.db.get<{ private: number }>('SELECT private FROM spaces WHERE id = ?', p.space_id)?.private ? 'A private page' : p.title;
  }
  /** Whether someone could open a page, for telling them about it. */
  canOpen(userId: string, page: Pick<PageRow, 'space_id' | 'guard' | 'lock'>): boolean {
    const u = this.people.byId(userId);
    return !!u && this.access.level(u, page) > 0;
  }

  /** Marks the page as read through and still correct today. */
  stamp(actor: Actor, id: string) {
    const p = this.access.page(actor, id, 2);
    if (actor.scope !== 'full') throw new Fail(403, 'Only a person can mark a page as checked.');
    this.db.tx(() => {
      this.db.run('INSERT INTO stamps (page_id, user_id, at) VALUES (?, ?, ?)', id, actor.user.id, Date.now());
      this.db.run('UPDATE pages SET checked_at = ?, reminded_at = NULL WHERE id = ?', Date.now(), id);
    });
    this.treeChanged(p.space_id, [id]);
    this.emit({ type: 'page', page: id });
  }

  private below(id: string): string[] {
    return this.db.all<{ id: string }>('WITH RECURSIVE d(id) AS (SELECT ? UNION SELECT p.id FROM pages p JOIN d ON p.parent_id = d.id) SELECT id FROM d', id).map((r) => r.id);
  }

  /** Moving a page changes one row, however many pages sit under it. Only a move to another space, or in or out of a limited page, touches the rest. */
  move(actor: Actor, id: string, to: { space?: string; parent?: string | null; before?: string | null }) {
    const p = this.access.page(actor, id, 2);
    const space = to.space ?? p.space_id;
    const parent = to.parent ? this.access.page(actor, to.parent, 2) : null;
    if (parent) { if (parent.space_id !== space) throw new Fail(400, 'The parent page is in a different space.'); } else if (space !== p.space_id || p.parent_id) this.access.needSpace(actor, space, 2);
    let spread = false;
    this.db.tx(() => {
      const family = this.below(id);
      if (parent && family.includes(parent.id)) throw new Fail(400, 'A page cannot be moved inside itself.');
      const siblings = this.db.all<{ id: string; position: number }>('SELECT id, position FROM pages WHERE space_id = ? AND parent_id IS ? AND trashed_at IS NULL AND id <> ? ORDER BY position, n', space, parent?.id ?? null, id);
      let at = to.before ? siblings.findIndex((s) => s.id === to.before) : siblings.length;
      if (at < 0) at = siblings.length;
      const lo = siblings[at - 1]?.position ?? (siblings[at] ? siblings[at]!.position - 2048 : 0);
      const hi = siblings[at]?.position ?? lo + 2048;
      let position = (lo + hi) / 2;
      if (hi - lo < 1e-6) {
        siblings.splice(at, 0, { id, position: 0 });
        siblings.forEach((s, i) => this.db.run('UPDATE pages SET position = ? WHERE id = ?', (i + 1) * 1024, s.id));
        position = (at + 1) * 1024;
        spread = true;
      }
      this.db.run('UPDATE pages SET parent_id = ?, position = ? WHERE id = ?', parent?.id ?? null, position, id);
      if (space !== p.space_id) {
        this.db.run(`UPDATE pages SET space_id = ? WHERE id IN ${LIST}`, space, JSON.stringify(family));
        this.db.run(`UPDATE suggestions SET space_id = ? WHERE page_id IN ${LIST}`, space, JSON.stringify(family));
      }
      if (this.reguard(id) || space !== p.space_id) spread = true;
    });
    this.treeChanged(p.space_id, spread ? undefined : [id]);
    if (space !== p.space_id) { this.treeChanged(space); this.emit({ type: 'spaces' }); }
  }

  trash(actor: Actor, id: string) {
    const p = this.access.page(actor, id, 2);
    const family = this.below(id);
    this.db.tx(() => { this.db.run(`UPDATE pages SET trashed_at = ?, trash_root = ? WHERE id IN ${LIST} AND trashed_at IS NULL`, Date.now(), id, JSON.stringify(family)); });
    this.treeChanged(p.space_id, family);
    this.emit({ type: 'spaces' });
  }
  trashed(actor: Actor, spaceId: string) {
    this.access.needSpace(actor, spaceId, 1);
    const can = this.access.filter(actor.user, 2);
    return this.db.all<any>(`SELECT p.id, p.title, p.icon, p.trashed_at at, (SELECT count(*) - 1 FROM pages c WHERE c.trash_root = p.id) inside FROM pages p WHERE p.space_id = ? AND p.trash_root = p.id AND ${unindexed(can.sql)} ORDER BY p.trashed_at DESC`, spaceId, ...can.args);
  }
  restore(actor: Actor, id: string) {
    const p = this.access.page(actor, id, 2, true);
    if (!p.trashed_at) return;
    this.db.tx(() => {
      if (p.parent_id && !this.db.get('SELECT 1 FROM pages WHERE id = ? AND trashed_at IS NULL', p.parent_id)) this.standAlone(p);
      this.db.run('UPDATE pages SET trashed_at = NULL, trash_root = NULL WHERE trash_root = ? AND id IN (WITH RECURSIVE d(id) AS (SELECT ? UNION SELECT c.id FROM pages c JOIN d ON c.parent_id = d.id) SELECT id FROM d)', p.trash_root, id);
    });
    this.treeChanged(p.space_id);
  }
  /** Removes a trashed page for good and returns the ids of its files, so they can be removed from disk. */
  erase(actor: Actor, id: string): string[] {
    const p = this.access.page(actor, id, 2, true);
    if (!p.trashed_at) throw new Fail(400, 'Move the page to the trash first.');
    if (p.trash_root !== id) throw new Fail(400, 'Delete the page it was trashed with instead.');
    const files = this.eraseNow(id);
    log(this.db, actor, 'page.erased', this.publicName(p));
    this.treeChanged(p.space_id, [id]);
    return files;
  }
  /** Deletes for good everything in the trash of a space that this person may delete. What went in after `until` stays, because they have not seen it. Returns the ids of the files. */
  eraseAll(actor: Actor, space: string, until = Date.now()): string[] {
    const ids = this.trashed(actor, space).filter((p) => p.at <= until).map((p) => p.id as string);
    if (!ids.length) return [];
    const files = this.db.tx(() => this.db.all<PageRow>(`SELECT * FROM pages WHERE id IN ${LIST}`, JSON.stringify(ids)).flatMap((p) => {
      log(this.db, actor, 'page.erased', this.publicName(p));
      return this.eraseNow(p.id);
    }));
    this.treeChanged(space, ids);
    return files;
  }
  /** Deletes for good what has been in the trash for this many days. Returns the ids of the files that belonged to it. */
  emptyTrash(days: number, now = Date.now()): string[] {
    const old = this.db.all<PageRow>('SELECT p.* FROM pages p INDEXED BY pages_trash WHERE p.trash_root IS NOT NULL AND p.trash_root = p.id AND p.trashed_at < ?', now - days * 86_400_000);
    return old.flatMap((p) => {
      const files = this.eraseNow(p.id);
      log(this.db, null, 'page.erased', this.publicName(p));
      this.treeChanged(p.space_id, [p.id]);
      return files;
    });
  }
  private eraseNow(root: string): string[] {
    return this.db.tx(() => {
      const ids = JSON.stringify(this.db.all<{ id: string }>('SELECT id FROM pages WHERE trash_root = ?', root).map((r) => r.id));
      // Pages that were inside but trashed earlier, on their own, stay in the trash.
      for (const c of this.db.all<PageRow>(`SELECT * FROM pages WHERE parent_id IN ${LIST} AND id NOT IN ${LIST}`, ids, ids)) this.standAlone(c);
      const found = this.db.all<{ id: string }>(`SELECT id FROM files WHERE page_id IN ${LIST}`, ids).map((f) => f.id);
      this.db.run(`DELETE FROM pages WHERE id IN ${LIST}`, ids);
      return found;
    });
  }

  // ---------- pages that only some people can open or edit ----------

  /** Works out again which limits apply to a page and everything under it. True if that changed anything. */
  private reguard(top: string): boolean {
    let any = false;
    const queue = [top];
    for (let id = queue.pop(); id; id = queue.pop()) {
      const p = this.db.get<any>('SELECT p.id, p.closed, p.guard, p.lock, a.guard up_guard, a.lock up_lock FROM pages p LEFT JOIN pages a ON a.id = p.parent_id WHERE p.id = ?', id)!;
      const guard = p.closed === 2 ? p.id : p.up_guard;
      const lock = p.closed ? p.id : p.up_lock;
      const same = guard === p.guard && lock === p.lock;
      if (!same) { any = true; this.db.run('UPDATE pages SET guard = ?, lock = ? WHERE id = ?', guard, lock, id); }
      if (!same || id === top) queue.push(...this.db.all<{ id: string }>('SELECT id FROM pages WHERE parent_id = ?', id).map((c) => c.id));
    }
    this.db.accessVersion++;
    return any;
  }
  /** Takes a page out from under one that is gone. It keeps the limits it had there, so it never opens up to more people by accident. */
  private standAlone(p: PageRow) {
    this.db.run('UPDATE pages SET parent_id = NULL WHERE id = ?', p.id);
    const from = p.closed === 2 ? null : p.guard ?? (p.closed ? null : p.lock);
    if (from) {
      this.db.run('UPDATE pages SET closed = ? WHERE id = ?', p.guard ? 2 : 1, p.id);
      if (!p.closed) {
        this.db.run('INSERT OR IGNORE INTO page_people SELECT ?, user_id, role FROM page_people WHERE page_id = ?', p.id, from);
        this.db.run('INSERT OR IGNORE INTO page_groups SELECT ?, group_id, role FROM page_groups WHERE page_id = ?', p.id, from);
      }
    }
    this.reguard(p.id);
  }

  limits(actor: Actor, id: string) {
    const p = this.access.page(actor, id);
    const from = p.closed ? p.id : p.guard ?? p.lock;
    const by = from && from !== p.id ? this.db.get<any>('SELECT id, title, closed FROM pages WHERE id = ?', from) : null;
    return {
      closed: p.closed, inherited: by ? { id: by.id as string, title: by.title as string, closed: by.closed as number } : null,
      people: from ? this.db.all<any>('SELECT u.id, u.name, u.color, m.role FROM page_people m JOIN users u ON u.id = m.user_id WHERE m.page_id = ? AND u.disabled = 0 ORDER BY u.name COLLATE NOCASE', from) : [],
      groups: from ? this.db.all<any>('SELECT g.id, g.name, m.role, (SELECT count(*) FROM group_members x WHERE x.group_id = g.id) size FROM page_groups m JOIN groups g ON g.id = m.group_id WHERE m.page_id = ? ORDER BY g.name', from) : [],
    };
  }
  /** Sets who may open or edit a page and the pages inside it. Returns how many public links that turned off. */
  setLimits(actor: Actor, id: string, input: any, ip = ''): number {
    const p = this.access.page(actor, id, 2);
    if (actor.scope !== 'full') throw new Fail(403, 'Access keys cannot do that. Sign in instead.');
    const closed = Number(input.closed);
    if (![0, 1, 2].includes(closed)) throw new Fail(400, 'Choose who can open or edit the page.');
    const rows = (v: unknown) => (Array.isArray(v) ? v : []).slice(0, 500).map((x: any) => ({ id: String(x?.id ?? ''), role: x?.role === 'edit' || closed === 1 ? 'edit' as const : 'view' as const }));
    const [people, groups] = [rows(input.people), rows(input.groups)];
    let links = 0;
    this.db.tx(() => {
      this.db.run('DELETE FROM page_people WHERE page_id = ?', id);
      this.db.run('DELETE FROM page_groups WHERE page_id = ?', id);
      if (closed) {
        // Whoever sets a limit must still be able to change it.
        if (this.access.space(actor.user, p.space_id) < 3 && !people.some((x) => x.id === actor.user.id && x.role === 'edit')) people.push({ id: actor.user.id, role: 'edit' });
        for (const x of people) {
          const them = this.people.byId(x.id);
          if (!them || !this.access.space(them, p.space_id)) throw new Fail(400, 'Everyone you add must already be able to open the space this page is in.');
          this.db.run('INSERT INTO page_people VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET role = min(role, excluded.role)', id, x.id, x.role);
        }
        for (const x of groups) { if (!this.db.get('SELECT 1 FROM groups WHERE id = ?', x.id)) throw notFound('That group'); this.db.run('INSERT INTO page_groups VALUES (?, ?, ?) ON CONFLICT DO NOTHING', id, x.id, x.role); }
      }
      this.db.run('UPDATE pages SET closed = ? WHERE id = ?', closed, id);
      this.reguard(id);
      // Someone limits a page to keep others out. A public link made earlier would still let them in.
      if (closed === 2) links = Number(this.db.run(`DELETE FROM shares WHERE page_id IN ${LIST}`, JSON.stringify(this.below(id))).changes);
      log(this.db, actor, 'page.limits', `${closed === 2 ? 'A page' : this.publicName(p)}: ${['everyone in the space', 'only some can edit', 'only some can open'][closed]}`, ip);
    });
    this.treeChanged(p.space_id);
    this.emit({ type: 'page', page: id });
    this.emit({ type: 'spaces' });
    return links;
  }

  // ---------- history ----------

  /** A hundred versions at a time, newest first. `before` is the last one the reader already has. */
  history(actor: Actor, id: string, before = Number.MAX_SAFE_INTEGER) {
    this.access.page(actor, id);
    return this.db.all<any>(`SELECT r.id, r.title, r.via, r.note, r.saved_at at, coalesce(r.size, length(r.body)) size, r.others, ${PERSON('r', 'user_id')} who FROM revisions r WHERE page_id = ? AND id < ? ORDER BY id DESC LIMIT 100`, id, before)
      .map(({ others, ...r }) => ({ ...r, who: person(r.who), with: (JSON.parse(others) as string[]).map((u) => this.people.byId(u)).filter((u) => !!u).map((u) => ({ id: u.id, name: u.name, color: u.color })) }));
  }
  version(actor: Actor, id: string, rev: number) {
    this.access.page(actor, id);
    const r = this.db.get<any>('SELECT id, title, body, pack, saved_at at FROM revisions WHERE page_id = ? AND id = ?', id, rev);
    if (!r) throw notFound('That version');
    const before = this.db.get<any>('SELECT id, title, body, pack FROM revisions WHERE page_id = ? AND id < ? ORDER BY id DESC LIMIT 1', id, rev);
    return { id: r.id, title: r.title, at: r.at, body: this.versions.text(r) as string, before: before ? this.versions.text(before) : '', titleBefore: (before?.title ?? r.title) as string };
  }
  /** For when something ended up in the history that nobody should find there. */
  dropVersion(actor: Actor, id: string, rev: number) {
    const page = this.access.page(actor, id, 3);
    const newest = this.db.get<{ id: number }>('SELECT id FROM revisions WHERE page_id = ? ORDER BY id DESC LIMIT 1', id);
    if (!this.db.get('SELECT 1 FROM revisions WHERE page_id = ? AND id = ?', id, rev)) throw notFound('That version');
    if (newest?.id === rev) throw new Fail(400, 'This is how the page is now. Change the page first, then delete this version.');
    this.versions.remove(rev);
    log(this.db, actor, 'version.deleted', this.publicName(page));
  }
  goBack(actor: Actor, id: string, rev: number) {
    const v = this.version(actor, id, rev);
    const p = this.access.page(actor, id, 2);
    const title = v.title === p.title ? undefined : v.title;
    this.live.change(id, actor, () => v.body, `Went back to the version from ${new Date(v.at).toISOString().slice(0, 16).replace('T', ' ')} UTC`, title);
    if (title !== undefined) this.treeChanged(p.space_id, [id]);
  }

  // ---------- suggestions ----------

  /** Saves an edit for a person to accept or decline. Used by AI keys that may suggest but not write. */
  suggest(actor: Actor, input: { page?: string; space?: string; parent?: string | null; title?: string; body: string; note?: string }): string {
    if (actor.scope === 'read') throw new Fail(403, 'This access key can only read.');
    const page = input.page ? this.access.page(actor, input.page) : null;
    const space = page?.space_id ?? input.space;
    if (!space || !this.access.space(actor.user, space)) throw notFound('That space');
    if (input.parent && this.access.page(actor, input.parent).space_id !== space) throw new Fail(400, 'The parent page is in a different space.');
    if (input.body.length > MAX_BODY) throw new Fail(413, 'That page is too long. Split it into smaller pages.');
    const base = page ? this.live.text(page.id) : '';
    const body = input.body.replace(/\r\n?/g, '\n');
    if (page && base === body) throw new Fail(400, 'That suggestion does not change anything.');
    const id = newId();
    this.db.run('INSERT INTO suggestions (id, kind, space_id, page_id, parent_id, title, base, body, note, user_id, via, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, page ? 'edit' : 'new', space, page?.id ?? null, input.parent ?? null, page?.title ?? cleanTitle(input.title ?? ''), base, body, (input.note ?? '').slice(0, 500), actor.user.id, actor.via, Date.now());
    if (page) {
      this.emit({ type: 'page', page: page.id });
      if (page.owner_id && page.owner_id !== actor.user.id && this.canOpen(page.owner_id, page)) this.tell(page.owner_id, 'suggestion', page.id, actor.user.id);
      this.happened('suggestion', page.id, actor.user.name, actor.via, input.note ?? '');
    }
    this.emit({ type: 'suggestions', space, page: page?.id ?? null });
    return id;
  }
  suggestions(actor: Actor, pageId?: string) {
    if (pageId) this.access.page(actor, pageId);
    // The page a suggestion is for, or for a new page the one it would go inside, decides who sees it.
    const can = this.access.filter(actor.user, pageId ? 1 : 2);
    const { json } = this.access.reach(actor.user);
    return this.db.all<any>(`SELECT g.id, g.kind, g.page_id page, g.title, g.note, g.via, g.created_at at, g.base, g.body, s.name space, ${PERSON('g', 'user_id')} who
      FROM suggestions g JOIN spaces s ON s.id = g.space_id LEFT JOIN pages p ON p.id = coalesce(g.page_id, g.parent_id)
      WHERE g.status = 'open' AND ${pageId ? 'g.page_id = ? AND ' : ''}CASE WHEN p.id IS NULL THEN g.page_id IS NULL AND g.space_id IN ${LIST} ELSE p.trashed_at IS NULL AND ${unindexed(can.sql)} END ORDER BY g.created_at DESC LIMIT 100`, ...(pageId ? [pageId] : []), pageId ? json.spaces : json.editSpaces, ...can.args)
      .map((g) => ({ ...g, who: person(g.who) }));
  }
  decide(actor: Actor, id: string, accept: boolean, reason = ''): string | null {
    const g = this.db.get<any>("SELECT * FROM suggestions WHERE id = ? AND status = 'open'", id);
    if (!g || !this.access.space(actor.user, g.space_id)) throw notFound('That suggestion');
    const about = g.page_id ?? (g.parent_id && this.db.get('SELECT 1 FROM pages WHERE id = ? AND trashed_at IS NULL AND space_id = ?', g.parent_id, g.space_id) ? g.parent_id : null);
    if (about) this.access.page(actor, about, 2); else this.access.needSpace(actor, g.space_id, 2);
    let page: string | null = g.page_id;
    if (accept && g.kind === 'edit') {
      this.write(actor, g.page_id, (now) => merge(g.base, g.body, now), `Accepted a suggestion${g.via === 'ai' ? ' from AI' : ''}${g.note ? `: ${g.note}` : ''}`);
    } else if (accept) page = this.create(actor, { space: g.space_id, parent: about, title: g.title, body: g.body });
    this.db.run('UPDATE suggestions SET status = ?, closed_at = ?, closed_by = ?, page_id = coalesce(page_id, ?) WHERE id = ?', accept ? 'accepted' : 'declined', Date.now(), actor.user.id, page, id);
    this.emit({ type: 'suggestions', space: g.space_id, page: g.page_id });
    if (page) this.emit({ type: 'page', page: page });
    // A new page that was declined never existed, so the notice is about the page it would have gone inside.
    const at = page ?? about;
    const to = at && g.user_id !== actor.user.id && this.db.get<Pick<PageRow, 'space_id' | 'guard' | 'lock'>>('SELECT space_id, guard, lock FROM pages WHERE id = ?', at);
    if (to && this.canOpen(g.user_id, to)) this.tell(g.user_id, accept ? 'accepted' : 'declined', at, actor.user.id, null, accept ? '' : reason.replace(/\s+/g, ' ').trim().slice(0, 300));
    return page;
  }

  // ---------- comments and notices ----------

  comments(actor: Actor, pageId: string) {
    this.access.page(actor, pageId);
    return this.db.all<any>(`SELECT c.id, c.thread_id thread, c.body, c.quote, c.resolved, c.created_at at, c.edited_at edited, ${PERSON('c', 'user_id')} who FROM comments c WHERE page_id = ? ORDER BY created_at, rowid`, pageId)
      .map((c) => ({
        ...c, resolved: !!c.resolved, who: person(c.who),
        reactions: this.db.all<any>('SELECT r.emoji, count(*) count, max(r.user_id = ?) mine, group_concat(u.name, \', \') names FROM reactions r JOIN users u ON u.id = r.user_id WHERE r.comment_id = ? GROUP BY r.emoji ORDER BY min(r.rowid)', actor.user.id, c.id).map((r) => ({ ...r, mine: !!r.mine })),
      }));
  }
  comment(actor: Actor, pageId: string, input: { body: unknown; quote?: string; thread?: string | null }): string {
    const page = this.access.page(actor, pageId);
    if (actor.scope === 'read') throw new Fail(403, 'This access key can only read.');
    const body = goodText(input.body, 'Comment', 10_000);
    if (input.thread && !this.db.get('SELECT 1 FROM comments WHERE id = ? AND page_id = ? AND thread_id IS NULL', input.thread, pageId)) throw notFound('That comment');
    const id = newId();
    this.db.run('INSERT INTO comments (id, page_id, thread_id, user_id, body, quote, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, pageId, input.thread ?? null, actor.user.id, body, String(input.quote ?? '').slice(0, 500), Date.now());
    const told = new Set<string>([actor.user.id]);
    const tell = (userId: string | null, kind: string) => { if (userId && !told.has(userId) && this.canOpen(userId, page)) { told.add(userId); this.tell(userId, kind, pageId, actor.user.id, id); } };
    for (const u of this.mentioned(body)) tell(u, 'mention');
    if (input.thread) for (const c of this.db.all<{ user_id: string }>('SELECT DISTINCT user_id FROM comments WHERE id = ? OR thread_id = ?', input.thread, input.thread)) tell(c.user_id, 'reply');
    tell(page.owner_id ?? page.created_by, 'comment');
    this.emit({ type: 'comments', page: pageId });
    this.happened('comment', pageId, actor.user.name, actor.via, body);
    return id;
  }
  /** The people named with @ in some text. "@Sam Lee" is Sam Lee and not also Sam, and "@Samuel" is not Sam. */
  mentioned(text: string): string[] {
    if (!text.includes('@')) return [];
    const low = text.toLowerCase();
    const names = this.db.all<{ id: string; name: string }>('SELECT id, name FROM users WHERE disabled = 0').map((u) => ({ id: u.id, name: u.name.toLowerCase() })).sort((a, b) => b.name.length - a.name.length);
    const found = new Set<string>();
    for (let i = low.indexOf('@'); i >= 0; i = low.indexOf('@', i + 1)) {
      const best = names.find((u) => low.startsWith(u.name, i + 1) && !/^[\p{L}\p{N}_]/u.test(low.slice(i + 1 + u.name.length)));
      if (best) for (const u of names) if (u.name === best.name) found.add(u.id);
    }
    return [...found];
  }
  react(actor: Actor, id: string, emoji: unknown, on: boolean) {
    const c = this.db.get<{ page_id: string }>('SELECT page_id FROM comments WHERE id = ?', id);
    if (!c) throw notFound('That comment');
    const page = this.access.page(actor, c.page_id);
    if (actor.scope !== 'full') throw new Fail(403, 'Access keys cannot change comments.');
    if (typeof emoji !== 'string' || !/^\p{Extended_Pictographic}[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f]{0,10}$/u.test(emoji)) throw new Fail(400, 'Choose an emoji.');
    if (on) this.db.run('INSERT OR IGNORE INTO reactions VALUES (?, ?, ?)', id, actor.user.id, emoji); else this.db.run('DELETE FROM reactions WHERE comment_id = ? AND user_id = ? AND emoji = ?', id, actor.user.id, emoji);
    this.emit({ type: 'comments', page: page.id });
  }
  changeComment(actor: Actor, id: string, input: { body?: unknown; resolved?: boolean } | null) {
    this.db.tx(() => {
      const c = this.db.get<{ page_id: string; user_id: string | null; thread_id: string | null }>('SELECT page_id, user_id, thread_id FROM comments WHERE id = ?', id);
      if (!c) throw notFound('That comment');
      const page = this.access.page(actor, c.page_id);
      if (actor.scope !== 'full') throw new Fail(403, 'Access keys cannot change comments.');
      const mine = c.user_id === actor.user.id;
      const level = this.access.level(actor.user, page);
      if (input === null) {
        if (!mine && level < 3) throw new Fail(403, 'You can only delete your own comments.');
        this.db.run('DELETE FROM comments WHERE id = ?', id);
      } else {
        if (input.body !== undefined) {
          if (!mine) throw new Fail(403, 'You can only edit your own comments.');
          const body = goodText(input.body, 'Comment', 10_000);
          const previous = this.db.get<{ body: string }>('SELECT body FROM comments WHERE id = ?', id)!.body;
          const before = new Set(this.mentioned(previous));
          this.db.run('UPDATE comments SET body = ?, edited_at = ? WHERE id = ?', body, Date.now(), id);
          for (const u of this.mentioned(body)) {
            if (u !== actor.user.id && !before.has(u) && this.canOpen(u, page)) this.tell(u, 'mention', page.id, actor.user.id, id);
          }
        }
        if (input.resolved !== undefined) {
          if (!mine && level < 2) throw new Fail(403, 'Only people who can edit this page can resolve comments.');
          this.db.run('UPDATE comments SET resolved = ? WHERE id = ?', input.resolved ? 1 : 0, c.thread_id ?? id);
        }
      }
      this.emit({ type: 'comments', page: page.id });
    });
  }

  tell(userId: string, kind: string, pageId: string, actorId: string | null, commentId: string | null = null, note = '') {
    const { changes } = this.db.run(`INSERT INTO notices (user_id, kind, page_id, actor_id, at, comment_id, note) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(comment_id, user_id) WHERE comment_id IS NOT NULL DO NOTHING`, userId, kind, pageId, actorId, Date.now(), commentId, note);
    if (changes) this.emit({ type: 'notices', user: userId });
  }
  unreadNotices(user: User): number {
    const can = this.access.filter(user);
    return this.db.get<{ n: number }>(`SELECT count(*) n FROM notices n CROSS JOIN pages p ON p.id = n.page_id
      WHERE n.user_id = ? AND n.read = 0 AND p.trashed_at IS NULL AND ${unindexed(can.sql)}`, user.id, ...can.args)!.n;
  }
  markNotice(actor: Actor, id: string, read: boolean) {
    const can = this.access.filter(actor.user);
    const n = this.db.get<{ read: number }>(`SELECT n.read FROM notices n JOIN pages p ON p.id = n.page_id
      WHERE n.id = ? AND n.user_id = ? AND p.trashed_at IS NULL AND ${can.sql}`, id, actor.user.id, ...can.args);
    if (!n) throw new Fail(404, 'This notice is no longer available.');
    if (!!n.read === read) return;
    this.db.run('UPDATE notices SET read = ? WHERE id = ? AND user_id = ?', read ? 1 : 0, id, actor.user.id);
    this.emit({ type: 'notices', user: actor.user.id });
  }
  readNotices(actor: Actor, page?: string): boolean {
    let changes: number | bigint;
    if (page) {
      this.access.page(actor, page);
      changes = this.db.run('UPDATE notices SET read = 1 WHERE user_id = ? AND page_id = ? AND read = 0', actor.user.id, page).changes;
    } else {
      const can = this.access.filter(actor.user);
      changes = this.db.run(`UPDATE notices SET read = 1 WHERE user_id = ? AND read = 0 AND EXISTS
        (SELECT 1 FROM pages p WHERE p.id = notices.page_id AND p.trashed_at IS NULL AND ${can.sql})`, actor.user.id, ...can.args).changes;
    }
    if (changes) this.emit({ type: 'notices', user: actor.user.id });
    return changes > 0;
  }
  notices(user: User) {
    const can = this.access.filter(user);
    return this.db.all<any>(`SELECT n.id, n.kind, n.at, n.read, n.mailed, n.note, p.id page, p.title, p.icon, ${PERSON('n', 'actor_id')} who FROM notices n CROSS JOIN pages p ON p.id = n.page_id
      WHERE n.user_id = ? AND p.trashed_at IS NULL AND ${unindexed(can.sql)} ORDER BY n.id DESC LIMIT 50`, user.id, ...can.args).map((n) => ({ ...n, read: !!n.read, who: person(n.who) }));
  }
  /** Tells page owners, once per round, when a page is overdue for a check. */
  remind() {
    for (const p of this.db.all<any>('SELECT id, owner_id, space_id, guard, lock FROM pages WHERE trashed_at IS NULL AND owner_id IS NOT NULL AND review_days > 0 AND reminded_at IS NULL AND coalesce(checked_at, created_at) + review_days * 86400000 < ?', Date.now())) {
      this.db.run('UPDATE pages SET reminded_at = ? WHERE id = ?', Date.now(), p.id);
      this.happened('due', p.id, '', 'web');
      if (this.canOpen(p.owner_id, p)) this.tell(p.owner_id, 'due', p.id, null);
    }
  }
}

/** Stops SQLite from starting with the space, when the rest of the question already narrows things down far more. */
export const unindexed = (sql: string, p = 'p') => sql.replace(`${p}.space_id IN`, `+${p}.space_id IN`);

export function cleanTitle(v: unknown): string {
  return (typeof v === 'string' ? v : '').replace(/\s+/g, ' ').trim().slice(0, 200) || 'Untitled';
}

/** Puts a suggested edit onto text that may have changed since. Fails rather than guessing when the same lines moved. */
export function merge(base: string, wanted: string, now: string): string {
  if (now === base) return wanted;
  const lf = (s: string) => (s.endsWith('\n') ? s : `${s}\n`);
  const patch = parsePatch(createTwoFilesPatch('a', 'b', lf(base), lf(wanted), '', '', { context: 2 }));
  const out = patch.length === 1 ? applyPatch(lf(now), patch[0]!, { fuzzFactor: 0 }) : false;
  if (out === false) throw new Fail(409, 'The same part of this page has changed since the suggestion was made. Copy what you need from the suggestion, then decline it.');
  return now.endsWith('\n') ? out : out.replace(/\n$/, '');
}
