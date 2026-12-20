---
title: "Organizations"
description: "What organization mode is, who it is for, and how people, agents, teams, and classifications fit together."
---

Organization mode gives one Signet instance individual accounts. Each person signs in as themselves, connects their own devices and harnesses, and reads and writes through the agents they are allowed to use.

Use it when several people share one Signet, or when you want to reach your own Signet from your other devices with a real sign-in.

## Organization or Teams

| | Organization | [Teams](/teams/) |
|---|---|---|
| Sign-in | One account per person: password, SSO, or device approval | One shared admin password |
| Credentials | Per person and per device; revocable connector keys | API keys you hand out by name |
| Agents | Personal, team, organization, and everyone agents | Keys scoped to one agent |
| Sensitive material | [Classifications](/classifications/) hide it from people outside an audience | No equivalent |
| Status | Current | Legacy: a `team` daemon that nobody has claimed |

Start with organization mode for anything new. A `team` daemon behaves as described in [Teams](/teams/) only until an administrator claims it.

## People, devices, and credentials

- A **person** has an account with a username, a display name, a role, and optional teams.
- A **device** is a computer where that person signed in with `signet login`. Each device gets its own session.
- A **connector key** lets one harness on one device capture and recall as that person. It belongs to the person and the device. A harness name is not an identity.
- An **API key** is a credential for scripts. It carries a subset of its owner's permissions and an expiry.

Revoking a device, session, or key stops it on the next request. Deactivating a person revokes all of their credentials.

## Roles

| Role | What it allows |
|---|---|
| Admin | Manage people, policy, agents, credentials, and the audit log. |
| Operator | Operational permissions, without organization administration. |
| Member | Remember, recall, modify, forget, recover, and work with documents. |
| Readonly | Recall only. |

**Compliance** is a flag you add to a person, not a role. It adds the `classify` and `audit` permissions. Admin does not include `classify`. Neither one lets someone read classified material outside its audience. The permission table is in [Roles and scopes](/auth/#roles-and-scopes).

## Teams

A team is a group of people that shares team agents. An administrator creates a team. Its owners manage its members and its agents. Administrators assign team owners. Once a team has an owner, its last owner cannot be removed or demoted until another owner is assigned. An identity provider can manage team membership through [SSO](/organization/people/#single-sign-on).

**Everyone** is a built-in team that always contains every active person. Nobody can rename it, delete it, or change its members by hand.

## Agents

Agents organize memory. A role says what someone can do; teams decide which shared agents they can do it in.

| Agent | Purpose |
|---|---|
| Personal agent | One person's own memory. |
| Team agent | Memory shared by one team. |
| Agent for everyone | A team agent owned by Everyone, such as a support bot. Every active person can use it, including people who join later. |
| Organization agent | Reads across every agent your classifications allow. There is exactly one. |

### Who can use an agent

| Agent | Who can use it |
|---|---|
| The organization agent | Every active person. It needs no team. |
| An agent for everyone | Every active person, through the built-in **Everyone** team. |
| A team agent | Everyone in its team. |
| A personal agent | Only its owner. |
| An imported organization agent or a legacy agent | Administrators, and only when they name it. |

An agent classification narrows this further: people outside the classification's audience cannot see the agent at all.

Your personal agent is yours to organize. The organization can read it unless it is classified.

### Where reads and writes go

The default agent model is `personal`:

- Reads default to the organization agent.
- Writes default to your personal agent.
- A write addressed to the organization agent is filed in your personal agent.
- Archived agents cannot receive writes.

With the `single` model, default writes go to the organization agent. Administrators choose the model under **Settings → General → Agent model**.

A connector key is bound to one agent. A request that names a different agent is refused, not redirected. The daemon records the person from the credential, not from anything the request claims about its author. A connector key acts as a member, even for an administrator: it holds at most a member's permissions and the permissions it was issued with.

## Classifications

A classification is a label with an audience, such as `HR` readable only by one team. Material that carries it is hidden from everyone outside the audience, including administrators. Compliance users create classifications and apply them. See [Classifications](/classifications/).

## Authentication freshness

Role and team changes, deactivation, and credential revocation take effect on the next request. A revoked credential has no grace period. Credential expiry is checked on every request.

## Next steps

- [Set up an organization](/organization/setup/): host a new instance, convert a personal workspace, or join one.
- [Manage people](/organization/people/): invitations, email, roles, teams, agent access, keys, connectors, SSO, and offboarding.
- [Administer an instance](/organization/administration/): server tasks, jobs, logs, doctor, export, and purge.
- [Organization dashboard](/organization-dashboard/): what each screen shows.
- [Organization commands](/cli/organization/): every `signet org` command and flag.
- [Authentication](/auth/): modes, roles, scopes, and rate limits.
