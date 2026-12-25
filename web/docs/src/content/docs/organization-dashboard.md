---
title: Organization dashboard
description: Where to find teams, people, agents, access, health, and classified material in an organization's dashboard.
---

This page maps the dashboard of a claimed [organization](/organization/) instance. For tasks you can also do from the CLI, see [Administer an organization](/organization/administration/).

The dashboard hides controls you cannot use. None of these sections appear in local mode.

## Settings layout

**Settings** has two scopes, **Personal** and **Organization**. Search in Settings looks across both.

| Group | Section | Who sees it |
| --- | --- | --- |
| Account | Profile, Devices & sessions, API keys, My agents | Everyone |
| Workspace | Data & files | Everyone |
| Organization | General, People, Agents, Security, Email | Administrators |
| Organization | Teams (**My teams** for members) | Everyone |
| Compliance | Classifications | Compliance officers |
| Compliance | Access, Audit log | Administrators and compliance officers |
| Server | Inference, Secrets, Network, Instance health, Logs, Advanced | Administrators |

Secrets, Network, and Advanced include server settings. Unless the server operator has [allowed the matching feature](/organization/administration/#allow-a-feature-remotely), those settings are marked as managed on the server instead of being editable.

## Teams

Members open **My teams** to see their teams, each team's agents, and its members. Administrators see every team under **Teams**.

- **Everyone** contains every active person. People join it when they accept an invitation and leave when they are offboarded.
- Team owners and administrators can add and remove members, choose **Create team agent**, and choose **Issue shared-agent key** for bots and CI. Copy a new key right away; it is shown once.
- Teams managed by your identity provider are read-only.

## People and agents

**People** (administrators) lists everyone who can sign in. Search, or filter by role, status, or team. From here you can invite people, change a role, and reactivate an account. **Roles** explains what each role allows.

Open a person to see their role and what it allows, their teams, every agent they can use and why, the classified material they can read, and their devices and keys. You can change their role, add them to or remove them from a team, or offboard them.

**Offboard…** opens a three-step dialog:

1. **Material handling:** keep evidence and ownership, transfer agent ownership to someone else, or purge what they wrote.
2. **Impact preview:** review what changes.
3. **Confirm:** type the person's display name exactly.

Offboarding stops the person from signing in. Revoked keys and sessions cannot be restored. Transferring ownership keeps the original authorship.

Offboarding and bulk key revocation run as tracked jobs. If tracking stops responding, check the job again instead of resubmitting.

**Agents** (administrators) lists every agent and who can use it, with the organization agent first. **New agent** creates a team agent (with a new team if needed) or a personal agent. Open an agent to see who can use it and through which team, give or remove access, check one person, rename it, move it to another owner, or archive it. Nobody can act as an archived agent. See [Who can use an agent](/organization/#who-can-use-an-agent).

## Access and authentication

- **Access** (administrators and compliance officers) explains what one person can reach: their role, teams, the agents they can use and why, and their readable classifications. **Check one agent** tests a single agent. Results only cover what you can read yourself.
- **API keys** lists your own keys. Administrators also see **All keys**, filtered by person, agent, or harness, with **Revoke all … shown** for bulk revocation.
- **Security** (administrators) sets sign-in methods: single sign-on (OIDC issuer, client ID, client secret, group claim, allowed email domains), password sign-in, and **Require single sign-on**. It also sets browser session length and connector key lifetime, and maps identity-provider groups to Signet teams. Store the OIDC client secret in **Secrets** first, then choose its name; the value is never entered here. Copy the **Redirect URI** into your identity provider.
- **Audit log** (administrators and compliance officers) filters events by person, action, target, and time range, and exports the filtered events as NDJSON. Administrators can set retention.

## Instance health

**Instance health** (administrators) shows:

- **Instance:** connection, version, and capacity. A warning appears when hybrid mode is detected behind a proxy.
- **Transcript capture:** **Stuck sessions** (sessions with many live turns that were not captured) and **Quarantined captures**. Stuck sessions also appear under **Needs attention** on Home.
- **Server tasks:** which host features are allowed remotely, and the command to change that on the server.
- **Diagnostics:** **Run check** (database and server status), **Maintenance job** (preview by default), and **Restart** when a supported service manager runs the daemon.
- **Export:** **Download** the organization evidence you can read as NDJSON. Material outside your classification audiences is left out. For a large organization, [export by author from the CLI](/organization/administration/#export-organization-evidence).

See [Administer an organization](/organization/administration/) for what each of these does.

## Reading shared memory

Home follows the agent switcher. **Recently saved** has a search box and a source filter. In an organization it also has **Author**, **Team**, and **Classification** filters. On narrow screens, open **Filters** to use them in a side sheet.

- The **Author** filter searches names and emails when your account has [lookup access](/organization/administration/#look-up-people-for-compliance).
- Author, team, and classification filters cover everything you can read. With these filters on, the search box narrows only the loaded page.

**Dreams** shows the passes you can read. **Recent passes** can be filtered by classification.

Home's **System** section shows sources you can read, your own device connectors, and agents you can act as. Only administrators see secrets.

## Importing files and transcripts

In **Settings → Data & files**, choose an **Import agent** and an **Import classification** before uploading documents or transcript exports. Choose **No classification** when the material is not classified. Only agents you can use are offered. Signet applies ownership and the classification before anyone can read the material.

If Signet reports a classification conflict for a duplicate, pick matching labels or manage the existing source. See [Import classified material](/classifications/#import-classified-material).

## Classifications

Compliance officers manage classifications in **Settings → Classifications**: create, edit, archive, set the audience and appliers, view items (with **Previous page** and **Next page**), and purge a departed author's material.

**Classify…** appears on memories, sessions, sources, and agents. It previews the readable impact, then applies the classification as a tracked job. The daemon decides whether you may apply it. See [Classifications](/classifications/).
