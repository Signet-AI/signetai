---
title: "Manage people"
description: "Invite people, set up email, manage roles, teams, and agent access, issue keys, connect harnesses, configure SSO, and offboard people."
---

These tasks run on a claimed [organization](/organization/). Most need an administrator. Each task shows the dashboard path and the CLI command; every flag is in [Organization commands](/cli/organization/). In the CLI, use server IDs for people and teams (`usr_...`, `grp_...`); `signet org users list` and `signet org teams list` show them.

Some CLI commands on this page currently work only on the instance host: `signet org invites`, `org email`, `org settings`, `org keys`, `org agents show|create`, `org access explain|grant|revoke`, `auth password`, and `auth profile`. From another device they stop with "This manages a local daemon" ([#2405](https://github.com/Signet-AI/signetai/issues/2405)). Use the dashboard for those tasks from other devices.

## Invite people

In **Settings → People**, choose **Invite people**. Pick a role and, optionally, teams and an email address.

```bash
signet org users invite --email bob@example.com --role member --team grp_engineering
```

You always get a one-use link to copy. If [email is set up](#set-up-email), a public URL is set, and the invitation has an address, Signet also emails a separate one-use link. Whichever link is used first accepts the invitation; both then stop working.

- Invitations expire after seven days.
- Without a public URL, the copied link points at this machine's loopback address and only works on this machine. Set a [public URL](/organization/setup/#run-behind-a-reverse-proxy) first.
- You cannot invite an address that already belongs to an account. To bring back a deactivated person, reactivate them instead.

Manage pending invitations under **Settings → People → Pending invitations**, or:

```bash
signet org invites list
signet org invites link <id>     # a new link to copy; the previous copied link stops working
signet org invites resend <id>   # email a new link; every earlier link stops working
signet org invites revoke <id>
```

When the person accepts, a username someone already has is refused with `409 username_taken`. The invitation stays usable and the form asks for another username. In an organization that requires SSO, the invitation sends the person to SSO, and the invitation's email must match their SSO identity.

## Set up email

Signet can email invitation links and password reset links through one SMTP server you choose. Email needs a public URL, because emailed links must open on the recipient's machine. Until one is set, invitations are not emailed, **Resend** fails with `409 public_url_required`, and **Forgot password?** stays hidden.

Open **Settings → Email**. Presets fill in the server:

| Preset | Host | Port and security | Username | Password |
|---|---|---|---|---|
| Resend | `smtp.resend.com` | 465, TLS | `resend` | An API key with sending access |
| Postmark | `smtp.postmarkapp.com` | 587, STARTTLS | Server API token | Server API token |
| Amazon SES | `email-smtp.<region>.amazonaws.com` | 587, STARTTLS | SES SMTP username | SES SMTP password (not your AWS access key) |
| Mailgun | `smtp.mailgun.org` (EU: `smtp.eu.mailgun.org`) | 587, STARTTLS | Domain SMTP login | Domain SMTP password |
| Gmail / Google Workspace | `smtp.gmail.com` | 465, TLS | Your full address | An app password |
| Fastmail | `smtp.fastmail.com` | 465, TLS | Your full address | An app password |
| Other SMTP | Any | TLS or STARTTLS | Optional | Optional |

1. Verify your sending domain with your provider (SPF and DKIM), so mail is not marked as spam: [Resend](https://resend.com/docs/dashboard/domains/introduction), [Postmark](https://postmarkapp.com/support/article/1046-how-do-i-verify-a-domain), [Amazon SES](https://docs.aws.amazon.com/ses/latest/dg/creating-identities.html), [Mailgun](https://documentation.mailgun.com/docs/mailgun/user-manual/get-started/verify-domain), [Google Workspace](https://support.google.com/a/answer/174124), [Fastmail](https://www.fastmail.help/hc/en-us/articles/360060591153).
2. Fill in a sender name and a from address on that domain.
3. Choose **Turn on email**, then **Send test email**. The test goes to the address on your profile and shows what the server answered.

From the CLI:

```bash
signet org email set --preset resend --from signet@example.com --from-name "Acme Signet"   # prompts for the API key
printf '%s' "$RESEND_API_KEY" | signet org email set --preset resend --from signet@example.com --password-stdin
signet org email show
signet org email test
signet org email disable
```

- The password or API key is stored in Signet Secrets. Settings and logs keep only a reference.
- Changing the host, port, security, or username needs the password again. The API refuses without it (`400 smtp_password_required`).
- Security **None** works only for an SMTP server on the same machine.
- **Turn off email** (or `signet org email disable`) removes the stored password and marks waiting messages as not sent. The invitations stay pending; copy their links instead.

### Delivery and status

Signet queues each message and sends it in the background. A temporary failure (a `4xx` answer, a timeout, a dropped connection) is retried with backoff, up to five attempts. A rejection fails at once. Signet keeps each message's status for 30 days.

**Settings → People → Pending invitations** shows each email as queued, retrying, sent, failed with the server's reason, or not sent with the reason. `signet org invites list` shows the same as `email_status` and `email_error`.

A retry sends a new link, and the link from the failed attempt stops working. If a daemon stops mid-send, the person may get two emails. Tell people to use the newest one.

### Password reset by email

With email and a public URL set, the sign-in page offers **Forgot password?**. Signet emails a link to the account's address.

- A link works once and expires after 30 minutes. An account has at most three working links.
- Requests are limited to ten per client every 15 minutes, and three emails per address an hour.
- The answer is the same whether or not an account uses that address.
- Choosing a new password signs the person out of every browser, CLI, and desktop session. API and connector keys keep working.

Links stop working when the password changes, the email address changes, the account is deactivated, password sign-in or reset is turned off, or the public URL changes. Turning reset off: **Settings → Email**, or `signet org email set --password-reset off`.

Signet does not email people when their role changes or when they are offboarded.

## Passwords

Change your own password under **Settings → Profile → Password**, or:

```bash
signet auth password
```

Both ask for your current password and sign out every other session you have, including the CLI and desktop app on your devices. API keys keep working; review them under **Settings → API keys**.

If you forget your password:

- Use **Forgot password?** if [email reset](#password-reset-by-email) is on.
- While you are the only person in the organization, run `signet org password reset` on the instance host. It works only through the host's private socket, not from a browser.
- Otherwise, ask another administrator.

## Roles

Change a person's role on their page under **Settings → People**, or:

```bash
signet org users role usr_bob readonly
```

Roles are `admin`, `operator`, `member`, and `readonly`. See [Roles](/organization/#roles) for what each allows.

## Teams

Administrators create teams in **Settings → Teams** or with `signet org teams create`. The Teams page walks new owners through adding members and creating a team agent.

```bash
signet org teams create payments --description "Billing and payouts"
signet org teams add grp_payments usr_bob --role owner
signet org teams remove grp_payments usr_bob
signet org teams show grp_payments
signet org teams rename grp_payments billing
signet org teams delete grp_payments
```

- Team owners add members and use **Create team agent** on their team's page.
- A new team has no owner until an administrator assigns one. Once a team has an owner, removing or demoting its last owner is refused until someone else is an owner.
- Teams managed by an identity provider refuse manual changes with `409 managed_by_idp`.
- The built-in **Everyone** team refuses changes with `409 everyone_team`.

## Agent access

### Create an agent

In **Settings → Agents**, choose **New agent** and pick who will use it: everyone in the organization (administrators only), a team, or only you. Choose **New team…** to create the team and the agent together.

```bash
signet org agents create "Support bot" --everyone
signet org agents create "Payments bot" --team grp_payments
signet org agents create "Research assistant" --new-team Research
signet org agents create notes --personal
```

`signet agent set <agent> --name <new-name>` renames an agent. `signet agent remove <agent>` archives it. `signet agent transfer <agent> --user <user-id>` or `--team <group-id>` changes its owner without changing who wrote its memories.

### Give or remove access

Each agent's page lists everyone who can use it, what their role allows there, and why. **Give access** adds a person to the agent's team. **Remove** takes them out of it. Both say which other team agents the change affects. **Check someone** explains in one sentence why a person can or cannot use the agent.

```bash
signet org agents show agent-123
signet org access usr_bob                    # everything Bob can reach, and why
signet org access explain usr_bob agent-123
signet org access grant usr_bob agent-123
signet org access revoke usr_bob agent-123
```

Administrators and owners of the agent's team can change access. Grant and revoke work only for team agents. They return `409` with:

- `everyone_has_access`: the organization agent or an agent for everyone. To take one away from a person, offboard them or move the agent to another team.
- `personal_agent`: a personal agent.
- `administrators_only`: an imported or legacy agent.
- `not_through_team`: the person does not have access through the agent's team, so there is nothing to remove.

**Remove** never removes a team owner. Change their team role first.

Access views show only what you can read yourself. An agent or classification whose audience you are not in does not appear, not even as a count.

## API keys

Anyone can create keys for scripts under **Settings → API keys**, or:

```bash
signet api-key create --name CI
signet api-key create --name CI --permission recall remember --expires-at 2027-06-01T00:00:00Z
signet api-key list
signet api-key revoke <id>
```

- A personal key uses a subset of your permissions. The CLI defaults to your permissions and a 30-day expiry. The longest allowed expiry is 365 days.
- `--agent <id>` asks for a shared-agent key. Only administrators and owners of the agent's team can create one.
- The secret is printed once. Lists never include it.
- `signet api-key list --all` lists everyone's keys and needs an administrator. `signet org keys list` shows every API and connector key in the organization.

The desktop app cannot create keys or invitations from its window; use the browser dashboard or the CLI. It can list and revoke keys.

## Connect a harness

Each person connects their own harnesses on their own computer:

```bash
signet login --url https://memory.example.com
signet connect codex
```

`signet connect` asks the daemon for a connector key for that harness and device and stores it in a private key file, never in the harness configuration. Full steps, rotation, and troubleshooting are in [Remote connectors](/remote-connectors/).

A connector key uses one agent. Without `--agent`, it uses your default write agent, normally your personal agent. To have a harness use a team agent or an agent for everyone:

```bash
signet agent list                         # agents you can use; usedBy "everyone" marks agents for everyone
signet connect codex --agent "Support bot"
```

Run the command again to change the agent. **Settings → Devices & sessions → Connect a device** shows the same command.

Connector keys:

- Grant `recall`, `remember`, `documents`, and `modify`, limited by their owner's permissions.
- Expire after 30 days by default, and renew while the device's sign-in is still valid. Administrators set the lifetime with `signet org settings set --connector-key-ttl`.
- Keep working after `signet logout`. Revoke the key or the device to stop capture.

## Single sign-on

Signet supports OIDC. Set the [public URL](/organization/setup/#run-behind-a-reverse-proxy) first, and keep password sign-in on until SSO works.

1. Register `<public URL>/api/auth/sso/callback` as a redirect URI with your identity provider.
2. Store the client secret in Signet Secrets on the instance.
3. In **Settings → Security**, fill in **Single sign-on (OIDC)**: the issuer, the client ID, the secret's name, and the allowed email domains. Optionally add a group claim and a group-to-team map.

List at least one allowed domain. Although the form says an empty list allows any domain, Signet refuses every SSO sign-in while the list is empty ([#2401](https://github.com/Signet-AI/signetai/issues/2401)).

From the CLI, either name a stored secret or pipe the secret in. There is no argument that takes the secret value. The command has no option for allowed domains and saves the configuration with none, so add them in **Settings → Security** afterward ([#2401](https://github.com/Signet-AI/signetai/issues/2401)).

```bash
signet auth sso set --issuer https://idp.example.com --client-id signet \
  --client-secret-ref SIGNET_OIDC_CLIENT_SECRET
op read op://vault/signet-oidc/secret | \
  signet auth sso set --issuer https://idp.example.com --client-id signet --client-secret-stdin
```

`--client-secret-ref` defaults to `SIGNET_OIDC_CLIENT_SECRET`. The name is resolved by the instance's secret store, not your machine. `--client-secret-stdin` reads at most 16 KiB. If the instance's secret store is locked, the command fails with `secret_store_unavailable`. Replacing a secret does not delete the old one; remove it from Secrets yourself once the new configuration works.

How sign-in behaves:

- A person with a verified email address in an allowed domain can join on first sign-in.
- Accounts are linked by issuer and subject. An existing account with the same email is not linked automatically; that sign-in is refused.
- Mapped provider groups sync at each sign-in. The provider is the source of truth for the memberships it manages, including team owners. Memberships you added by hand stay. **Everyone** is never synced.
- Sign-in state expires after ten minutes.

Signet refuses to turn off password sign-in until OIDC is configured. **Require SSO** (`signet org settings set --require-sso on`) stops password sign-in. Changing sign-in policy does not end existing sessions; revoke sessions or devices if you need to.

## Copy personal memories

A member can bring selected memories from a personal Signet into the organization.

1. On your own computer, run `signet --local export` to get `memories.jsonl`.
2. In **Settings → Data & files**, choose that file. The browser accepts up to 4 MiB and 1,000 memories.
3. Choose the original agent, select memories one by one, and choose a destination classification. Nothing is selected by default.
4. **Preview selected copy** shows what will be sent without uploading anything.
5. **Copy selected memories** uploads only that selection.

The copies are stored as imported source evidence, with you as the author. Dreaming derives organization memory from them. Your personal export and workspace are not changed. To remove the copies, delete the imported source under Sources.

## Offboard someone

Deactivation is a dry run until you confirm it. Pick what happens to the person's personal agents:

| Mode | Result |
|---|---|
| `keep` (default) | Their memory stays where it is. |
| `transfer` | Their personal agents move to another active person. Authorship does not change. |
| `purge` | Their material is deleted. |

On the person's page under **Settings → People**, choose to offboard them, or:

```bash
signet org users deactivate usr_bob                       # show the plan
signet org users deactivate usr_bob --mode transfer --transfer-to usr_alice --confirm --wait
signet org users reactivate usr_bob
```

- The plan counts the memories, transcripts, documents, keys, sessions, and agents you can read. It never counts material hidden from you. A plan larger than 1,000 items fails with `plan_limit`. The error asks you to narrow the plan to an agent, but `deactivate` has no option to do that. ([#2419](https://github.com/Signet-AI/signetai/issues/2419))
- Deactivation revokes the person's credentials before it returns. Their next request fails, including from a connector.
- `--wait` follows the job for up to five minutes. A timeout does not cancel the job. Check it with `signet org jobs <id>` before you retry.
- A purge can end `incomplete`, for example with `hidden_material_remains` when some of their material is in a classification you are not in. Ask someone in that audience to purge it from the classification's page.
- Reactivation does not restore revoked sessions or keys.

Offboarding and credential changes appear in the audit log. `--actor` filters by the administrator who acted, not by the person offboarded. With `--json`, each event's `target_id` is the person who was offboarded:

```bash
signet audit --action user.deactivated --since 2026-11-01T00:00:00Z --json
```

To set how long audit events are kept, see [`signet org settings`](/cli/organization/#signet-org-settings). To export the log, see [`signet audit`](/cli/organization/#signet-audit).
