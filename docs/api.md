# API

Make a key in **Settings → AI and keys**. A key has your access, and never more:

| Key | What it can do |
| --- | --- |
| Read | `GET` requests |
| Suggest | Also propose edits, through the [AI connection](../README.md#connecting-ai) |
| Write | Also change pages directly |

A key can stop working by itself after 30 days, 90 days or a year. You choose that when you make it, and **Your keys** shows the date. After it, the answer is `401`, and `error` says that the key has ended.

Send it with every request:

```
curl https://wiki.example.com/api/search?q=holiday -H "Authorization: Bearer wk_…"
```

Bodies and answers are JSON. An error has a plain sentence in `error` and a matching status code.

## Pages

| Request | What it does |
| --- | --- |
| `GET /api/me` | Who you are, and the spaces you can open |
| `GET /api/notices` | Your latest 50 notices on pages you can open. Looking at the list does not mark any as read |
| `PATCH /api/notices/:id` | Mark one notice as read (`{"read":true}`) or unread (`{"read":false}`) |
| `POST /api/pages/:page/notices/read` | Mark your notices about the page you opened as read; fetching a page for a preview does not do this |
| `POST /api/notices/read` | Mark all your visible notices as read, including older ones |
| `GET /api/search?q=words` | Finds pages. Add `space`, `tag` or `limit` |
| `GET /api/spaces/:space/tree` | Every page in a space, with its parent |
| `GET /api/pages/:page` | One page: its Markdown in `body`, tags, links, and when it was last checked |
| `GET /api/templates` | Lists the templates you can open, with their titles and icons |
| `GET /api/templates/:page` | Returns the template’s Markdown in `body` without recording a visit or filling in placeholders |
| `POST /api/pages` | Adds a page. Send `space`, `title`, and `parent` and `body` if you want them. To start from a template, send `from` (the template page) and `fromTemplate: true`: `{{date}}` and `{{name}}` in the template are filled in, using `locale` and `timeZone` if you send them |
| `PUT /api/pages/:page/body` | Replaces the text. Send `body`, and a `note` for the history |
| `PATCH /api/pages/:page` | Changes `title`, `icon`, `tags`, `owner`, `reviewDays` or `template` |
| `POST /api/pages/:page/move` | Moves it. Send `space`, `parent` and `before` |
| `DELETE /api/pages/:page` | Moves it to the trash |
| `GET /api/tasks` | Your open tasks. Add `who=all` for everyone's, `done=1` for finished ones |
| `GET /api/list` | Pages by `tag`, `space` or `under` a page, sorted by `title`, `changed` or `created` |
| `POST /api/pages/:page/suggest` | Suggest a new text: `{"body": "...", "note": "why"}` |
| `POST /api/suggestions/:id/accept` | Accept a suggestion. The person who made it gets a notice |
| `POST /api/suggestions/:id/decline` | Decline a suggestion, with a short reason if you like: `{"reason": "..."}`. The person who made it gets a notice |
| `GET /api/pages/:page/history` | Its versions, newest first, a hundred at a time. Add `before` with the `id` of the last one you have to go on |
| `POST /api/pages/:page/files?name=plan.pdf` | Uploads a file. Send the file itself as the body. The answer has its `url` |
| `GET /api/spaces/:space/export` | The whole space as a zip of Markdown |

People who have the page open see your change straight away, merged with what they are typing.

A key can ask 1,200 times a minute. After that the answer is `429`, and `retry-after` says how many seconds to wait.

## An example

Publish release notes from a script:

```js
const wiki = (path, options = {}) =>
  fetch(`https://wiki.example.com/api${path}`, {
    ...options,
    headers: { authorization: `Bearer ${process.env.WIKI_KEY}`, 'content-type': 'application/json' },
  }).then((r) => r.json());

const { spaces } = await wiki('/me');
const space = spaces.find((s) => s.name === 'Engineering').id;
await wiki('/pages', {
  method: 'POST',
  body: JSON.stringify({ space, title: 'Release 2.4', body: '## What changed\n\n- Faster search' }),
});
```
