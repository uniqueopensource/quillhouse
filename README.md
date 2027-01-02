<div align="center">

<h1><img src="src/client/static/icon.svg" width="34" alt=""> Wikeep</h1>

**A team wiki that runs as one small program.**

Write together live, search in any language, and let AI suggest edits that you approve.

[Get started](#install) · [Guide](docs/run.md) · [API](docs/api.md) · [Plugins](docs/plugins.md)

</div>

<p align="center">
  <a href="README.md">English</a> |
  <a href="README.de.md">Deutsch</a> |
  <a href="README.es.md">Español</a> |
  <a href="README.fr.md">Français</a> |
  <a href="README.hi.md">हिन्दी</a> |
  <a href="README.ja.md">日本語</a> |
  <a href="README.pt.md">Português</a> |
  <a href="README.zh.md">简体中文</a>
</p>

<div align="center">

[![Tests](https://github.com/uniqueopensource/wikeep/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/uniqueopensource/wikeep/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@uniqueoss/wikeep?logo=npm&logoColor=white&label=npm&color=CB3837)](https://www.npmjs.com/package/@uniqueoss/wikeep)
[![PyPI version](https://img.shields.io/pypi/v/wikeep?logo=pypi&logoColor=white&label=PyPI&color=3775A9)](https://pypi.org/project/wikeep/)
[![Docker pulls](https://img.shields.io/docker/pulls/uniqueoss/wikeep?logo=docker&logoColor=white&label=docker%20pulls&color=2496ED)](https://hub.docker.com/r/uniqueoss/wikeep)
[![MIT license](https://img.shields.io/badge/license-MIT-2EA44F)](LICENSE)

</div>

**npx (Node.js)**

```sh
npx @uniqueoss/wikeep
```

**Windows (PowerShell)**

```powershell
irm https://raw.githubusercontent.com/uniqueopensource/wikeep/main/install.ps1 | iex
```

**Windows (Command Prompt)**

```bat
powershell -ExecutionPolicy ByPass -c "irm https://raw.githubusercontent.com/uniqueopensource/wikeep/main/install.ps1 | iex"
```

**macOS and Linux (Terminal)**

```sh
curl -fsSL https://raw.githubusercontent.com/uniqueopensource/wikeep/main/install.sh | sh
```

Works on a computer without Node.js or Python. Everything Wikeep needs comes along. Run it again any time to update.

Then start it. If the command is not found, open a new terminal window first.

```sh
wikeep
```

That is the whole setup. There is no database to install, no search server and no cache. Everything lives in one folder you can copy.

![A page being edited by two people](docs/editing.png)

<a name="install"></a>
## Download & install

- **Packages:** [npm](https://www.npmjs.com/package/@uniqueoss/wikeep) · [PyPI](https://pypi.org/project/wikeep/) · [Docker Hub](https://hub.docker.com/r/uniqueoss/wikeep) · [GitHub Container Registry](https://github.com/uniqueopensource/wikeep/pkgs/container/wikeep)
- **All releases:** [GitHub Releases](https://github.com/uniqueopensource/wikeep/releases)

### Try it without installing

| With | Command |
| --- | --- |
| npm | `npx @uniqueoss/wikeep` |
| pnpm | `pnpm dlx @uniqueoss/wikeep` |
| Bun | `bun x @uniqueoss/wikeep` |
| uv | `uvx wikeep` |
| pipx | `pipx run wikeep` |

### Keep it installed

| With | Command |
| --- | --- |
| npm | `npm install -g @uniqueoss/wikeep` |
| uv | `uv tool install wikeep` |
| pipx | `pipx install wikeep` |
| pip | `pip install wikeep` |

### Docker

| With | Command |
| --- | --- |
| Docker Hub | `docker run -p 4600:4600 -v wikeep:/data uniqueoss/wikeep` |
| GitHub | `docker run -p 4600:4600 -v wikeep:/data ghcr.io/uniqueopensource/wikeep` |

### Direct download

- [`wikeep.tgz`](https://github.com/uniqueopensource/wikeep/releases/latest/download/wikeep.tgz) (latest version, for npm)
- [Python package (`.whl`) and older versions](https://github.com/uniqueopensource/wikeep/releases)

```sh
npm install -g https://github.com/uniqueopensource/wikeep/releases/latest/download/wikeep.tgz
```

### From source

```sh
git clone https://github.com/uniqueopensource/wikeep
cd wikeep
npm ci
npm run build
node dist/start.cjs
```

### Update

```sh
npm install -g @uniqueoss/wikeep@latest
uv tool upgrade wikeep
pipx upgrade wikeep
docker pull uniqueoss/wikeep
```

## Why another wiki

Two things go wrong with team wikis. They are a chore to run, and their pages quietly go out of date until nobody trusts them. Wikeep is built around fixing both.

- **Nothing to look after.** One process. Pages, search and live editing are built in.
- **Pages that stay true.** Give a page someone to look after it and how often to check it. They get a reminder, read it through, and stamp it. Everyone sees the date.
- **AI that asks first.** Any AI tool that supports MCP can search and read your wiki with exactly your access. Give it a *suggest* key and its edits wait for a person to accept.

![An edit suggested by AI, waiting for a person](docs/suggestion.png)

## What you get

**Writing**
- **Live editing** with everyone's cursors. Words typed while offline are kept and sent when you are back.
- **Markdown**, shown as finished text while you write. Tables, tasks, code, math and colored notes.
- **Drawings, charts, boards and diagrams** inside a page. Drawings stay editable.
- **Videos and designs** from YouTube, Vimeo, Loom, Figma, Google Docs, Miro and CodePen, and **lists of pages** that keep themselves up to date.
- **Slides and PDF** from any page. A PDF can include every page inside it, with a list of contents.
- Templates, tags, and drag and drop to move pages.

![A chart and a board inside a page](docs/blocks.png)

**Finding**
- **Search as you type** in any language, forgiving typing mistakes. It finds files by name too.
- **Ask the wiki** a question and get an answer with links to the pages it came from. You choose the AI service, and it can run on your own computer.
- **A map** of how pages link to each other.

![A question answered from the wiki, with its source](docs/ask.png)

**Working together**
- **Tasks** with a person and a day, written on any page and gathered in one list.
- **Please read this**: ask people to confirm that they read a page, and see who has.
- **Suggest an edit** to a page you can only read.
- **Comments** on selected words, replies, reactions and @mentions.
- **Spaces** that are open, read-only or private. Private means private: admins cannot see inside either.
- **Groups**, so you can give a whole team access at once.
- **Follow** a page, and get news inside the wiki, by email, or in Slack, Discord, Microsoft Teams or Mattermost.
- **Public links** with an end date and a password if you want one.
- **Full history**, with edits made using AI clearly marked. Go back to any version.

**Running a team**
- **Single sign-on** with Google, Microsoft, GitHub, or anything that speaks OpenID Connect. LDAP and Active Directory too.
- **Two-step sign-in** with an authenticator app.
- **Insights**: what is read, what is forgotten, and what people searched for in vain.
- **Needs care**: one list of overdue pages, broken links and edits waiting for an answer.
- **Plugins**, your own CSS, daily backups, and a log of sign-ins and access changes.
- **Your pages stay yours.** Import from Confluence and Notion, and Word, HTML and Markdown files. Export everything as Markdown, any time.

**In eight languages**: English, Deutsch, Español, Français, हिन्दी, 日本語, Português, 简体中文. Dark mode and a phone layout too.

![The home page in Hindi, Japanese, German and Portuguese](docs/languages.png)

## Running it

You need [Node.js](https://nodejs.org) 18 or newer. Wikeep runs on 22.16 and newer. If yours is older, it gets the right one for itself the first time and leaves yours alone.

To keep it installed:

| Command | What it does |
| --- | --- |
| `npm install -g @uniqueoss/wikeep` |  |
| `wikeep` | http://localhost:4600, data in ~/.wikeep |
| `wikeep --port 8080 --data ./wiki` |  |
| `wikeep --wifi` | private: people in the same Wi-Fi or office network |
| `wikeep --share` | public: a link that works from anywhere, through Cloudflare |
| `wikeep --help` |  |

The first start prints a link with a setup code, so only you can claim the wiki.

**With Docker**, from any folder:

```
docker run -p 4600:4600 -v wikeep:/data uniqueoss/wikeep
```

The first run prints the setup link. The pages stay in the `wikeep` volume. To keep it running in the background, use Compose from a clone of this repository:

| Command | What it does |
| --- | --- |
| `docker compose up -d` |  |
| `docker compose logs wikeep` | shows the setup link |

**For your team, on a domain.** Put it behind any HTTPS proxy that passes WebSockets, and tell it its address:

```
wikeep --url https://wiki.example.com --behind-proxy
```

With [Caddy](https://caddyserver.com) that is one line: `wiki.example.com { reverse_proxy localhost:4600 }`

**Backups.** Safe to run while people are writing:

| Command | What it does |
| --- | --- |
| `wikeep backup ./backup-monday` | a full copy, ready to start with --data |
| `wikeep export ./pages` | every page as a Markdown file |

You can also switch on a daily copy in **Settings → Wiki**, and send it to any storage that speaks S3, locked with a passphrase if you like.

**Settings → Health** says when something needs a look. There is more about HTTPS, monitoring, logs and moving in [Running Wikeep for a team](docs/run.md).

## More to read

- [Running it for a team](docs/run.md): HTTPS, copies, monitoring, updates
- [Sign-in](docs/sign-in.md): single sign-on, company directories, two-step sign-in
- [Email and chat](docs/email-and-chat.md): notices, Slack and other apps, webhooks
- [Plugins](docs/plugins.md): write your own in a few lines
- [API](docs/api.md): everything a script can do

## Connecting AI

Open **Settings → AI and keys**, create a key, and copy the command it shows. For Claude Code:

```
claude mcp add --transport http wiki https://wiki.example.com/mcp --header "Authorization: Bearer wk_…"
```

| Key | What the AI can do |
| --- | --- |
| Read | Search and read pages and their comments |
| Suggest | Also propose edits and new pages. A person accepts or declines each one |
| Write | Also change pages directly. History marks each edit as made using AI |

It works with any MCP client that lets you set a header. The same keys work for the HTTP API under `/api`.

## How fast

On a 2-core cloud machine with 20,000 pages of 300 words each:

| | |
| --- | --- |
| Start | Less than 0.1 second |
| Search | About 1 ms for a rare word, about 0.1 second for words found on nearly every page |
| Memory | About 65 MB after starting, about 185 MB while busy |

## Good to know

This is version 0.4. It has a thorough test suite that runs on Windows, macOS, Linux and in Docker, but it has not had years of use or an outside security review.

- It runs on one server. That suits a team, not a company of tens of thousands.
- There is no SAML. Okta, Microsoft Entra, Google Workspace and Keycloak all offer OpenID Connect, which works.
- The translations, of the app and of this page, were made by a machine and have not been checked by native speakers yet. Fixes are very welcome: each language is one file in `src/client/words`.
- The email texts and the example pages are in English.

## Helping

Ideas, bug reports and changes are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT license. It includes other people's open-source work, credited in [THIRD-PARTY-LICENSES.txt](THIRD-PARTY-LICENSES.txt).

<!-- CONTRIBUTORS:START -->
<h2>Contributors <a href="https://github.com/uniqueopensource/wikeep/graphs/contributors"><img src=".github/contributors/count.svg" alt="24" height="20" align="top"/></a></h2>
<p>
  <a href="https://github.com/KPhanindraReddy" title="KPhanindraReddy"><img src=".github/contributors/kphanindrareddy.svg" width="40" height="40" alt="KPhanindraReddy"/></a>
  <a href="https://github.com/A2-37" title="A2-37"><img src=".github/contributors/a2-37.svg" width="40" height="40" alt="A2-37"/></a>
  <a href="https://github.com/claude" title="claude"><img src=".github/contributors/claude.svg" width="40" height="40" alt="claude"/></a>
  <a href="https://github.com/sahilansari0002" title="sahilansari0002"><img src=".github/contributors/sahilansari0002.svg" width="40" height="40" alt="sahilansari0002"/></a>
  <a href="https://github.com/jamalstingray" title="jamalstingray"><img src=".github/contributors/jamalstingray.svg" width="40" height="40" alt="jamalstingray"/></a>
  <a href="https://github.com/PhysBY" title="PhysBY"><img src=".github/contributors/physby.svg" width="40" height="40" alt="PhysBY"/></a>
  <a href="https://github.com/Saksham576" title="Saksham576"><img src=".github/contributors/saksham576.svg" width="40" height="40" alt="Saksham576"/></a>
  <a href="https://github.com/DonFazen" title="DonFazen"><img src=".github/contributors/donfazen.svg" width="40" height="40" alt="DonFazen"/></a>
  <a href="https://github.com/TariQMah" title="TariQMah"><img src=".github/contributors/tariqmah.svg" width="40" height="40" alt="TariQMah"/></a>
  <a href="https://github.com/ThiccTapeman" title="ThiccTapeman"><img src=".github/contributors/thicctapeman.svg" width="40" height="40" alt="ThiccTapeman"/></a>
  <a href="https://github.com/durgeshmatam" title="durgeshmatam"><img src=".github/contributors/durgeshmatam.svg" width="40" height="40" alt="durgeshmatam"/></a>
  <a href="https://github.com/GodBoii" title="GodBoii"><img src=".github/contributors/godboii.svg" width="40" height="40" alt="GodBoii"/></a>
  <a href="https://github.com/8ball-1" title="8ball-1"><img src=".github/contributors/8ball-1.svg" width="40" height="40" alt="8ball-1"/></a>
  <a href="https://github.com/aayushprsingh" title="aayushprsingh"><img src=".github/contributors/aayushprsingh.svg" width="40" height="40" alt="aayushprsingh"/></a>
  <a href="https://github.com/ame-ml-ai" title="ame-ml-ai"><img src=".github/contributors/ame-ml-ai.svg" width="40" height="40" alt="ame-ml-ai"/></a>
  <a href="https://github.com/Enrilefty" title="Enrilefty"><img src=".github/contributors/enrilefty.svg" width="40" height="40" alt="Enrilefty"/></a>
  <a href="https://github.com/adityasingh09686" title="adityasingh09686"><img src=".github/contributors/adityasingh09686.svg" width="40" height="40" alt="adityasingh09686"/></a>
  <a href="https://github.com/loaff123" title="loaff123"><img src=".github/contributors/loaff123.svg" width="40" height="40" alt="loaff123"/></a>
  <a href="https://github.com/Nitjsefnie" title="Nitjsefnie"><img src=".github/contributors/nitjsefnie.svg" width="40" height="40" alt="Nitjsefnie"/></a>
  <a href="https://github.com/Phoenix0531-sudo" title="Phoenix0531-sudo"><img src=".github/contributors/phoenix0531-sudo.svg" width="40" height="40" alt="Phoenix0531-sudo"/></a>
  <a href="https://github.com/sar-kaar" title="sar-kaar"><img src=".github/contributors/sar-kaar.svg" width="40" height="40" alt="sar-kaar"/></a>
  <a href="https://github.com/SuNeK9" title="SuNeK9"><img src=".github/contributors/sunek9.svg" width="40" height="40" alt="SuNeK9"/></a>
  <a href="https://github.com/uniqueopensource" title="uniqueopensource"><img src=".github/contributors/uniqueopensource.svg" width="40" height="40" alt="uniqueopensource"/></a>
  <a href="https://github.com/vurhdn" title="vurhdn"><img src=".github/contributors/vurhdn.svg" width="40" height="40" alt="vurhdn"/></a>
</p>
<!-- CONTRIBUTORS:END -->
