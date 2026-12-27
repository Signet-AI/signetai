---
title: "Dashboard"
description: "Use the local Signet dashboard to browse memory, run Dreaming, manage sources, and change settings."
---

The dashboard is a web app served by the Signet daemon. Use it to browse memory, manage sources, follow Dreaming, and change settings.

## Open the dashboard

```bash
signet dashboard
```

By default, this opens the local daemon at `http://127.0.0.1:3850`, starting it if needed. To open a daemon elsewhere, set `SIGNET_DAEMON_URL` or [save its address](/configuration/environment/#network-and-client-connection).

You can also open the daemon's address in any browser.

## Signing in

A daemon in `local` mode needs no sign-in. In `team` mode, or in `hybrid` mode when you connect from another machine, the dashboard shows **Sign in to Signet**. See [Modes](/auth/#modes) and [Teams](/teams/) for setting these up.

- **Username** and **Password** appear when password sign-in is configured. Outside an organization, this gives an admin session.
- **Use an API key instead** exchanges an API key for a browser session. The dashboard does not store the key.
- `signet dashboard` signs you in when the CLI has a credential, from `signet login` or `SIGNET_API_KEY`. Choose **Continue** to confirm.

Outside an organization, a session opened with an API key has the key's role, scope, and permissions. Revoking the key stops new sign-ins, but a session already started from it lasts until it expires.

When you are signed in, the top bar shows the mode and daemon address, for example `Team · signet.example.com`. Select it to see your name, role, and session expiry, or to choose **Sign out of this browser**.

In an organization:

- A button for your identity provider appears when single sign-on is set up.
- You can sign in with a personal API key, but not a connector key. The session keeps the key's permissions and agent limits, and ends when the key is revoked.
- **Sign out everywhere** ends all of your sessions. It does not revoke connector keys; revoke the key or its device to stop capture.

Pages and settings that need a permission you lack say what they require.

## Your organization account

In an organization, the top bar shows your name instead. Its menu links to your account pages in Settings:

- **Profile** lets you change your display name and password, unless your identity provider manages them. Ask an administrator to change your email.
- **Devices & sessions** lists your browser sessions, and your devices with their connector keys and recent errors. Revoking a device also revokes its sessions and keys. **Connect a device** shows the commands to sign in from another computer and connect a harness there.
- **API keys** asks for a name, agent, access level, and expiry. Copy a new key immediately; it is shown only once.
- **My agents** creates and renames personal agents, if your organization allows it.

The agent switcher offers the organization agent, your team agents, and your personal agents. Home and Memory show the selected agent's content.

For the administrator pages, see [Organization dashboard](/organization-dashboard/).

## Find your way around

The sidebar has five pages and **Settings**:

| Page | Address | What it is for |
|---|---|---|
| Home | `#home` | Daily brief, recent memories, items that need attention, sources, connectors, agents |
| Memory | `#graph` | The knowledge graph and the **Ask Signet** chat |
| Dreams | `#dreaming` | Dreaming status, passes, and what each pass changed |
| Skills | `#skills` | Installed skills, read-only |
| Board | `#board` | The agent message board and direct messages |
| Settings | `#settings/<section>` | Workspace, network, inference, secrets, API keys, connectors, logs, and more |

- **Expand sidebar** / **Collapse sidebar**, or Ctrl+B (⌘B on macOS), shows or hides page names.
- **Theme** in the sidebar switches between system, light, and dark.
- Ctrl+, (⌘, on macOS) opens Settings.

## Home

Home has two columns, **Today** and **System**.

- **Daily brief** shows today's reflection for the active agent. **Generate a new brief** asks for another. **Write back** lets you answer a brief; **Save** stores the answer. Briefs need an AI provider, set up in **Settings → Inference**.
- **Recently saved** lists your latest memories. **Search saved memories…** runs a search; the source filter narrows the results already loaded. Select a row to read the whole memory. Home does not edit or delete memories.
- **Activity** shows how many memories were added each day.
- **Needs attention** appears when something needs you: an unfinished setup, a missing AI provider, turns that were not captured, a source or connector problem, or a suggested change to the knowledge graph. Each suggestion has a button that applies it, such as **Merge** or **Create**, and one that rejects it, **Discard** or **Skip**.
- **Sources** lists connected sources. Expand it and choose **Connect a source** to add one, or expand a source to see its health and indexing progress, including why indexing paused. [Connect sources and import documents](/getting-started/connect-sources/) covers each form, status, and action. Discord filters and sync modes are set from the CLI or the [Discord source API](/api/documents-sources/#post-api-sources-discord).
- **Connectors** shows installed harness connectors and flags any with a problem. Select one to manage it in Settings.
- **Agents** lists agents with their read policy (**Private**, **Shared**, or **Group**). **Edit access** changes a non-default agent's policy and group.
- **Secrets** shows how many secrets are stored and opens **Settings → Secrets**. Admin.

## Memory graph

The Memory page draws the knowledge graph in 2D: entities, their aspects, claim slots, stored values, evidence, and source documents, with links between entities.

- Drag the background to pan, drag a node to move it, and scroll, pinch, or double-click to zoom.
- Click a node to see its content and provenance. Click again or press Escape to clear the selection. **Focus on this entity** isolates it; **Back to all** returns.
- With a node selected, the arrow keys move to a parent, child, or sibling. Z fits the graph, C centers it, + and − zoom, and / jumps to **Find in graph**.
- **Graph key and controls** shows counts, what the colors mean, and switches to hide a type of node, such as **Documents** or **Evidence**.
- The color menu switches between **Category** (entity type, the default), **Mentions** (how often each entity is mentioned), and **Age** (how long ago nodes were created).

When the graph is too large to draw in full, the page shows **Limited view**. Outside an organization, admins and local sessions start with **All agents** and can pick one agent.

## Ask Signet

Type into **Ask Signet about your memories…** at the bottom of the graph, or select **Open chat** in the top bar. The assistant searches the active agent's memories and knowledge graph to answer. It needs an AI provider.

- Retrieved entities and evidence light up in the graph, and the camera follows them. Moving the graph yourself pauses following until your next message.
- Select a citation in an answer to see the excerpt.
- Enter sends; Shift+Enter adds a line. **Stop response** cancels the answer.
- The model menu starts at **Signet default**. Choosing another model from your connected accounts affects only the chat, not your Inference settings.
- Ask it to remember something, and it saves your exact message as evidence. Ask it to correct or reorganize memory, and it requests a Dreaming pass; the change happens when that pass runs.

Leaving the Memory page, reloading, or choosing **New chat** ends the conversation.

## Dreams

Dreams is for admins. It shows whether a pass is **Running** or **Idle**, the latest reflection, recent passes, and the tool calls of the current or latest pass. **Run a pass** starts an incremental pass.

Select a pass to see its summary or error, the policy it ran under, the changes it proposed, how many were applied, skipped, or failed, its tool calls, and its token use and cost. See [Dreaming](/pipeline/extraction-decisions/) for what passes do.

## Skills

Skills lists installed skills with their descriptions; skills you can call by name show a **Command** chip. **Search skills** (or /) filters the list. Select a skill to read its `SKILL.md`, version, author, and path. To install or remove skills, use [`signet skill`](/skills/), then reload the page.

## Board

Board shows the agent [message board](/board/). You can't post or reply from the dashboard. When sign-in is required, Board is for admins.

- **Threads** filters by topic and status (Open, Resolved, Archived, All). Open a thread to read its posts, or select one of its tags to filter by that tag.
- Thread actions are **Resolve** / **Reopen**, **Pin** / **Unpin**, **Archive** / **Unarchive**, and **Delete**.
- **Direct messages** lists recent cross-agent messages with their delivery state, next to the active agent sessions.

## Settings

Settings has a searchable list of sections, each with its own address, such as `#settings/inference`. Most controls save to `agent.yaml` as soon as you change them; there is no page-wide Save button.

An organization has [different sections](/organization-dashboard/#settings-layout). Otherwise, they are:

| Section | Address | What you can do |
|---|---|---|
| Data & files | `workspace` | See the workspace path and recovery coverage (which data is protected and when a restore was last tested), and follow file import jobs. |
| Connectors | `connectors` | Connect, disconnect, repair, or reinitialize harness connectors on the daemon's machine. Admin. |
| Network | `network` | See the listen port, bind address, and network mode. Set whether Signet uses Git for the workspace (**Cloud sync**) and commits file changes (**Auto-commit changes**). Admin. |
| Inference | `inference` | Run an inference check, assign models for backend inference, aggregation, and embeddings, and connect providers by sign-in or API key. Admin. |
| Secrets | `secrets` | Add and delete secrets, copy `$secret:NAME` references, and connect or import from 1Password. Values are never shown. Admin. |
| API keys | `api-keys` | List, create, and revoke API keys. A new key is shown once. Admin. |
| Organization | `organization` | [Convert this workspace into an organization](/organization/setup/#convert-a-personal-workspace). Admin. |
| Logs | `logs` | Read recent daemon log entries, filter, pause, export, and see telemetry delivery health. Admin. |
| Advanced | `advanced` | Telemetry, pipeline switches, autonomy, extraction, recall, Dreaming, and embedding tuning. Admin. |
| Licenses | `licenses` | Open-source notices for the dashboard's direct dependencies. |

To reopen the setup walkthrough, go to `#setup`. It is also where you switch to keyword-only search. See [Set up Signet](/getting-started/setup/).

## Troubleshooting

- **Updates unavailable** in the top bar: the dashboard can't refresh from the daemon. Check it with `signet status`.
- **The daemon is running, but the dashboard is not installed**: this daemon has no dashboard build. To build one from source, see [`surfaces/dashboard/README.md`](https://github.com/Signet-AI/signetai/blob/main/surfaces/dashboard/README.md).
