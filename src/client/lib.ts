import { useEffect, useState } from 'preact/hooks';

export interface Person { id: string; name: string; color: string }
export interface Space { id: string; name: string; icon: string; about: string; private: boolean; teamRole: 'view' | 'edit'; level: 1 | 2 | 3 }
declare const VERSION: string;
export interface Node { id: string; parent: string | null; at: number; closed: 0 | 1 | 2; title: string; icon: string; fresh: 'none' | 'ok' | 'soon' | 'due'; template: boolean }
export interface Me {
  team: string; setup?: boolean; signedOut?: boolean; version: string; base: string; maxUpload: number;
  ways?: { id: string; name: string }[]; passwords?: boolean; directory?: boolean; canReset?: boolean; plugins: { id: string; hash: string; css: boolean }[]; css: string; canAsk: boolean; canMail: boolean;
  user: { id: string; name: string; email: string; role: 'owner' | 'admin' | 'member' | 'guest'; color: string; lang: string; zone: string; emailNotices: boolean; twoStep: boolean; hasPassword: boolean; byPassword: boolean }; spaces: Space[]; unread: number;
  tasksDue: number; mustTwoStep?: boolean; rules: { publicLinks: boolean; canMakeSpaces: boolean; exports: 'readers' | 'managers'; trashDays: number };
}
export interface Page {
  id: string; title: string; icon: string; body: string; space: { id: string; name: string; icon: string }; parent: string | null;
  above: { id: string; title: string; icon: string }[]; template: boolean; canEdit: boolean; canManage: boolean; trashedAt: number | null; closed: 0 | 1 | 2;
  createdAt: number; createdBy: Person | null; updatedAt: number; updatedBy: Person | null; updatedVia: string;
  owner: Person | null; reviewDays: number | null; checkedAt: number | null; fresh: { state: Node['fresh']; dueAt: number | null };
  stamps: { at: number; who: Person | null }[]; tags: string[]; starred: boolean; linkedFrom: { id: string; title: string; icon: string }[];
  links: Record<string, string | null>; editing: Person[]; following: boolean; seenBy: number; files: { id: string; name: string; size: number; at: number }[]; openComments: number; openSuggestions: number; ask: { at: number; note: string; by: Person | null; mine: boolean; done: number | null } | null;
}

export class ApiError extends Error { constructor(readonly status: number, message: string) { super(message); } }

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; raw?: Blob } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method: opts.method ?? (opts.body !== undefined || opts.raw ? 'POST' : 'GET'),
      headers: opts.body !== undefined ? { 'content-type': 'application/json' } : {},
      body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
    });
  } catch { throw new ApiError(0, t('Cannot reach the server. Check your connection, then try again.')); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && state.me && !state.me.signedOut && !path.startsWith('/shared')) void loadMe();
    throw new ApiError(res.status, `${data.error ? t(data.error) : t('Something went wrong. Try again.')}${data.ref ? ` (${data.ref})` : ''}`);
  }
  return data as T;
}

// ---------- shared state ----------
interface State {
  me: Me | null; path: string; trees: Record<string, Node[]>; toast: { id: number; text: string; bad?: boolean; undo?: () => void } | null;
  dialog: any; menu: boolean; version: Record<string, number>; online: boolean; outdated: boolean;
}
export let state: State = { me: null, path: location.pathname + location.search, trees: {}, toast: null, dialog: null, menu: false, version: {}, online: true, outdated: false };
const watchers = new Set<() => void>();
export function set(change: Partial<State>) { state = { ...state, ...change }; for (const w of [...watchers]) w(); }
export function use<T>(pick: (s: State) => T): T {
  const [value, setValue] = useState(() => pick(state));
  useEffect(() => {
    const check = () => setValue(() => pick(state));
    check();
    watchers.add(check);
    return () => { watchers.delete(check); };
  }, []);
  return value;
}

/** Loads data and loads it again when `keys` change. Late answers to old questions are dropped. */
export function useLoad<T>(load: () => Promise<T>, keys: unknown[]): { data: T | null; error: ApiError | null; reload: () => void } {
  const [s, setS] = useState<{ data: T | null; error: ApiError | null }>({ data: null, error: null });
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    load().then((data) => live && setS({ data, error: null }), (error) => live && setS((o) => ({ data: error.status ? null : o.data, error })));
    return () => { live = false; };
  }, [...keys, n]);
  return { ...s, reload: () => setN((x) => x + 1) };
}

export function go(path: string, replace = false) {
  if (path !== state.path) { if (replace) history.replaceState(null, '', path); else history.pushState(null, '', path); }
  set({ path, menu: false });
}
addEventListener('popstate', () => set({ path: location.pathname + location.search, dialog: null }));

/** A time zone that the server does not know. Saying it once is enough. */
let unknownZone = '';
export async function loadMe() {
  let me = await api<Me>('/me');
  // What is due today depends on where someone is. The server has to know it too, because it tells people about tasks while they are away.
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (me.user && !me.mustTwoStep && zone && zone !== me.user.zone && zone !== unknownZone) {
    try {
      await api('/me', { method: 'PATCH', body: { zone } });
      me = await api<Me>('/me');
      if (me.user?.zone !== zone) unknownZone = zone;
    } catch { /* said again next time */ }
  }
  await useLanguage(me.user?.lang || '');
  // The server was updated while this tab stayed open. The old app may not understand it any more.
  set({ me, outdated: !!me.version && me.version !== VERSION });
  void loadPlugins(me);
  return me;
}

// ---------- languages ----------
export const LANGUAGES: Record<string, string> = { en: 'English', de: 'Deutsch', es: 'Español', fr: 'Français', hi: 'हिन्दी', ja: '日本語', pt: 'Português', zh: '简体中文' };
let words: Record<string, string> = {};
export let language = 'en';
const LOAD: Record<string, () => Promise<{ default: Record<string, string> }>> = {
  de: () => import('./words/de.json'), es: () => import('./words/es.json'), fr: () => import('./words/fr.json'), hi: () => import('./words/hi.json'), ja: () => import('./words/ja.json'), pt: () => import('./words/pt.json'), zh: () => import('./words/zh.json'),
};
/** Uses the person's choice, or else the first language of their browser that we have. */
export async function useLanguage(chosen: string) {
  const want = [chosen, ...navigator.languages.map((l) => l.slice(0, 2).toLowerCase())].find((l) => l && l in LANGUAGES) ?? 'en';
  if (want === language) return;
  words = LOAD[want] ? (await LOAD[want]().catch(() => ({ default: {} }))).default : {};
  language = want;
  document.documentElement.lang = want === 'zh' ? 'zh-CN' : want;
}
/** Says something in the reader's language. {0}, {1} stand for the values that follow. */
export function t(s: string, ...values: (string | number)[]): string {
  const said = words[s] ?? s;
  return values.length ? said.replace(/\{(\d)\}/g, (_, n) => String(values[Number(n)] ?? '')) : said;
}
/** Like t, but the values can be parts of the page, such as a link. */
export function tx(s: string, ...parts: unknown[]): any[] { return (words[s] ?? s).split(/(\{\d\})/).map((p) => { const m = /^\{(\d)\}$/.exec(p); return m ? parts[Number(m[1])] : p; }); }
/** Marks words kept in a list, so the translation check can find them. */
export const msg = (s: string) => s;

// ---------- plugins ----------
export interface Block { title: string; detail?: string; sample: string; draw: (el: HTMLElement, text: string, info: { dark: boolean }) => void | Promise<void> }
export const blocks = new Map<string, Block>();
export const actions: { label: string; run: (page: { id: string; title: string; body: string }) => void }[] = [];
const loaded = new Set<string>();
export async function loadPlugins(me: { plugins?: { id: string; hash: string; css: boolean }[]; css?: string }) {
  if (me.css && !document.querySelector(`link[href="/custom.css?v=${me.css}"]`)) { document.querySelectorAll('link[href^="/custom.css"]').forEach((l) => l.remove()); addSheet(`/custom.css?v=${me.css}`); }
  let any = false;
  for (const p of me.plugins ?? []) {
    if (loaded.has(p.id)) continue;
    loaded.add(p.id);
    if (p.css) addSheet(`/plugins/${p.id}/style.css?v=${p.hash}`);
    try {
      const m = await import(/* @vite-ignore */ `/plugins/${p.id}/client.js?v=${p.hash}`);
      m.default({ block: (name: string, b: Block) => blocks.set(name, b), action: (a: (typeof actions)[number]) => actions.push(a), toast: (text: string) => toast(text), t, get language() { return language; } });
      any = true;
    } catch (e) { console.error(`The plugin "${p.id}" did not start`, e); }
  }
  if (any) bump('plugins');
}
function addSheet(href: string) { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; document.head.append(l); }
export async function loadTree(space: string) {
  try { const t = await api<Node[]>(`/spaces/${space}/tree`); set({ trees: { ...state.trees, [space]: t } }); } catch { /* the space went away; the list of spaces reloads too */ }
}
let toastId = 0;
export function toast(text: string, opts: { bad?: boolean; undo?: () => void } = {}) {
  const id = ++toastId;
  set({ toast: { id, text, ...opts } });
  setTimeout(() => { if (state.toast?.id === id) set({ toast: null }); }, opts.undo ? 8000 : opts.bad ? 6000 : 3000);
}
/** Copies text and says whether it worked. Browsers only offer the clipboard on https and localhost, so on a plain http address this selects the text in a hidden field and copies that. */
export async function toClipboard(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* the other way */ }
  const before = document.activeElement as HTMLElement | null;
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true; // no keyboard on a phone
  field.style.cssText = 'position:fixed;top:0;opacity:0;font-size:16px';
  document.body.append(field);
  field.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { /* not allowed */ }
  field.remove();
  before?.focus?.({ preventScroll: true });
  return ok;
}
/** Runs something that may fail and says so in plain words. */
export async function attempt<T>(run: () => Promise<T>, done?: string): Promise<T | undefined> {
  try { const r = await run(); if (done) toast(done); return r; } catch (e) { toast((e as Error).message, { bad: true }); return undefined; }
}
export const bump = (key: string) => set({ version: { ...state.version, [key]: (state.version[key] ?? 0) + 1 } });

/** Reloads something after others changed it. A tab nobody looks at waits until someone does, and the lists on the home screen refresh every few seconds at most. */
const late = new Map<string, ReturnType<typeof setTimeout> | null>();
const shown = new Map<string, number>();
function follow(key: string) {
  if (late.get(key)) return;
  if (document.hidden) { late.set(key, null); return; }
  const wait = key === 'home' ? Math.max(120, (shown.get(key) ?? 0) + 5000 - Date.now()) : 0;
  const run = () => { late.delete(key); shown.set(key, Date.now()); bump(key); };
  if (wait) late.set(key, setTimeout(run, wait)); else run();
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) for (const [key, timer] of [...late]) if (!timer) { late.delete(key); follow(key); } });

/** News over a socket, for connections that hold back an answer that never ends. It looks like an EventSource from the outside. */
class SocketNews {
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  private ws!: WebSocket;
  private opened = false;
  private wait = 1000;
  constructor() { this.connect(); }
  private connect() {
    this.ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/stream`);
    this.ws.onopen = () => { this.readyState = 1; this.opened = true; this.wait = 1000; this.onopen?.(); };
    this.ws.onmessage = (m) => { for (const line of String(m.data).split('\n')) if (line.startsWith('data: ')) this.onmessage?.({ data: line.slice(6) }); };
    this.ws.onclose = () => {
      if (this.readyState === 2) return;
      // Never let in means signed out. Cut off means trying again.
      const refused = !this.opened;
      this.opened = false;
      this.readyState = refused ? 2 : 0;
      this.onerror?.();
      if (!refused) { setTimeout(() => { if (this.readyState !== 2) this.connect(); }, this.wait); this.wait = Math.min(this.wait * 2, 20_000); }
    };
  }
  close() { this.readyState = 2; this.ws.close(); }
}
let stream: EventSource | SocketNews | null = null;
export function stopListening() { stream?.close(); stream = null; }
export function listen() {
  stream?.close();
  // The free links from Cloudflare do not pass on what EventSource needs.
  stream = location.hostname.endsWith('.trycloudflare.com') || keep.get<string>('news', '') === 'socket' ? new SocketNews() : new EventSource('/api/stream');
  let opened = false;
  stream.onopen = () => {
    set({ online: true });
    if (opened) { void loadMe(); for (const s of Object.keys(state.trees)) void loadTree(s); for (const k of Object.keys(state.version)) bump(k); }
    opened = true;
  };
  stream.onerror = () => {
    set({ online: false });
    if (stream?.readyState !== 2) return; // the browser tries again by itself
    // Refused, which is what happens to someone who was signed out from somewhere else.
    const again = () => setTimeout(() => { if (state.me?.user) listen(); }, 5000);
    loadMe().then((me) => { if (me.user && !me.mustTwoStep) again(); else set({ online: true, dialog: null }); }, again);
  };
  const trees = new Map<string, ReturnType<typeof setTimeout>>();
  stream.onmessage = (m: { data: string }) => {
    const e = JSON.parse(m.data);
    if (e.type === 'tree') {
      const have = state.trees[e.space];
      if (have && e.set) {
        // Only a few pages changed, and here they are, so the list does not have to be loaded again.
        const gone = new Set<string>([...e.gone, ...e.set.map((n: Node) => n.id)]);
        set({ trees: { ...state.trees, [e.space]: [...have.filter((n) => !gone.has(n.id)), ...e.set as Node[]].sort((a, b) => a.at - b.at) } });
      } else { clearTimeout(trees.get(e.space)); trees.set(e.space, setTimeout(() => { if (state.trees[e.space]) void loadTree(e.space); }, 120)); }
      follow('home');
    } else if (e.type === 'page') { follow(`page:${e.page}`); follow('home'); }
    else if (e.type === 'presence') bump(`presence:${e.page}`);
    else if (e.type === 'comments') { bump(`comments:${e.page}`); bump(`page:${e.page}`); }
    else if (e.type === 'suggestions') follow('home');
    else if (e.type === 'spaces' || e.type === 'notices') { bump('notices'); void loadMe(); }
  };
}

// ---------- words ----------
export function ago(at: number): string {
  const rel = new Intl.RelativeTimeFormat(language, { numeric: 'auto' });
  const s = (at - Date.now()) / 1000;
  const a = Math.abs(s);
  if (a < 45) return t('just now');
  if (a < 3600) return rel.format(Math.round(s / 60), 'minute');
  if (a < 86400) return rel.format(Math.round(s / 3600), 'hour');
  if (a < 86400 * 14) return rel.format(Math.round(s / 86400), 'day');
  return day(at);
}
export const day = (at: number) => new Date(at).toLocaleDateString(language, { day: 'numeric', month: 'short', year: new Date(at).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
export const stampDay = (at: number) => new Date(at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }).toUpperCase();
export const exact = (at: number) => new Date(at).toLocaleString(language);
export const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
export const KEY = isMac ? '⌘' : 'Ctrl';
export const count = (n: number, one: string, many: string, ...more: string[]) => t(n === 1 ? one : many, n.toLocaleString(language), ...more);
export const size = (b: number) => (b < 1000 ? `${b} B` : b < 1e6 ? `${Math.round(b / 1e3)} KB` : b < 1e9 ? `${(b / 1e6).toFixed(1)} MB` : `${(b / 1e9).toFixed(1)} GB`);
export const pagePath = (p: { id: string; title: string }) => { const s = p.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60); return `/p/${p.id}${s ? `/${s}` : ''}`; };

/** Keeps small conveniences between visits. Works without storage too. */
export const keep = {
  get<T>(key: string, fallback: T): T { try { const v = localStorage.getItem(`wk:${key}`); return v === null ? fallback : JSON.parse(v); } catch { return fallback; } },
  set(key: string, value: unknown) { try { localStorage.setItem(`wk:${key}`, JSON.stringify(value)); } catch { /* private window */ } },
};

/** Comments that were not sent yet, one for each page and one for each thread, with the words they are about. Kept for each person, so nobody else in this browser finds them, and gone when they sign out. */
interface Draft { text: string; quote: string }
const draftsOf = () => `say:${state.me!.user.id}`;
export const drafts = {
  get(page: string, thread = ''): Draft { return keep.get<Record<string, Draft>>(draftsOf(), {})[`${page}/${thread}`] ?? { text: '', quote: '' }; },
  set(page: string, thread = '', draft: Draft) {
    const { [`${page}/${thread}`]: _, ...rest } = keep.get<Record<string, Draft>>(draftsOf(), {});
    if (draft.text.trim()) rest[`${page}/${thread}`] = draft;
    keep.set(draftsOf(), Object.fromEntries(Object.entries(rest).slice(-50)));
  },
};
export async function signOut() {
  await attempt(async () => { await api('/logout', { method: 'POST' }); keep.set(draftsOf(), {}); });
  location.href = '/';
}
