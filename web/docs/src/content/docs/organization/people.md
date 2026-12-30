---
title: "Manage people"
description: "Invite people, set up email, manage roles, teams, and agent access, issue keys, connect harnesses, configure SSO, and offboard people."
---

These tasks run on a claimed [organization](/organization/). Most need an administrator. Each task shows the dashboard path and the CLI command; every flag is in [Organization commands](/cli/organization/). In the CLI, use server IDs for people and teams (`usr_...`, `grp_...`); `signet org users list` and `signet org teams list` show them.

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

When the person accepts, a username someone already has is refused with `409 username_taken`. The invitation stays usable and the form asks for another username. In an organization that requires SSO, the invitation sends the person to SSO, and the invitation's email must match their SSO identity. If only password sign-in is off, accepting with a password is refused: the person chooses the SSO button on the same page, or an administrator turns on password sign-in. The invitation stays usable.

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

Signet sends messages in the background and retries temporary failures.

**Settings → People → Pending invitations** shows each email as queued, retrying, sent, failed with the server's reason, or not sent with the reason. `signet org invites list` shows the same as `email_status` and `email_error`.

A retry sends a new link. If someone gets two emails, the newest one works.

### Password reset by email

With email and a public URL set, the sign-in page offers **Forgot password?**. Signet emails a link to the account's address.

- A link works once and expires after 30 minutes. Repeated requests are rate-limited.
- The answer is the same whether or not an account uses that address.
- Choosing a new password signs the person out of every browser, CLI, and desktop session. API and connector keys keep working.

To turn reset off, use **Settings → Email** or `signet org email set --password-reset off`.

Signet does not email people when their role changes or when they are offboarded.

## Passwords

Change your own password under **Settings → Profile → Password**, or:

```bash
signet auth password
```

Both ask for your current password and sign out every other session you have, including the CLI and desktop app on your devices. API keys keep working; review them under **Settings → API keys**.

If you forget your password:

- Use **Forgot password?** if [email reset](#password-reset-by-email) is on.
- While you are the only person in the organization, run `signet org password reset` on the instance host.
- Otherwise, ask another administrator.

## Roles

Change a person's role on their page under **Settings → People**, or:

```bash
signet org users role usr_bob readonly
```

Roles are `admin`, `operator`, `member`, and `readonly`. See [Roles](/organization/#roles) for what each allows.

## Teams

Administrators create teams in **Settings → Teams** or with `signet org teams create`.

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

Access views show only what you can read yourself.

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
- The secret is printed once.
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

Run the command again to change the agent.

Connector keys:

- Grant `recall`, `remember`, `documents`, and `modify`, limited by their owner's permissions.
- Expire after 30 days by default, and renew while the device's sign-in is still valid. Administrators set the lifetime with `signet org settings set --connector-key-ttl`.
- Keep working after `signet logout`. Revoke the key or the device to stop capture.

## Single sign-on

Signet supports OIDC. Set the [public URL](/organization/setup/#run-behind-a-reverse-proxy) first, and keep password sign-in on until SSO works.

1. Register `<public URL>/api/auth/sso/callback` as a redirect URI with your identity provider.
2. Store the client secret in Signet Secrets on the instance.
3. In **Settings → Security**, fill in **Single sign-on (OIDC)**: the issuer, the client ID, the secret's name, and the allowed email domains, if you want to limit sign-in to them and let their people join without an invitation. Optionally add a group claim and a group-to-team map.

From the CLI, either name a stored secret or pipe the secret in. `--allowed-domain` is repeatable; settings you do not pass keep their value. When you change the issuer, pass the new provider's secret as well.

```bash
signet auth sso set --issuer https://idp.example.com --client-id signet \
  --client-secret-ref SIGNET_OIDC_CLIENT_SECRET --allowed-domain example.com
op read op://vault/signet-oidc/secret | \
  signet auth sso set --issuer https://idp.example.com --client-id signet --client-secret-stdin
```

The secret name refers to the instance's secret store, not your machine's. Replacing a secret does not delete the old one; remove it from Secrets once the new configuration works.

How sign-in behaves:

- Every sign-in needs an email address the provider has verified.
- With allowed domains set, everyone needs an address in one of them, including linked accounts and invited people. A new person with such an address can join on first sign-in.
- With no allowed domains, only linked accounts and invited people get in.
- Accounts are linked by issuer and subject. An existing account with the same email is not linked automatically; that sign-in is refused until the person [links it](#link-your-account).
- Mapped provider groups sync at each sign-in. The provider is the source of truth for the memberships it manages, including team owners. Memberships you added by hand stay. **Everyone** is never synced.

### Link your account

If you joined with a password, link your SSO identity to your account yourself. An administrator cannot do it for you.

1. Sign in, open **Settings → Profile**, and choose **Link…** under **Single sign-on**.
2. Confirm your password.
3. Sign in at your identity provider within ten minutes, in the same browser.

From a terminal, run `signet auth sso link` and choose **Continue** in the browser. It opens the same page.

- The email address at the provider can differ from the one on your account. It must be verified and in an allowed domain.
- An identity that already belongs to another account is refused. If that account was deactivated, reactivate it. Its owner then uses it, or signs in with its password and unlinks the identity.
- Your password keeps working while password sign-in is on and **Require single sign-on** is off. You can no longer change your display name yourself.
- To link a different identity, unlink the current one first: **Unlink…** on the same page, or `signet auth sso unlink`. This needs your password and works while password sign-in is on and **Require single sign-on** is off. You leave the teams the provider manages.

Accounts created through SSO are already linked.

### Require SSO

**Require single sign-on** in **Settings → Security** stops password sign-in. Signet keeps a way in for administrators. While SSO is the only way to sign in, at least one active administrator must be linked to the configured provider:

- Turning on **Require single sign-on**, or turning off password sign-in, is refused until an administrator has linked their account.
- Changing the issuer is refused. Follow the steps in [Change the provider](#change-the-provider).
- Demoting or offboarding the last linked administrator is refused.

Signet does not check whether the allowed domains still include that administrator, or whether a new client ID or secret works. Test an SSO sign-in in a private window before you sign out.

Changing sign-in policy does not end existing sessions; revoke sessions or devices if you need to.

### Change the provider

An identity belongs to one issuer. After you change the issuer, nobody can sign in with their old identity, and only people with a password can link a new one. Accounts created through SSO have no password. Signet does not check whether an administrator has one, so prepare the change:

1. Turn password sign-in on and **Require single sign-on** off, in one change.
2. Make sure an active administrator can sign in with a password. If every administrator joined through SSO, invite a new one without an email address and accept that invitation with a password.
3. Save the new issuer, client ID, and secret.
4. That administrator signs in with the password, unlinks the old identity if there is one, and [links the new one](#link-your-account). Test an SSO sign-in in a private window.
5. Everyone else moves. People with a password do the same as in step 4. People without a password need a new account, as described below.
6. Turn **Require single sign-on** back on. From then on, passwords no longer work, and nobody can unlink an old identity.

To give someone without a password a new account:

1. Clear the email address on the old account with [`PATCH /api/org/users/:id`](/api/organization/#people).
2. Invite them again. With allowed domains, anyone with an address in one of them can join without an invitation.
3. Once they have joined, [offboard](#offboard-someone) the old account with `transfer` to move its personal agents to the new one.

If you already changed the issuer and no administrator has a password, act while an administrator is still signed in: turn password sign-in on and **Require single sign-on** off, invite a new administrator without an email address, and accept the invitation with a password in a private window. Then continue with step 4.

## Copy personal memories

A member can bring selected memories from a personal Signet into the organization.

1. On your own computer, run `signet --local export` to get `memories.jsonl`.
2. In **Settings → Data & files**, choose that file. The browser accepts up to 4 MiB and 1,000 memories.
3. Choose the original agent, select memories one by one, and choose a destination classification.
4. **Preview selected copy** shows what will be sent without uploading anything.
5. **Copy selected memories** uploads only that selection.

The copies are stored as imported source evidence, with you as the author. Your personal export and workspace are not changed. To remove the copies, delete the imported source under Sources.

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

- The plan counts the memories, transcripts, documents, keys, sessions, and agents you can read. With `keep` and `transfer`, it counts the material the person wrote, up to 1,000 items of a kind. `truncatedCounts` names the kinds that have more. Keys, sessions, and agents are always counted in full.
- The plan lists up to 1,000 agents by name. `transfer` still moves all of them.
- `purge` refuses a person with too much material or more than 1,000 agents (`plan_limit`). Use `keep` or `transfer` for them.
- `purge` can also delete what other people wrote in the same sessions, or derived only from the person's material ([#2701](https://github.com/Signet-AI/signetai/issues/2701)). Prefer `keep` or `transfer` until this is fixed.
- Deactivation revokes the person's credentials before it returns. Their next request fails, including from a connector.
- If `--wait` times out, the job keeps running. Check it with `signet org jobs <id>` before you retry.
- A purge can end `incomplete`, for example with `hidden_material_remains` when some of their material is in a classification you are not in. Ask someone in that audience to purge it from the classification's page.
- Reactivation does not restore revoked sessions or keys.

Offboarding and credential changes appear in the audit log. `--actor` filters by the administrator who acted, not by the person offboarded. With `--json`, each event's `target_id` is the person who was offboarded:

```bash
signet audit --action user.deactivated --since 2026-11-01T00:00:00Z --json
```

To set how long audit events are kept, see [`signet org settings`](/cli/organization/#signet-org-settings). To export the log, see [`signet audit`](/cli/organization/#signet-audit).

## Troubleshooting

### A command stops with "This manages a local daemon"

Some commands on this page, such as `signet org invites`, `signet org email`, and `signet auth password`, run only on the instance host. From another device, use the dashboard ([#2405](https://github.com/Signet-AI/signetai/issues/2405)).

### New people cannot sign in with SSO

The message names the reason:

- "Your identity provider has not verified your email address": verify the address there. Domains and invitations do not help.
- "Your email domain is not allowed": add the domain in **Settings → Security**.
- "An account with this email already exists": the person signs in with their password and [links their account](#link-your-account). If password sign-in is off, turn it on first. A deactivated account has to be reactivated.
- "No account is linked to this sign-in": people with an account link it. Invite everyone else.

An account created through SSO has no password, so it cannot be linked to another identity. If the provider now sends a different identity for that person, clear the email address on the old account with [`PATCH /api/org/users/:id`](/api/organization/#people) and invite the person again. With allowed domains, they can join without an invitation. They get a new account.

### Nobody can sign in because SSO is required

Organizations that required SSO before Signet checked for a linked administrator can be locked out. Existing sessions and keys still work:

- An administrator who is signed in to the dashboard links their account under **Settings → Profile**. Or they turn password sign-in on and **Require single sign-on** off in **Settings → Security**; both are needed.
- An administrator who is signed in to the CLI runs `signet auth sso link`.
- An active API key with the `admin` permission, owned by an administrator and not limited to an agent or project, makes both changes:

  ```bash
  curl -X PATCH https://signet.example.com/api/org/settings \
    -H "Authorization: Bearer $SIGNET_API_KEY" -H "Content-Type: application/json" \
    -d '{"requireSso": false, "passwordLogin": true}'
  ```

There is no command on the instance host that turns the requirement off. `signet org password reset` works only while you are the only user, and password sign-in stays refused while SSO is required.
