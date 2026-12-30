---
title: Classifications
description: Limit organization content to an explicit audience, apply labels, and import classified material.
---

In an [organization](/organization/), agents organize work and classifications control who can read it. Unclassified work is visible across the organization under normal agent access. A classification names an audience of people and teams, such as HR or Legal. Only that audience can read material that carries it.

## How access works

- A reader must be in the audience of **every** classification on a row. Material labeled both HR and Legal is visible only to people in both audiences.
- Administrators and compliance officers are not in an audience automatically.
- An empty audience means nobody can read the material.
- Team membership and audience changes take effect on the next read.
- Compliance officers can see and manage every definition.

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

An **Appliers** list narrows this: only listed people and teams, plus compliance officers, can apply it. Ask a compliance officer to remove a classification.

## Apply a classification

You can classify a memory, a session, a managed source, or a whole agent. A session or source classification also covers its evidence and the claims derived directly from it.

From the CLI:

```bash
signet classify memory:<id> --agent <agent-id> --as HR --wait
signet classify session:<key> --agent <agent-id> --as HR
signet classify source:<id> --agent <agent-id> --as Legal
signet classify agent:<agent-id> --agent <agent-id> --as HR
```

`--as` takes a classification name or ID. The command prints the readable impact, then submits the job right away; it does not ask for confirmation.

From the dashboard, choose **Classify…** on a memory, session, source, or agent. Pick a classification, choose **Preview impact**, then **Apply**. Preview counts include only rows you can read.

### What happens next

Applying or removing a classification starts a tracked job.

- Applying hides matching material from people outside the audience as soon as the job is accepted. Removing keeps it hidden until the job finishes.
- Until then, searches and lists can answer `classification_pending`. Try again shortly.
- Do not copy material you need to keep private to the message board.
- If a job fails, the restriction stays in place. A compliance officer runs `signet classification cancel <job-id>`, which retries a failed removal or undoes a failed application.

To see unfinished and failed jobs, run `signet classification jobs`. Compliance officers can also use **Settings → Classifications → Jobs**.

### Superseded memories

A memory can be superseded only by one that all of its readers can read. If you classify a memory that already supersedes another, and some readers of the older memory could no longer read its replacement, the older memory becomes current again for everyone.

## Import classified material

Choose the classification when you import, so the material is never readable outside its audience:

- **CLI:** `signet import <file> --agent <id> --classification <id-or-name>`. See [Import evidence](/organization/administration/#import-evidence).
- **Dashboard:** In **Settings → Data & files**, pick an **Import agent** and an **Import classification** before uploading. Choose **No classification** explicitly for unclassified material. See [Importing files and transcripts](/organization-dashboard/#importing-files-and-transcripts).
- **API:** Transcript imports (`POST /api/sources/imports`) and document uploads (`POST /api/sources/import`) accept an optional `classificationId`.

Rules for organization imports:

- To choose a classification, you must be in its audience and allowed to apply it.
- Imported material also inherits every classification already on the destination agent.

Importing the same file again with different labels is refused. To remove an imported source and everything derived from it, delete the source.

## Find classified material

Audience members can list the items that carry a classification: **View items** in **Settings → Classifications**, or `GET /api/classifications/:id/items`. The list includes only items you can read.

## Purge a departed author's material

A compliance officer in a classification's audience can permanently remove material that a deactivated person wrote under that classification. This can also delete what other people wrote in the same sessions ([#2701](https://github.com/Signet-AI/signetai/issues/2701)). If you need their work, do not purge.

In **Settings → Classifications**, open the classification and use **Purge a departed author's material**: enter the author's user ID, choose **Preview purge**, then **Permanently purge previewed material**. Only material you can read is included. Nothing is removed before you confirm.

## Reference

- [Organization API](/api/organization/#classifications) for classification routes, request bodies, and errors.
- [Organization CLI](/cli/organization/) for `signet classification` and `signet classify` options.
