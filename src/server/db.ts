import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as report from './report.ts';

/** Every change ever made to how data is stored, in order. Never edit one that has been released; add a new one. */
export const MIGRATIONS = [
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE users (
    id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL,
    password TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('owner','admin','member','guest')),
    color TEXT NOT NULL, disabled INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
  );
  CREATE TABLE sessions (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
  CREATE TABLE invites (
    id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, role TEXT NOT NULL CHECK (role IN ('admin','member','guest')),
    created_by TEXT NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
  );
  CREATE TABLE tokens (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL,
    hash TEXT NOT NULL UNIQUE, scope TEXT NOT NULL CHECK (scope IN ('read','suggest','write')),
    created_at INTEGER NOT NULL, used_at INTEGER
  );

  CREATE TABLE spaces (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, icon TEXT NOT NULL DEFAULT '', about TEXT NOT NULL DEFAULT '',
    private INTEGER NOT NULL DEFAULT 0, team_role TEXT NOT NULL DEFAULT 'edit' CHECK (team_role IN ('view','edit')),
    position REAL NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
  );
  CREATE TABLE space_members (
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('view','edit','manage')), PRIMARY KEY (space_id, user_id)
  );

  CREATE TABLE pages (
    n INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    parent_id TEXT REFERENCES pages(id) ON DELETE SET NULL,
    position REAL NOT NULL, title TEXT NOT NULL, icon TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '',
    live BLOB, is_template INTEGER NOT NULL DEFAULT 0,
    created_by TEXT REFERENCES users(id), updated_by TEXT REFERENCES users(id), updated_via TEXT NOT NULL DEFAULT 'web',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    owner_id TEXT REFERENCES users(id), review_days INTEGER, checked_at INTEGER, reminded_at INTEGER,
    trashed_at INTEGER, trash_root TEXT
  );
  CREATE INDEX pages_tree ON pages (space_id, parent_id, position);
  CREATE INDEX pages_recent ON pages (updated_at);

  CREATE TABLE revisions (
    id INTEGER PRIMARY KEY, page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    title TEXT NOT NULL, body TEXT NOT NULL, user_id TEXT REFERENCES users(id), via TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL, saved_at INTEGER NOT NULL
  );
  CREATE INDEX revisions_page ON revisions (page_id, id);

  CREATE TABLE stamps (
    id INTEGER PRIMARY KEY, page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    user_id TEXT REFERENCES users(id), at INTEGER NOT NULL
  );
  CREATE INDEX stamps_page ON stamps (page_id, id);

  CREATE TABLE tags (page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE, tag TEXT NOT NULL COLLATE NOCASE, PRIMARY KEY (page_id, tag));
  CREATE INDEX tags_tag ON tags (tag);
  CREATE TABLE links (from_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE, to_id TEXT, to_title TEXT);
  CREATE INDEX links_from ON links (from_id);
  CREATE INDEX links_to ON links (to_id);
  CREATE TABLE stars (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE, PRIMARY KEY (user_id, page_id));
  CREATE TABLE visits (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE, at INTEGER NOT NULL, PRIMARY KEY (user_id, page_id));

  CREATE TABLE comments (
    id TEXT PRIMARY KEY, page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    thread_id TEXT REFERENCES comments(id) ON DELETE CASCADE, user_id TEXT REFERENCES users(id),
    body TEXT NOT NULL, quote TEXT NOT NULL DEFAULT '', resolved INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, edited_at INTEGER
  );
  CREATE INDEX comments_page ON comments (page_id, created_at);

  CREATE TABLE files (
    id TEXT PRIMARY KEY, page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    name TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, user_id TEXT REFERENCES users(id), created_at INTEGER NOT NULL
  );
  CREATE INDEX files_page ON files (page_id);

  CREATE TABLE shares (
    id TEXT PRIMARY KEY, page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    subpages INTEGER NOT NULL DEFAULT 0, password TEXT, expires_at INTEGER,
    created_by TEXT REFERENCES users(id), created_at INTEGER NOT NULL
  );

  CREATE TABLE suggestions (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('edit','new')),
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE, page_id TEXT REFERENCES pages(id) ON DELETE CASCADE,
    parent_id TEXT, title TEXT NOT NULL, base TEXT NOT NULL, body TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
    user_id TEXT REFERENCES users(id), via TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','accepted','declined')),
    created_at INTEGER NOT NULL, closed_at INTEGER, closed_by TEXT REFERENCES users(id)
  );
  CREATE INDEX suggestions_open ON suggestions (status, space_id);

  CREATE TABLE notices (
    id INTEGER PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL,
    page_id TEXT REFERENCES pages(id) ON DELETE CASCADE, actor_id TEXT REFERENCES users(id), at INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX notices_user ON notices (user_id, id);
  CREATE TABLE activity (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, user_id TEXT, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '');

  CREATE VIRTUAL TABLE pages_fts USING fts5(title, body, content='pages', content_rowid='n', tokenize='trigram');
  CREATE TRIGGER pages_ai AFTER INSERT ON pages BEGIN INSERT INTO pages_fts(rowid, title, body) VALUES (new.n, new.title, new.body); END;
  CREATE TRIGGER pages_ad AFTER DELETE ON pages BEGIN INSERT INTO pages_fts(pages_fts, rowid, title, body) VALUES ('delete', old.n, old.title, old.body); END;
  CREATE TRIGGER pages_au AFTER UPDATE OF title, body ON pages BEGIN
    INSERT INTO pages_fts(pages_fts, rowid, title, body) VALUES ('delete', old.n, old.title, old.body);
    INSERT INTO pages_fts(rowid, title, body) VALUES (new.n, new.title, new.body);
  END;
  `,
  `
  ALTER TABLE users ADD COLUMN lang TEXT NOT NULL DEFAULT '';
  ALTER TABLE users ADD COLUMN email_notices INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE users ADD COLUMN totp TEXT;
  ALTER TABLE users ADD COLUMN totp_step INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN outside INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE recovery_codes (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, hash TEXT NOT NULL, PRIMARY KEY (user_id, hash));
  CREATE TABLE identities (provider TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, at INTEGER NOT NULL, PRIMARY KEY (provider, subject));
  CREATE TABLE resets (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);

  CREATE TABLE groups (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, created_at INTEGER NOT NULL);
  CREATE TABLE group_members (group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (group_id, user_id));
  CREATE TABLE space_groups (space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE, group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, role TEXT NOT NULL CHECK (role IN ('view','edit','manage')), PRIMARY KEY (space_id, group_id));

  CREATE TABLE follows (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE, PRIMARY KEY (user_id, page_id));
  CREATE TABLE reactions (comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, emoji TEXT NOT NULL, PRIMARY KEY (comment_id, user_id, emoji));
  ALTER TABLE notices ADD COLUMN mailed INTEGER NOT NULL DEFAULT 0;
  UPDATE notices SET mailed = 1;

  CREATE TABLE hooks (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('slack','mattermost','discord','teams','webhook')), name TEXT NOT NULL, url TEXT NOT NULL, secret TEXT NOT NULL DEFAULT '',
    space_id TEXT REFERENCES spaces(id) ON DELETE CASCADE, events TEXT NOT NULL, last_at INTEGER, last_result TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
  );
  CREATE TABLE outbox (id INTEGER PRIMARY KEY, hook_id TEXT NOT NULL REFERENCES hooks(id) ON DELETE CASCADE, event TEXT NOT NULL, due_at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0);
  `,
  // Page text moves to a table of its own, so lists of pages never have to read past it.
  `
  DROP TRIGGER pages_ai; DROP TRIGGER pages_ad; DROP TRIGGER pages_au; DROP TABLE pages_fts;
  CREATE TABLE texts (n INTEGER PRIMARY KEY REFERENCES pages(n) ON DELETE CASCADE, body TEXT NOT NULL DEFAULT '', live BLOB);
  INSERT INTO texts SELECT n, body, live FROM pages;
  ALTER TABLE pages DROP COLUMN body;
  ALTER TABLE pages DROP COLUMN live;

  CREATE VIRTUAL TABLE pages_fts USING fts5(title, body, files, content='', contentless_delete=1, tokenize='trigram');
  CREATE VIRTUAL TABLE pages_vocab USING fts5vocab(pages_fts, 'row');
  INSERT INTO pages_fts (rowid, title, body, files) SELECT p.n, p.title || '  ', x.body || char(10, 10), (SELECT group_concat(name, char(10)) FROM files WHERE page_id = p.id) FROM pages p JOIN texts x ON x.n = p.n;
  CREATE TABLE to_index (n INTEGER PRIMARY KEY);
  -- Pages that links point to but that are not there, so links to them are quick to find.
  CREATE TABLE gone (id TEXT PRIMARY KEY) WITHOUT ROWID;
  INSERT INTO gone SELECT DISTINCT l.to_id FROM links l LEFT JOIN pages p ON p.id = l.to_id WHERE l.to_id IS NOT NULL AND p.id IS NULL;
  CREATE TRIGGER pages_new AFTER INSERT ON pages BEGIN INSERT OR IGNORE INTO to_index VALUES (new.n); END;
  CREATE TRIGGER pages_named AFTER UPDATE OF title ON pages BEGIN INSERT OR IGNORE INTO to_index VALUES (new.n); END;
  CREATE TRIGGER pages_gone AFTER DELETE ON pages BEGIN INSERT OR IGNORE INTO to_index VALUES (old.n); INSERT OR IGNORE INTO gone VALUES (old.id); END;
  CREATE TRIGGER files_new AFTER INSERT ON files BEGIN INSERT OR IGNORE INTO to_index SELECT n FROM pages WHERE id = new.page_id; END;
  CREATE TRIGGER files_gone AFTER DELETE ON files BEGIN INSERT OR IGNORE INTO to_index SELECT n FROM pages WHERE id = old.page_id; END;
  CREATE TRIGGER texts_new AFTER INSERT ON texts BEGIN INSERT OR IGNORE INTO to_index VALUES (new.n); END;
  CREATE TRIGGER texts_changed AFTER UPDATE OF body ON texts WHEN new.body IS NOT old.body BEGIN INSERT OR IGNORE INTO to_index VALUES (new.n); END;

  CREATE INDEX pages_title ON pages (title COLLATE NOCASE);
  CREATE INDEX pages_parent ON pages (parent_id);
  CREATE INDEX pages_trash ON pages (trash_root) WHERE trash_root IS NOT NULL;
  CREATE INDEX pages_owner ON pages (owner_id) WHERE owner_id IS NOT NULL;
  CREATE INDEX pages_checks ON pages (review_days) WHERE review_days IS NOT NULL;
  CREATE INDEX pages_templates ON pages (title) WHERE is_template = 1;
  CREATE INDEX links_title ON links (to_title COLLATE NOCASE) WHERE to_id IS NULL;
  CREATE INDEX revisions_user ON revisions (user_id, saved_at);
  CREATE INDEX visits_page ON visits (page_id);
  CREATE INDEX stars_page ON stars (page_id);
  CREATE INDEX follows_page ON follows (page_id);
  CREATE INDEX notices_page ON notices (page_id);
  CREATE INDEX notices_waiting ON notices (at) WHERE read = 0 AND mailed = 0;
  CREATE INDEX notices_unread ON notices (user_id) WHERE read = 0;
  CREATE INDEX comments_thread ON comments (thread_id);
  CREATE INDEX suggestions_page ON suggestions (page_id);
  CREATE INDEX shares_page ON shares (page_id);
  CREATE INDEX sessions_user ON sessions (user_id);
  CREATE INDEX sessions_end ON sessions (expires_at);
  CREATE INDEX group_members_user ON group_members (user_id);
  CREATE INDEX space_members_user ON space_members (user_id);
  CREATE INDEX outbox_due ON outbox (due_at);
  CREATE INDEX outbox_hook ON outbox (hook_id);

  -- closed: 0 follows the space, 1 only some people can edit, 2 only some people can open.
  -- guard and lock point at the nearest page, this one or above, that limits opening or editing.
  ALTER TABLE pages ADD COLUMN closed INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE pages ADD COLUMN guard TEXT;
  ALTER TABLE pages ADD COLUMN lock TEXT;
  CREATE INDEX pages_closed ON pages (closed) WHERE closed > 0;
  CREATE TABLE page_people (page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, role TEXT NOT NULL CHECK (role IN ('view','edit')), PRIMARY KEY (page_id, user_id)) WITHOUT ROWID;
  CREATE TABLE page_groups (page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE, group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, role TEXT NOT NULL CHECK (role IN ('view','edit')), PRIMARY KEY (page_id, group_id)) WITHOUT ROWID;
  CREATE INDEX page_people_user ON page_people (user_id);
  CREATE INDEX page_groups_group ON page_groups (group_id);
  -- People who typed at the same time as user_id, as a JSON list.
  ALTER TABLE revisions ADD COLUMN others TEXT NOT NULL DEFAULT '[]';
  `,
  // Devices people are signed in on, and accounts that a company's own system looks after.
  `
  ALTER TABLE sessions ADD COLUMN id TEXT NOT NULL DEFAULT '';
  ALTER TABLE sessions ADD COLUMN made_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN seen_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN ip TEXT NOT NULL DEFAULT '';
  ALTER TABLE sessions ADD COLUMN agent TEXT NOT NULL DEFAULT '';
  ALTER TABLE sessions ADD COLUMN way TEXT NOT NULL DEFAULT '';
  UPDATE sessions SET id = lower(hex(randomblob(6))), made_at = expires_at - 2592000000, seen_at = expires_at - 2592000000;
  ALTER TABLE users ADD COLUMN erased INTEGER NOT NULL DEFAULT 0;
  -- Set when the link is for moving an account to this address, not for a new password.
  ALTER TABLE resets ADD COLUMN email TEXT COLLATE NOCASE;
  -- What a company's own system calls someone: its id for them, and the name they sign in with there.
  ALTER TABLE users ADD COLUMN outside_id TEXT;
  ALTER TABLE users ADD COLUMN outside_name TEXT COLLATE NOCASE;
  CREATE INDEX users_outside_name ON users (outside_name) WHERE outside_name IS NOT NULL;
  CREATE UNIQUE INDEX users_outside ON users (outside_id) WHERE outside_id IS NOT NULL;
  -- outside: '' for a group made here, 'scim' or the id of a sign-in provider for one that is kept up to date from there.
  ALTER TABLE groups ADD COLUMN outside TEXT NOT NULL DEFAULT '';
  ALTER TABLE groups ADD COLUMN outside_id TEXT;
  CREATE INDEX comments_user ON comments (user_id);
  CREATE INDEX activity_user ON activity (user_id);
  `,
  `
  -- The text of old versions moves into packs. size is how long it was, pack is where it went.
  ALTER TABLE revisions ADD COLUMN size INTEGER;
  ALTER TABLE revisions ADD COLUMN pack INTEGER;
  CREATE TABLE packs (id INTEGER PRIMARY KEY, page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE, body BLOB NOT NULL);
  CREATE INDEX packs_page ON packs (page_id);
  CREATE INDEX revisions_loose ON revisions (page_id, saved_at) WHERE pack IS NULL;
  CREATE INDEX revisions_pack ON revisions (pack) WHERE pack IS NOT NULL;
  `,
  `
  -- Tasks that name a person or a day, read from the pages. told: 0 not yet, 1 about the task, 2 that it is due.
  CREATE TABLE tasks (
    page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE, at INTEGER NOT NULL, user_id TEXT NOT NULL,
    text TEXT NOT NULL, done INTEGER NOT NULL, due TEXT, told INTEGER NOT NULL, made INTEGER NOT NULL, PRIMARY KEY (page_id, at, user_id)
  ) WITHOUT ROWID;
  CREATE INDEX tasks_user ON tasks (user_id, done, due);
  CREATE INDEX tasks_open ON tasks (done, due);
  CREATE INDEX tasks_due ON tasks (due) WHERE done = 0 AND due IS NOT NULL;
  CREATE INDEX tasks_new ON tasks (made) WHERE told = 0 AND done = 0 AND user_id <> '';
  INSERT OR IGNORE INTO to_index SELECT n FROM texts WHERE instr(body, '[ ]') > 0;
  -- Pages someone asked others to read, and who has said that they did.
  CREATE TABLE asks (page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE, user_id TEXT, at INTEGER NOT NULL, who TEXT NOT NULL, note TEXT NOT NULL DEFAULT '');
  CREATE TABLE confirms (page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, at INTEGER NOT NULL, PRIMARY KEY (page_id, user_id)) WITHOUT ROWID;
  CREATE INDEX confirms_user ON confirms (user_id);
  -- Words that people searched for without finding anything.
  CREATE TABLE misses (q TEXT PRIMARY KEY COLLATE NOCASE, n INTEGER NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX misses_at ON misses (at);
  `,
  // Access keys can end by themselves. Keys without a date go on until someone removes them.
  `
  ALTER TABLE tokens ADD COLUMN expires_at INTEGER;
  `,
  // Remember who was told about each comment, including replies and notices to the page owner.
  `
  ALTER TABLE notices ADD COLUMN comment_id TEXT REFERENCES comments(id) ON DELETE SET NULL;
  CREATE UNIQUE INDEX notices_comment ON notices (comment_id, user_id) WHERE comment_id IS NOT NULL;
  `,
  // An invite that more than one person can use, until it ends or is cancelled.
  `
  ALTER TABLE invites ADD COLUMN many INTEGER NOT NULL DEFAULT 0;
  `,
  // All of what stands in a [[link]] with a # in it, because that can be the title of a page too: [[C# guide]].
  `
  ALTER TABLE links ADD COLUMN whole TEXT;
  CREATE INDEX links_whole ON links (whole COLLATE NOCASE) WHERE whole IS NOT NULL;
  INSERT OR IGNORE INTO to_index SELECT n FROM texts WHERE body LIKE '%[[%#%]]%';
  `,
  // Recheck stored links on pages that may have links inside HTML comments.
  `INSERT OR IGNORE INTO to_index SELECT n FROM texts WHERE instr(body, '<!--') > 0;`,
  // Where someone is, as their browser says it: Asia/Kolkata. Empty until they used one.
  `ALTER TABLE users ADD COLUMN zone TEXT NOT NULL DEFAULT '';`,
  // Only the search index changes. Keep the same padding for short words as Search.one.
  `
  DROP TABLE pages_vocab;
  DROP TABLE pages_fts;
  CREATE VIRTUAL TABLE pages_fts USING fts5(title, body, files, content='', contentless_delete=1, tokenize='trigram remove_diacritics 1');
  CREATE VIRTUAL TABLE pages_vocab USING fts5vocab(pages_fts, 'row');
  INSERT INTO pages_fts (rowid, title, body, files)
    SELECT p.n, nfc(p.title) || '  ', nfc(x.body) || char(10, 10),
      (SELECT group_concat(nfc(name), char(10)) || char(10, 10) FROM files WHERE page_id = p.id)
    FROM pages p JOIN texts x ON x.n = p.n;
  `,
  // The titles a page had before, so a [[link]] with one of them still opens it. named_at is when it got the title it has now.
  `
  ALTER TABLE pages ADD COLUMN named_at INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE old_titles (title TEXT NOT NULL COLLATE NOCASE, page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE, at INTEGER NOT NULL, PRIMARY KEY (title, page_id)) WITHOUT ROWID;
  CREATE INDEX old_titles_page ON old_titles (page_id);
  `,
  // What someone wrote to go with a notice: why they declined a suggestion.
  `ALTER TABLE notices ADD COLUMN note TEXT NOT NULL DEFAULT '';`,
];

/** Which version of the data this program writes. */
export const LATEST = MIGRATIONS.length;
export type Row = Record<string, any>;

/** Statements that can change who may open what. After one of them, remembered answers about access are thrown away. */
const ACCESS = /^\s*(?:INSERT(?: OR \w+)? INTO|UPDATE|DELETE FROM)\s+(?:users|spaces|space_members|space_groups|groups|group_members|page_people|page_groups)\b/i;

/**
 * The search index leaves very large row numbers behind in SQLite, and SQLite reports the last one after any statement.
 * Node.js 26 throws when such a number does not fit, although the statement itself worked, so it is read as a BigInt.
 */
export function runSafely(s: StatementSync, ...args: SQLInputValue[]) {
  s.setReadBigInts(true);
  try {
    const { changes, lastInsertRowid } = s.run(...args);
    return { changes: Number(changes), lastInsertRowid: Number(lastInsertRowid) };
  } finally { s.setReadBigInts(false); }
}
export class Db {
  readonly raw: DatabaseSync;
  /** Goes up whenever people, groups, spaces or page limits change. */
  accessVersion = 1;
  private cache = new Map<string, { s: StatementSync; access: boolean }>();
  private depth = 0;
  private later: (() => void)[] = [];
  private outside = -1;

  constructor(readonly dir: string, opts: { say?: (line: string) => void; readOnly?: boolean; update?: 'yes' | 'refuse' | 'leave' } = {}) {
    if (!opts.readOnly) mkdirSync(join(dir, 'files'), { recursive: true });
    this.raw = new DatabaseSync(join(dir, 'wiki.db'), { readOnly: opts.readOnly ?? false });
    this.raw.function('nfc', { deterministic: true, directOnly: true }, (s) => String(s).normalize('NFC'));
    if (opts.readOnly) {
      this.raw.exec('PRAGMA busy_timeout = 5000; PRAGMA cache_size = -65536; PRAGMA temp_store = MEMORY;');
      return;
    }
    // Windows does not let anyone move or delete a file that is still open, so never leave it open after a failure.
    try { this.prepare(opts); } catch (e) { this.raw.close(); throw e; }
  }
  private prepare(opts: { say?: (line: string) => void; update?: 'yes' | 'refuse' | 'leave' }) {
    // FULL means that once we say something is saved, it survives a power cut too.
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA cache_size = -65536; PRAGMA temp_store = MEMORY; PRAGMA journal_size_limit = 67108864;');
    const { user_version: at } = this.raw.prepare('PRAGMA user_version').get() as { user_version: number };
    if (at > MIGRATIONS.length) throw new Error('This data folder was written by a newer version of Wikeep. Update Wikeep, then start it again.');
    // Only starting the wiki may update its data. A command could be run while an older version is still serving people.
    if (at < LATEST && opts.update === 'refuse') throw new Error('The wiki was last used with an older version. Start this version once, so it can update the data, then run this again.');
    if (at < LATEST && opts.update === 'leave') return;
    if (at && at < MIGRATIONS.length) this.copyBeforeUpdate(at, opts.say ?? (() => {}));
    for (let v = at; v < MIGRATIONS.length; v++) {
      this.tx(() => this.raw.exec(`${MIGRATIONS[v]}; PRAGMA user_version = ${v + 1};`));
    }
    if (at && at < MIGRATIONS.length) try { this.raw.exec('VACUUM'); } catch { /* only tidies up, and needs free space */ }
    this.raw.exec('PRAGMA optimize = 0x10002');
  }

  /** An update can change how things are stored, so the old data is set aside first. The last three are kept. */
  private copyBeforeUpdate(at: number, say: (line: string) => void) {
    const dir = join(this.dir, 'backups', 'before-updates');
    mkdirSync(dir, { recursive: true });
    const name = `${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.db`;
    say(`Updating the wiki's data. A copy of how it was is kept in ${join(dir, name)}`);
    try { this.raw.prepare('VACUUM INTO ?').run(join(dir, name)); } catch (e) {
      rmSync(join(dir, name), { force: true });
      throw new Error(`Could not set aside a copy of the wiki before updating it, so nothing was changed. ${(e as Error).message === 'database or disk is full' ? 'The disk is full.' : (e as Error).message}`);
    }
    for (const old of readdirSync(dir).filter((f) => f.endsWith('.db')).sort().slice(0, -3)) rmSync(join(dir, old), { force: true });
    void at;
  }

  /** Every statement used so far. The tests check that none of them reads a whole large table. */
  get used() { return [...this.cache.keys()]; }
  private stmt(sql: string): StatementSync {
    let c = this.cache.get(sql);
    if (!c) {
      if (this.cache.size >= 1000) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(sql, (c = { s: this.raw.prepare(sql), access: ACCESS.test(sql) }));
    }
    if (c.access) this.accessVersion++;
    return c.s;
  }
  get<T = Row>(sql: string, ...args: SQLInputValue[]): T | undefined { return this.stmt(sql).get(...args) as T | undefined; }
  all<T = Row>(sql: string, ...args: SQLInputValue[]): T[] { return this.stmt(sql).all(...args) as T[]; }
  run(sql: string, ...args: SQLInputValue[]) { return runSafely(this.stmt(sql), ...args); }

  /** Runs `fn` in one transaction. Nested calls join the outer one. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.raw.exec('BEGIN IMMEDIATE');
    this.depth++;
    let out: T;
    try {
      out = fn();
      this.raw.exec('COMMIT');
    } catch (e) {
      this.later = [];
      this.accessVersion++; // anything worked out from the changes that were just undone is wrong
      try { this.raw.exec('ROLLBACK'); } catch { /* SQLite already undid it, as it does when the disk is full */ }
      throw e;
    } finally {
      this.depth--;
    }
    const later = this.later;
    this.later = [];
    for (const f of later) try { f(); } catch (e) { report.problem('Something that follows a change did not work.', e); }
    return out;
  }
  /** Runs `fn` once the changes being made are safely stored, or now if there are none. Dropped if they fail. */
  after(fn: () => void) { if (this.depth) this.later.push(fn); else fn(); }

  /** Notices changes made by another program, such as "wikeep password" while the wiki is running. */
  look() {
    const { data_version: v } = this.stmt('PRAGMA data_version').get() as { data_version: number };
    if (v !== this.outside) { this.outside = v; this.accessVersion++; }
  }

  setting(key: string): string | undefined { return this.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key)?.value; }
  json<T>(key: string, fallback: T): T { const v = this.setting(key); return v === undefined ? fallback : { ...fallback, ...JSON.parse(v) }; }
  setSetting(key: string, value: string) { this.run('INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value); }
  close() { this.raw.close(); }
}

const ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
/** A short random id that is easy to read aloud. */
export function newId(length = 10): string {
  let out = '';
  while (out.length < length) for (const b of randomBytes(length * 2)) if (b < 248 && out.length < length) out += ALPHABET[b % 31];
  return out;
}

export const marks = (n: number) => Array(n).fill('?').join(',');
/** `x IN ${LIST}` takes a list of any length as one JSON value, so the same statement serves every length. */
export const LIST = '(SELECT value FROM json_each(?))';
