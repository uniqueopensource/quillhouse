/** The smallest single replacement that turns `from` into `to`. Never splits a surrogate pair. */
export function smallestEdit(from: string, to: string): { at: number; remove: number; insert: string } | null {
  if (from === to) return null;
  let a = 0;
  const max = Math.min(from.length, to.length);
  while (a < max && from.charCodeAt(a) === to.charCodeAt(a)) a++;
  if (a > 0 && isHigh(from.charCodeAt(a - 1))) a--;
  let b = 0;
  while (b < max - a && from.charCodeAt(from.length - 1 - b) === to.charCodeAt(to.length - 1 - b)) b++;
  if (b > 0 && isLow(from.charCodeAt(from.length - b))) b--;
  return { at: a, remove: from.length - a - b, insert: to.slice(a, to.length - b) };
}
const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

const CODE_BLOCK = /^( {0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\2[`~]*[ \t]*$|(?![\s\S]))/gm;
const CODE_WORD = /(`+)(?!`)[^\n]*?[^`]\1(?!`)/g;
/** Replaces fenced and inline code with spaces, so links inside code are not treated as links. */
function withoutCode(md: string): string {
  return md.replace(CODE_BLOCK, (m) => m.replace(/[^\n]/g, ' ')).replace(CODE_WORD, (m) => ' '.repeat(m.length));
}
/** Changes a text, but leaves fenced and inline code in it as it is. */
export function outsideCode(md: string, change: (text: string) => string): string {
  const around = (text: string, code: RegExp, rest: (text: string) => string) => {
    let out = '', from = 0;
    for (const m of text.matchAll(code)) { out += rest(text.slice(from, m.index)) + m[0]; from = m.index + m[0].length; }
    return out + rest(text.slice(from));
  };
  return around(md, CODE_BLOCK, (text) => around(text, CODE_WORD, change));
}

export interface PageLink { id?: string; title?: string }
/** Finds links to other pages: [text](/p/id) and [[Page title]]. */
export function pageLinks(md: string): PageLink[] {
  const text = withoutCode(md);
  const seen = new Set<string>();
  const out: PageLink[] = [];
  const add = (key: string, link: PageLink) => { if (!seen.has(key)) { seen.add(key); out.push(link); } };
  for (const m of text.matchAll(/\]\(<?\/p\/([a-z0-9]+)/g)) add(m[1]!, { id: m[1]! });
  for (const m of text.matchAll(/\[\[([^\[\]|\n]{1,200})(?:\|[^\[\]\n]{1,200})?\]\]/g)) {
    const title = m[1]!.split('#')[0]!.trim();
    if (title) add(`[[${title.toLowerCase()}`, { title });
  }
  return out;
}

const TASK = () => /^[ \t]*(?:>[ \t]*)*(?:[-*+]|\d+[.)])[ \t]+\[([ xX])\](?=\s)/gm;
export interface Task { at: number; text: string; done: boolean; due: string | null }
/** The tasks on a page, in order. A day is written like 2027-01-31. */
export function tasksIn(md: string): Task[] {
  if (!md.includes('[')) return [];
  let at = 0;
  return [...withoutCode(md).matchAll(TASK())].map((m) => {
    const from = m.index + m[0].length;
    const end = md.indexOf('\n', from);
    const line = md.slice(from, end < 0 ? undefined : end);
    const day = /(?<![\d-])20\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?![\d-])/.exec(line)?.[0] ?? null;
    const text = line.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_, a, b) => b ?? a).replace(/[*_~`]{1,3}(?=\S)|(?<=\S)[*_~`]{1,3}/g, '').replace(/\s+/g, ' ').trim().slice(0, 300);
    return { at: at++, text, done: m[1] !== ' ', due: day && new Date(day).toISOString().startsWith(day) ? day : null };
  });
}
/** Ticks or unticks the nth task on a page. Returns null if there is no such task any more.
 *  `text` is what the task says, for lists that may be older than the page. */
export function setTask(md: string, n: number, on: boolean, text?: string): string | null {
  if (text !== undefined) {
    const all = tasksIn(md);
    if (all[n]?.text !== text) { const now = all.find((x) => x.text === text); if (!now) return null; n = now.at; }
  }
  const task = TASK();
  let i = 0;
  for (const m of withoutCode(md).matchAll(task)) if (i++ === n) { const at = m.index + m[0].length - 2; return md.slice(0, at) + (on ? 'x' : ' ') + md.slice(at + 1); }
  return null;
}

export interface Hit { text: string; marks: [number, number][] }
/** A short piece of `body` around the first match, with the matching ranges. */
export function snippet(body: string, words: string[], size = 170): Hit {
  // Markdown signs are dropped only where they mark up a word (_emphasis_, **bold**,
  // a heading's #). Inside a word they are part of it: MAX_SIZE, a*b, a#b and a|b
  // must stay as written, or the search word is never found in the flattened text.
  const flat = body.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, '').replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '').replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/(?<![\p{L}\p{M}\p{N}_])_+|(?<!_)_+(?![\p{L}\p{M}\p{N}_])/gu, '')
    .replace(/(?<![\p{L}\p{M}\p{N}])[*`~]+|[*`~]+(?![\p{L}\p{M}\p{N}])/gu, '')
    .replace(/(?<![\p{L}\p{N}])[#>|]+(?![\p{L}\p{N}])/gu, ' ')
    .replace(/\s+/g, ' ').trim();
  const low = flat.toLowerCase();
  const first = Math.min(...words.map((w) => { const i = low.indexOf(w.toLowerCase()); return i < 0 ? Infinity : i; }));
  let start = first === Infinity ? 0 : Math.max(0, first - 50);
  if (start > 0) { const s = flat.indexOf(' ', start); if (s > 0 && s < first) start = s + 1; }
  let text = flat.slice(start, start + size);
  if (start > 0) text = `…${text}`;
  if (start + size < flat.length) text += '…';
  return { text, marks: ranges(text, words) };
}
export function ranges(text: string, words: string[]): [number, number][] {
  const low = text.toLowerCase();
  const hits: [number, number][] = [];
  if (low.length !== text.length) return hits;
  for (const w of words) {
    const lw = w.toLowerCase();
    for (let i = low.indexOf(lw); lw && i >= 0; i = low.indexOf(lw, i + lw.length)) hits.push([i, i + lw.length]);
  }
  hits.sort((x, y) => x[0] - y[0]);
  const merged: [number, number][] = [];
  for (const h of hits) {
    const last = merged.at(-1);
    if (last && h[0] <= last[1]) last[1] = Math.max(last[1], h[1]); else merged.push([...h]);
  }
  return merged;
}

export type Fresh = 'none' | 'ok' | 'soon' | 'due';
const DAY = 86_400_000;
/** Whether a page has been checked recently enough, given how often it should be. */
export function freshness(p: { review_days: number | null; checked_at: number | null; created_at: number }, now = Date.now()): { state: Fresh; dueAt: number | null } {
  if (!p.review_days) return { state: 'none', dueAt: null };
  const dueAt = (p.checked_at ?? p.created_at) + p.review_days * DAY;
  return { state: now >= dueAt ? 'due' : now >= dueAt - Math.min(7, p.review_days / 4) * DAY ? 'soon' : 'ok', dueAt };
}

export const slug = (title: string) => title.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60);

function withoutTags(s: string) {
  let before: string;
  do { before = s; s = s.replace(/<[^>]+>/g, ''); } while (s !== before);
  return s;
}
/** The address of a heading on its page: "Time off" is time-off. */
export const headingId = (text: string) => withoutTags(text.toLowerCase()).normalize('NFC')
  // Marks such as the vowel signs of Hindi and Thai are part of the word. The invisible ones (FE00 to FE0F) only choose the look of an emoji.
  .replace(/[^\p{L}\p{N}\p{Mn}\p{Mc}\s-]|[\uFE00-\uFE0F]/gu, '').trim().replace(/\s+/g, '-');

/** The address of a heading on a page that may already use it: the second Step is step-1, and a later Step 1 cannot take that address again. */
export function uniqueHeadingId(text: string, used: Set<string>): string {
  const base = headingId(text) || 'section';
  let id = base;
  for (let n = 1; used.has(id); n++) id = base + '-' + n;
  used.add(id);
  return id;
};
