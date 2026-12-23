---
title: "Connect sources and import documents"
description: "Use the Signet Dashboard to connect read-only sources, import files and transcripts, and manage them afterward."
---

Connect a source when the content should stay in its original system. Import a
file when you want Signet to keep a copy of the original and index it.

This page covers the dashboard. For what each source kind indexes and the CLI
commands, see [Sources](/sources/).

## Open the source controls

```bash
signet dashboard
```

On **Home**, expand **Sources**, then choose **Connect a source**. The
**Add a source** dialog lists **Files**, **Web page**, and **Agent transcripts**
under **Import**, and **Obsidian**, **GitHub**, **Notion**, and **Discord** under
**Connect**.

<img class="theme-light" src="/screenshots/add-source-light.webp" alt="The Add a source dialog with Files selected, showing the file chooser and duplicate policy" width="720" height="674" />
<img class="theme-dark" src="/screenshots/add-source-dark.webp" alt="The Add a source dialog with Files selected, showing the file chooser and duplicate policy" width="720" height="674" />

## Connect an external source

The GitHub, Notion, and Discord forms take the name of a stored secret, not the
token itself. Store the token first, for example:

```bash
signet secret put GITHUB_TOKEN
```

1. Select a connector in **Add a source**.
2. Fill in its fields. **Name** is optional.
   - **Obsidian**: the absolute **Vault path** on the daemon's machine. Type it
     or use **Browse folders**.
   - **GitHub**: a **Repository** as `owner/repo` or `owner/*`, and an optional
     **Token secret**.
   - **Notion**: the **Token secret** for an internal integration. Share the
     pages you want indexed with that integration.
   - **Discord**: a 17–20 digit **Guild ID** and the **Token secret** for a bot.
3. Choose **Connect & index**. The dialog closes and Signet queues an index job.
4. Expand the source's row on Home to [follow the job](#check-a-source).

The forms have no filters, sync modes, or item limits. Set those with
[`signet sources add`](/sources/) or the
[sources API](/api/documents-sources/#sources).

## Add a web page

Select **Web page**, enter a public HTTP or HTTPS address under **Public URL**, and
choose **Add & index**. Signet queues an index job for that page.

## Import local documents

1. Select **Files** in **Add a source**.
2. Choose **Choose one or more files** to upload from your browser, or
   **Choose from desktop** to pick files on the daemon's machine. With a remote
   daemon, upload from your browser.
3. Pick an option under **If a content hash already exists**.
4. Choose **Import & index**. The dialog stays open and shows a result for each
   file, or one error if Signet rejects the whole import.
5. If some files failed, fix the cause and choose **Retry failed imports**. If the
   whole import was rejected, change the selection and choose **Import & index**
   again.

The browser chooser accepts `.txt`, `.md`, `.markdown`, `.json`, `.html`, `.htm`,
`.csv`, `.doc`, `.docx`, `.docm`, `.odt`, `.rtf`, `.pdf`, `.ppt`, `.pptx`, `.ppsx`,
`.odp`, `.epub`, `.xls`, `.xlsx`, `.xlsm`, and `.ods`.

Signet keeps the original file in the workspace, normally under `data/imports/`,
and indexes a text version of it.

### Limits and failures

- 25 files per import.
- 25 MiB per file, before and after conversion to text.
- 100 MiB per import.

Too many files or any `.jsonl` file rejects the whole import. Import `.jsonl`
exports through [**Agent transcripts**](#import-agent-transcripts) instead. Going
over 100 MiB can reject the whole import or fail only some files. Any other empty,
unsupported, oversized, or unreadable file fails on its own and the others
continue. Status codes and response fields are in the
[file import API](/api/documents-sources/#file-imports).

### Duplicate handling

Signet compares the converted text, not the file name, with the target agent's
earlier imports:

- **Skip duplicate** (the default) keeps the existing source and reports the file
  as a duplicate. If the earlier import never finished, Signet indexes it again.
- **Replace and re-index** indexes the file as a new source, then removes the old
  one from your sources.
- **Import as a new source** keeps both.

In an organization, the same file imported under a different classification is not
a duplicate.

## Import agent transcripts

Use this for Signet transcript exports in JSONL format. To create one, see
[Export transcripts](/cli/data-portability/#export-transcripts).

1. Select **Agent transcripts** in **Add a source**.
2. Choose **Choose JSONL transcript files** and pick up to 25 files.
3. Select the **Target agent** that will own the conversations. When the daemon
   runs in `local` auth mode, only its own agent works; any other agent in the list
   fails with `agent scope denied` ([#2580](https://github.com/Signet-AI/signetai/issues/2580)).
4. Choose **Import & index**. The dialog creates a job and shows its ID, then
   uploads the files and starts the job. Keep the dialog open until the
   "Importing" message is gone, and check that no error replaced it.

Follow the job under **Settings → Data & files → File imports**. To pause, resume,
retry, or cancel it, use [`signet sources imports`](/sources/#transcript-imports).

`signet import` is a different command. It restores a
[portable bundle](/cli/data-portability/#export-and-import-a-portable-bundle).

## Import into an organization

When you are signed in to an organization, **Files** and **Agent transcripts**
also ask for an **Import agent** and an **Import classification**. Choose both
before importing; **No classification** is a valid choice. **Choose from desktop**
is not available.

You can open the same dialog from **Settings → Data & files** with
**Import files or transcripts**.

## Check a source

Expand a source row on Home to see its path, its artifact, chunk, and indexed
counts, its last index time, and its index job. Home refreshes every 30 seconds
while it is visible.

The job line shows one of:

| Text | Meaning |
|---|---|
| `queued…` | The job is waiting to start. |
| A percentage, then a path or `scanning` | The job is running. |
| `indexed N` | The last job finished. |
| `error` | The last job failed, or finished with items it could not fetch. |
| `no job` | The dashboard has no job status to show. This is normal after a restart, for imported files, and in an organization. |

`no job` also appears when an Obsidian job paused because the embedding provider is
unavailable ([#2579](https://github.com/Signet-AI/signetai/issues/2579)).

A row with a problem is labeled **Degraded**, **Unhealthy**, **Empty**, or
**Couldn't check**, with the number of failures if there are any. A healthy row has
no label. Problems you can act on also appear under **Needs attention** on Home,
with **Re-index** or **Details**. [Health](/sources/#health) explains each status.

## Re-index, move, or remove a source

Signet picks up changes in a connected Obsidian vault on its own. Use **Re-index**
to refresh a GitHub, Notion, Discord, or web source added from the dashboard.

- **Re-index** queues a new index job with the source's saved settings. Imported
  files and transcripts don't have this button.
- **Choose vault folder** moves an Obsidian source to another folder. Signet
  removes the old folder's index and indexes the new one, keeping the name and
  excluded paths. It refuses a folder that another source already indexes.
- **Snapshot** downloads the source's indexed artifacts as JSON. It is not a
  workspace backup.
- **Remove** asks you to confirm with **Remove source**, then deletes what Signet
  indexed from the source. Your original vault, repository, or pages are not
  changed. Removing an imported file also deletes the copy Signet kept.

If the row says "Removal is still in progress", the daemon still has cleanup to
finish. If an action reports that another operation is in progress or that the
source changed, wait for the row to refresh and try again. See
[Removing a source](/sources/#removing-a-source).

## If something fails

- **The folder or file picker doesn't open**: type the vault path, or upload files
  from the browser.
- **You don't have permission**: see what each action needs in
  [Permissions](/sources/#permissions).
- **The daemon is unreachable**: follow
  [Operate your installation](/getting-started/operate/).

Previous: [Set up Signet](/getting-started/setup/). Next: [Connect a harness](/harnesses/).
