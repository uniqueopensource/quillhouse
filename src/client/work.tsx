import { CalendarDays, Check as Tick, ClipboardCheck, FileText, Users } from 'lucide';
import { useState } from 'preact/hooks';
import { type Block, type Page, type Person, ago, api, attempt, blocks, bump, count, day, exact, go, loadMe, pagePath, state, t, toast, tx, use, useLoad } from './lib.ts';
import { link } from './shell.tsx';
import { Avatar, Check, Dialog, Emoji, Field, Form, Icon, close, open } from './ui.tsx';

// ---------- tasks ----------
interface TaskRow { page: string; at: number; text: string; done: boolean; due: string | null; title: string; icon: string; space: string; who: Person[]; canEdit: boolean }
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
/** The day and the names are shown next to the task, so they need not be in its text as well. */
const bare = (x: TaskRow) => { let s = x.text; if (x.due) s = s.replace(x.due, ''); for (const p of x.who) s = s.replace(`@${p.name}`, ''); return s.replace(/\s+/g, ' ').replace(/\s+([.,;:!?])/g, '$1').trim() || x.text; };

export function Tasks() {
  const v = use((s) => s.version['home'] ?? 0);
  const [who, setWho] = useState<'me' | 'all'>('me');
  const [done, setDone] = useState(false);
  const { data, error, reload } = useLoad(() => api<TaskRow[]>(`/tasks?who=${who}${done ? '&done=1' : ''}`), [who, done, v]);
  const tick = async (x: TaskRow, on: boolean) => { await attempt(() => api(`/pages/${x.page}/task`, { body: { index: x.at, on, text: x.text } }), on ? t('Done') : t('Open again')); reload(); void loadMe(); };
  const tab = (on: boolean, text: string, run: () => void) => <button type="button" class={on ? 'on' : ''} aria-pressed={on} onClick={run}>{text}</button>;
  return (
    <div class="sheet"><h1>{t('Tasks')}</h1>
      <p class="lead">{tx('Every task on a page that names a person or a day. Write one like this: {0}', <code>- [ ] {t('Book the room')} @{state.me!.user.name} {today()}</code>)}</p>
      <div class="switch">{tab(who === 'me', t('Yours'), () => setWho('me'))}{tab(who === 'all', t('Everyone’s'), () => setWho('all'))}<span class="grow" />{tab(done, t('Done ones'), () => setDone(!done))}</div>
      {error && <p class="error">{error.message}</p>}
      {data?.length === 0 && <p class="empty">{done ? t('Nothing is done yet.') : who === 'me' ? t('Nothing to do. Tasks with your name on them show up here.') : t('No open tasks.')}</p>}
      <div class="rows tasks">{data?.map((x) => <div class={`row ${x.done ? 'done' : ''}`} key={`${x.page} ${x.at}`}>
        <input type="checkbox" checked={x.done} disabled={!x.canEdit} aria-label={bare(x)} onChange={(e) => void tick(x, e.currentTarget.checked)} />
        <span class="grow"><strong>{bare(x)}</strong><small><a {...link(pagePath({ id: x.page, title: x.title }))}>{x.icon && `${x.icon} `}{x.title}</a>{`, ${x.space}`}</small></span>
        {x.due && <time class={!x.done && x.due < today() ? 'late' : !x.done && x.due === today() ? 'now' : ''}><Icon i={CalendarDays} size={14} />{x.due === today() ? t('Today') : day(Date.parse(`${x.due}T12:00`))}</time>}
        {who === 'all' && x.who.map((p) => <Avatar key={p.id} who={p} size={24} />)}
      </div>)}</div>
    </div>
  );
}

// ---------- pages people are asked to read ----------
export interface AskInfo { at: number; note: string; by: Person | null; mine: boolean; done: number | null }
interface Readers { all: boolean; people: (Person & { at: number | null })[]; groups: string[]; note: string; at: number }

export function AskBanner({ page }: { page: Page }) {
  const a = page.ask;
  const { data } = useLoad(() => (a && page.canEdit ? api<Readers>(`/pages/${page.id}/ask`) : Promise.resolve(null)), [page.id, a?.at]);
  if (!a || page.trashedAt) return null;
  const done = data?.people.filter((p) => p.at).length ?? 0;
  return <>
    {a.mine && (a.done ? <p class="read-ok"><Icon i={Tick} size={15} />{t('You confirmed on {0} that you read this.', day(a.done))}</p> : <div class="banner suggest ask"><Icon i={ClipboardCheck} size={18} /><span class="grow">{t('{0} asks you to read this page.', a.by?.name ?? t('Someone'))}{a.note && <small>{a.note}</small>}</span>
      <button type="button" class="primary" onClick={async () => { await attempt(() => api(`/pages/${page.id}/confirm`, { method: 'POST' }), t('Thank you')); bump(`page:${page.id}`); bump('home'); }}>{t('I have read it')}</button></div>)}
    {data && <button type="button" class="banner quiet ask" onClick={() => open(<ReadersDialog page={page} r={data} />)}><Icon i={Users} size={17} />{t('{0} of {1} have confirmed that they read this', done, data.people.length)}</button>}
  </>;
}
function ReadersDialog({ page, r }: { page: Page; r: Readers }) {
  const stop = async () => { await attempt(() => api(`/pages/${page.id}/ask`, { method: 'PUT', body: { off: true } }), t('Nobody is asked any more')); close(); bump(`page:${page.id}`); };
  return (
    <Dialog title={t('Who has read it')}>
      <p class="quiet">{t('Asked {0}.', ago(r.at))}{r.note && ` “${r.note}”`}</p>
      <div class="rows">{r.people.map((p) => <div class="row" key={p.id}><Avatar who={p} size={28} /><span class="grow"><strong>{p.name}</strong></span><small title={p.at ? exact(p.at) : ''}>{p.at ? ago(p.at) : t('Not yet')}</small></div>)}</div>
      <div class="actions"><a class="button" href={`/api/pages/${page.id}/ask/csv`} download>{t('Save as a CSV file')}</a><button type="button" class="plain bad" onClick={() => void stop()}>{t('Stop asking')}</button><button type="button" onClick={() => askToRead(page)}>{t('Ask again')}</button></div>
    </Dialog>
  );
}
export function askToRead(page: Page) { open(<AskDialog page={page} />); }
function AskDialog({ page }: { page: Page }) {
  const { data: people } = useLoad(() => api<Person[]>('/people'), []);
  const { data: groups } = useLoad(() => api<{ id: string; name: string; people: Person[] }[]>('/groups'), []);
  const [all, setAll] = useState(true);
  const me = state.me!.user.id;
  return (
    <Dialog title={t('Ask people to read this')}>
      <p>{t('They get a notice, and confirm with one click. You see who has. Ask again after an important change.')}</p>
      <Form action={t('Ask')} cancel run={async (d) => {
        const chosen = (kind: string) => Object.keys(d).filter((k) => k.startsWith(`${kind}:`)).map((k) => k.slice(kind.length + 1));
        await api(`/pages/${page.id}/ask`, { method: 'PUT', body: { all, people: all ? [] : chosen('p'), groups: all ? [] : chosen('g'), note: d.note } });
        close(); bump(`page:${page.id}`); toast(t('Asked'));
      }}>
        <fieldset>
          <label class="check"><input type="radio" name="who" checked={all} onChange={() => setAll(true)} /><span>{t('Everyone who can open this page')}<small>{t('People who join later are asked too.')}</small></span></label>
          <label class="check"><input type="radio" name="who" checked={!all} onChange={() => setAll(false)} /><span>{t('Only some people')}</span></label>
        </fieldset>
        {!all && <div class="picks">{groups?.map((g) => <Check key={g.id} name={`g:${g.id}`} label={`${g.name} (${g.people.length})`} />)}{people?.filter((p) => p.id !== me).map((p) => <Check key={p.id} name={`p:${p.id}`} label={p.name} />)}</div>}
        <Field label={t('A few words, if you like')} name="note" maxLength={300} autocomplete="off" />
      </Form>
    </Dialog>
  );
}

// ---------- readers suggest an edit ----------
export function suggestEdit(page: Page) {
  open(
    <Dialog title={t('Suggest an edit')} wide>
      <p>{t('Change the text below. Nothing changes on the page until someone who can edit it accepts.')}</p>
      <Form action={t('Send suggestion')} cancel run={async (d) => { await api(`/pages/${page.id}/suggest`, { body: { body: d.body, note: d.note } }); close(); bump(`page:${page.id}`); toast(t('Suggestion sent')); }}>
        <label class="field"><span>{t('Text')}</span><textarea name="body" rows={16} class="mono" spellcheck>{page.body}</textarea></label>
        <Field label={t('What did you change, and why?')} name="note" maxLength={500} autocomplete="off" />
      </Form>
    </Dialog>);
}

// ---------- insights ----------
interface Row { id: string; title: string; icon: string; at: number; people?: number }
export function Insights({ space }: { space: string }) {
  const s = use((x) => x.me!.spaces.find((y) => y.id === space));
  const { data: d, error } = useLoad(() => api<{ pages: number; readers: number; changed: number; popular: Row[]; forgotten: Row[]; missed?: { q: string; n: number; at: number }[] }>(`/spaces/${space}/insights`), [space]);
  if (error) return <div class="sheet"><h1>{t('Insights')}</h1><p class="error">{error.message}</p></div>;
  const most = d?.popular[0]?.people ?? 1;
  return (
    <div class="sheet"><h1>{tx('Insights for {0}', s?.name)}</h1>
      {d && <>
        <dl class="facts"><div><dt>{t('Pages')}</dt><dd>{d.pages.toLocaleString()}</dd></div><div><dt>{t('Readers this month')}</dt><dd>{d.readers}</dd></div><div><dt>{t('Pages changed this month')}</dt><dd>{d.changed.toLocaleString()}</dd></div></dl>
        <section><h2>{t('Read by the most people this month')}</h2>{d.popular.length ? <div class="rows bars">{d.popular.map((p) => <a class="row" key={p.id} {...link(pagePath(p))}><Emoji icon={p.icon} fallback={<Icon i={FileText} />} /><span class="grow"><strong>{p.title}</strong><i style={{ width: `${Math.max(3, (100 * p.people!) / most)}%` }} /></span><small>{count(p.people!, '{0} person', '{0} people')}</small></a>)}</div> : <p class="empty">{t('Nobody has opened a page here this month.')}</p>}</section>
        {d.missed && <section><h2>{t('Searched for, and not found')}</h2><p>{t('From the whole wiki, without names. Each one could be a page worth writing.')}</p>{d.missed.length ? <div class="rows">{d.missed.map((m) => <div class="row" key={m.q}><span class="grow"><strong>{m.q}</strong></span><small>{count(m.n, '{0} time', '{0} times')}, {ago(m.at)}</small></div>)}</div> : <p class="empty">{t('Everyone has found something so far.')}</p>}</section>}
        <section><h2>{t('Forgotten')}</h2><p>{t('Not changed and not opened by anyone for half a year. Bring them up to date, or move them to the trash.')}</p>{d.forgotten.length ? <div class="rows">{d.forgotten.map((p) => <a class="row" key={p.id} {...link(pagePath(p))}><Emoji icon={p.icon} fallback={<Icon i={FileText} />} /><span class="grow"><strong>{p.title}</strong></span><time title={exact(p.at)}>{ago(p.at)}</time></a>)}</div> : <p class="empty">{t('None. Every page is in use.')}</p>}</section>
      </>}
    </div>
  );
}

// ---------- a list of pages inside a page ----------
const KEYS = ['tag', 'space', 'sort', 'limit'];
/** Drawn by the browser each time the page is opened, so it is always up to date and only shows what the reader may open. */
export const pageList = (): Block => ({
  title: t('List of pages'), detail: t('Always up to date'), sample: 'tag: ',
  draw: async (el, text) => {
    const o: Record<string, string> = {};
    for (const l of text.split('\n')) { const m = /^\s*(\w+)\s*:\s*(.+?)\s*$/.exec(l); if (m && KEYS.includes(m[1]!.toLowerCase())) o[m[1]!.toLowerCase()] = m[2]!; }
    const here = /^\/(?:p|print|present)\/([a-z0-9]+)/.exec(location.pathname)?.[1];
    const q = new URLSearchParams();
    if (o.tag) q.set('tag', o.tag);
    if (o.space) { const s = state.me?.spaces?.find((x) => x.name.toLowerCase() === o.space!.toLowerCase()); if (!s) { el.textContent = t('There is no space called {0}.', o.space); return; } q.set('space', s.id); }
    if (!o.tag && !o.space && here) q.set('under', here);
    if (o.sort) q.set('sort', o.sort.toLowerCase());
    if (o.limit) q.set('limit', o.limit);
    if (!state.me?.user) { el.textContent = t('The list of pages shows up for people who are signed in.'); return; }
    const found = await api<{ id: string; title: string; icon: string; updatedAt: number }[]>(`/list?${q}`);
    const list = document.createElement('ul');
    list.className = 'page-list';
    for (const p of found) {
      const [li, a, time] = [document.createElement('li'), document.createElement('a'), document.createElement('time')];
      a.href = pagePath(p); a.textContent = `${p.icon ? `${p.icon} ` : ''}${p.title}`; time.textContent = ago(p.updatedAt);
      a.onclick = (e) => { if (!e.metaKey && !e.ctrlKey && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); go(pagePath(p)); } };
      li.append(a, time); list.append(li);
    }
    el.replaceChildren(found.length ? list : document.createTextNode(t('No pages here yet.')));
  },
});
export const addBuiltIn = () => { if (!blocks.has('pages')) blocks.set('pages', pageList()); };
