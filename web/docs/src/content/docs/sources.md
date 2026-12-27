---
title: "Sources"
description: "Connect Obsidian vaults, GitHub, Notion, Discord, and web pages to Signet recall without copying them into saved memory."
---

A source is a body of knowledge that already lives somewhere else: an Obsidian vault, a GitHub repository, a Notion workspace, a Discord server, or a web page. Signet indexes it and recalls from it, but the original stays the source of truth. Signet never changes anything inside a source.

A source hit in recall carries a `source_path` that identifies the indexed item. [Dreaming](/pipeline/) reads source content like any other evidence and files claims that cite it.

Signet also indexes some harnesses' own memory files without any setup: Codex's `memories/` folder, Claude Code's per-project `memory/` folders, and Hermes Agent's `MEMORY.md` and `USER.md`.

To add a source from the dashboard, follow [Connect sources and import documents](/getting-started/connect-sources/). This page covers what each kind of source indexes, the CLI commands, and how updates and removal work. For every flag, see [`signet sources`](/cli/integrations-security/#signet-sources); for HTTP requests, see the [Documents and sources API](/api/documents-sources/).

Start the daemon before you add a GitHub, Notion, or Discord source. If it was off, start it and run the same command again.

## Obsidian

```bash
signet sources add obsidian /path/to/ObsidianVault --name "Research Vault"
signet sources add obsidian /path/to/ObsidianVault --exclude "private/**" --exclude "*.tmp"
signet sources list
```

Signet indexes the Markdown files below the vault root. It skips hidden files and folders, including `.obsidian/` and `.trash/`. Repeat `--exclude` for anything else that should stay out of recall; the dashboard form has no exclude field. Attachments and other non-Markdown files are not indexed. If you connect a vault inside another vault, its notes belong only to the inner one.

The vault's folders and files also become entities in the knowledge graph, and wiki links become links between them.

## GitHub

```bash
signet sources add github --repo Signet-AI/signetai --name "Signet GitHub" --resource-type issues --resource-type pulls --resource-type docs
signet sources add github --repo Signet-AI/signetai --token-ref GITHUB_TOKEN --resource-type issues --resource-type discussions
signet sources add github --repo 'Signet-AI/*' --resource-type docs --doc-path "docs/**/*.md" --max-items 50
```

Pass at least one `--resource-type`: `issues`, `pulls`, `discussions`, or `docs`. Discussions need a token; public issues, pull requests, and docs can be indexed without one. `--token-ref` takes the name of a Signet secret.

- `--state` and `--label` filter issues, pull requests, and discussions.
- `--no-include-comments` skips comments.
- `--max-items` caps items per repository (default 500).
- `--doc-path` selects Markdown files by path or glob (default `README.md` and `CHANGELOG.md`).

## Notion

1. Create an internal integration in Notion.
2. Share the pages you want indexed with the integration.
3. Store its token and add the source:

```bash
signet secret put NOTION_TOKEN
signet sources add notion --token-ref NOTION_TOKEN --name "Team Notion"
```

Signet indexes the pages the integration can read, most recently edited first, up to `--max-pages` per sync (default 500, maximum 10,000). Comments and file attachments are not indexed. A page you delete or stop sharing is removed on a later sync.

## Discord

```bash
signet secret put DISCORD_BOT_TOKEN
signet sources add discord --guild 123456789012345678 --token-ref DISCORD_BOT_TOKEN --name "Team Discord"
signet sources add discord --guild 123456789012345678 --token-ref DISCORD_BOT_TOKEN --channel general --since 2026-01-01
signet sources add discord --mode desktop-cache --name "Local Discord Cache"
```

`--mode` picks how Signet reads Discord:

- **`rest`** (the default) indexes one or more guilds with a bot token: channels, active and archived threads, members, and messages with their replies, pins, embeds, polls, and reactions. Text attachments are read only with `--attachment-text`.
- **`gateway-tail`** keeps a bot connection open and follows new, edited, and deleted messages, and changes to channels, threads, and members. It does not read older messages. The bot needs the server members and message content intents.
- **`desktop-cache`** reads the messages your Discord Desktop app has cached, including direct messages, with no bot token. Use `--desktop-cache-path` if Discord's data folder isn't in the usual place.

The dashboard form covers a single guild in `rest` mode. For the rest, use the [CLI options](/cli/integrations-security/#signet-sources) or the [Discord source API](/api/documents-sources/#post-api-sources-discord).

## Web pages

Add a public `http(s)` page from the dashboard (**Import → Web page**) or with [`POST /api/sources/web`](/api/documents-sources/#post-apisourcesweb). Signet stores the readable text as Markdown, with metadata such as title, author, and dates. The page must be HTML. Signet does not run its JavaScript.

## Imported files

Each file you [import from the dashboard](/getting-started/connect-sources/#import-local-documents) or drop into the [`files/` inbox](/workspace-v2/#files-import-inbox) becomes its own source. Signet keeps the original in the workspace and indexes a text version of it. Removing the source also deletes that kept original.

## Transcript imports

Import agent transcripts written by [`signet export transcripts`](/cli/data-portability/#export-transcripts):

```bash
signet sources import ./claude.jsonl ./codex.jsonl --kind transcripts --schema signet --agent my-agent
```

The agent you pass owns the imported conversations, whatever agent the file names. To follow, pause, retry, or cancel an import, see [Import exported transcripts](/cli/data-portability/#import-exported-transcripts).

## Snapshots

```bash
signet sources snapshot export discord:... --out discord-source.snapshot.json
signet sources snapshot import discord:... discord-source.snapshot.json
```

A snapshot holds what Signet indexed from one source, so you can move it to another workspace. Before you import it there, add the same source: the same vault path, repositories, servers, or token secret name. Direct messages from the Discord Desktop cache are left out unless you pass `--include-local-discord`. A snapshot is not a workspace backup.

## Updates

- **Obsidian vaults and harness memory files** are scanned continuously while the daemon runs.
- **Notion sources** normally sync about every five minutes.
- **GitHub, web, and Discord `rest` and `desktop-cache` sources** sync when you add them, change their settings, or re-index them. Re-index to pick up new content.
- **Discord `gateway-tail`** follows changes while the daemon runs.

Re-index a source from its row on the dashboard or with [`POST /api/sources/:sourceId/reindex`](/api/documents-sources/#post-apisourcessourceidreindex). To change its settings, use [`PATCH /api/sources/:sourceId`](/api/documents-sources/#patch-apisourcessourceid).

A note you delete, empty, or exclude leaves the index after the next full scan of the vault. A renamed note is indexed under its new path.

If a change removes text that a Dreaming claim quotes, the claim stays and is flagged for review.

## Health

The source row on the dashboard shows the source's health. [`GET /api/sources/:sourceId/health`](/api/documents-sources/#get-apisourcessourceidhealth) returns the details. The status is one of:

- `healthy`: content was found and there are no problems.
- `degraded`: something needs attention, such as fetch failures or an incomplete sync.
- `unhealthy`: macOS denied access to the folder. Grant Full Disk Access as the message describes.
- `empty`: nothing has been indexed.
- `unknown`: the check itself failed; `error` says why.

## Removing a source

With the daemon running, use the source ID from `signet sources list`:

```bash
signet sources remove obsidian:...
```

This deletes the source's settings and everything Signet indexed from it. Your original files are never touched.

If the CLI or dashboard says the removal is still in progress, wait a minute, then run `remove` again. `Source not found` means the source is gone.

## Permissions

With authentication on:

| Action | Permission |
|---|---|
| Add an Obsidian vault or a `desktop-cache` Discord source, use the folder and file pickers, move a vault, or change a Discord cache path | `admin` |
| Add other sources; change, re-index, or remove a source; export or import snapshots | `connectors` |
| Import files | `documents`; importing by filesystem path also needs an admin connection from the daemon's machine |
| Import transcripts | `modify` for the target agent |

In an organization, a source belongs to the agent and author that connected it. If an older source has no owner, an administrator can reconnect it to give it one.

## Retired connectors API

Every `/api/connectors` route returns `410 Gone`. To index a folder of Markdown files, add it as an [Obsidian source](#obsidian); it doesn't have to be an Obsidian vault. To connect a harness on another machine, see [Remote harness connectors](/remote-connectors/).

## Troubleshooting

### Recall still returns notes you deleted from a vault

Signet keeps missing notes until it can scan the whole vault. If the scan can't finish, the source's job shows `paused` with the reason, or `error` when the folder is missing, for example on an unmounted drive. Fix that, and the next full scan removes the notes.

If you deleted every note in the vault, [remove the source](#removing-a-source) instead.

### A `gateway-tail` Discord source stops receiving messages

The job ends with an error when Discord refuses the connection, for example because of a bad token or a missing intent. Fix the cause, then re-index the source.
