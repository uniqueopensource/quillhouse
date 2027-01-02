import { diffLines, diffWordsWithSpace } from 'diff';
import { Bell, BellOff, Bold, Check as Tick, ClipboardCheck, Code, Copy as CopyIcon, Ellipsis, FileText, FolderInput, History, Italic, LayoutTemplate, Link2, Lock, Menu as MenuIcon, MessageSquare, MessageSquarePlus, Paperclip, Pencil, Plus, Presentation, Printer, Share2, Smile, Sparkles, Star, Strikethrough, Trash2, X } from 'lucide';
import { Fragment } from 'preact';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { EditorView } from '@codemirror/view';
import { type Page, type Person, actions, ago, api, attempt, bump, count, day, drafts, exact, go, language, loadMe, loadTree, pagePath, set, size, stampDay, state, t, toast, tx, use, useLoad } from './lib.ts';
import { closedLabel, openLimits } from './limits.tsx';
import { PrintDialog } from './tools.tsx';
import { AskBanner, askToRead, suggestEdit } from './work.tsx';
import type { LiveDoc, LiveStatus } from './livedoc.ts';
import { enhance, render } from './markdown.ts';
import { link, movePage, newPage, trashPage } from './shell.tsx';
import { Avatar, Check, Choice, Copy, Dialog, Emoji, Field, Form, Icon, IconButton, Menu, close, confirmThen, copy, isDark, open, px, useDark } from './ui.tsx';

/** Finished page text: safe HTML, colored code, diagrams, and links that open without a full reload. */
export function Prose({ body, links, filesFrom, pageLink, onMissing, onTask }: { body: string; onTask?: (index: number, on: boolean) => Promise<unknown>; links?: Record<string, string | null>; filesFrom?: string; pageLink?: (id: string) => string; onMissing?: (title: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const dark = useDark();
  const extras = use((s) => s.version['plugins']);
  const html = useMemo(() => render(body, { links, filesFrom, pageLink }), [body, JSON.stringify(links), filesFrom]);
  useLayoutEffect(() => { ref.current!.innerHTML = html;
    if (onTask) for (const [n, box] of ref.current!.querySelectorAll<HTMLInputElement>('li.task input').entries()) { box.disabled = false; box.onchange = () => void onTask(n, box.checked).then((ok) => { if (ok === undefined) box.checked = !box.checked; }); }
    void enhance(ref.current!, dark);
  }, [html, dark, !onTask, extras]);
  const click = (e: MouseEvent) => {
    const a = (e.target as HTMLElement).closest('a');
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;
    if (a.dataset.create !== undefined) { e.preventDefault(); onMissing?.(a.dataset.create); return; }
    const href = a.getAttribute('href') ?? '';
    if (href.startsWith('#') && !href.startsWith('#pg-')) { e.preventDefault(); followHeading(href); } else if (/^\/(p|s)\/[^?#]+/.test(href) && !href.includes('/files/')) { e.preventDefault(); go(href); }
  };
  return <div class="prose" ref={ref} onClick={click} />;
}
export function jump(hash: string, focus = false) {
  let id = hash; try { id = decodeURIComponent(hash); } catch { /* use as is */ }
  const heading = document.getElementById(`s-${id}`) ?? document.querySelector<HTMLElement>(`[data-was="${CSS.escape(id)}"]`);
  if (!heading) return;
  if (focus) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
  heading.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}

function followHeading(href: string) { history.replaceState(null, '', href); jump(href.slice(1), true); }

export function Outline({ body }: { body: string }) {
  const heads = useMemo(() => {
    const template = document.createElement('template');
    template.innerHTML = render(body);
    return [...template.content.querySelectorAll('h1, h2, h3, h4, h5, h6')].filter((h) => h.id.startsWith('s-')).map((h) => {
      h.querySelector('.anchor')?.remove();
      return { id: h.id.slice(2), text: h.textContent ?? '', level: Number(h.tagName[1]) };
    });
  }, [body]);
  if (heads.length < 2) return null;
  const top = Math.min(...heads.map((h) => h.level));
  return <nav class="outline" aria-label={t('On this page')}><h2>{t('On this page')}</h2>{heads.map((h) => <a key={h.id} href={`#${h.id}`} style={{ paddingLeft: px((h.level - top) * 12) }} onClick={(e) => {
    if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault(); followHeading(e.currentTarget.hash);
  }}>{h.text}</a>)}</nav>;
}

type Panel = '' | 'comments' | 'history' | 'suggestions';

export function PageView({ id }: { id: string }) {
  const version = use((s) => s.version[`page:${id}`] ?? 0);
  const { data: page, error } = useLoad(() => api<Page>(`/pages/${id}`), [id, version]);
  if (error?.status === 404) return <div class="sheet"><h1>{t('We could not find that page')}</h1><p>{t('It may have been deleted, or you may not have access to it.')}</p><a class="button" {...link('/')}>{t('Go home')}</a></div>;
  if (!page || page.id !== id) return <div class="sheet" aria-busy="true">{error && <p class="error">{error.message}</p>}</div>;
  return <Loaded key={id} page={page} />;
}

function Loaded({ page }: { page: Page }) {
  use((s) => s.version['plugins']); // plugins can add to the menu after the page is already showing
  const path = use((s) => s.path);
  const editing = /\?(.*&)?edit\b/.test(path) && page.canEdit && !page.trashedAt;
  const [panel, setPanel] = useState<Panel>('');
  const [quote, setQuote] = useState(() => drafts.get(page.id).quote);
  const [status, setStatus] = useState<LiveStatus>('connecting');
  const presence = use((s) => s.version[`presence:${page.id}`] ?? 0);
  const [here, setHere] = useState<Person[]>(page.editing);
  useEffect(() => { if (presence) void api<Page>(`/pages/${page.id}`).then((p) => setHere(p.editing), () => {}); }, [presence]);
  // Only opening the page counts: a refresh for presence or edits must not undo a later “mark as unread”.
  useEffect(() => {
    if (!page.trashedAt) void attempt(async () => {
      const { changed } = await api<{ changed: boolean }>(`/pages/${page.id}/notices/read`, { method: 'POST' });
      if (changed) await loadMe();
    });
  }, [page.id]);
  useEffect(() => setHere(page.editing), [page]);
  useEffect(() => { document.title = `${page.title} · ${state.me?.team ?? 'Wikeep'}`; }, [page.title]);
  useEffect(() => { if (location.hash && !editing) setTimeout(() => jump(location.hash.slice(1)), 150); }, []);

  const edit = (on: boolean) => { go(on ? `/p/${page.id}?edit` : pagePath(page), true); if (!on) bump(`page:${page.id}`); };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'e' || e.metaKey || e.ctrlKey || e.altKey || editing || !page.canEdit || state.dialog) return;
      if ((e.target as HTMLElement).closest('input, textarea, select, [contenteditable=true]')) return;
      e.preventDefault();
      edit(true);
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, [editing, page.canEdit]);
  const change = (body: object) => attempt(() => api(`/pages/${page.id}`, { method: 'PATCH', body }));
  const others = here.filter((p) => p.id !== state.me!.user.id);
  const saying: Record<LiveStatus, string> = { connecting: t('Connecting…'), saving: t('Saving…'), saved: t('Saved'), offline: t('Offline. Keep this tab open.'), trouble: t('Not saved yet. Keep this tab open.') };

  return (
    <>
      <header class="bar">
        <button type="button" class="icon-button only-small" aria-label={t('Open menu')} onClick={() => set({ menu: true })}><Icon i={MenuIcon} /></button>
        <nav class="crumbs" aria-label={t('Where this page is')}><a {...link(`/space/${page.space.id}`)}>{page.space.name}</a>{page.above.map((a) => <span key={a.id}><i>/</i><a {...link(pagePath(a))}>{a.title}</a></span>)}</nav>
        <div class="bar-end">
          {others.length > 0 && <span class="avatars" aria-label={t('Editing now: {0}', others.map((o) => o.name).join(', '))}>{others.slice(0, 4).map((o) => <Avatar key={o.id} who={o} />)}{others.length > 4 && <small>+{others.length - 4}</small>}</span>}
          {editing && <span class={`status ${status}`} role="status">{saying[status]}</span>}
          {!page.trashedAt && <>
            {page.closed > 0 && <IconButton i={Lock} label={closedLabel(page.closed)} onClick={() => openLimits(page)} />}
            <IconButton i={Star} label={page.starred ? t('Remove star') : t('Star')} on={page.starred} onClick={async () => { await attempt(() => api(`/pages/${page.id}/star`, { method: 'PUT', body: { on: !page.starred } })); bump(`page:${page.id}`); bump('starred'); }} />
            <IconButton i={MessageSquare} label={t('Comments')} badge={page.openComments} on={panel === 'comments'} onClick={() => setPanel(panel === 'comments' ? '' : 'comments')} />
            <IconButton i={History} label={t('History')} on={panel === 'history'} onClick={() => setPanel(panel === 'history' ? '' : 'history')} />
            {page.canEdit && <IconButton i={Share2} label={t('Share')} onClick={() => open(<Share page={page} />)} />}
            <Menu label={t('More')} icon={Ellipsis} items={[
              { text: t('Copy link'), icon: Link2, run: () => { void copy(`${state.me!.base}/p/${page.id}`, t('Link copied')); } },
              { text: page.following ? t('Stop following') : t('Follow changes'), icon: page.following ? BellOff : Bell, run: async () => { await attempt(() => api(`/pages/${page.id}/follow`, { method: 'PUT', body: { on: !page.following } }), page.following ? t('You no longer follow this page') : t('You will get a notice when this page changes')); bump(`page:${page.id}`); } },
              { text: t('Print or save as PDF'), icon: Printer, run: () => open(<PrintDialog page={page} />) },
              { text: t('Show as slides'), icon: Presentation, run: () => go(`/present/${page.id}`) },
              page.files.length > 0 && { text: t('Files on this page'), icon: Paperclip, run: () => open(<Files page={page} />) },
              ...actions.map((a) => ({ text: a.label, run: () => a.run({ id: page.id, title: page.title, body: page.body }) })),
              { text: t('Copy as Markdown'), icon: CopyIcon, run: () => { void copy(`# ${page.title}\n\n${page.body}`); } },
              page.canEdit && { text: t('Make a copy'), icon: FileText, run: () => void newPage(page.space.id, page.parent, { title: `${page.title} (copy)`, from: page.id }) },
              page.canEdit && { text: page.template ? t('Stop using as a template') : t('Use as a template'), icon: LayoutTemplate, run: async () => { await change({ template: !page.template }); toast(page.template ? t('No longer a template') : t('Saved as a template')); } },
              { text: t('Suggest an edit'), icon: MessageSquarePlus, run: () => suggestEdit(page) },
              page.canEdit && { text: t('Ask people to read this'), icon: ClipboardCheck, run: () => askToRead(page) },
              page.canEdit && { text: t('Who can open it'), icon: Lock, run: () => openLimits(page) },
              page.canEdit && { text: t('Move'), icon: FolderInput, run: () => movePage(page, page.space.id) },
              page.canEdit && { text: t('Move to trash'), icon: Trash2, bad: true, run: () => trashPage(page) },
            ]} />
            {page.canEdit && (editing ? <button type="button" class="primary" onClick={() => edit(false)}><Icon i={Tick} size={16} />{t('Done')}</button> : <button type="button" class="primary" title={t('Edit (E)')} onClick={() => edit(true)}><Icon i={Pencil} size={15} />{t('Edit')}</button>)}
          </>}
        </div>
      </header>
      <div class={`page-grid ${panel ? 'has-panel' : ''}`}>
        <article class="paper">
          {page.trashedAt && <div class="banner">{t('This page is in the trash.')}{' '}<button type="button" onClick={async () => { await attempt(() => api(`/pages/${page.id}/restore`, { method: 'POST' }), t('Put back')); bump(`page:${page.id}`); void loadTree(page.space.id); }}>{t('Put it back')}</button></div>}
          {page.openSuggestions > 0 && !editing && <button type="button" class="banner suggest" onClick={() => setPanel(panel === 'suggestions' ? '' : 'suggestions')}><Icon i={Sparkles} size={17} />{count(page.openSuggestions, '{0} suggested edit waiting for review', '{0} suggested edits waiting for review')}</button>}
          {!editing && <AskBanner page={page} />}
          <Title page={page} editing={editing} change={change} />
          <p class="byline">{page.updatedBy && <><a class="who-link" {...link(`/person/${page.updatedBy.id}`)}><Avatar who={page.updatedBy} size={20} />{page.updatedBy.name}</a><span title={exact(page.updatedAt)}>{t('changed this {0}', ago(page.updatedAt))}</span>{page.updatedVia === 'ai' && <span class="ai-tag"><Icon i={Sparkles} size={12} />{t('using AI')}</span>}</>}{page.seenBy > 1 && <span class="seen" title={t('Opened at least once by this many people')}>{count(page.seenBy, 'Seen by {0} person', 'Seen by {0} people')}</span>}{page.template && <span class="tag">{t('Template')}</span>}</p>
          <Tags page={page} change={change} />
          {editing ? <Editor page={page} onStatus={setStatus} onRefused={(why) => { toast(why, { bad: true }); edit(false); }} onDone={() => edit(false)} />
            : page.body.trim() ? <Selectable onQuote={(q) => { setQuote(q); setPanel('comments'); }}><Prose body={page.body} links={page.links} onTask={page.canEdit && !page.trashedAt ? (index, on) => attempt(() => api(`/pages/${page.id}/task`, { body: { index, on } })) : undefined} onMissing={(title) => page.canEdit ? void newPage(page.space.id, page.parent, { title }) : toast(t('This page does not exist yet.'))} /></Selectable>
              : <p class="empty">{page.canEdit ? <>{t('This page is empty.')}{' '}<button type="button" class="link" onClick={() => edit(true)}>{t('Start writing')}</button></> : t('This page is empty.')}</p>}
        </article>
        {panel ? <aside class="panel">
          <div class="panel-head"><h2>{panel === 'comments' ? t('Comments') : panel === 'history' ? t('History') : t('Suggested edits')}</h2><IconButton i={X} label={t('Close')} onClick={() => setPanel('')} /></div>
          {panel === 'comments' && <Comments page={page} quote={quote} clearQuote={() => setQuote('')} />}
          {panel === 'history' && <Versions page={page} />}
          {panel === 'suggestions' && <Suggestions page={page} />}
        </aside> : <Rail page={page} editing={editing} change={change} />}
      </div>
    </>
  );
}

function Title({ page, editing, change }: { page: Page; editing: boolean; change: (b: object) => Promise<unknown> }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const last = useRef(page.title);
  const fit = () => { const el = ref.current; if (el) { el.style.height = 'auto'; el.style.height = `${el.scrollHeight}px`; } };
  useEffect(() => { fit(); if (editing && page.title === 'Untitled') { ref.current?.focus(); ref.current?.select(); } }, [editing]);
  useEffect(() => { if (ref.current && document.activeElement !== ref.current) { ref.current.value = page.title; fit(); } last.current = page.title; }, [page.title]);
  const save = () => { const v = ref.current!.value.replace(/\s+/g, ' ').trim(); if (v && v !== last.current) { last.current = v; void change({ title: v }); } };
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  if (!editing) return <h1 class="title">{page.icon && <Emoji icon={page.icon} />}{page.title}</h1>;
  return (
    <div class="title editing">
      <input class="icon-in" defaultValue={page.icon} maxLength={8} placeholder="🙂" aria-label={t('Icon')} title={t('Paste or type an emoji')} onChange={(e) => void change({ icon: e.currentTarget.value.trim() })} />
      <textarea ref={ref} rows={1} defaultValue={page.title} maxLength={200} aria-label={t('Page title')} onInput={() => { fit(); clearTimeout(timer.current); timer.current = setTimeout(save, 600); }} onBlur={save}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); save(); document.querySelector<HTMLElement>('.cm-content')?.focus(); } }} />
    </div>
  );
}

function Tags({ page, change }: { page: Page; change: (b: object) => Promise<unknown> }) {
  const [adding, setAdding] = useState(false);
  if (!page.tags.length && !page.canEdit) return null;
  const add = async (v: string) => { const tag = v.trim().replace(/^#+/, ''); setAdding(false); if (tag && !page.tags.some((x) => x.toLowerCase() === tag.toLowerCase())) { await change({ tags: [...page.tags, tag] }); bump(`page:${page.id}`); } };
  return (
    <div class="tags">
      {page.tags.map((tag) => <span class="tag" key={tag}>#{tag}{page.canEdit && <button type="button" aria-label={t('Remove tag {0}', tag)} onClick={async () => { await change({ tags: page.tags.filter((x) => x !== tag) }); bump(`page:${page.id}`); }}><Icon i={X} size={11} /></button>}</span>)}
      {page.canEdit && (adding ? <input class="tag-in" ref={(el) => { el?.focus(); }} maxLength={40} aria-label={t('New tag')} onBlur={(e) => void add(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.isComposing) e.currentTarget.blur(); if (e.key === 'Escape') { e.currentTarget.value = ''; setAdding(false); } }} /> : <button type="button" class="tag-add" onClick={() => setAdding(true)}>{t('Add tag')}</button>)}
    </div>
  );
}

// ---------- editing ----------
function Editor({ page, onStatus, onRefused, onDone }: { page: Page; onStatus: (s: LiveStatus) => void; onRefused: (why: string) => void; onDone: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const live = useRef<LiveDoc | null>(null);
  const kit = useRef<typeof import('./editor.ts') | null>(null);
  const [bubble, setBubble] = useState<{ x: number; y: number } | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let gone = false;
    const leave = (e: BeforeUnloadEvent) => { if (live.current?.unsaved) e.preventDefault(); };
    addEventListener('beforeunload', leave);
    void Promise.all([import('./editor.ts'), import('./livedoc.ts')]).then(([ed, ld]) => {
      if (gone) return;
      kit.current = ed;
      const doc: LiveDoc = new ld.LiveDoc(page.id, () => {
        onStatus(doc.status);
        if (doc.ready && !view.current && !gone) {
          const me = state.me!.user;
          doc.presence.setLocalStateField('user', { name: me.name, color: me.color, colorLight: `${me.color}33` });
          view.current = ed.createEditor(box.current!, doc, page.id, {
            pickFile: () => file.current?.click(), done: onDone, draw: (src, replace) => void sketch(src, replace),
            select: (v) => {
              const active = () => !v.state.selection.main.empty && (v.hasFocus || toolbar.current?.contains(document.activeElement));
              if (!active()) { setBubble(null); return; }
              v.requestMeasure({ key: 'bubble', read: () => {
                if (!active() || !box.current) return null;
                const r = v.state.selection.main;
                const a = v.coordsAtPos(r.from); const b = v.coordsAtPos(r.to); const o = box.current.getBoundingClientRect();
                return a && b ? { x: Math.max(0, Math.min((a.left + (a.top === b.top ? b.left : o.right)) / 2 - o.left - 95, o.width - 200)), y: a.top - o.top - 46 } : null;
              }, write: (p) => setBubble(p) });
            },
          });
          setReady(true);
          if (document.activeElement?.tagName !== 'TEXTAREA') view.current.focus();
        }
      }, onRefused);
      live.current = doc;
    });
    return () => { gone = true; removeEventListener('beforeunload', leave); view.current?.destroy(); live.current?.stop(); };
  }, [page.id]);
  const sketch = async (src: string | null, replace: (url: string) => void) => {
    const { drawing } = await import('./draw.ts');
    const f = await drawing(src, { dark: isDark(), language, words: { done: t('Done'), cancel: t('Cancel'), leave: t('Leave without saving') } });
    if (f) { const up = await attempt(() => api<{ url: string }>(`/pages/${page.id}/files?name=drawing.svg`, { raw: f })); if (up) replace(up.url); }
    view.current?.focus();
  };
  const tool = (i: unknown, label: string, run: (v: EditorView, k: typeof import('./editor.ts')) => void) => <button type="button" aria-label={label} title={label} onMouseDown={(e) => e.preventDefault()} onClick={() => { if (view.current && kit.current) run(view.current, kit.current); }}><Icon i={i} size={16} /></button>;
  return (
    <div class="editor">
      {!ready && <p class="empty">{t('Opening the editor…')}</p>}
      <div ref={box} />
      {bubble && <div class="bubble" ref={toolbar} style={{ left: px(bubble.x), top: px(bubble.y) }} role="toolbar" aria-label={t('Text style')}
        onFocusOut={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setBubble(null); }}>
        {tool(Bold, t('Bold'), (v, k) => k.wrap(v, '**'))}{tool(Italic, t('Italic'), (v, k) => k.wrap(v, '*'))}{tool(Strikethrough, t('Strikethrough'), (v, k) => k.wrap(v, '~~'))}{tool(Code, t('Code'), (v, k) => k.wrap(v, '`'))}{tool(Link2, t('Link'), (v, k) => k.addLink(v))}
      </div>}
      <input type="file" multiple hidden ref={file} onChange={(e) => { const f = [...(e.currentTarget.files ?? [])]; e.currentTarget.value = ''; if (f.length && view.current && kit.current) void kit.current.uploadInto(view.current, page.id, f); }} />
      {ready && <div class="editor-foot"><button type="button" class="plain" onClick={() => file.current?.click()}><Icon i={Paperclip} size={15} />{t('Add a picture or file')}</button><span>{tx('Type {0} for more, {1} to link a page', <kbd>/</kbd>, <kbd>[[</kbd>)}</span></div>}
    </div>
  );
}

function Selectable({ children, onQuote }: { children: any; onQuote: (q: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ x: number; y: number; text: string } | null>(null);
  useEffect(() => {
    const f = () => {
      const s = getSelection();
      const text = s?.toString().replace(/\s+/g, ' ').trim() ?? '';
      if (!s || s.isCollapsed || text.length < 2 || !box.current?.contains(s.anchorNode) || !box.current.contains(s.focusNode)) { setAt(null); return; }
      const r = s.getRangeAt(0).getBoundingClientRect();
      const o = box.current.getBoundingClientRect();
      setAt({ x: Math.max(0, Math.min(r.left + r.width / 2 - o.left - 55, o.width - 120)), y: r.top - o.top - 42, text: text.slice(0, 500) });
    };
    document.addEventListener('selectionchange', f);
    return () => document.removeEventListener('selectionchange', f);
  }, []);
  return <div class="selectable" ref={box}>{children}{at && <button type="button" class="bubble one" style={{ left: px(at.x), top: px(at.y) }} onMouseDown={(e) => e.preventDefault()} onClick={() => { onQuote(at.text); getSelection()?.removeAllRanges(); }}><Icon i={MessageSquarePlus} size={15} />{t('Comment')}</button>}</div>;
}

// ---------- the slip: who has checked this page, and when ----------
const EVERY = (): [string, string][] => ([['', t('No schedule')], ['7', t('Every week')], ['30', t('Every month')], ['90', t('Every 3 months')], ['180', t('Every 6 months')], ['365', t('Every year')]]);
function Rail({ page, editing, change }: { page: Page; editing: boolean; change: (b: object) => Promise<unknown> }) {
  const say = page.fresh.state === 'due' ? t('Needs a check') : page.fresh.state === 'soon' ? t('Check due soon') : page.fresh.state === 'ok' ? t('Checked and correct') : page.checkedAt ? t('Checked') : t('Not checked yet');
  return (
    <aside class="rail">
      <section class={`slip ${page.fresh.state}`} aria-label={t('Page checks')}>
        <h2>{say}</h2>
        <ol>{page.stamps.slice(0, 4).map((s, n) => <li key={s.at}><span class="stamp" style={{ rotate: `${[-2.2, 1.4, -0.8, 2][n % 4]}deg` }}>{stampDay(s.at)}</span><span>{s.who?.name}</span></li>)}{Array.from({ length: Math.max(1, 3 - page.stamps.length) }, (_, n) => <li key={`e${n}`} class="blank" />)}</ol>
        {page.fresh.dueAt && <p>{page.fresh.state === 'due' ? t('Was due') : t('Next check')} {ago(page.fresh.dueAt)}</p>}
        <p class="keeper">{page.owner ? <><Avatar who={page.owner} size={20} />{tx('{0} looks after this', page.owner.name)}</> : t('No one looks after this page')}</p>
        {page.canEdit && !page.trashedAt && <div class="slip-tools">
          <button type="button" class="stamp-button" onClick={() => attempt(() => api(`/pages/${page.id}/check`, { method: 'POST' }), t('Stamped as correct today'))}>{t('Still correct')}</button>
          <button type="button" class="link" onClick={() => open(<Schedule page={page} change={change} />)}>{t('Set up checks')}</button>
        </div>}
      </section>
      {!editing && <Outline body={page.body} />}
      {page.linkedFrom.length > 0 && <section class="linked"><h2>{t('Pages that link here')}</h2>{page.linkedFrom.map((l) => <a key={l.id} {...link(pagePath(l))}><Emoji icon={l.icon} fallback={<Icon i={FileText} size={14} />} />{l.title}</a>)}</section>}
    </aside>
  );
}
function Schedule({ page, change }: { page: Page; change: (b: object) => Promise<unknown> }) {
  const { data: people } = useLoad(() => api<Person[]>('/people'), []);
  return (
    <Dialog title={t('Keep this page correct')}>
      {people && <Form action={t('Save')} cancel run={async (d) => { await change({ owner: d.owner || null, reviewDays: d.every ? Number(d.every) : null }); close(); toast(t('Saved')); }}>
        <Choice label={t('Who looks after it')} name="owner" value={page.owner?.id ?? ''} options={[['', t('No one')], ...people.map((p) => [p.id, p.name] as [string, string])]} hint={t('They get a reminder when it is time to check.')} />
        <Choice label={t('How often to check it')} name="every" value={String(page.reviewDays ?? '')} options={EVERY().some(([v]) => v === String(page.reviewDays ?? '')) ? EVERY() : [...EVERY(), [String(page.reviewDays), t('Every {0} days', page.reviewDays ?? 0)]]} />
      </Form>}
    </Dialog>
  );
}

function Files({ page }: { page: Page }) {
  return <Dialog title={t('Files on this page')}><div class="rows">{page.files.map((f) => <a class="row" key={f.id} href={`/files/${f.id}/${encodeURIComponent(f.name)}`} target="_blank" rel="noopener"><Icon i={Paperclip} /><span class="grow"><strong>{f.name}</strong><small>{size(f.size)}, {day(f.at)}</small></span></a>)}</div></Dialog>;
}

// ---------- comments ----------
interface Comment { id: string; thread: string | null; body: string; quote: string; resolved: boolean; at: number; edited: number | null; who: Person | null; reactions: { emoji: string; count: number; mine: boolean; names: string }[] }
function Comments({ page, quote, clearQuote }: { page: Page; quote: string; clearQuote: () => void }) {
  const v = use((s) => s.version[`comments:${page.id}`] ?? 0);
  const { data } = useLoad(() => api<Comment[]>(`/pages/${page.id}/comments`), [page.id, v]);
  const [done, setDone] = useState(false);
  if (!data) return null;
  const threads = data.filter((c) => !c.thread && (done || !c.resolved));
  const closed = data.filter((c) => !c.thread && c.resolved).length;
  return (
    <div class="comments">
      <Say key={quote} page={page} quote={quote} focus={!!quote} onSent={clearQuote} onDrop={clearQuote} />
      {!threads.length && <p class="empty">{t('No open comments. Select some words on the page to comment on them.')}</p>}
      {threads.map((top) => (
        <section class={`thread ${top.resolved ? 'resolved' : ''}`} key={top.id}>
          {top.quote && <blockquote onClick={() => findText(top.quote)} title={t('Show on the page')}>{top.quote}</blockquote>}
          {[top, ...data.filter((c) => c.thread === top.id)].map((c) => <One key={c.id} c={c} page={page} />)}
          <div class="thread-foot">{!top.resolved && <Reply page={page} thread={top.id} />}<button type="button" class="link" onClick={() => attempt(() => api(`/comments/${top.id}`, { method: 'PATCH', body: { resolved: !top.resolved } }))}>{top.resolved ? t('Open again') : t('Resolve')}</button></div>
        </section>
      ))}
      {closed > 0 && <button type="button" class="link" onClick={() => setDone(!done)}>{done ? t('Hide resolved') : t('Show {0} resolved', closed)}</button>}
    </div>
  );
}
function One({ c, page }: { c: Comment; page: Page }) {
  const mine = c.who?.id === state.me!.user.id;
  const [edit, setEdit] = useState(false);
  return (
    <div class="comment">
      <Avatar who={c.who} />
      <div class="grow"><p class="who"><strong>{c.who?.name ?? t('Someone')}</strong><time title={exact(c.at)}>{ago(c.at)}{c.edited ? t(', edited') : ''}</time>
        {(mine || page.canManage) && <Menu label={t('Comment actions')} icon={Ellipsis} items={[mine && { text: t('Edit'), icon: Pencil, run: () => setEdit(true) }, { text: t('Delete'), icon: Trash2, bad: true, run: () => confirmThen(t('Delete this comment?'), c.thread ? t('It cannot be undone.') : t('Its replies are deleted too. It cannot be undone.'), t('Delete comment'), () => api(`/comments/${c.id}`, { method: 'DELETE' })) }]} />}</p>
        {edit ? <Form action={t('Save')} run={async (d) => { await api(`/comments/${c.id}`, { method: 'PATCH', body: { body: d.body } }); setEdit(false); }}><textarea name="body" rows={3} required defaultValue={c.body} aria-label={t('Edit comment')} /></Form> : <Prose body={c.body} />}
        <Reactions c={c} />
      </div>
    </div>
  );
}
const FACES = ['👍', '❤️', '🎉', '😄', '👀', '🙏'];
function Reactions({ c }: { c: Comment }) {
  const [pick, setPick] = useState<'quick' | 'other' | null>(null);
  const [emoji, setEmoji] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const refocus = useRef(false);
  const shut = (restore = false) => {
    refocus.current = restore;
    setPick(null);
    setEmoji('');
  };
  useEffect(() => {
    if (!pick) {
      if (refocus.current) { refocus.current = false; addRef.current?.focus(); }
      return;
    }
    if (pick === 'other') inputRef.current?.focus();
    const away = (e: Event) => { if (!box.current?.contains(e.target as globalThis.Node)) shut(); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [pick]);
  const set = async (next: string, on: boolean, keepOnError = false) => {
    if (!keepOnError) shut();
    const ok = await attempt(() => api(`/comments/${c.id}/react`, { method: 'PUT', body: { emoji: next, on } }));
    if (keepOnError && ok !== undefined) shut(true);
  };
  const key = (e: KeyboardEvent) => {
    if (pick && e.key === 'Escape' && !e.isComposing) { e.stopPropagation(); shut(true); }
  };
  return (
    <div class="reactions" ref={box} onKeyDown={key}>
      {c.reactions.map((r) => <button type="button" key={r.emoji} class={r.mine ? 'mine' : ''} aria-pressed={r.mine} title={r.names} onClick={() => void set(r.emoji, !r.mine)}>{r.emoji} {r.count}</button>)}
      {pick === 'quick' ? (
        <>
          {FACES.map((f) => <button type="button" key={`p${f}`} aria-label={f} onClick={() => void set(f, true)}>{f}</button>)}
          <button type="button" class="add" aria-label={t('Another emoji')} title={t('Another emoji')} onClick={() => setPick('other')}><Icon i={Plus} size={14} /></button>
        </>
      ) : pick === 'other' ? (
        <form class="emoji-form" onSubmit={(e) => { e.preventDefault(); const v = emoji.trim(); if (v) void set(v, true, true); }}>
          <input ref={inputRef} class="emoji-in" value={emoji} maxLength={24} placeholder="🙂" aria-label={t('Another emoji')} title={t('Paste or type an emoji')} onInput={(e) => setEmoji(e.currentTarget.value)} />
          <button type="submit" class="add" disabled={!emoji.trim()} aria-label={t('Add')} title={t('Add')}><Icon i={Tick} size={14} /></button>
        </form>
      ) : (
        <button ref={addRef} type="button" class="add" aria-label={t('Add a reaction')} title={t('Add a reaction')} onClick={() => setPick('quick')}><Icon i={Smile} size={14} /></button>
      )}
    </div>
  );
}
function Say({ page, quote = '', thread, focus, onSent, onDrop }: { page: Page; quote?: string; thread?: string; focus?: boolean; onSent?: () => void; onDrop?: () => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [start] = useState(() => drafts.get(page.id, thread).text);
  const [people, setPeople] = useState<Person[]>([]);
  const [asked, setAsked] = useState<string | null>(null);
  const [at, setAt] = useState(0);
  const list = useId();
  const save = () => drafts.set(page.id, thread, { text: ref.current!.value, quote });
  // Before the box can be seen. Later, someone could have typed already, and their next letter would land in front.
  useLayoutEffect(() => { const el = ref.current!; if (focus) { el.focus(); el.setSelectionRange(start.length, start.length); } }, []);
  useEffect(() => {
    if (start) save(); // the words it is about may be others now
    void api<Person[]>('/people').then(setPeople, () => {});
  }, []);
  const send = async () => {
    const body = ref.current!.value.trim();
    if (!body) return;
    const ok = await attempt(() => api(`/pages/${page.id}/comments`, { body: { body, quote, thread } }));
    if (ok) { drafts.set(page.id, thread, { text: '', quote: '' }); if (ref.current) ref.current.value = ''; onSent?.(); }
  };
  const look = () => { save(); const el = ref.current!; const m = /(?:^|\s)@([^@\n]{0,30})$/.exec(el.value.slice(0, el.selectionStart)); setAsked(m ? m[1]!.toLowerCase() : null); setAt(0); };
  const match = asked === null ? [] : people.filter((p) => p.name.toLowerCase().includes(asked) && p.name.toLowerCase() !== asked).slice(0, 5);
  const choose = (p: Person) => { const el = ref.current!; const end = el.selectionStart; const before = el.value.slice(0, end).replace(/@[^@\n]*$/, `@${p.name} `); el.value = before + el.value.slice(end); el.setSelectionRange(before.length, before.length); save(); setAsked(null); };
  const key = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return; // still choosing Japanese or Chinese letters. Safari only says so with 229
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); return; }
    if (!match.length || e.shiftKey || e.altKey || e.metaKey || e.ctrlKey) return;
    if (e.key === 'ArrowDown') setAt((at + 1) % match.length);
    else if (e.key === 'ArrowUp') setAt((at - 1 + match.length) % match.length);
    else if (e.key === 'Enter' || e.key === 'Tab') choose(match[at]!);
    else if (e.key === 'Escape') setAsked(null);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  return (
    <div class="say">
      {quote && <blockquote>{quote}<IconButton i={X} label={t('Remove quote')} onClick={onDrop} /></blockquote>}
      <textarea ref={ref} rows={thread ? 2 : 3} defaultValue={start} placeholder={thread ? t('Reply') : t('Write a comment. Use @ to mention someone.')} aria-label={thread ? t('Reply') : t('Comment')} onInput={look} onBlur={() => setTimeout(() => setAsked(null), 150)} onKeyDown={key}
        aria-autocomplete="list" aria-controls={match.length ? list : undefined} aria-activedescendant={match.length ? `${list}-${at}` : undefined} />
      {match.length > 0 && <div class="mentions" role="listbox" id={list} aria-label={t('People')}>{match.map((p, n) => <button type="button" key={p.id} role="option" id={`${list}-${n}`} aria-selected={n === at} tabIndex={-1} onMouseMove={() => setAt(n)} onMouseDown={(e) => { e.preventDefault(); choose(p); }}><Avatar who={p} size={20} />{p.name}</button>)}</div>}
      <button type="button" class="primary small" onClick={() => void send()}>{thread ? t('Reply') : t('Comment')}</button>
    </div>
  );
}
function Reply({ page, thread }: { page: Page; thread: string }) {
  // An answer that was not sent yet is open again, but only the button moves the cursor there.
  const [on, setOn] = useState<false | 'kept' | 'new'>(() => !!drafts.get(page.id, thread).text && 'kept');
  return on ? <Say page={page} thread={thread} focus={on === 'new'} onSent={() => setOn(false)} /> : <button type="button" class="link" onClick={() => setOn('new')}>{t('Reply')}</button>;
}
/** Scrolls to the words of a comment. Bold text, links and code split a sentence into pieces, so this reads the page as one text and remembers which piece each letter came from. */
function findText(quote: string) {
  const root = document.querySelector('.paper .prose');
  if (!root) return;
  // Only letters and numbers count, so line breaks, and marks that an AI tool may quote from the Markdown, make no difference.
  const skip = /[\p{L}\p{N}]/u.test(quote) ? /[^\p{L}\p{N}\p{M}]/u : /\s/;
  const bare = (s: string) => [...s.toLowerCase()].filter((c) => !skip.test(c));
  let text = '';
  const pieces: { from: number; el: HTMLElement }[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const el = n.parentElement!;
    if (el.closest('.copy, .anchor, svg, style')) continue;
    const more = bare(n.textContent ?? '').join('');
    if (more) pieces.push({ from: text.length, el });
    text += more;
  }
  const words = bare(quote).join('');
  // Someone may have changed the end of a long passage since. Its beginning is still the right place.
  const start = bare(quote.slice(0, 40)).join('');
  const [at, length] = text.includes(words) ? [text.indexOf(words), words.length] : [text.indexOf(start), start.length];
  if (!length || at < 0) { toast(t('Those words are no longer on the page.')); return; }
  const found = pieces.filter((p, n) => p.from < at + length && (pieces[n + 1]?.from ?? text.length) > at);
  const blocks = new Set(found.map((p) => p.el.closest<HTMLElement>('p, li, h1, h2, h3, h4, h5, h6, td, th, pre, summary') ?? p.el));
  [...blocks][0]!.scrollIntoView({ behavior: 'smooth', block: 'center' });
  for (const el of blocks) { el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1800); }
}

// ---------- history and suggestions ----------
export function Diff({ before, after }: { before: string; after: string }) {
  const rows = useMemo(() => {
    const parts = diffLines(before, after);
    const out: { kind: 'same' | 'add' | 'cut' | 'skip'; view: any }[] = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      const next = parts[i + 1];
      if (p.removed && next?.added && p.value.length + next.value.length < 20_000) {
        const words = diffWordsWithSpace(p.value.replace(/\n$/, ''), next.value.replace(/\n$/, ''));
        out.push({ kind: 'cut', view: words.filter((w) => !w.added).map((w, n) => w.removed ? <del key={n}>{w.value}</del> : w.value) });
        out.push({ kind: 'add', view: words.filter((w) => !w.removed).map((w, n) => w.added ? <ins key={n}>{w.value}</ins> : w.value) });
        i++;
      } else if (p.added || p.removed) out.push({ kind: p.added ? 'add' : 'cut', view: p.value.replace(/\n$/, '') });
      else {
        const lines = p.value.replace(/\n$/, '').split('\n');
        const first = i === 0;
        const last = i === parts.length - 1;
        if (lines.length > 7) { if (!first) out.push({ kind: 'same', view: lines.slice(0, 2).join('\n') }); out.push({ kind: 'skip', view: count(lines.length - (first || last ? 2 : 4), '{0} line not changed', '{0} lines not changed') }); if (!last) out.push({ kind: 'same', view: lines.slice(-2).join('\n') }); } else out.push({ kind: 'same', view: p.value.replace(/\n$/, '') });
      }
    }
    return out;
  }, [before, after]);
  if (before === after) return <p class="empty">{t('The text did not change.')}</p>;
  return <div class="diff">{rows.map((r, n) => <div key={n} class={r.kind}>{r.view}</div>)}</div>;
}
/** Everyone who typed while this version was made. */
const writers = (v: any) => new Intl.ListFormat(language).format([v.who?.name ?? t('Someone'), ...v.with.map((p: Person) => p.name)]);
function Versions({ page }: { page: Page }) {
  const { data: newest, reload } = useLoad(() => api<any[]>(`/pages/${page.id}/history`), [page.id, page.updatedAt]);
  const [older, setOlder] = useState<any[]>([]);
  const [more, setMore] = useState(true);
  useEffect(() => { setOlder([]); setMore(true); }, [newest]);
  const data = newest && [...newest, ...older];
  const all = !!newest && (newest.length < 100 || !more);
  const showOlder = async () => { const next = await attempt(() => api<any[]>(`/pages/${page.id}/history?before=${data!.at(-1).id}`)); if (next) { setOlder((o) => [...o, ...next]); setMore(next.length === 100); } };
  const show = (v: any, newest: boolean) => {
    const View = () => {
      const { data: d, error } = useLoad(() => api<any>(`/pages/${page.id}/history/${v.id}`), []);
      return (
        <Dialog title={`${writers(v)}, ${exact(v.at)}`} wide>
          {error && <p class="error">{error.message}</p>}
          {v.note && <p>{v.note}</p>}
          {d && d.title !== d.titleBefore && <p>{t('The title changed from “{0}” to “{1}”.', d.titleBefore, d.title)}</p>}
          {d && <Diff before={d.before} after={d.body} />}
          <div class="actions">{page.canManage && !newest && d && <button type="button" class="plain bad" onClick={() => confirmThen(t('Delete this version?'), t('For when something ended up here that nobody should see, such as a password. It cannot be undone. Copies of the wiki made earlier still have it.'), t('Delete version'), async () => { await api(`/pages/${page.id}/history/${v.id}`, { method: 'DELETE' }); reload(); return true; })}>{t('Delete')}</button>}<button type="button" class="plain" onClick={close}>{t('Close')}</button>{page.canEdit && !newest && d && <button type="button" class="primary" onClick={async () => { if (await attempt(() => api(`/pages/${page.id}/history/${v.id}`, { method: 'POST' }), t('The page is back to that version'))) { close(); bump(`page:${page.id}`); } }}>{t('Go back to this version')}</button>}</div>
        </Dialog>
      );
    };
    open(<View />);
  };
  return <><div class="rows">{data?.map((v, n) => <button type="button" class="row" key={v.id} onClick={() => show(v, n === 0)}><Avatar who={v.who} size={28} /><span class="grow"><strong>{writers(v)}{(v.via === 'ai' || /^Accepted a suggestion from AI/.test(v.note)) && <span class="ai-tag"><Icon i={Sparkles} size={12} />{t('AI')}</span>}</strong><small>{v.note || (all && n === data.length - 1 ? t('Created the page') : v.via === 'import' ? t('Imported') : v.via === 'api' ? t('Changed it with a script') : t('Edited'))}</small></span><time title={exact(v.at)}>{ago(v.at)}</time></button>)}</div>{newest && !all && <button type="button" class="spaced" onClick={() => void showOlder()}>{t('Show older versions')}</button>}</>;
}
export interface Suggestion { id: string; kind: 'edit' | 'new'; page: string | null; title: string; note: string; via: string; at: number; base: string; body: string; space: string; who: Person | null }
export function SuggestionCard({ g, canEdit, onDone }: { g: Suggestion; canEdit: boolean; onDone: () => void }) {
  const mine = use((s) => s.me!.user.id) === g.who?.id;
  const accept = async () => {
    const r = await attempt(() => api<{ page: string | null }>(`/suggestions/${g.id}/accept`, { method: 'POST' }), t('Accepted'));
    if (r) { onDone(); if (g.page) bump(`page:${g.page}`); else if (r.page) go(`/p/${r.page}`); }
  };
  const decline = async (reason = '') => {
    await api(`/suggestions/${g.id}/decline`, { body: { reason } });
    toast(t('Declined'));
    onDone();
    if (g.page) bump(`page:${g.page}`);
  };
  const askWhy = () => open(
    <Dialog title={t('Decline this suggestion?')}>
      <p>{t('{0} gets a notice with what you write here.', g.who?.name ?? t('Someone'))}</p>
      <Form action={t('Decline')} cancel run={async (d) => { await decline(d.reason); close(); }}>
        <Field label={t('Reason (you can leave this empty)')} name="reason" maxLength={300} autocomplete="off" />
      </Form>
    </Dialog>);
  return (
    <section class="suggestion">
      <p class="who"><Avatar who={g.who} /><strong>{g.who?.name}</strong>{g.via === 'ai' && <span class="ai-tag"><Icon i={Sparkles} size={12} />{t('using AI')}</span>}<time title={exact(g.at)}>{ago(g.at)}</time></p>
      <h3>{g.kind === 'new' ? t('New page: {0}', g.title) : g.title}</h3>
      {g.note && <p>{g.note}</p>}
      <Diff before={g.base} after={g.body} />
      {canEdit && <div class="actions"><button type="button" class="plain" onClick={() => (mine ? void attempt(() => decline()) : askWhy())}>{t('Decline')}</button><button type="button" class="primary" onClick={() => void accept()}>{t('Accept')}</button></div>}
    </section>
  );
}
function Suggestions({ page }: { page: Page }) {
  const { data, reload } = useLoad(() => api<Suggestion[]>(`/pages/${page.id}/suggestions`), [page.id, page.openSuggestions]);
  return <div class="suggestions">{data?.length === 0 && <p class="empty">{t('All reviewed.')}</p>}{data?.map((g) => <SuggestionCard key={g.id} g={g} canEdit={page.canEdit} onDone={reload} />)}</div>;
}

// ---------- sharing ----------
/** A day as a date field writes it, and the last moment of that day where this person is. */
const dateOf = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const endOf = (date: string) => new Date(`${date}T23:59:59`).getTime();
const LastDay = ({ value }: { value?: string }) => <Field label={t('Last day')} name="last" type="date" required min={dateOf(Date.now())} max={dateOf(Date.now() + 3649 * 86_400_000)} defaultValue={value} />;
function Share({ page }: { page: Page }) {
  const { data, reload } = useLoad(() => api<any[]>(`/pages/${page.id}/shares`), []);
  const [made, setMade] = useState('');
  const [works, setWorks] = useState('30');
  const [changing, setChanging] = useState('');
  return (
    <Dialog title={t('Share this page')}>
      <p>{page.closed === 2 ? t('People who may open this page can use this link.') : t('Your team can already open it at this link.')}</p>
      <Copy text={`${state.me!.base}/p/${page.id}`} label={t('Copy link')} />
      {state.me!.rules.publicLinks ? <><h3>{t('Share with anyone')}</h3>
      {page.closed === 2 && !made && <p>{t('Only some people can open this page. A public link lets anyone who has it read it.')}</p>}
      {made ? <><p>{t('Anyone with this link can read the page.')}</p><Copy text={made} label={t('Copy link')} /></> : (
        <Form action={t('Create public link')} run={async (d) => { const r = await api<{ link: string }>(`/pages/${page.id}/shares`, { body: { subpages: !!d.subpages, password: d.password || undefined, days: d.last ? undefined : d.days || undefined, ends: d.last ? endOf(d.last) : undefined } }); setMade(r.link); reload(); }}>
          <div class="pair"><Choice label={t('Works for')} name="days" options={[['7', t('7 days')], ['30', t('30 days')], ['last', t('Until a day I choose')], ['', t('Until I turn it off')]]} value={works} onChange={setWorks} />{works === 'last' && <LastDay />}<Field label={t('Password (if you want one)')} name="password" type="text" autocomplete="off" minLength={4} /></div>
          <Check label={t('Include the pages inside this one')} name="subpages" />
        </Form>)}
      {data && data.length > 0 && <><h3>{t('Links that work now')}</h3><div class="rows">{data.map((s) => <Fragment key={s.id}><div class="row"><span class="grow"><small>{[t('Made by {0} {1}', s.by, ago(s.at)), s.expires && t('ends {0}', ago(s.expires)), s.password && t('needs a password'), s.subpages && t('with pages inside')].filter(Boolean).join(', ')}</small></span><button type="button" onClick={() => void copy(s.link, t('Link copied'))}>{t('Copy')}</button><button type="button" aria-expanded={changing === s.id} onClick={() => setChanging(changing === s.id ? '' : s.id)}>{t('Change end')}</button><button type="button" class="plain bad" onClick={async () => { await attempt(() => api(`/shares/${s.id}`, { method: 'DELETE' }), t('Link turned off')); setMade(''); reload(); }}>{t('Turn off')}</button></div>
        {changing === s.id && <Form action={t('Save')} run={async (d) => { await api(`/shares/${s.id}`, { method: 'PATCH', body: { ends: endOf(d.last!) } }); setChanging(''); toast(t('End changed')); reload(); }}><LastDay value={s.expires ? dateOf(s.expires) : ''} /></Form>}</Fragment>)}</div></>}</> : <p class="quiet">{t('Public links are switched off for this wiki.')}</p>}
    </Dialog>
  );
}
