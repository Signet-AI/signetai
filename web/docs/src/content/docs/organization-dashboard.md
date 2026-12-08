---
title: Organization dashboard
description: Teams, administration, and classified material in a shared Signet instance.
---

In a claimed team instance, Settings has a **Personal** scope and an organization scope. Members see **My teams** there; administrators also see People, Teams, Agents, Security and the compliance pages. These sections do not appear in local mode. The daemon checks every operation; hiding a control does not grant or remove access.

## Teams

Open **My teams** to see your memberships, the team's agents, and its members. Everyone does not list its members there; only administrators see the full list of people, under People. Team owners can add or remove members. Memberships managed by an identity provider are read-only. Owners can issue expiring shared-agent keys for bots and CI. Copy a new key immediately; it is never displayed again.

## People and agents

Administrators can search **People**, filter by status, role, or team, invite people, change roles, and reactivate accounts. Open a person to see their role and what it allows in plain words, their teams, every agent they can use and why, the classified material they can read, and their devices and keys. Change their role, add them to a team, remove them from one, or offboard them from that page. **Offboard…** opens a three-step dialog: choose material handling, review readable impact and agent destinations, then type the person's displayed name exactly and confirm. Transferring ownership preserves authorship.

Offboarding and bulk key revocation return tracked jobs. Pending or running is not complete. If tracking becomes unavailable, retry to read the durable status; do not assume the operation failed or submit it again.

**Agents** lists every agent and who can use it; the organization agent comes first. **New agent** creates a team agent, with a new team if you need one, or a personal agent. Open an agent to see who can use it and through which team, to give or remove access, to check one person, and to rename, move or archive it. See [Who can use an agent](/organization/#who-can-use-an-agent). Archiving prevents anyone from acting as that agent.

People, Teams, Agents and Access are available even when you are the only person in the organization.

## Access and authentication

**Roles** on the People page describes each role and what it allows. Compliance adds classification and audit permissions, but does not bypass an audience. **Access** explains a person's role, teams, the agents they can use and why, and their readable classifications, and checks one agent at a time.

**All API keys** supports user, device, harness, and agent filters, bulk revocation, and scoped shared-agent issuing. **Authentication** configures OIDC, allowed email domains, group mappings, password policy, and session and connector-key lifetimes. Store an OIDC client secret in **Secrets**, then enter its secret name, never its value, in authentication settings. Copy the redirect URI into the identity provider.

**Audit log** filters events by actor, action, target, and UTC time range. Export downloads NDJSON for the selected filters. Administrators can set retention; saving retention does not mean cleanup has already finished. **Instance health** displays daemon-reported signals, including hybrid-proxy warnings when available, and transcript capture: how many sessions have 32 or more live turns that were not captured, and how many captures are quarantined. Unreported capacity is unavailable, not healthy. Stuck sessions also appear under **Needs attention** on Home for administrators; new turns in those sessions are still recorded.

## Reading shared memory

Home and Memory follow the agent switcher. Search, Author, Team, and Classification share a compact toolbar. On phones, open **Filters** to use the same controls in a side sheet. The Author combobox searches names and emails when your account has lookup access. Author, team, and classification filters run across the readable corpus, and the result count comes from the daemon. Text search narrows the current page. Refresh memory keeps your filters while loading the latest results. Rows display classification badges only when the daemon includes their labels. **Open knowledge graph** keeps the graph available from Memory. Classification item lists have Previous and Next controls and use the same material rows as Memory and Sessions.

Dreams shows passes and logs that the current credential may read, with per-pass author, team, and classification filters. Being an administrator does not bypass a classification audience. Logs for classified passes are visible only to their audience.

Home's System section reports readable sources, your own device connectors, and agents you may act as. Secrets are hidden from non-administrators; an instance-local secret store is labeled **Stored on this instance**, never on the browser's device.

## Importing files and transcripts

In Data & files, choose an **Import agent** and **Import classification** before uploading documents or transcript exports. Choose **No classification** explicitly when the material is not classified. Only agents you may use are offered. Ownership and labels are committed by the daemon at admission, before evidence is made readable; there is no follow-up classification window.

Changing either destination choice starts a new transcript import rather than resuming a job under different labels. If Signet reports a classification conflict for a duplicate, choose matching labels or use the source's normal management controls; it never silently drops a classification.

## Classifications

Compliance users can create classifications, edit names and descriptions, and archive definitions. Audience and applier editing requires the daemon to return the current principals; the dashboard never replaces unknown membership with an empty list. Audience members can inspect the items carrying a classification.

**Classify…** previews the readable evidence and derived rows affected before applying a classification. Follow the returned job to completion. Administrative privileges do not reveal material outside your audience. Signet does not offer break-glass access.
