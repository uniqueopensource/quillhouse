// ```board
// # To do
// - Write the announcement @Mia
// # Done
// - Pick a name
// ```
export function splitCardParts(text) {
  const parts = [];
  const token = /[@#][\p{L}\p{N}_-]+(?:\s+[\p{Lu}][\p{L}\p{N}_-]*)*/gu;
  let end = 0;
  for (const match of text.matchAll(token)) {
    const start = match.index;
    const marker = match[0][0];
    const previous = text[start - 1];
    const isBoundary = !previous || (
      marker === '@'
        ? !/[\p{L}\p{N}._%+-]/u.test(previous)
        : !/[\p{L}\p{N}_]/u.test(previous)
    );
    if (!isBoundary) continue;
    if (start > end) parts.push({ text: text.slice(end, start), marked: false });
    parts.push({ text: match[0], marked: true });
    end = start + match[0].length;
  }
  if (end < text.length) parts.push({ text: text.slice(end), marked: false });
  return parts;
}

function draw(el, text) {
  let column = null;
  for (const line of text.split('\n')) {
    const head = /^#+\s+(.+)$/.exec(line);
    const card = /^\s*[-*]\s+(?:\[([ xX])\]\s+)?(.+)$/.exec(line);
    if (head) {
      column = document.createElement('section');
      const h = document.createElement('h4');
      h.textContent = head[1];
      column.append(h);
      el.append(column);
    } else if (card) {
      if (!column) throw new Error('Start with a column, like "# To do".');
      const c = document.createElement('div');
      c.className = `card${/x/i.test(card[1] ?? '') ? ' done' : ''}`;
      for (const part of splitCardParts(card[2])) {
        if (part.marked) {
          const s = document.createElement('small');
          s.textContent = part.text;
          c.append(s);
        } else {
          c.append(part.text);
        }
      }
      column.append(c);
    }
  }
  if (!el.children.length) throw new Error('Start with a column, like "# To do".');
  for (const s of el.children) { const n = document.createElement('span'); n.textContent = s.querySelectorAll('.card').length; s.querySelector('h4').append(' ', n); }
}
export default (wikeep) => wikeep.block('board', { title: 'Board', detail: 'Columns of cards', sample: '# To do\n- First card\n- Second card @someone\n# Doing\n# Done\n- [x] Finished card', draw });