import { copyFileSync, cpSync, createReadStream, createWriteStream, existsSync, linkSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { type Entry, ZipReader } from './zip.ts';
import { type Access, type Actor, Fail, log } from './core.ts';
import { type Db, newId, runSafely } from './db.ts';
import type { Pages } from './pages.ts';
import { headingId } from '../shared/text.ts';

const TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', pdf: 'application/pdf',
};
// The cut at 120 comes before the end is trimmed, and never leaves half an emoji behind.
const cleanName = (n: string) => n.normalize('NFC').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[-.\s]+/, '').slice(0, 120).replace(/[\ud800-\udbff]$/, '').replace(/[.\s]+$/, '') || 'file';
/** Windows keeps these names for devices, whatever follows the dot. A page called "Con" becomes "Con_". */
const pageName = (title: string) => cleanName(title).replace(/^(con|prn|aux|nul|(?:com|lpt)[1-9¹²³])\s*(?=\.|$)/i, '$1_');

/** Reads a Range header, which players send to jump to a point. Null means the whole file: no header, or one that asks for several parts or that we cannot read. */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | 'outside' | null {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header?.trim() ?? '');
  if (!m || (!m[1] && !m[2]) || (m[1] && m[2] && Number(m[1]) > Number(m[2]))) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2])); // "-3" is the last three bytes
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start < size ? { start, end } : 'outside';
}

/** Uploaded files. Kept on disk by id, so a file name from a visitor never becomes a path. */
export class Files {
  constructor(private db: Db, private access: Access) {}
  path(id: string) { return join(this.db.dir, 'files', id); }

  /** Writes an upload to disk as it arrives, so its size does not matter to memory. It only counts once it is complete. */
  async receive(actor: Actor, pageId: string, name: string, from: Readable, max: number) {
    this.access.page(actor, pageId, 2);
    const id = newId(16);
    const part = `${this.path(id)}.part`;
    try {
      const size = await store(from, part, max);
      if (!size) throw new Fail(400, 'That file is empty.');
      this.access.page(actor, pageId, 2); // a long upload leaves time for things to change
      renameSync(part, this.path(id));
      return this.note(id, pageId, name, size, actor.user.id);
    } catch (e) { rmSync(part, { force: true }); this.remove([id]); throw e; }
  }
  /** Adds a file whose contents are already here, during an import. */
  put(pageId: string, name: string, data: Uint8Array, userId: string) {
    const id = newId(16);
    writeFileSync(this.path(id), data);
    return this.note(id, pageId, name, data.length, userId);
  }
  /** Gives a new page its own entry for every file in a text it copies, and returns the text with links to those. A file this person cannot open stays with its own page. */
  copyInto(actor: Actor, pageId: string, body: string): string {
    const copies = new Map<string, string>();
    return body.replace(/(?<![\w./-])\/files\/([a-z0-9]{16})(?=\/)/g, (link, id: string) => {
      if (!copies.has(id)) copies.set(id, this.copy(actor, pageId, id) ?? id);
      return link.replace(id, copies.get(id)!);
    });
  }
  private copy(actor: Actor, pageId: string, from: string): string | null {
    const f = this.info(from);
    if (!f || !this.exists(from)) return null;
    try { this.access.page(actor, f.page_id, 1, true); } catch (e) { if (e instanceof Fail) return null; throw e; }
    const id = newId(16);
    second(this.path(from), this.path(id));
    this.note(id, pageId, f.name, f.size, actor.user.id);
    return id;
  }
  private note(id: string, pageId: string, name: string, size: number, userId: string) {
    const safe = cleanName(name);
    this.db.run('INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?)', id, pageId, safe, TYPES[safe.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream', size, userId, Date.now());
    return { id, name: safe, url: `/files/${id}/${encodeURIComponent(safe)}` };
  }
  info(id: string) { return this.db.get<{ id: string; page_id: string; name: string; type: string; size: number }>('SELECT id, page_id, name, type, size FROM files WHERE id = ?', id); }
  /** The whole file, or only the bytes from start to end. Both are included. */
  open(id: string, part?: { start: number; end: number }) { return createReadStream(this.path(id), part); }
  exists(id: string) { return existsSync(this.path(id)); }
  remove(ids: string[]) { for (const id of ids) rmSync(this.path(id), { force: true }); }

  /** Files on disk that no page has, left behind by an upload that was cut off, and files that pages have but the disk does not. */
  check(): { spare: string[]; missing: { id: string; name: string; page: string }[] } {
    const known = new Map(this.db.all<{ id: string; name: string; page: string }>('SELECT f.id, f.name, p.title page FROM files f JOIN pages p ON p.id = f.page_id').map((f) => [f.id, f]));
    const spare: string[] = [];
    for (const f of readdirSync(join(this.db.dir, 'files'))) if (!known.delete(f) && Date.now() - statSync(join(this.db.dir, 'files', f)).mtimeMs > 86_400_000) spare.push(f);
    return { spare, missing: [...known.values()] };
  }
}

/** Saves a stream to a file and says how large it was. Gives up when nothing arrives for a minute. */
export async function store(from: Readable, path: string, max: number): Promise<number> {
  let size = 0;
  const tooLarge = () => new Fail(413, `That is too large. The limit is ${Math.floor(max / 1048576)} MB.`);
  if (Number((from as any).headers?.['content-length'] ?? 0) > max) throw tooLarge();
  let idle: NodeJS.Timeout | undefined;
  const wait = () => { clearTimeout(idle); idle = setTimeout(() => from.destroy(new Fail(408, 'The upload stopped halfway. Try again.')), 60_000); };
  wait();
  try {
    await pipeline(from, async function* (parts: AsyncIterable<Buffer>) { for await (const c of parts) { wait(); if ((size += c.length) > max) throw tooLarge(); yield c; } }, createWriteStream(path, { flags: 'wx' }));
  } finally { clearTimeout(idle); }
  return size;
}

/** Lets everything else run every few milliseconds during a long job, so people do not notice it. */
export function breather(ms = 20) {
  let end = performance.now() + ms;
  return { over: () => performance.now() > end, rest: async () => { if (performance.now() > end) { await new Promise((r) => setImmediate(r)); end = performance.now() + ms; } } };
}

// ---------- export ----------

export interface Exported { path: string; at: number; text?: string; file?: { id: string; size: number } }

/** Every page of a space as Markdown, one at a time, each followed by the files it uses. `can` limits it to what one person may open. */
export async function* exportSpace(db: Db, files: Files, spaceId: string, can?: { sql: string; args: string[] }): AsyncGenerator<Exported> {
  const pages = db.all<any>(`SELECT p.id, p.n, p.parent_id, p.title, p.icon, p.updated_at FROM pages p WHERE p.space_id = ? AND p.trashed_at IS NULL${can ? ` AND ${can.sql}` : ''} ORDER BY p.position, p.n`, spaceId, ...(can?.args ?? []));
  const kids = new Map<string | null, any[]>();
  for (const p of pages) { const list = kids.get(p.parent_id); if (list) list.push(p); else kids.set(p.parent_id, [p]); }
  const where = new Map<string, string>();
  const place = (parent: string | null, dir: string) => {
    const used = new Set<string>();
    for (const p of kids.get(parent) ?? []) {
      let name = pageName(p.title);
      for (let i = 2; used.has(name.toLowerCase()); i++) name = `${pageName(p.title)} ${i}`;
      used.add(name.toLowerCase());
      where.set(p.id, `${dir}${name}.md`);
      place(p.id, `${dir}${name}/`);
    }
  };
  place(null, '');
  const done = new Set<string>();
  const turn = breather();
  for (const p of pages) {
    await turn.rest();
    const path = where.get(p.id);
    const row = path && db.get<{ body: string }>('SELECT body FROM texts WHERE n = ?', p.n);
    if (!row) continue;
    const up = '../'.repeat(path.split('/').length - 1);
    const found: { path: string; id: string; size: number }[] = [];
    const body = row.body
      .replace(/\]\(<?\/p\/([a-z0-9]+)[^)\s>]*>?/g, (m, id) => (where.has(id) ? `](${up}${where.get(id)!.split('/').map(encodeURIComponent).join('/')}` : m))
      .replace(/\/files\/([a-z0-9]+)\/([^)\s"'>]+)/g, (m, id, name) => {
        const f = files.info(id);
        if (!f || !files.exists(id)) return m;
        const at = `files/${id}-${cleanName(decodeSafe(name))}`;
        if (!done.has(id)) { done.add(id); found.push({ path: at, id, size: f.size }); }
        return `${up}${at.split('/').map(encodeURIComponent).join('/')}`;
      });
    const tags = db.all<{ tag: string }>('SELECT tag FROM tags WHERE page_id = ?', p.id).map((t) => t.tag);
    const head = [`title: ${JSON.stringify(p.title)}`, ...(p.icon ? [`icon: ${JSON.stringify(p.icon)}`] : []), ...(tags.length ? [`tags: ${JSON.stringify(tags)}`] : []), `updated: ${new Date(p.updated_at).toISOString()}`];
    yield { path, at: p.updated_at, text: `---\n${head.join('\n')}\n---\n\n${body}${body.endsWith('\n') ? '' : '\n'}` };
    for (const f of found) yield { path: f.path, at: p.updated_at, file: { id: f.id, size: f.size } };
  }
}
const decodeSafe = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

/** Writes an export into a folder. */
export async function writeTree(db: Db, files: Files, spaceId: string, dir: string): Promise<number> {
  let count = 0;
  for await (const e of exportSpace(db, files, spaceId)) {
    const full = join(dir, e.path);
    mkdirSync(join(full, '..'), { recursive: true });
    if (e.file) copyFileSync(files.path(e.file.id), full); else { writeFileSync(full, e.text!); count++; }
  }
  return count;
}

// ---------- full copies ----------

/** Files never change once they are here, so on the same disk a second name for one is as good as a second copy and takes no room. */
function second(from: string, to: string) { try { linkSync(from, to); } catch { copyFileSync(from, to); } }

/** Makes a complete copy of the wiki and checks it. It only gets its name once it is whole, so a half-made copy is never mistaken for one. */
export function backup(db: Db, dir: string) {
  if (existsSync(join(dir, 'wiki.db'))) throw new Error(`${dir} already holds a backup. Choose a new folder.`);
  const part = `${dir}.part`;
  rmSync(part, { recursive: true, force: true });
  mkdirSync(join(part, 'files'), { recursive: true });
  try {
    runSafely(db.raw.prepare('VACUUM INTO ?'), join(part, 'wiki.db'));
    const made = checkCopy(part);
    let count = 0;
    let bytes = 0;
    for (const f of made.files) {
      const from = join(db.dir, 'files', f);
      if (!existsSync(from)) continue;
      second(from, join(part, 'files', f));
      bytes += statSync(from).size;
      count++;
    }
    if (existsSync(join(db.dir, 'plugins'))) cpSync(join(db.dir, 'plugins'), join(part, 'plugins'), { recursive: true });
    const about = { made: new Date().toISOString(), pages: made.pages, files: count, bytes: statSync(join(part, 'wiki.db')).size, fileBytes: bytes };
    writeFileSync(join(part, 'about.json'), `${JSON.stringify(about, null, 2)}\n`);
    if (existsSync(dir)) for (const f of readdirSync(part)) renameSync(join(part, f), join(dir, f)); else renameSync(part, dir);
    return about;
  } finally { rmSync(part, { recursive: true, force: true }); }
}

/** Opens a copy and reads all of it, to be sure it can be used when it is needed. */
export function checkCopy(dir: string): { pages: number; files: string[]; version: number } {
  const copy = new DatabaseSync(join(dir, 'wiki.db'), { readOnly: true });
  try {
    const result = copy.prepare('PRAGMA quick_check(1)').get() as { quick_check: string };
    if (result.quick_check !== 'ok') throw new Error(`The copy is damaged: ${result.quick_check}`);
    return {
      version: (copy.prepare('PRAGMA user_version').get() as any).user_version,
      pages: (copy.prepare('SELECT count(*) c FROM pages WHERE trashed_at IS NULL').get() as any).c,
      files: copy.prepare('SELECT id FROM files').all().map((f: any) => f.id),
    };
  } finally { copy.close(); }
}

// ---------- import ----------

const MAX_FILES = 100_000;
const MAX_ONE = 512 * 1024 * 1024;

/**
 * Reads a zip of Markdown files and folders into a space. Works with exports from most note and wiki apps.
 * It works in short turns so the wiki stays quick, and the new pages stay out of sight until all of them are in.
 */
export async function importZip(db: Db, pages: Pages, files: Files, actor: Actor, spaceId: string, parent: string | null, from: string, say: (done: number, total: number) => void = () => {}): Promise<{ pages: number; files: number; skipped: string[] }> {
  let zip: ZipReader;
  let entries: Entry[];
  try { zip = new ZipReader(from); } catch { throw new Fail(400, 'That file is not a zip we can read.'); }
  const batch = `import ${newId()}`;
  const written: string[] = [];
  try {
    entries = zip.entries.filter((f) => !/(^|\/)(__MACOSX|\.git|\.obsidian|\.trash|\.DS_Store)(\/|$)/.test(f.name));
    if (entries.length > MAX_FILES) throw new Fail(413, 'That zip is too large. Split it into smaller zips.');
    return await bring();
  } catch (e) {
    pages.dropBatch(batch);
    files.remove(written);
    throw e;
  } finally { zip.close(); }

  async function bring() {
  const norm = (p: string) => p.replace(/\\/g, '/').split('/').filter((s) => s && s !== '.').reduce<string[]>((a, s) => { if (s === '..') a.pop(); else a.push(s); return a; }, []).join('/');
  const all = new Map(entries.map((e) => [norm(e.name), e]));
  const bytes = (key: string) => { const e = all.get(key)!; if (e.size > MAX_ONE) throw new Fail(413, 'That zip is too large. Split it into smaller zips.'); try { return zip.data(e); } catch { throw new Fail(400, 'That file is not a zip we can read.'); } };
  const docs = [...all.keys()].filter((k) => /\.(md|markdown)$/i.test(k)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  if (!docs.length) throw new Fail(400, 'There are no Markdown (.md) files in that zip.');

  const decoder = new TextDecoder();
  // A leading folder that holds everything adds nothing, so leave it out.
  const tops = new Set(docs.map((d) => (d.includes('/') ? d.split('/')[0] : '')));
  const strip = tops.size === 1 && ![...tops].includes('') ? `${[...tops][0]}/` : '';

  interface Doc { path: string | null; title: string; icon: string; tags: string[]; id: string; up: Doc | null }
  const byDir = new Map<string, Doc>(); // folder or page path without .md -> page
  const list: Doc[] = [];
  const result = { pages: 0, files: 0, skipped: [] as string[] };
  const tidy = (s: string) => s.replace(/\s+[0-9a-f]{32}$/i, '').trim() || 'Untitled';

  const ensure = (key: string): Doc | null => {
    if (!key) return null;
    const found = byDir.get(key.toLowerCase());
    if (found) return found;
    const up = key.includes('/') ? key.slice(0, key.lastIndexOf('/')) : '';
    const above = ensure(up);
    const doc: Doc = { path: null, title: tidy(key.split('/').pop()!), icon: '', tags: [], id: newId(), up: above };
    result.pages++;
    byDir.set(key.toLowerCase(), doc);
    list.push(doc);
    return doc;
  };

  /** Reads one file, takes its title, icon and tags from the top, and gives back the rest. */
  const open = (path: string, doc: Doc): string => {
      let text = decoder.decode(bytes(path)).replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
      const front = /^---\n([\s\S]*?)\n---\n*/.exec(text);
      if (front) {
        text = text.slice(front[0].length);
        const value = (k: string) => { const m = new RegExp(`^${k}:[ \\t]*(.+)$`, 'm').exec(front[1]!)?.[1]?.trim(); if (!m) return ''; try { return JSON.parse(m); } catch { return m.replace(/^['"]|['"]$/g, ''); } };
        const title = value('title');
        if (typeof title === 'string' && title) doc.title = title;
        const icon = value('icon');
        if (typeof icon === 'string') doc.icon = icon.length <= 16 ? icon : '';
        // Tags are on one line, or below it with a dash in front of each, which is how Obsidian writes them.
        const listed = /^tags:[ \t]*\n((?:[ \t]*-(?:[ \t].*)?(?:\n|$))+)/m.exec(front[1]!)?.[1];
        const tags = listed ? listed.split('\n').map((l) => l.replace(/^[ \t]*-/, '')) : value('tags');
        // In brackets only a comma ends a tag, so that one can have a space in it.
        const inline = typeof tags === 'string' ? /^\[(.*)\]$/.exec(tags)?.[1]?.split(',') ?? tags.split(/[,\s]+/) : [];
        doc.tags = (Array.isArray(tags) ? tags : inline).map((t: unknown) => String(t).trim().replace(/^['"#]+|['"]+$/g, '').slice(0, 40)).filter(Boolean).slice(0, 30);
      }
      const h1 = /^\s*# +(.+?)\s*#*\n+/.exec(`${text}\n`);
      if (h1 && (h1[1]!.trim().toLowerCase() === doc.title.toLowerCase())) text = text.slice(Math.min(h1[0].length, text.length));
      return text;
  };

    const turn = breather();
    for (const [i, path] of docs.entries()) {
      const rel = path.slice(strip.length).replace(/\.(md|markdown)$/i, '');
      const index = /(^|\/)(readme|index|_index)$/i.test(rel) && rel.includes('/');
      const doc = ensure(index ? rel.slice(0, rel.lastIndexOf('/')) : rel)!;
      if (doc.path) { result.skipped.push(path); continue; }
      doc.path = path;
      open(path, doc);
      if (turn.over()) { say(i / 5, docs.length); await turn.rest(); }
    }
    // Second pass: every page has an id now, so links and pictures can point at the right place.
    const byTitle = new Map(list.map((d) => [d.title.toLowerCase(), d]));
    const byPath = new Map(list.map((d) => [d.path, d]));
    const byName = new Map([...all.keys()].map((k) => [k.split('/').pop()!.toLowerCase(), k]));
    const into = pages.beginBatch(actor, batch, spaceId, parent);
    const write = (doc: Doc) => {
      into.add({ id: doc.id, parent: doc.up?.id ?? parent, title: doc.title, icon: doc.icon, tags: doc.tags });
      if (!doc.path) return into.fill(doc.id, doc.title, '');
      const dir = doc.path.includes('/') ? doc.path.slice(0, doc.path.lastIndexOf('/') + 1) : '';
      const added = new Map<string, string>();
      const attach = (target: string): string | null => {
        const key = [norm(dir + target), norm(target), byName.get(target.split('/').pop()!.toLowerCase()) ?? ''].find((k) => all.has(k));
        if (!key || /\.(md|markdown)$/i.test(key)) return null;
        if (!added.has(key)) { const f = files.put(doc.id, key.split('/').pop()!, bytes(key), actor.user.id); written.push(f.id); added.set(key, f.url); result.files++; }
        return added.get(key)!;
      };
      const body = open(doc.path, doc)
        .replace(/!\[\[([^\]|\n]+)(?:\|[^\]\n]*)?\]\]/g, (m, t) => { const url = attach(t.trim()); return url ? `![${t.trim().split('/').pop()}](${url})` : m; })
        .replace(/\[\[([^\]|#\n]+)(#[^\]|\n]*)?(?:\|([^\]\n]+))?\]\]/g, (m, t, h, label) => {
          const to = byTitle.get(t.trim().split('/').pop()!.toLowerCase());
          // "#Part#Smaller part" leads to the last one. "#^id" is a paragraph in Obsidian, and Wikeep has no address for that.
          const heading = h?.split('#').pop()!.trim();
          const at = heading && !heading.startsWith('^') ? headingId(heading) : '';
          return to ? `[${label ?? t.trim()}](/p/${to.id}${at ? `#${at}` : ''})` : m;
        })
        .replace(/\]\((<[^>\n]+>|[^)\s]+)((?:\s+"[^"\n]*")?)\)/g, (m, raw: string, extra: string) => {
          const target = decodeSafe(raw.replace(/^<|>$/g, ''));
          if (/^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(target)) return m;
          const [path, hash] = target.split('#') as [string, string?];
          if (/\.(md|markdown)$/i.test(path)) {
            const key = norm(dir + path);
            const to = byPath.get(key);
            return to ? `](/p/${to.id}${hash ? `#${hash}` : ''})` : m;
          }
          const url = attach(path);
          return url ? `](${url}${extra})` : m;
        });
      into.fill(doc.id, doc.title, body);
    };
    for (let i = 0; i < list.length;) {
      db.tx(() => { do write(list[i++]!); while (i < list.length && !turn.over()); });
      say(docs.length / 5 + (i / list.length) * docs.length * 0.8, docs.length);
      await turn.rest();
    }
    into.show();
  log(db, actor, 'space.imported', `${result.pages} pages, ${result.files} files`);
  return result;
  }
}
