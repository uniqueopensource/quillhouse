# Email and chat

## Email

An admin sets this up in **Settings → Wiki** with any mail service that offers SMTP. **Send me a test** shows whether it works.

Email is used for invites, for setting a new password, and for notices a person has not seen inside the wiki after a few minutes. Several notices are put in one email. Each person can turn notices off in **Settings → You**. If an email with notices cannot be sent, Wikeep tries again five more times, waiting longer each time. **Settings → Health** shows what is wrong.

## Chat apps

Add one in **Settings → Chat apps**. First make an "incoming webhook" in Slack, Mattermost, Discord or Microsoft Teams, then paste its address.

Choose one space or every open space, and which news to send: new pages, changes, comments, suggested edits, and pages that are due for a check. Private spaces are never included unless you choose one by name. Changes to one page are gathered for two minutes, so a writing session is one message.

**Edit** changes the name, the news and the space of a connection, or gives it a new address. The old address is never shown. The secret of a webhook stays the same.

## Searching from Slack

1. Make a Slack app with a slash command such as `/wiki`.
2. Set its request address to `https://wiki.example.com/api/slack/command`.
3. Paste the app's signing secret in **Settings → Chat apps**.

It finds pages in spaces that are open to the whole team, never in private ones.

## Webhooks

Choose **Your own program** to get JSON like this:

```json
{
  "event": "page.changed",
  "at": "2026-12-30T09:00:00.000Z",
  "page": { "id": "k3f9x2", "title": "Release checklist", "url": "https://wiki.example.com/p/k3f9x2" },
  "space": "Engineering",
  "person": "Mia Tanaka",
  "using_ai": false,
  "text": ""
}
```

Events are `page.created`, `page.changed`, `page.comment`, `page.suggestion` and `page.due`. If your program does not answer with a 2xx code, Wikeep tries again five more times, waiting longer each time.

Check that a message is real before you trust it. Each one has two headers:

- `x-wikeep-time`: when it was sent, in seconds since 1970
- `x-wikeep-signature`: `sha256=` and the HMAC-SHA256 of `<time>.<body>`, made with the secret

The secret is shown once, when you add the webhook. Both examples refuse a message more than five minutes old, so that an old one cannot be sent to you again later, and compare the signatures in constant time.

Use the body exactly as it arrived, before any JSON parsing. Parsing and writing it again can change spaces, key order or how characters are escaped, and then the signature no longer matches.

In Node.js:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function isReal(headers, rawBody, secret) {
  const time = headers['x-wikeep-time'];
  if (Math.abs(Date.now() / 1000 - Number(time)) > 300) return false;
  const want = Buffer.from('sha256=' + createHmac('sha256', secret).update(`${time}.${rawBody}`).digest('hex'));
  const given = Buffer.from(headers['x-wikeep-signature'] ?? '');
  return given.length === want.length && timingSafeEqual(given, want);
}
```

In Python:

```python
import hashlib, hmac, time

def is_real(headers, raw_body: bytes, secret: str) -> bool:
    sent = headers.get("x-wikeep-time", "")
    try:
        if abs(time.time() - int(sent)) > 300:
            return False
    except ValueError:
        return False
    want = "sha256=" + hmac.new(secret.encode(), sent.encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    given = headers.get("x-wikeep-signature", "")
    return hmac.compare_digest(given.encode(), want.encode())
```

`raw_body` is `request.get_data()` in Flask and `await request.body()` in FastAPI.
