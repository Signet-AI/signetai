---
title: Classifications
description: Limit organization content to an explicit audience, apply labels, and import classified material.
---

In an [organization](/organization/), agents organize work and classifications control who can read it. Unclassified work is visible across the organization under normal agent access. A classification names an audience of people and teams, such as HR or Legal. Only that audience can read material that carries it.

## How access works

- A reader must be in the audience of **every** classification on a row. Material labeled both HR and Legal is visible only to people in both audiences.
- Administrators and compliance officers are not in an audience automatically. No role bypasses an audience, and there is no break-glass access.
- An empty audience means nobody can read the material in organization mode.
- Team membership and audience changes take effect on the next read.
- People outside an audience cannot see its definition in lists. Requesting it directly returns `404`.
- Compliance officers can see and manage every definition and its assigned targets.

## Create a classification

Compliance officers create and manage definitions.

From the CLI:

```bash
signet classification create HR --audience group:<team-id> user:<user-id>
signet classification audience <classification-id> --audience group:<team-id>
signet classification list
```

`audience` replaces the whole audience. Creating a classification does not add you to its audience.

From the dashboard, open **Settings → Classifications** and choose **Create classification**. Give it a name, an optional color and description, an **Audience**, and optional **Appliers**. Use **Edit…** to change it later, or archive it.

An archived classification cannot be applied to new material.

## Who can apply and remove

By default, these people can apply a classification to material:

- the material's author,
- the owner of the personal agent that holds it,
- an owner of the team that owns the team agent that holds it,
- any compliance officer.

An **Appliers** list narrows this: only listed people and teams, plus compliance officers, can apply it. Removing a classification requires a compliance officer.

## Apply a classification

You can classify a memory, a session, a managed source, or a whole agent. A session or source classification also covers its evidence and the claims derived directly from it.

From the CLI:

```bash
signet classify memory:<id> --agent <agent-id> --as HR --wait
signet classify session:<key> --agent <agent-id> --as HR
signet classify source:<id> --agent <agent-id> --as Legal
signet classify agent:<agent-id> --agent <agent-id> --as HR
```

`--as` takes a classification name or ID. The command prints the readable impact, then submits the job right away; it does not ask for confirmation. `--json` returns the preview, the job ID, and, with `--wait`, the finished job.

From the dashboard, choose **Classify…** on a memory, session, source, or agent. Pick a classification, choose **Preview impact**, then **Apply**. Preview counts include only rows you can read.

### What happens next

Applying or removing a classification starts a tracked job that continues after a daemon restart.

- Matching material hides as soon as the job is accepted, before it finishes.
- People who can read the material a job is relabeling get `classification_pending` (HTTP `503`, with `Retry-After`) from reads that could include it, until every label is written. This covers search, lists, records, agent messages, message board reads, writes and activity notices, and Dreaming reads. Promoting a message is refused while its job is running, and a reply or edit that was saved as a job started answers with IDs only. A message copied to the board before the classification starts stays readable to everyone who can read the board. A read of one memory outside the job's target still works.
- People outside the audience never get this answer. While a classification is removed or a cancellation undoes it, the affected material stays hidden from them until the job finishes.
- Automatic context injection skips memory during that time and says why in `warnings`. Prompts and transcripts are still recorded.
- If the job fails, the restriction stays in place. Retry the classification, or have a compliance officer remove it.
- If an apply, remove, or cancel request times out after the daemon saved the job, the job still runs: the daemon picks up unfinished jobs on its own, without a restart.
- A job that fails partway answers `classification_failed` instead. A compliance officer runs `signet classification cancel <job-id>`: a failed removal is retried, and a failed application is undone. If the item no longer exists, the job is closed at once. `signet classification jobs` lists unfinished and failed jobs. In the dashboard, **Settings → Classifications → Jobs** shows the same list with **Cancel job** and **Retry job** buttons, and so does the tracked job shown after you apply a classification. Administrators see everyone's jobs; other people see the jobs they started.

### Superseded memories

A memory can be superseded only by one that all of its readers can read. Superseding public material with HR material is refused with `supersede_narrows_audience`.

If you classify a memory that already supersedes another, and some readers of the older memory could no longer read its replacement, Signet detaches the link, and the older memory becomes current again for everyone.

## Import classified material

Choose the classification when you import, so the material is never readable outside its audience:

- **CLI:** `signet import <file> --agent <id> --classification <id-or-name>`. See [Import evidence](/organization/administration/#import-evidence).
- **Dashboard:** In **Settings → Data & files**, pick an **Import agent** and an **Import classification** before uploading. Choose **No classification** explicitly for unclassified material. See [Importing files and transcripts](/organization-dashboard/#importing-files-and-transcripts).
- **API:** Transcript imports (`POST /api/sources/imports`) and document uploads (`POST /api/sources/import`) accept an optional `classificationId`.

Rules for organization imports:

- To choose a classification, you must be in its audience and allowed to apply it.
- Imported material also inherits every classification already on the destination agent.
- Credentials limited to a project cannot start these imports.
- People outside the audience do not see the import job, file names, source listing, or exported records.

Retrying an import with the same labels is safe. Importing your own file again with different labels returns `409` with `reason: import_classification_conflict`. To remove an imported source and everything derived from it, delete the source.

## Find classified material

Audience members can list the items that carry a classification: **View items** in **Settings → Classifications**, or `GET /api/classifications/:id/items`. The list includes only items you can read.

## Purge a departed author's material

A compliance officer in a classification's audience can permanently remove material that a deactivated person wrote under that classification. In **Settings → Classifications**, open the classification and use **Purge a departed author's material**: enter the author's user ID, choose **Preview purge**, then **Permanently purge previewed material**. Only material you can read is included. Nothing is removed before you confirm.

## Reference

- [Organization API](/api/organization/#classifications) for classification routes, request bodies, and errors.
- [Organization CLI](/cli/organization/) for `signet classification` and `signet classify` options.
