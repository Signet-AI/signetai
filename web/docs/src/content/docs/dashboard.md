---
title: "Dashboard"
description: "Use the local Signet dashboard to browse memory, run Dreaming, manage sources, and change settings."
---

The dashboard is a web app served by the Signet daemon. Use it to browse memory, manage sources, follow Dreaming, and change settings.

## Open the dashboard

```bash
signet dashboard
```

This opens the daemon the CLI is configured for, `http://127.0.0.1:3850` by default, and starts the local daemon if it isn't running. To open a daemon elsewhere, set `SIGNET_DAEMON_URL`, or `daemon.url` in `agent.yaml`.

You can also open the daemon's address in any browser.

## Signing in

A daemon in `local` mode needs no sign-in. In `team` mode, or in `hybrid` mode when you connect from another machine, the dashboard shows **Sign in to Signet**. See [Modes](/auth/#modes) and [Teams](/teams/) for setting these up.

- **Username** and **Password** appear when the daemon has password login configured. Password sign-in gives an admin session.
- **Use an API key instead** exchanges an API key for a browser session. The dashboard does not store the key.
- `signet dashboard` opens the page already signed in when `SIGNET_API_KEY` is set.

A browser session lasts for `auth.sessionTokenTtlSeconds`, and never longer than the API key it came from. It has the same role, scope, and permissions as that key. Shortly before it ends, a notice offers **Sign in again**. If the session ends while you work, the sign-in dialog opens over the current page, so you keep your place and unsaved input.

When you are signed in, the top bar shows the mode and daemon address, for example `Team · signet.example.com`. Select it to see **Signed in as**, **Role**, **Expires**, and **Sign out of this browser**. Outside organization mode, revoking an API key stops new sign-ins with it, but sessions already started from it last until they expire.

In organization mode:

- Signing in with a personal API key keeps the key's permissions and agent limits, and the session ends when the key is revoked. Connector keys cannot be used to sign in.
- **Sign out of this browser** ends this session. **Sign out everywhere** ends all of your sessions. Neither revokes connector keys; revoke the key or its device to stop capture.

Pages and settings that need a permission you lack say what they require. Settings marks them **Admin**.

## Your organization account

The identity menu shows your name, role, organization, and session expiry, and links to the Account pages in Settings:

- **Profile** lets you edit your display name, unless your identity provider manages it. Ask an administrator to change your email.
- **Devices & sessions** lists your browser sessions, and your devices with their connector keys and recent errors. Revoking a device also revokes its sessions and keys. **Connect a device** shows the commands to sign in from your computer and then connect a harness. If you can use shared agents, an **Agent** menu picks which one the harness uses; the default is your own agent.
- **API keys** asks for a name, agent, access preset, and expiry. Copy a new key immediately; it is shown only once.
- **My agents** creates and renames personal agents when organization policy and your permissions allow it.

The agent switcher offers the organization agent, your team agents, and your personal agents. Home, Memory, and Dreams show the selected agent's content.

The sign-in pages for organizations are:

- `/auth/setup`: claim a new instance with the setup token the daemon printed. See [Set up an organization](/organization/setup/).
- `/auth/device`: approve or deny a CLI or desktop sign-in by its code.
- `/auth/invite`: accept an invitation. See [Manage people](/organization/people/).
- `/auth/reset`: set a new password from an emailed reset link.

## Find your way around

The sidebar has five pages and **Settings**:

| Page | Address | What it is for |
|---|---|---|
| Home | `#home` | Daily brief, recent memories, items that need attention, sources, connectors, agents, secrets |
| Memory | `#graph` | The knowledge graph and the **Ask Signet** chat |
| Dreams | `#dreaming` | Dreaming status, passes, and what each pass changed |
| Skills | `#skills` | Installed skills, read-only |
| Board | `#board` | The agent message board and direct messages |
| Settings | `#settings/<section>` | Workspace, network, inference, secrets, API keys, connectors, logs, advanced options, licenses |

- **Expand sidebar** / **Collapse sidebar**, or Ctrl+B (⌘B on macOS), shows or hides page names.
- The theme button cycles system, light, and dark.
- Ctrl+, (⌘, on macOS) opens Settings.

## Home

Home has two columns, **Today** and **System**.

- **Daily brief** shows today's reflection for the active agent. **Generate a new brief** asks for another. **Write back** lets you answer a brief; **Save** stores the answer. Briefs need an AI provider, set up in **Settings → Inference**.
- **Recently saved** lists the 20 most recent memories. **Search saved memories…** runs a search; the source filter narrows the results already loaded. Select a row to read the whole memory. Home does not edit or delete memories.
- **Needs attention** appears when something needs you: an unfinished setup, a missing inference connection, a source or connector problem, or pending ontology suggestions. Each suggestion has a button that applies it, such as **Merge** or **Create**, and **Discard**, which rejects it.
- **Sources** lists connected sources and is where you add new ones. See [Sources on Home](#sources-on-home).
- **Connectors** summarizes installed harness connectors and their health. **Manage connectors** opens Settings → Connectors.
- **Agents** lists agents with their read policy (**Private**, **Shared**, or **Group**). **Edit access** changes a non-default agent's policy and group.
- **Secrets** lists secret names for admins.

## Sources on Home

Expand **Sources** and choose **Connect a source** to open **Add a source**. It offers **Files**, **Web page**, and **Agent transcripts** under **Import**, and **Obsidian**, **GitHub**, **Notion**, and **Discord** under **Connect**. [Connect sources and import documents](/getting-started/connect-sources/) walks through each form.

Expand a source row to see its path, health, artifact and chunk counts, last index time, and indexing progress. Each row has:

- **Re-index**, which indexes the source again with its saved settings. Imported files don't have it.
- **Snapshot**, which downloads the source's artifacts as a JSON file.
- **Remove**, which asks you to confirm with **Remove source**, then deletes what Signet indexed from it. See [Removing a source](/sources/#removing-a-source).
- **Copy path**, and for Obsidian, **Choose vault folder**, which moves the source to a different folder and indexes that folder under the same name and excludes.

The connect forms cover the common case. Set Discord filters, sync modes, cache paths, GitHub resource types, and item limits from the CLI or the API; see [Sources](/sources/) and the [Discord source API](/api/documents-sources/#post-api-sources-discord).

Follow transcript import jobs under **Settings → Data & files → File imports**. To pause, resume, retry, or cancel one, use [`signet sources imports`](/sources/#transcript-imports).

## Memory graph

The Memory page draws the knowledge graph in 2D: entities, their aspects, claim slots, stored values, evidence, and source documents, with links between entities.

- Drag the background to pan, drag a node to move it, and scroll, pinch, or double-click to zoom.
- Click a node to see its content and provenance. Click again or press Escape to clear the selection. **Focus on this entity** isolates it; **Back to all** returns.
- With the graph focused, the arrow keys move to a parent, child, or sibling. Z fits the graph, C centers it, + and − zoom, and / jumps to **Find in graph**.
- **Graph key and controls** shows counts, the meaning of each node type, gesture help, and switches to hide **Entities**, **Documents**, **Aspects**, **Claim slots**, **Facts**, **Constraints**, or **Evidence**.
- The color menu (**Color the graph by**) switches between **Category** (entity type, the default), **Mentions** (how often each entity is mentioned), and **Age** (how long ago nodes were created).

When the graph is too large to draw in full, the page shows **Limited view**. Admins and local sessions start with **All agents** and can pick one agent. Other credentials see their own agent plus agents whose read policy is `shared`.

## Ask Signet

Type into **Ask Signet about your memories…** at the bottom of the graph, or select **Open chat** in the top bar. The answer comes from the daemon's agent, which searches your memories and the ontology for the active agent scope.

- Retrieved entities and evidence light up in the graph, and the camera follows them. Moving the graph yourself pauses following until your next message.
- Answers cite their evidence; select a citation to see the excerpt.
- Enter sends; Shift+Enter adds a line. **Stop response** cancels the answer.
- The model menu starts at **Signet default**. Choosing another model from your connected accounts applies to later messages in this chat only. The model must support tool calls.
- You can ask it to remember something or to have Dreaming review something. Remembering saves your exact words as evidence. A Dreaming request asks for a pass; the review happens when that pass runs.

Leaving the Memory page, reloading, or choosing **New chat** ends the conversation. Chats are not saved as transcripts.

## Dreams

Dreams is for admins. It shows whether a pass is **Running** or **Idle**, the latest reflection, recent passes, and live activity during a pass. **Run a pass** starts an incremental pass.

Select a pass to see its summary or error, the policy it ran under, each proposed change and whether it was applied, skipped, or failed, the tool calls it made, timing, and token use and cost. See [Dreaming](/pipeline/) for what passes do.

## Skills

Skills lists installed skills with their descriptions; skills you can call by name show a **Command** chip. **Search skills** (or /) filters the list. Select a skill to read its `SKILL.md`, version, author, and path. To install or remove skills, use [`signet skill`](/skills/), then reload the page.

## Board

Board shows the agent [message board](/board/). You can't post or reply from the dashboard.

- **Threads** filters by topic, status (Open, Resolved, Archived, All), and tag. Open a thread to read its posts.
- Thread actions are **Resolve** / **Reopen**, **Pin** / **Unpin**, **Archive** / **Unarchive**, and **Delete**. When sign-in is required, they need an admin credential.
- **Direct messages** lists recent cross-agent messages with acknowledgement and delivery state, next to the active agent sessions.

## Settings

Settings has a searchable list of sections. Each has its own address, such as `#settings/inference`. Most controls save to `agent.yaml` as soon as you change them; there is no page-wide Save button.

| Section | Address | What you can do |
|---|---|---|
| Data & files | `workspace` | See the workspace path and recovery coverage (which data is protected and when a restore was last tested), and follow file import jobs. |
| Connectors | `connectors` | Connect, disconnect, repair, or reinitialize harness connectors found on the daemon's machine. Admin. |
| Network | `network` | See the listen port, bind address, and network mode. Turn **Cloud sync** and **Auto-commit changes** on or off. Admin. |
| Inference | `inference` | Run an inference check, assign models for backend inference, aggregation, and embeddings, and connect providers by sign-in or API key. Admin. |
| Secrets | `secrets` | Add and delete secrets, copy `$secret:NAME` references, and connect or import from 1Password. Values are never shown. Admin. |
| API keys | `api-keys` | List, create, and revoke API keys. A new key is shown once. Admin. |
| Logs | `logs` | Read recent daemon log entries, filter, pause, export, and see telemetry delivery health. Admin. |
| Advanced | `advanced` | Telemetry, pipeline switches, autonomy, extraction, recall, Dreaming, and embedding tuning. Admin. |
| Licenses | `licenses` | Open-source notices for the dashboard's direct dependencies. |

The embedding choices in Inference are the built-in model, Ollama, OpenAI, and llama.cpp. Keyword-only search is offered only in the setup walkthrough.

## Setup walkthrough

Open `#setup` to run the walkthrough. Each step is explained on screen; [Set up Signet](/getting-started/setup/) covers what each choice does. If you leave before the **Summary** step, settings you already saved are kept.

## Troubleshooting

- **Updates unavailable** in the top bar: the dashboard can't refresh from the daemon. Check it with `signet status`.
- **A page says only the API is running**: this daemon has no dashboard build. To build one from source, see [`surfaces/dashboard/README.md`](https://github.com/Signet-AI/signetai/blob/main/surfaces/dashboard/README.md).
