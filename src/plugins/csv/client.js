function parse(text) {
  const rows = [[]];
  let cell = '';
  let quoted = false;
  const first = text.split('\n')[0];
  const sep = ['\t', ';', ','].find((s) => first.includes(s)) ?? ',';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c; } else if (c === '"' && !cell) quoted = true;
    else if (c === sep) { rows.at(-1).push(cell); cell = ''; } else if (c === '\n') { rows.at(-1).push(cell); cell = ''; rows.push([]); } else if (c !== '\r') cell += c;
  }
  rows.at(-1).push(cell);
  return rows.filter((r) => r.some((x) => x.trim()));
}
const clean = (s) => s.replace(/[\s€$£¥₹%]/g, '');
const commaForm = /^[+-]?(?:\d+|\d{1,3}(?:\.\d{3})+)(?:,\d+)?(?:e[+-]?\d+)?$/i;
const dotForm = /^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?(?:e[+-]?\d+)?$/i;
function decimalMark(value) {
  const comma = commaForm.test(value);
  const dot = dotForm.test(value);
  if (comma === dot) return null;
  return comma ? ',' : '.';
}
function number(s, columnMark) {
  const value = clean(s);
  const mark = decimalMark(value) ?? columnMark;
  const digits = mark === ',' && commaForm.test(value) ? value.replaceAll('.', '').replace(',', '.') : value.replaceAll(',', '');
  return digits && Number.isFinite(Number(digits)) ? Number(digits) : null;
}
function addFilter(el, entries, t) {
  const controls = document.createElement('div');
  controls.className = 'csv-filter no-print';
  const search = document.createElement('input');
  search.type = 'search';
  search.placeholder = t('Filter rows');
  search.setAttribute('aria-label', search.placeholder);
  const status = document.createElement('output');
  status.textContent = t('Matching rows: {0}', entries.size);
  search.oninput = () => {
    const query = search.value.trim().toLowerCase();
    let matches = 0;
    for (const [row, tr] of entries) {
      const match = !query || row.some((cell, i) => i < tr.cells.length && cell.toLowerCase().includes(query));
      tr.classList.toggle('csv-filtered', !match);
      if (match) matches++;
    }
    status.textContent = t('Matching rows: {0}', matches);
  };
  controls.append(search, status);
  el.append(controls);
}
function draw(el, text, t) {
  const [head, ...rows] = parse(text);
  if (!head) throw new Error('Paste some rows separated by commas.');
  const columnMarks = head.map((_, i) => {
    const marks = new Set(rows.map((row) => decimalMark(clean(row[i] ?? ''))));
    return marks.has(',') && !marks.has('.') ? ',' : '.';
  });
  const box = document.createElement('div');
  box.className = 'table';
  const table = document.createElement('table');
  const body = document.createElement('tbody');
  const entries = new Map();
  for (const row of rows) {
    const tr = document.createElement('tr');
    head.forEach((_, i) => {
      const td = document.createElement('td');
      td.textContent = row[i] ?? '';
      if (number(td.textContent, columnMarks[i]) !== null) td.className = 'right';
      tr.append(td);
    });
    entries.set(row, tr);
  }
  if (rows.length >= 10) addFilter(el, entries, t);
  const fill = (list) => body.replaceChildren(...list.map((row) => entries.get(row)));
  const top = document.createElement('tr');
  let by = -1;
  let up = true;
  head.forEach((h, i) => {
    const th = document.createElement('th');
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'link';
    b.textContent = h;
    b.onclick = () => {
      up = by === i ? !up : true;
      by = i;
      fill([...rows].sort((x, y) => { const [a, c] = [number(x[i] ?? '', columnMarks[i]), number(y[i] ?? '', columnMarks[i])]; return (a !== null && c !== null ? a - c : (x[i] ?? '').localeCompare(y[i] ?? '', undefined, { numeric: true })) * (up ? 1 : -1); }));
      for (const o of top.children) o.removeAttribute('aria-sort');
      th.setAttribute('aria-sort', up ? 'ascending' : 'descending');
    };
    th.append(b);
    top.append(th);
  });
  const thead = document.createElement('thead');
  thead.append(top);
  table.append(thead, body);
  fill(rows);
  box.append(table);
  el.append(box);
}
export default (wikeep) => wikeep.block('csv', {
  title: 'CSV table', detail: 'Sorts when you click', sample: 'Name,Price\nPen,2.50\nNotebook,4.00',
  draw: (el, text) => draw(el, text, wikeep.t),
});
