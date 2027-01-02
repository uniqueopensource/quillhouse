// Lists the words in the app that still need translating: node words.mjs [language]
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const S = String.raw`'((?:[^'\\]|\\.)*)'`;
const plain = (s) => s.replace(/\\(.)/g, '$1');
const read = (dir) => readdirSync(dir).filter((f) => /\.tsx?$/.test(f)).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');

/** Names, examples, and errors that only programmers see. These stay in English everywhere. */
export const SAME = new Set(['AI', 'CSS', 'Claude Code', 'Client ID', 'Discord', 'Engineering', 'Finance', 'GitHub', 'Mattermost', 'Microsoft Teams', 'Northwind', 'OpenID Connect', 'Port', 'Wikeep', 'Slack', 'Wiki',
  '"edits" must be a list of { find, replace }.', '"parent_id" must be a page in this space.', 'Access keys cannot change comments.', 'Access keys cannot do that. Sign in instead.', 'Access keys cannot manage spaces. Sign in to do that.', 'Choose a color.', 'Choose admin, member or guest.', 'Choose an emoji.', 'Choose between 1 and 3650 days.', 'Choose view, edit or manage.', 'Choose what the key may do.', 'Choose where to send messages.', 'Field names can only have letters, numbers and dashes.', 'Only a person can mark a page as checked.', 'Send JSON.', 'Send a JSON object.', 'Send an access key from Settings as "Authorization: Bearer <key>".', 'Send the page text as "body".', 'That does not work here.', 'That is not valid JSON.', 'That suggestion does not change anything.', 'The plugin needs an "id" made of small letters, numbers and dashes.', 'The plugin.json in that zip is not valid.', 'There is no client.js in that zip.', 'There is no plugin.json in that zip.', 'There is nothing at this address.', 'The parent page is in a different space.', 'This access key can only read.', 'This access key has ended. Make a new one in Settings.', 'This access key cannot change pages directly.', 'Those words are no longer on the page.', 'Unknown tool.', 'A plugin that comes with Wikeep already has that id.', 'That plugin does not exist.', 'That request came from another website.', 'That request did not come from Slack.', 'Start again.', 'Set up the wiki first.', 'The text did not change.', 'Choose at least one thing to send.']);

/** Every sentence in the app that a person can see, and the errors the server sends. */
export function sentences() {
  const plugins = readdirSync('src/plugins').map((id) => readFileSync(join('src/plugins', id, 'client.js'), 'utf8'));
  const app = [read('src/client'), ...plugins].join('\n');
  const out = new Set();
  const add = (text, re) => { for (const m of text.matchAll(re)) for (const s of m.slice(1)) if (s) out.add(plain(s)); };
  add(app, new RegExp(String.raw`(?<![\w.])(?:t|tx|msg)\(${S}`, 'g'));
  add(app, new RegExp(String.raw`(?<![\w.])t\([^'()]*(?:'[a-z]+' )?\? ${S} : ${S}`, 'g'));
  add(app, new RegExp(String.raw`(?<![\w.])count\([^']*?, ${S}, ${S}`, 'g'));
  add(app, new RegExp(String.raw`\?\? ${S}\)\)`, 'g'));
  const server = read('src/server');
  add(server, new RegExp(String.raw`new Fail\(\d+, ${S}`, 'g'));
  return [...out].filter((s) => !SAME.has(s)).sort();
}
export const LANGUAGES = readdirSync('src/client/words').map((f) => f.slice(0, -5));
export const words = (l) => JSON.parse(readFileSync(`src/client/words/${l}.json`, 'utf8'));

if (process.argv[1]?.endsWith('words.mjs')) {
  const all = sentences();
  for (const l of process.argv[2] ? [process.argv[2]] : LANGUAGES) {
    const have = words(l);
    const missing = all.filter((s) => !have[s]);
    console.log(`${l}: ${all.length - missing.length} of ${all.length}`);
    if (process.argv[2]) console.log(JSON.stringify(Object.fromEntries(missing.map((s) => [s, ''])), null, 1));
  }
}
