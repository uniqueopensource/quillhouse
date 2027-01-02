import { ArrowDown, ArrowUp, Bell, BookOpen, ChartNoAxesColumn, ChevronRight, FileText, FolderInput, HeartPulse, House, LayoutTemplate, ListTodo, LogOut, Lock, Ellipsis, Plus, Network, Search, Settings, Sparkles, Star, Trash2, X } from 'lucide';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { type Node, type Person, type Space, KEY, ago, api, attempt, count, go, keep, language, loadMe, loadTree, pagePath, set, signOut, state, t, toast, tx, use, useLoad } from './lib.ts';
import { LockMark } from './limits.tsx';
import { Avatar, Check, Choice, Dialog, Emoji, Field, Form, Icon, IconButton, Mark, Menu, close, confirmThen, editable, open, px } from './ui.tsx';

const link = (path: string) => ({ href: path, onClick: (e: MouseEvent) => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return; e.preventDefault(); go(path); } });
export { link };

export async function newPage(space: string, parent: string | null = null, extra: { title?: string; from?: string; fromTemplate?: boolean } = {}) {
  const made = await attempt(() => api<{ id: string }>('/pages', { body: { space, parent, title: extra.title ?? 'Untitled', from: extra.from, ...(extra.fromTemplate ? { fromTemplate: true, locale: language, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone } : {}) } }));
  if (made) { if (parent) openBranch(parent); go(`/p/${made.id}?edit`); }
}
export function askTemplate(space: string, parent: string | null = null) {
  type Template = { id: string; title: string; icon: string };
  const Preview = ({ page, back }: { page: Template; back: () => void }) => {
    const { data, error } = useLoad(() => api<{ body: string }>(`/templates/${page.id}`), [page.id]);
    return (
      <Dialog title={page.title}>
        {error && <p class="error" role="alert">{error.message}</p>}
        {!error && <textarea class="template-preview" readOnly rows={10} aria-label={page.title} value={data ? data.body || t('This page is empty.') : t('Loading…')} />}
        <div class="actions">
          <button type="button" class="plain" onClick={back}>{t('Back')}</button>
          <button type="button" class="primary" disabled={!data} onClick={() => { close(); void newPage(space, parent, { title: page.title, from: page.id, fromTemplate: true }); }}>{t('Create page')}</button>
        </div>
      </Dialog>
    );
  };
  const List = () => {
    const { data, error } = useLoad(() => api<Template[]>('/templates'), []);
    const [query, setQuery] = useState('');
    const [selected, select] = useState<Template | null>(null);
    if (selected) return <Preview page={selected} back={() => select(null)} />;
    const search = query.trim().toLowerCase();
    const matches = data?.filter((p) => p.title.toLowerCase().includes(search));
    return (
      <Dialog title={t('Start from a template')}>
        {error && <p class="error" role="alert">{error.message}</p>}
        {data?.length === 0 && <p>{t('There are no templates yet. Open any page and choose “Use as a template” from its menu.')}</p>}
        {!error && data?.length !== 0 && <Field type="search" label={t('Search templates')} value={query} onInput={(e) => setQuery(e.currentTarget.value)} />}
        {search && matches?.length === 0 && <p role="status">{t('No templates found.')}</p>}
        <div class="rows templates">{matches?.map((p) => <button type="button" class="row" key={p.id} onClick={() => select(p)}><Emoji icon={p.icon} fallback={<Icon i={LayoutTemplate} />} /><span>{p.title}</span></button>)}</div>
        <div class="actions"><button type="button" class="plain" onClick={close}>{t('Cancel')}</button></div>
      </Dialog>
    );
  };
  open(<List />);
}

// ---------- tree ----------
const opened = new Set<string>(keep.get<string[]>('open', []));
function openBranch(id: string, on = true) { if (on) opened.add(id); else opened.delete(id); keep.set('open', [...opened].slice(-500)); dispatchEvent(new Event('wk-tree')); }
let dragging: { id: string; space: string } | null = null;

export function movePage(p: { id: string; title: string }, spaceId: string) {
  const Move = () => {
    const spaces = use((s) => s.me!.spaces).filter((s) => s.level >= 2);
    const [to, setTo] = useState(spaces.some((s) => s.id === spaceId) ? spaceId : spaces[0]?.id ?? '');
    const trees = use((s) => s.trees);
    useEffect(() => { if (to && !state.trees[to]) void loadTree(to); }, [to]);
    const rows: [string, string][] = [['', t('Top of the space')]];
    const walk = (parent: string | null, depth: number) => { for (const n of trees[to] ?? []) if (n.parent === parent && n.id !== p.id) { rows.push([n.id, `${'\u2003'.repeat(depth)}${n.title}`]); walk(n.id, depth + 1); } };
    walk(null, 0);
    return (
      <Dialog title={t('Move “{0}”', p.title)}>
        <Form action={t('Move page')} cancel run={async (d) => { await api(`/pages/${p.id}/move`, { body: { space: to, parent: d.parent || null } }); if (d.parent) openBranch(d.parent); close(); toast(t('Moved')); }}>
          <Choice label={t('Space')} name="space" value={to} options={spaces.map((s) => [s.id, s.name])} onChange={setTo} />
          <Choice key={to} label={t('Inside')} name="parent" options={rows} hint={t('Pages under it move too.')} />
        </Form>
      </Dialog>
    );
  };
  open(<Move />);
}
/** Moves a page one place up or down among the pages next to it, for people who cannot drag. */
async function stepPage(n: Node, beside: Node[], by: -1 | 1, space: string) {
  const at = beside.findIndex((x) => x.id === n.id);
  const before = beside[by < 0 ? at - 1 : at + 2]?.id ?? null;
  if ((await attempt(() => api(`/pages/${n.id}/move`, { body: { space, parent: n.parent, before } }))) === undefined) return;
  await loadTree(space);
  toast(t('“{0}” is now number {1} of {2}.', n.title, String(at + by + 1), String(beside.length)));
  // Back to the button it came from, so the next step is close and the place in the list is not lost.
  requestAnimationFrame(() => document.getElementById(`leaf-${n.id}`)?.querySelector<HTMLElement>('.leaf-tools button')?.focus());
}
export function trashPage(p: { id: string; title: string }) {
  void attempt(async () => {
    await api(`/pages/${p.id}`, { method: 'DELETE' });
    if (state.path.startsWith(`/p/${p.id}`)) go('/');
    toast(t('Moved “{0}” to the trash', p.title), { undo: () => void attempt(() => api(`/pages/${p.id}/restore`, { method: 'POST' }), t('Put back')) });
  });
}

type Kids = Map<string | null, Node[]>;
function Branch({ nodes, parent, depth, space, canEdit, current }: { nodes: Kids; parent: string | null; depth: number; space: string; canEdit: boolean; current: string }) {
  const kids = nodes.get(parent);
  if (!kids) return null;
  return <ul role="group">{kids.map((n) => <Leaf key={n.id} n={n} beside={kids} nodes={nodes} depth={depth} space={space} canEdit={canEdit} current={current} />)}</ul>;
}
function Leaf({ n, beside, nodes, depth, space, canEdit, current }: { n: Node; beside: Node[]; nodes: Kids; depth: number; space: string; canEdit: boolean; current: string }) {
  const [over, setOver] = useState<'' | 'before' | 'in' | 'after'>('');
  const isLast = beside.at(-1)!.id === n.id;
  const has = nodes.has(n.id);
  const isOpen = opened.has(n.id);
  const drop = async (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const where = over;
    setOver('');
    const d = dragging;
    if (!d || d.id === n.id) return;
    await attempt(() => api(`/pages/${d.id}/move`, { body: where === 'in' ? { space, parent: n.id } : { space, parent: n.parent, before: where === 'after' ? null : n.id } }));
    if (where === 'in') openBranch(n.id);
  };
  return (
    <li class={over === 'after' ? 'over-after' : undefined}>
      <div id={`leaf-${n.id}`} class={`leaf ${current === n.id ? 'current' : ''} ${over ? `over-${over}` : ''}`} style={{ paddingLeft: px(6 + depth * 14) }} draggable={canEdit}
        onDragStart={(e) => { dragging = { id: n.id, space }; e.dataTransfer!.effectAllowed = 'move'; e.dataTransfer!.setData('text/plain', n.title); }}
        onDragEnd={() => { dragging = null; }}
        onDragOver={(e) => { if (!dragging || dragging.id === n.id || !canEdit) return; e.preventDefault(); const r = e.currentTarget.getBoundingClientRect(); const y = (e.clientY - r.top) / r.height; setOver(y < 0.3 ? 'before' : isLast && y > 0.7 ? 'after' : 'in'); }}
        onDragLeave={() => setOver('')} onDrop={drop}>
        <button type="button" class={`twist ${has ? '' : 'none'} ${isOpen ? 'open' : ''}`} aria-label={isOpen ? t('Close {0}', n.title) : t('Open {0}', n.title)} aria-expanded={has ? isOpen : undefined} tabIndex={has ? 0 : -1} onClick={() => openBranch(n.id, !isOpen)}><Icon i={ChevronRight} size={14} /></button>
        <a {...link(pagePath(n))} aria-current={current === n.id ? 'page' : undefined}><Emoji icon={n.icon} fallback={<Icon i={n.template ? LayoutTemplate : FileText} size={15} />} /><span class="name">{n.title}</span><LockMark closed={n.closed} />{(n.fresh === 'due' || n.fresh === 'soon') && <span class={`due-dot ${n.fresh}`} title={n.fresh === 'due' ? t('Needs a check') : t('Needs a check soon')} />}</a>
        {canEdit && <span class="leaf-tools">
          <Menu label={t('More for {0}', n.title)} icon={Ellipsis} items={[
            { text: t('Add a page inside'), icon: Plus, run: () => void newPage(space, n.id) },
            { text: t('Add from a template'), icon: LayoutTemplate, run: () => askTemplate(space, n.id) },
            beside[0]!.id !== n.id && { text: t('Move up'), icon: ArrowUp, run: () => void stepPage(n, beside, -1, space) },
            !isLast && { text: t('Move down'), icon: ArrowDown, run: () => void stepPage(n, beside, 1, space) },
            { text: t('Move'), icon: FolderInput, run: () => movePage(n, space) },
            { text: t('Move to trash'), icon: Trash2, bad: true, run: () => trashPage(n) },
          ]} />
          <IconButton i={Plus} label={t('Add a page inside {0}', n.title)} onClick={() => void newPage(space, n.id)} />
        </span>}
      </div>
      {isOpen && <Branch nodes={nodes} parent={n.id} depth={depth + 1} space={space} canEdit={canEdit} current={current} />}
    </li>
  );
}

function SpaceTree({ s, current }: { s: Space; current: string }) {
  const key = `space:${s.id}`;
  const isOpen = !opened.has(key); // spaces start open, so this remembers the closed ones
  const nodes = use((x) => x.trees[s.id]);
  useEffect(() => { if (isOpen && !state.trees[s.id]) void loadTree(s.id); }, [isOpen, s.id]);
  const seen = useRef('');
  useEffect(() => {
    if (!nodes || seen.current === current) return;
    let n = nodes.find((x) => x.id === current);
    if (!n) return;
    seen.current = current;
    let changed = false;
    while (n?.parent) { if (!opened.has(n.parent)) { opened.add(n.parent); changed = true; } n = nodes.find((x) => x.id === n!.parent); }
    if (changed) dispatchEvent(new Event('wk-tree'));
  }, [current, nodes]);
  const canEdit = s.level >= 2;
  const kids = useMemo(() => {
    const m: Kids = new Map();
    for (const n of nodes ?? []) { const list = m.get(n.parent); if (list) list.push(n); else m.set(n.parent, [n]); }
    return m;
  }, [nodes]);
  return (
    <section class="space" aria-label={s.name}>
      <div class="space-head" onDragOver={(e) => { if (dragging && canEdit) e.preventDefault(); }} onDrop={(e) => { e.preventDefault(); const d = dragging; if (d && canEdit) void attempt(() => api(`/pages/${d.id}/move`, { body: { space: s.id, parent: null } })); }}>
        <button type="button" class="space-name" aria-expanded={isOpen} onClick={() => openBranch(key, isOpen)}><Emoji icon={s.icon} fallback={<Icon i={BookOpen} size={16} />} /><span>{s.name}</span>{s.private && <Icon i={Lock} size={13} />}</button>
        <span class="leaf-tools">
          <Menu label={t('More for {0}', s.name)} icon={Ellipsis} items={[
            canEdit && { text: t('Add from a template'), icon: LayoutTemplate, run: () => askTemplate(s.id) },
            { text: t('Map of links'), icon: Network, run: () => go(`/map/${s.id}`) },
            canEdit && { text: t('Insights'), icon: ChartNoAxesColumn, run: () => go(`/space/${s.id}/insights`) },
            { text: t('Space settings'), icon: Settings, run: () => go(`/space/${s.id}`) },
            canEdit && { text: t('Trash'), icon: Trash2, run: () => go(`/space/${s.id}/trash`) },
          ]} />
          {canEdit && <IconButton i={Plus} label={t('Add a page to {0}', s.name)} onClick={() => void newPage(s.id)} />}
        </span>
      </div>
      {isOpen && nodes && <Branch nodes={kids} parent={null} depth={0} space={s.id} canEdit={canEdit} current={current} />}
      {isOpen && nodes?.length === 0 && canEdit && <button type="button" class="first-page" onClick={() => void newPage(s.id)}>{t('Write the first page')}</button>}
    </section>
  );
}

export function newSpace() {
  open(
    <Dialog title={t('New space')}>
      <Form action={t('Create space')} cancel run={async (d) => { const s = await api<{ id: string }>('/spaces', { body: { name: d.name, icon: d.icon, about: d.about, private: !!d.private } }); await loadMe(); close(); go(`/space/${s.id}`); }}>
        <div class="pair"><Field label={t('Icon')} name="icon" maxLength={8} placeholder="📚" class="tiny" /><Field label={t('Name')} name="name" required maxLength={60} autofocus placeholder={t('Engineering')} /></div>
        <Field label={t('What it is for')} name="about" maxLength={200} />
        <Check label={t('Private')} name="private" hint={t('Only people you add can see it. Admins cannot see it either.')} />
      </Form>
    </Dialog>);
}

function Starred({ current }: { current: string }) {
  const version = use((s) => s.version.starred ?? 0);
  const { data } = useLoad(() => api<{ starred: { id: string; title: string; icon: string }[] }>('/home'), [version]);
  const isOpen = !opened.has('starred'); // starts open, so this remembers when it is closed
  if (!data?.starred.length) return null;
  return (
    <section class="space" aria-label={t('Starred')}>
      <div class="space-head">
        <button type="button" class="space-name" aria-expanded={isOpen} onClick={() => openBranch('starred', isOpen)}><Icon i={Star} size={16} /><span>{t('Starred')}</span></button>
      </div>
      {isOpen && <ul role="group">{data.starred.map((p) => (
        <li key={p.id}><div class={`leaf ${current === p.id ? 'current' : ''}`} style={{ paddingLeft: px(6) }}>
          <span class="twist none" />
          <a {...link(pagePath(p))} aria-current={current === p.id ? 'page' : undefined}><Emoji icon={p.icon} fallback={<Icon i={FileText} size={15} />} /><span class="name">{p.title}</span></a>
        </div></li>
      ))}</ul>}
    </section>
  );
}

export function Sidebar() {
  const me = use((s) => s.me)!;
  const path = use((s) => s.path);
  const showing = use((s) => s.menu);
  const [, redraw] = useState(0);
  useEffect(() => { const f = () => redraw((x) => x + 1); addEventListener('wk-tree', f); return () => removeEventListener('wk-tree', f); }, []);
  const current = /^\/p\/([a-z0-9]+)/.exec(path)?.[1] ?? '';
  return (
    <>
      {showing && <div class="menu-veil" onClick={() => set({ menu: false })} />}
      <nav class={`side ${showing ? 'showing' : ''}`} aria-label={t('Pages')}>
        <div class="side-top">
          <a class="brand" {...link('/')}><Mark size={22} light /><span>{me.team}</span></a>
          <button type="button" class="icon-button only-small" aria-label={t('Close menu')} onClick={() => set({ menu: false })}><Icon i={X} /></button>
        </div>
        <button type="button" class="side-search" onClick={openPalette}><Icon i={Search} size={16} /><span>{t('Search')}</span><kbd>{KEY} K</kbd></button>
        <a class={`side-link ${path === '/' ? 'current' : ''}`} {...link('/')}><Icon i={House} size={17} />{t('Home')}</a>
        <a class={`side-link ${path === '/care' ? 'current' : ''}`} {...link('/care')}><Icon i={HeartPulse} size={17} />{t('Needs care')}</a>
        <a class={`side-link ${path === '/tasks' ? 'current' : ''}`} {...link('/tasks')}><Icon i={ListTodo} size={17} />{t('Tasks')}{me.tasksDue > 0 && <span class="badge">{me.tasksDue}</span>}</a>
        {me.canAsk && <a class={`side-link ${path.startsWith('/ask') ? 'current' : ''}`} {...link('/ask')}><Icon i={Sparkles} size={17} />{t('Ask')}</a>}
        <a class={`side-link ${path === '/notices' ? 'current' : ''}`} {...link('/notices')}><Icon i={Bell} size={17} />{t('Notices')}{me.unread > 0 && <span class="badge">{me.unread}</span>}</a>
        <div class="trees">
          <Starred current={current} />
          {me.spaces.map((s) => <SpaceTree key={s.id} s={s} current={current} />)}
          {me.rules.canMakeSpaces && <button type="button" class="side-link quiet" onClick={newSpace}><Icon i={Plus} size={16} />{t('New space')}</button>}
        </div>
        <div class="side-foot">
          <a class="me" {...link('/settings')}><Avatar who={me.user} size={28} /><span>{me.user.name}</span></a>
          <IconButton i={LogOut} label={t('Sign out')} onClick={() => void signOut()} />
        </div>
      </nav>
    </>
  );
}

// ---------- search ----------
interface Found { id: string; title: string; icon: string; space: { name: string }; above: string[]; titleMarks: [number, number][]; hit: { text: string; marks: [number, number][] }; updatedAt: number; file: string }
export function Marked({ text, marks }: { text: string; marks: [number, number][] }) {
  const out = [];
  let at = 0;
  for (const [a, b] of marks) { if (a > at) out.push(text.slice(at, a)); out.push(<mark key={a}>{text.slice(a, b)}</mark>); at = b; }
  out.push(text.slice(at));
  return <>{out}</>;
}
export function openPalette() { open(<Palette />); }
function Palette() {
  const [q, setQ] = useState('');
  const [found, setFound] = useState<Found[] | null>(null);
  const [recent, setRecent] = useState<any[]>([]);
  const [at, setAt] = useState(0);
  const [failed, setFailed] = useState('');
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { void api('/home').then((h) => setRecent(h.visited.length ? h.visited : h.recent.slice(0, 6)), () => {}); }, []);
  useEffect(() => {
    if (!q.trim()) { setFound(null); setAt(0); return; }
    let live = true;
    const tag = /^#(\S+)\s*(.*)$/.exec(q.trim());
    const wait = setTimeout(() => { api<Found[]>(tag ? `/search?tag=${encodeURIComponent(tag[1]!)}&q=${encodeURIComponent(tag[2]!)}` : `/search?q=${encodeURIComponent(q)}`).then((r) => { if (live) { setFound(r); setAt(0); setFailed(''); } }, (e) => live && setFailed(e.message)); }, 60);
    return () => { live = false; clearTimeout(wait); };
  }, [q]);
  // Whoever looks after the wiki sees what people could not find, without their names. Only once the typing has stopped.
  useEffect(() => { if (found?.length !== 0 || q.trim().length < 3) return; const wait = setTimeout(() => void api('/search/missed', { body: { q: q.trim() } }).catch(() => {}), 2000); return () => clearTimeout(wait); }, [found, q]);
  const space = state.me!.spaces.find((s) => s.level >= 2);
  const here = /^\/p\/([a-z0-9]+)/.exec(state.path)?.[1];
  const home = Object.entries(state.trees).find(([, l]) => l.some((n) => n.id === here))?.[0];
  const target = home && editable(home) ? home : space?.id;
  const rows: { key: string; run: () => void; view: any }[] = found
    ? found.map((f) => ({ key: f.id, run: () => go(pagePath(f)), view: <><Emoji icon={f.icon} fallback={<Icon i={FileText} />} /><span class="grow"><strong><Marked text={f.title} marks={f.titleMarks} /></strong><small class="where">{[f.space.name, ...f.above].join(' / ')}</small><span class="hit">{f.file ? <>{tx('File: {0}', f.file)}</> : <Marked text={f.hit.text} marks={f.hit.marks} />}</span></span></> }))
    : recent.map((r) => ({ key: r.id, run: () => go(pagePath(r)), view: <><Emoji icon={r.icon} fallback={<Icon i={FileText} />} /><span class="grow"><strong>{r.title}</strong><small class="where">{r.space}</small></span></> }));
  if (q.trim() && state.me!.canAsk && !q.trim().startsWith('#')) rows.push({ key: 'ask', run: () => go(`/ask?q=${encodeURIComponent(q.trim())}`), view: <><Icon i={Sparkles} /><span class="grow">{tx('Ask the wiki: {0}', <b>{q.trim()}</b>)}</span></> });
  if (q.trim() && target && !q.trim().startsWith('#')) rows.push({ key: 'new', run: () => void newPage(target, null, { title: q.trim() }), view: <><Icon i={Plus} /><span class="grow">{tx('Create a page called {0}', <b>{q.trim()}</b>)}</span></> });
  useEffect(() => { list.current?.children[at]?.scrollIntoView({ block: 'nearest' }); }, [at]);
  return (
    <div class="veil top" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div class="palette" role="dialog" aria-modal="true" aria-label={t('Search')}>
        <div class="palette-in"><Icon i={Search} /><input ref={(el) => { el?.focus(); }} value={q} placeholder={t('Search pages, or type #tag')} role="combobox" aria-expanded="true" aria-controls="found" aria-activedescendant={rows[at] ? `f-${rows[at]!.key}` : undefined} aria-label={t('Search pages')}
          onInput={(e) => setQ(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setAt((x) => Math.min(x + 1, rows.length - 1)); }
            if (e.key === 'ArrowUp') { e.preventDefault(); setAt((x) => Math.max(x - 1, 0)); }
            if (e.key === 'Enter' && !e.isComposing && rows[at]) { e.preventDefault(); close(); rows[at]!.run(); }
            if (e.key === 'Escape') close();
          }} /></div>
        {!found && recent.length > 0 && <p class="palette-label">{t('Pages you opened lately')}</p>}
        <div id="found" role="listbox" ref={list} class="palette-list">{rows.map((r, n) => <button type="button" id={`f-${r.key}`} role="option" aria-selected={n === at} key={r.key} class={`row ${n === at ? 'on' : ''}`} onMouseMove={() => n !== at && setAt(n)} onClick={() => { close(); r.run(); }}>{r.view}</button>)}</div>
        {found?.length === 0 && <p class="palette-label">{tx('No page matches “{0}”.', q.trim())}</p>}
        {failed && <p class="palette-label error">{failed}</p>}
      </div>
    </div>
  );
}

// ---------- notices ----------
const SAY: Record<string, (who: string) => string> = {
  mention: (w) => t('{0} mentioned you', w), reply: (w) => t('{0} replied to you', w), comment: (w) => t('{0} commented', w), suggestion: (w) => t('{0} suggested an edit', w), changed: (w) => t('{0} changed a page you follow', w), due: () => t('Time to check this page is still correct'),
  task: (w) => t('{0} gave you a task', w), taskdue: () => t('A task for you is due'), read: (w) => t('{0} asks you to read this', w),
  accepted: (w) => t('{0} accepted your suggestion', w), declined: (w) => t('{0} declined your suggestion', w),
};
type Notice = { id: number; kind: string; at: number; page: string; title: string; read: boolean; note: string; who: Person | null };
export function Notices() {
  const unread = use((s) => s.me!.unread);
  const version = use((s) => s.version.notices ?? 0);
  const { data, error, reload } = useLoad(() => api<Notice[]>('/notices'), [version, unread]);
  const mark = (n?: Notice) => attempt(async () => {
    if (n) await api(`/notices/${n.id}`, { method: 'PATCH', body: { read: !n.read } });
    else await api('/notices/read', { method: 'POST' });
    reload();
    await loadMe();
  });
  return (
    <div class="sheet"><h1>{t('Notices')}</h1>
      {error && <p class="error">{error.message}</p>}
      {unread > 0 && <p><button type="button" class="plain" onClick={() => void mark()}>{t('Mark all as read')}</button></p>}
      {data?.length === 0 && <p class="empty">{t('Nothing yet. You will see it here when someone mentions you, replies to you, or a page you look after needs a check.')}</p>}
      <div class="rows">{data?.map((n) => <div class={`row ${n.read ? '' : 'unread'}`} key={n.id}>
        <a class="notice-link grow" {...link(pagePath({ id: n.page, title: n.title }))}>{n.who ? <Avatar who={n.who} size={30} /> : <Icon i={HeartPulse} size={24} />}<span id={`notice-${n.id}`} class="grow"><strong>{(SAY[n.kind] ?? (() => n.kind))(n.who?.name ?? t('Someone'))}</strong><small>{n.title}</small>{n.note && <><br /><small>{n.note}</small></>}</span><time>{ago(n.at)}</time></a>
        <button type="button" class="plain" aria-describedby={`notice-${n.id}`} onClick={() => void mark(n)}>{n.read ? t('Mark as unread') : t('Mark as read')}</button>
      </div>)}</div>
    </div>
  );
}

// ---------- trash ----------
export function Trash({ space }: { space: string }) {
  const s = use((x) => x.me!.spaces.find((y) => y.id === space));
  const days = use((x) => x.me!.rules.trashDays);
  const { data, error, reload } = useLoad(() => api<any[]>(`/spaces/${space}/trash`), [space]);
  if (error) return <div class="sheet"><h1>{t('Trash')}</h1><p class="error">{error.message}</p></div>;
  return (
    <div class="sheet"><h1>{tx('Trash in {0}', s?.name)}</h1>
      {days > 0 && <p class="lead">{t('Pages here are deleted for good after {0} days.', String(days))}</p>}
      {data?.length === 0 && <p class="empty">{t('The trash is empty.')}</p>}
      {!!data?.length && <p><button type="button" class="plain bad" onClick={() => confirmThen(count(data.reduce((n, p) => n + 1 + p.inside, 0), 'Delete {0} page forever?', 'Delete {0} pages forever?'), t('This empties the trash of this space. The history, comments and files of these pages are deleted too. It cannot be undone.'), t('Delete forever'), async () => { await api(`/spaces/${space}/trash?until=${data[0].at}`, { method: 'DELETE' }); reload(); return true; })}><Icon i={Trash2} size={16} />{t('Empty the trash')}</button></p>}
      <div class="rows">{data?.map((p) => <div class="row" key={p.id}><Emoji icon={p.icon} fallback={<Icon i={FileText} />} /><span class="grow"><strong>{p.title}</strong><small>{t('Trashed {0}', ago(p.at))}{p.inside ? `, ${count(p.inside, 'with {0} page inside', 'with {0} pages inside')}` : ''}</small></span>
        <button type="button" onClick={async () => { await attempt(() => api(`/pages/${p.id}/restore`, { method: 'POST' }), t('Put back')); reload(); }}>{t('Put back')}</button>
        <button type="button" class="plain bad" onClick={() => confirmThen(t('Delete “{0}” forever?', p.title), t('This also deletes its history, comments and files, and any pages inside it. It cannot be undone.'), t('Delete forever'), async () => { await api(`/pages/${p.id}/forever`, { method: 'DELETE' }); reload(); return true; })}>{t('Delete forever')}</button></div>)}</div>
    </div>
  );
}
