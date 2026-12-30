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

You always get a one-use link to copy. If [email is set up](#set-up-email) and the invitation has an address, Signet also emails a one-use link. The first link used accepts the invitation and ends both.

- Invitations expire after seven days.
- Set a [public URL](/organization/setup/#run-behind-a-reverse-proxy) first. Without one, the copied link only works on the server itself.
- To bring back a deactivated person, reactivate them instead.

Manage pending invitations under **Settings → People → Pending invitations**, or:

```bash
signet org invites list
signet org invites link <id>     # a new link to copy; the previous copied link stops working
signet org invites resend <id>   # email a new link; every earlier link stops working
signet org invites revoke <id>
```

When password sign-in is off or SSO is required, the person joins through SSO. If the invitation has an email address, it must match the one at the identity provider.

## Set up email

Signet can email invitation links and password reset links through one SMTP server you choose. Set a [public URL](/organization/setup/#run-behind-a-reverse-proxy) first, because emailed links must open on the recipient's machine.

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

1. Verify your sending domain with your provider (SPF and DKIM), so mail is not marked as spam: [Resend](https://resend.com/docs/dashboard/domains/introduction), [Postmark](https://postmarkapp.com/support/article/1046-how-do-i-verify-a-domain), [Amazon SES](https://docs.aws.amazon.com/ses/latest/dg/creating-identities.html), [Mailgun](https://documentation.mailgun.com/docs/mailgun/user-manual/domains/domains-verify), [Google Workspace](https://support.google.com/a/answer/174124), [Fastmail](https://www.fastmail.help/hc/en-us/articles/360060591153).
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

- The password or API key is stored in Signet Secrets. Enter it again when you change the host, port, security, or username.
- **Turn off email** (or `signet org email disable`) removes the stored password. Pending invitations stay valid; copy their links instead.

### Delivery and status

**Settings → People → Pending invitations** shows whether each email was sent, and the reason if it was not. If someone gets two emails, the newest one works.

### Password reset by email

When reset by email is available, choose **Forgot password?** on the sign-in page. Signet emails a link to the account's address.

- A link works once and expires after 30 minutes.
- Choosing a new password signs the person out of every browser, CLI, and desktop session. API and connector keys keep working.

To turn reset off, use **Settings → Email** or `signet org email set --password-reset off`.

## Passwords

Change your own password under **Settings → Profile → Password**, or:

```bash
signet auth password
```

Both ask for your current password and sign out every other session you have, including the CLI and desktop app on your devices. API keys keep working; review them under **Settings → API keys**.

If you forget your password:

- Use **Forgot password?** if [email reset](#password-reset-by-email) is on.
- While you are the only person in the organization, run `signet org password reset` on the instance host.
- Otherwise, ask an administrator to turn on [email reset](#password-reset-by-email).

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
- A new team has no owner until an administrator assigns one. To remove or demote its last owner, make someone else an owner first.
- Teams managed by an identity provider, and the built-in **Everyone** team, cannot be changed by hand.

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

Each agent's page lists everyone who can use it and why. **Give access** adds a person to the agent's team. **Remove** takes them out of it. Both say which other team agents the change affects. **Check someone** explains why a person can or cannot use the agent.

```bash
signet org agents show agent-123
signet org access usr_bob                    # everything Bob can reach, and why
signet org access explain usr_bob agent-123
signet org access grant usr_bob agent-123
signet org access revoke usr_bob agent-123
```

Administrators and owners of the agent's team can change access. Grant and revoke work only for team agents. To take an agent for everyone away from one person, offboard them or move the agent to another team.

**Remove** never removes a team owner. Change their team role first.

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
- Administrators can list other people's keys with `signet api-key list --all` or `signet org keys list`.

The desktop app cannot create keys or invitations; use the browser dashboard or the CLI.

## Connect a harness

Each person connects their own harnesses on their own computer:

```bash
signet login --url https://memory.example.com
signet connect codex
```

`signet connect` creates a connector key for that harness and device. Full steps, rotation, and troubleshooting are in [Remote connectors](/remote-connectors/).

A connector key uses one agent. Without `--agent`, it uses your default write agent, normally your personal agent. To have a harness use a team agent or an agent for everyone:

```bash
signet agent list                         # agents you can use; usedBy "everyone" marks agents for everyone
signet connect codex --agent "Support bot"
```

Run the command again to change the agent.

Connector keys:

- Expire after 30 days by default, and renew while the device's sign-in is still valid.
- Keep working after `signet logout`. Revoke the key or the device to stop capture.

## Single sign-on

Signet supports OIDC. Set the [public URL](/organization/setup/#run-behind-a-reverse-proxy) first, and keep password sign-in on until SSO works.

1. Register `<public URL>/api/auth/sso/callback` as a redirect URI with your identity provider.
2. Store the client secret in Signet Secrets on the instance.
3. In **Settings → Security**, fill in **Single sign-on (OIDC)**: the issuer, the client ID, and the secret's name. Optionally list the allowed email domains, and add a group claim and a group-to-team map.

From the CLI, either name a stored secret or pipe the secret in:

```bash
signet auth sso set --issuer https://idp.example.com --client-id signet \
  --client-secret-ref SIGNET_OIDC_CLIENT_SECRET --allowed-domain example.com
op read op://vault/signet-oidc/secret | \
  signet auth sso set --issuer https://idp.example.com --client-id signet --client-secret-stdin
```

The secret name refers to the instance's secret store, not your machine's.

How sign-in behaves:

- Every sign-in needs an email address the provider has verified.
- With allowed domains set, everyone needs an address in one of them. A new person with such an address can join on first sign-in.
- With no allowed domains, only linked accounts and invited people get in.
- Someone who joined with a password must [link their account](#link-your-account) before signing in with SSO.
- Mapped provider groups sync at each sign-in. Memberships you added by hand stay.

### Link your account

If you joined with a password, link your SSO identity to your account yourself. An administrator cannot do it for you.

1. Sign in, open **Settings → Profile**, and choose **Link…** under **Single sign-on**.
2. Confirm your password.
3. Sign in at your identity provider within ten minutes, in the same browser.

From a terminal, run `signet auth sso link`, which opens the same page.

- The email address at the provider can differ from the one on your account. It must be verified and in an allowed domain.
- To link a different identity, unlink the current one first: **Unlink…** on the same page, or `signet auth sso unlink`. This works only while people can sign in with a password. You leave the teams the provider manages.

Accounts created through SSO are already linked.

### Require SSO

**Require single sign-on** in **Settings → Security** stops password sign-in. At least one active administrator must be linked to the provider, so [link your account](#link-your-account) first. Then test an SSO sign-in in a private window before you sign out.

Changing sign-in policy does not end existing sessions; revoke sessions or devices if you need to.

### Change the provider

After you change the issuer, nobody can sign in with their old identity, and only people with a password can link a new one. Accounts created through SSO have no password.

1. Turn password sign-in on and **Require single sign-on** off, and save.
2. Make sure an active administrator can sign in with a password. If every administrator joined through SSO, invite a new one without an email address and accept that invitation with a password.
3. Save the new issuer, client ID, and secret.
4. Have everyone with a password sign in with it, unlink any old identity, and [link the new one](#link-your-account).
5. Test an SSO sign-in in a private window, then turn **Require single sign-on** back on. From then on, nobody can unlink an old identity.

Someone without a password needs a new account:

1. Clear the email address on the old account with [`PATCH /api/org/users/:id`](/api/organization/#people).
2. Invite them again.
3. Once they have joined, [offboard](#offboard-someone) the old account with `transfer` to move its personal agents to the new one.

## Copy personal memories

A member can bring selected memories from a personal Signet into the organization.

1. On your own computer, run `signet --local export` to get `memories.jsonl`.
2. In **Settings → Data & files**, choose that file. The browser accepts up to 4 MiB and 1,000 memories.
3. Choose the original agent, select memories one by one, and choose a destination classification.
4. **Preview selected copy** shows what will be sent without uploading anything.
5. **Copy selected memories** uploads only that selection.

The copies are stored with you as the author. Your personal workspace is not changed. To remove the copies, delete the imported source under Sources.

## Offboard someone

Deactivation is a dry run until you confirm it. Pick what happens to the person's personal agents:

| Mode | Result |
|---|---|
| `keep` (default) | Their memory stays where it is. |
| `transfer` | Their personal agents move to another active person. Authorship does not change. |
| `purge` | Their material is deleted. |

**Before you choose `purge`:** it can also delete what other people wrote in the same sessions, or memories based only on the person's material ([#2701](https://github.com/Signet-AI/signetai/issues/2701)). Use `keep` or `transfer` instead.

On the person's page under **Settings → People**, choose to offboard them, or:

```bash
signet org users deactivate usr_bob                       # show the plan
signet org users deactivate usr_bob --mode transfer --transfer-to usr_alice --confirm --wait
signet org users reactivate usr_bob
```

- Deactivation revokes the person's credentials right away. Reactivation does not restore them.
- If `--wait` times out, the job keeps running. Check it with `signet org jobs <id>` before you retry.

Offboarding appears in the [audit log](/cli/organization/#signet-audit).

## Troubleshooting

### A command stops with "This manages a local daemon"

Some commands on this page, such as `signet org invites`, `signet org email`, and `signet auth password`, do not work from another device. Use the dashboard instead ([#2405](https://github.com/Signet-AI/signetai/issues/2405)).

### New people cannot sign in with SSO

The message names the reason:

- "Your identity provider has not verified your email address": verify the address there.
- "Your email domain is not allowed": add the domain in **Settings → Security**.
- "An account with this email already exists": the person signs in with their password and [links their account](#link-your-account). If password sign-in is off, turn it on first. If the account is deactivated, reactivate it. If it has no password, give the person [a new account](#change-the-provider).
- "No account is linked to this sign-in": people with an account link it. Invite everyone else.

### Nobody can sign in because SSO is required

An administrator who is still signed in to the dashboard turns password sign-in on and **Require single sign-on** off in **Settings → Security**. Without a session, use an administrator's API key that has the `admin` permission and is not limited to an agent or project:

```bash
curl -X PATCH https://signet.example.com/api/org/settings \
  -H "Authorization: Bearer $SIGNET_API_KEY" -H "Content-Type: application/json" \
  -d '{"requireSso": false, "passwordLogin": true}'
```
