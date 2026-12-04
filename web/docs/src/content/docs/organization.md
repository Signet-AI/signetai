---
title: "Organizations"
description: "Set up a shared Signet workspace with people, revocable credentials, and owned agents."
---

Organization mode adds individual identities to a daemon running in `team` mode. Each person signs in as themselves. A connector credential belongs to that person and a device; a harness name is not a user or an agent identity.

**Your personal agent is yours to organize. The organization can read it unless it's hidden.** Agents organize work. Classifications control who can read sensitive material; an administrator does not automatically gain access to classified material.

## Choose a workspace

When you open Setup in the dashboard without having chosen a workspace in the CLI, its first screen asks whether you want a **Personal workspace**, to **Join an organization**, or to **Host an organization instance**. Personal workspace continues into the existing personal setup. Joining shows `signet setup --join` for your own computer and an explicit link to your organization's instance. Hosting shows `signet setup --host` for the server, including the reverse-proxy warning. Neither option changes the local workspace from the browser. `signet setup` already chose a personal workspace, so the setup page it opens starts at the personal setup directly.

Already using Signet on your own machine? You can turn that personal workspace into an organization in place instead of starting over; see [Convert a personal workspace](#convert-a-personal-workspace). In the dashboard, **Settings → Organization** runs the same conversion from a browser on that machine.

## Convert a personal workspace

`signet org convert`, or **Settings → Organization** in the dashboard, turns the personal workspace on this machine into an organization without moving or rewriting any of your memory. Both run on the machine where Signet runs: the CLI uses the private local socket, and the dashboard works only when it is opened at a loopback address (`127.0.0.1`, `localhost`, `[::1]`) on that machine. A browser request from another address, through a forwarding proxy, at a different `Host`, from another origin, or without the per-daemon conversion token is refused with `403 host_operation_local_only`.

Both ask for an organization name, a **Username** (what you type to sign in: lowercase letters, numbers, dots or dashes, starting and ending with a letter or number, at most 64 characters; the account name you use on this machine is suggested), a separate **Display name** (how your name appears to other people), and a password of at least 12 characters. Sign-in ignores letter case in the username.

```bash
signet org convert                      # asks for a password
printf '%s' "$PW" | signet org convert --password-stdin --non-interactive
signet org convert --harness claude-code codex=research
signet org convert --status             # progress, without changing anything
signet org convert --revert             # back to personal mode, while you are the only user
```

What happens:

1. The daemon writes a snapshot of the workspace outside it, under `~/.signet/backups` (`--backup-root` picks another place). It is a disaster backstop, not the revert mechanism.
2. You become the organization's first administrator. Every agent you already have, including `default`, becomes **your** personal agent and keeps its ID. A new, empty organization agent (usually `organization`) is created for shared memory.
3. Everything you already had is labeled with an owner-only classification, **Private (your name)**. From the moment the conversion commits, nobody else, including other administrators, can read it, list those agents, or find them by ID. A background job then labels each row; invites wait until it finishes.
4. The CLI stores a login for this machine and one connector key per harness (`--harness name` or `name=agent`, default: the harnesses in `agent.yaml`) before switching modes, so your harnesses keep capturing as you without being reinstalled. New captures still land in your private agents. The dashboard instead signs you in as the new administrator and creates no harness keys; connect harnesses afterwards with `signet connect`.
5. Your root identity files (`SOUL.md`, `USER.md`, `IDENTITY.md`, `AGENTS.md` and the other identity files except `MEMORY.md`) move under `agents/default/`, so they are injected only into your own sessions. The root `AGENTS.md` becomes an empty organization instructions file.
6. `auth.mode` becomes `team` and the running daemon switches to organization mode itself: sign-in turns on, the organization runtime starts and listen addresses are updated. Nothing restarts, so this works the same under systemd, launchd, a plain `signet daemon start` or a sandbox. The conversion status reports the daemon's live `mode` and `modeApplied`; if they disagree the status says so instead of reporting success, and running the conversion again finishes the switch.

Rerunning `signet org convert` after an interruption continues from the recorded step. If the CLI stopped before it stored the new credentials, those credentials are revoked and you finish with `signet login` and `signet connect`. Conversion refuses to start while any memory, transcript, or artifact has no agent (`null_agent_rows`); attribute those rows first. Existing API keys are assigned to you (`--legacy-keys revoke` revokes them instead). Legacy signed tokens stop working.

**Private labeling.** After the switch, a background job labels each of your agents. It works in short turns that give way to prompts and other foreground requests, so harnesses keep working while it runs, and it resumes after a restart. In our tests on a loaded machine it took about two minutes for 10,000 memories and about twelve minutes for 50,000. If the workspace's vector index needs rebuilding (after an upgrade or an embedding provider change, for example), labeling rebuilds it first. Until labeling finishes, invitations are refused with `conversion_labeling` and nothing is visible to anyone else.

`signet org convert` waits for labeling and prints each agent's state (`--no-wait` returns once the mode has switched); `signet org convert --status`, the dashboard's progress view and the MCP tool `signet_org_conversion_status` report the same thing. With `--json` the status carries `labeling.pending`, `labeling.failed`, `labeling.complete`, the failure reasons in `labeling.errors`, and one entry per agent in `labeling.agents`. If labeling failed, the conversion reports `error: "labeling_failed"`; rerunning `signet org convert`, **Retry labeling** in the dashboard or `signet_org_conversion_retry` retries the failed agents without restarting the daemon. A daemon restart also retries them.

After the conversion, CLI commands run on this machine keep working without `--local`: host commands such as `signet daemon` or `signet sources` use the local workspace, and content commands such as `signet recall` use your login.

**Passwords.** Change your password under **Settings → Profile → Password** or with `signet auth password`; both ask for the current password and sign out every other session you have: other browsers, and the CLI and desktop app on your devices, including their refresh tokens. Only the session that made the change stays signed in. Attempts are throttled like sign-in, so repeated wrong current passwords get `429` with a wait time. API keys are separate credentials and keep working; review or revoke them under **Settings → API keys** or with `signet api-key list` and `signet api-key revoke`. **Lost password:** while you are the only user, `signet org password reset` on this machine sets a new password over the private local socket and signs out all of your sessions, browser, CLI and desktop alike; API keys keep working. It is deliberately not available from a browser; the dashboard shows the command. Once anyone else has joined, ask another administrator instead.

To share something later, remove the private label from one of your agents (as the label's owner you may), or copy selected memories into a shared agent with the personal-memory import. Labels cannot be removed from single memories inside a private agent.

**Reverting.** While you are the only person who has ever had an account, **Return to personal mode** under **Settings → General** (shown while the daemon reports `revertAvailable`) or `signet org convert --revert` returns to personal mode without a restart: credentials the conversion created are revoked and removed, labels are removed, agents become personal-workspace agents again, sessions you spoke in as the administrator are no longer bound to that account (so local turns in them keep landing), the organization agent is archived if it is empty, identity files move back (a file you edited since is kept beside the original as `*.after-conversion`), and `auth.mode` returns to `local`. Revert first removes the remote access Signet set up: its `tailscale serve` handler, the public URL and `auth.trustedProxies`. If that fails (Tailscale not running, for example), revert is refused with `503 remote_teardown_failed` and nothing changes; fix the cause and run it again. Then it removes the private labels while the organization keeps running on this machine, so your harnesses keep working and their turns keep being captured; this takes about as long as labeling took when you converted (one to three minutes for 10,000 memories on a busy machine). Invitations nobody has used yet expire, their emails that were still waiting to go out are not sent, and nobody can join while revert runs. Finally the daemon switches from the organization to personal mode in one step. Harness turns that already started finish and are captured as organization turns; requests that arrive during the switch wait a moment and are then answered in personal mode, so no turn is refused or lost because of the revert. Connector keys stop mattering at that point: in personal mode the daemon ignores them. If a harness turn is still running after 30 seconds, revert answers `503 authority_busy`, nothing has switched, and you can run it again. If the daemon stops or crashes while revert is running, it finishes the revert by itself when it starts again, continuing where it stopped; running revert again is harmless. If finishing fails (a file it can't move back because the workspace is read-only, for example), the reason is recorded on the conversion (`revert_incomplete: ...`) and shown by `signet org convert --status`. Until the revert finishes, the daemon answers nobody else, but the host's private socket can still read the conversion status and run the revert: fix the cause and run `signet org convert --revert` again, without restarting. Everything captured after the conversion stays. Email settings also stay, including the SMTP password in Signet Secrets: revert removes only what the conversion created, and personal mode sends no email, so they are used again only if you convert again. To remove them, turn email off under **Settings → Email** or with `signet org email disable` before you revert. Once anyone else has joined, revert is refused with `conversion_has_members`; export your material or transfer the administrator role instead.

A claimed organization never drops back to `local` or `hybrid` by editing `agent.yaml`: a live change is refused (`/health` reports `organizationMode.refusedMode`), and a daemon started that way serves only `/health` and the socket conversion routes, answering `503 organization_requires_team_mode` to everything else.

## Claim a new organization

Set `auth.mode: team` in the server workspace's `agent.yaml` and start the daemon. An unclaimed team daemon prints a setup URL and a setup token. Keep the token private. Restarting an unclaimed daemon replaces its setup token. While a revert of a converted workspace has not finished, no setup token is issued, and claiming and the bootstrap answer `409 conversion_in_progress` to a valid setup token (a wrong or missing token gets the usual `401`); run `signet org convert --revert` on the server to finish it. A conversion that was prepared but never committed does not block anything: claiming the organization cancels it and records `conversion.abandoned` in the audit log.

Submit the token to `POST /api/org/claim` with an organization name and the first administrator:

```json
{
  "setupToken": "the-token-printed-by-your-server",
  "organizationName": "Acme",
  "admin": {
    "username": "alice",
    "displayName": "Alice",
    "email": "alice@example.com",
    "password": "a-unique-password"
  }
}
```

The token is consumed once. Claiming marks the existing `default` agent as the organization agent, creates the administrator's personal agent, and starts a browser session. Existing evidence stays in place.

Upgrading also repairs legacy child ownership, including memory embeddings, from each unambiguous parent in bounded batches. This restores vectors that previously had no recorded agent without assigning them to `default`. Missing or conflicting parents remain unresolved; the local database records repair counts in `legacy_child_scope_repairs`. Unknown historical authors stay unknown. A NULL compartment is still public, not an indication that an author or classification should be guessed.

Vector search shards are repaired by the database owner in resumable batches, including while derivation is paused; this maintenance does not generate embeddings or start a model migration. A vector stage whose shard repair is not ready, or whose admitted fan-out exceeds its bound, reports unavailable rather than a complete empty result.

An embedding index migration resumes from durable staging after transient owner failures such as a deadline, full queue, startup timeout, or owner replacement. Retries use increasing delays and stop after six consecutive failures. Permanent database errors leave the migration failed instead of retrying indefinitely.

Classification jobs prepare and verify their new vector membership while the previous read rules remain in effect. Discovery, copying, dirty-row reconciliation, and verification checkpoint between bounded owner turns, yielding to interactive reads. The new read fence and prepared membership become visible in one transaction; remaining derived rows are then updated in batches. A queued or running job is not a completed reclassification.

Compliance callers with unrestricted project access can cancel a pending or running apply job with `POST /api/classifications/jobs/:jobId/cancel` or the `signet_classify_cancel` MCP tool. An agent-bound credential can cancel only its own agent’s jobs. Cancellation is tracked: wait for `cancelled`, not merely acceptance. Before publication, cleanup discards only the unpublished generation in bounded pages. After publication, cancellation atomically withdraws the read fence and any assignment introduced by that job, then resumes the existing removal operation to restore effective membership. Restarting resumes cleanup; it does not delete evidence. Completed jobs, and older started jobs without recorded prior-assignment state, require explicit classification removal instead of a guessed reversal.

Use HTTPS for a network-facing server. Set `publicUrl` through `PATCH /api/org/settings` to the externally reachable origin before configuring SSO or distributing device-approval links. Every way of setting it (settings, **Remote access**, `signet setup --public-url`, the bootstrap) accepts only an origin: `https://` (or `http://` for `localhost`, `127.0.0.1` or `[::1]`), with no user name or password, path, query, fragment, port `0` or control characters (including tabs and line breaks). A trailing slash is dropped. Anything else is refused with `400 invalid_public_url` and nothing changes. A value stored by an older version that breaks these rules is treated as unset everywhere: links are built without it, email says a public URL is needed, browser origins are not trusted because of it, and **Remote access** and `signet remote status` show the public URL as not set (stored value invalid) until you set it again or clear it: **Clear** in **Remote access** and `signet remote disable` do the same thing.

## Operator bootstrap

Run `signet setup --host --public-url https://memory.example.com` on the instance host, then open its setup URL from your own computer. Enter the one-time token, the organization name, and the first administrator's name, username, email, and password. Claiming signs you in and opens Home. Keep the bootstrap password until SSO works.

Home shows a **Set up** checklist for administrators: invite people, choose an AI provider, turn on single sign-on, create teams, add shared sources, and write organization instructions. Each item opens its Settings section, and is marked done from the instance's own data. Everything on the list is optional; an organization without an AI provider still has keyword search. Dismiss the checklist when you no longer need it.

Settings → **General** holds the organization name, organization instructions, AI provider, search-by-meaning profile, and shared-source defaults. Provider and embedding keys are stored in Secrets; these settings accept only secret names as references. Allow remote inference explicitly before sending organization evidence to a hosted provider. A saved embedding profile may still need the existing index transition before semantic search uses it. Organization instructions are saved as the instance's `AGENTS.md`, not a member's personal profile. Source defaults seed each source dialog; its agent/classification controls remain editable and the sources owner rechecks admission.

The first time an administrator opens the dashboard after claiming, Signet records that the organization's first run finished and reads it back before showing Home. If that write fails, the dashboard says so and offers a retry instead of opening.

These settings use `GET` and `PATCH /api/org/operator/settings`, not the unrestricted configuration-file interface. Only unrestricted administrator sessions can read or change this projection. Member, compliance-only, API-key and key-derived session credentials are rejected. Each successful read/update and denied authorization is audited without instruction text or secret values. Agents with an administrator session can use `signet_operator_settings_get` and `signet_operator_settings_set` through the same HTTP authorization.

## Classified imports

Choose a classification when creating a transcript import: `POST /api/sources/imports` accepts an optional `classificationId` alongside `files`. Multipart document uploads to `POST /api/sources/import` accept the same optional form field. You must be allowed to apply the classification and read the destination, including its inherited classifications. A denied admission writes no import job or evidence. Project-bound credentials cannot start these imports because the manifest does not establish every record's project.

The job and its labels are committed together, before uploaded evidence can be indexed. Finalizing a transcript upload carries those labels to its source atomically. Imported transcripts, artifacts, and derived rows inherit them when written; there is no public interval followed by background classification. Readers outside the audience do not see staging jobs, filenames, source listings, or exported records.

Imported source IDs are opaque and remain stable through reclassification. A non-unique content registry deduplicates by content, agent, and destination label set, considering only entries the importer can read. Reclassification moves the registry entry transactionally; purge removes it. Existing sources, including local imports, keep their IDs. Equal bytes in a different compartment create a separate source without exposing hidden imports. Changing labels on your own readable source returns HTTP 409 with `reason: import_classification_conflict`; Signet never silently merges labels or drops a classification. With the same labels, retrying is idempotent. Use the source's normal deletion operation to purge its imported and derived data.

## Invite people

An administrator creates an invitation with `POST /api/org/invites`, choosing a role and optional group IDs. Signet always returns a one-use link (`inviteUrl`) for you to copy. With [email set up](#email), a public URL and an address on the invitation, Signet also emails the person a separate one-use link, so you can paste yours if the email doesn't arrive; whichever link is used first accepts the invitation and both stop working. Links use the public URL; without one, the link you copy points at this machine's own address (`http://127.0.0.1:<port>`), never at the address the request came in on, and a warning says the link only works on this machine (`linkWarning`). Invitations expire after seven days and can be revoked.

**Copy link** under **Settings → People → Pending invitations** (or `signet org invites link <id>`, `POST /api/org/invites/:id/link`) gives you a new link for a pending invitation. The link you copied before stops working; a link that was emailed keeps working.

Clients inspect an invitation with `POST /api/auth/invites/lookup` and a JSON `{ token }` body. Do not put the token in an API path.

Password accounts accept through `POST /api/auth/invites/accept`. If two people accept the same invitation at once, through either link, one account is created and the others get the same `404` as a used invitation. A username someone already has is refused with `409 username_taken`; the invitation stays usable, and the dashboard asks for another username on the form. Email addresses are compared ignoring letter case everywhere: invitations, account email changes, SSO sign-in and password reset. An invitation can't be created for an email address that already belongs to an account, and an account's email can't be changed to one another account uses (`409 email_in_use`). A deactivated account keeps its address; reactivate it instead of inviting the person again. If the address comes to belong to an account after the invitation was created, accepting it gets the same `404` as a used invitation; create a new invitation without that address. An SSO-required organization sends invitees to its SSO flow instead. The invitation's email, when specified, must match the verified SSO identity.

## Email

Signet can email invitation links and password reset links, so nobody has to paste links to each other. Links in email always use the instance's public URL, because a link to this machine's own address would open on the recipient's machine instead. Until a public URL is set (**Settings → Devices → Remote access**), invitations are created but not emailed, **Resend** is refused with `409 public_url_required`, and **Forgot password?** stays hidden. **Settings → Email** says so. Signet sends through one SMTP server you choose. **Settings → Email** (administrators) offers presets that fill in the server for each provider:

| Preset | Host | Port and security | Username | Password |
|---|---|---|---|---|
| Resend | `smtp.resend.com` | 465, TLS | `resend` | An API key with sending access |
| Postmark | `smtp.postmarkapp.com` | 587, STARTTLS | Server API token | Server API token |
| Amazon SES | `email-smtp.<region>.amazonaws.com` | 587, STARTTLS | SES SMTP username | SES SMTP password (not your AWS access key) |
| Mailgun | `smtp.mailgun.org` (EU: `smtp.eu.mailgun.org`) | 587, STARTTLS | Domain SMTP login | Domain SMTP password |
| Gmail / Google Workspace | `smtp.gmail.com` | 465, TLS | Your full address | An app password |
| Fastmail | `smtp.fastmail.com` | 465, TLS | Your full address | An app password |
| Other SMTP | Any | TLS or STARTTLS | Optional | Optional |

Before you send, verify the sending domain with your provider so mail isn't marked as spam. Each provider documents the SPF and DKIM records to add: [Resend](https://resend.com/docs/dashboard/domains/introduction), [Postmark](https://postmarkapp.com/support/article/1046-how-do-i-verify-a-domain), [Amazon SES](https://docs.aws.amazon.com/ses/latest/dg/creating-identities.html), [Mailgun](https://documentation.mailgun.com/docs/mailgun/user-manual/get-started/verify-domain), [Google Workspace](https://support.google.com/a/answer/174124), [Fastmail](https://www.fastmail.help/hc/en-us/articles/360060591153).

Fill in a sender name and a from address on that domain, then **Turn on email** and **Send test email**. The test goes to the address on your own profile and reports exactly what the server answered. Security **None** is only allowed for an SMTP server on the same machine, such as a local relay. An IPv6 address may be written with or without brackets (`[::1]` or `::1`); Signet stores it without them.

Changing the server (host, port, security or username) needs the password or API key again, even if one is stored, so the stored secret is never sent to a server it was not entered for. The dashboard and `signet org email set` ask for it; the API refuses with `400 smtp_password_required` and changes nothing.

The password or API key is stored in Signet Secrets. Settings, `agent.yaml`, the API, the audit log and daemon logs keep only a reference to it. **Turn off email** removes the stored password and marks messages still waiting to go out, including ones waiting to retry, as not sent (`Not sent: email was turned off`). A message that was already being handed to the SMTP server when you turned email off finishes: if the server accepted it, it shows as sent and its link works. Clearing the public URL, through settings or **Remote access**, marks waiting messages as not sent with `Not sent: set a public URL (Settings > Devices > Remote access)` in the same change. The invitations themselves stay pending: copy a link for them, or use **Resend** once email and the public URL work again.

From the CLI:

```bash
signet org email set --preset resend --from signet@example.com --from-name "Acme Signet"   # prompts for the API key
printf '%s' "$RESEND_API_KEY" | signet org email set --preset resend --from signet@example.com --password-stdin
signet org email show
signet org email test
signet org email disable
```

### Delivery and status

The daemon queues each message in a durable outbox and sends it in the background. A send has a 30-second deadline, and one background run stops after 60 seconds, abandoning a send still in progress and returning the rest to the queue for the next run. A temporary failure (a `4xx` answer, a timeout, a dropped connection) is retried up to five times with backoff starting at 30 seconds; a rejection (`5xx`, a refused sign-in) fails at once. A message that can't be sent before its link expires fails as expired. A queued invitation or reset email holds no link: Signet creates the link just before each send attempt and keeps only its hash, so a database copy, backup or export of the queue can't be used to sign in. A retry creates a new link and the one from the failed attempt stops working. After a send or a final failure, Signet keeps the recipient, status and reason for 30 days. If the daemon stops mid-send, the message is retried after restart, so a recipient can occasionally get the same email twice. The same happens when the server accepted a message but Signet never got its answer (a timeout or dropped connection after sending): the retry is a second email with a new link, and the link in the first email no longer works. This is deliberate, because the queue never keeps a link it could send again. Tell people to use the newest email.

Creating an invitation reports what happened to the email: `queued`, or `not_sent` with `email_not_configured`, `no_public_url` or `no_address`. **Settings → People → Pending invitations** shows each email as queued, retrying, sent, failed with the server's reason, or not sent with the reason. **Resend** emails a new link and gives you a new one to copy; every earlier link stops working, because Signet stores only a hash of each link. It needs email and a public URL. `signet org invites resend <id>` does the same, and `signet org invites list` includes each invitation's `email_status` and `email_error` (`cancelled` is shown as not sent). Agents can read email status with the MCP tool `signet_org_email_status`, resend with `signet_org_invite_resend`, and copy a new link with `signet_org_invite_link`; all three require an administrator.

### Password reset by email

With email set up and a public URL set, the sign-in page offers **Forgot password?**. Signet emails a link to the address on the account. The link works once, expires in 30 minutes, and is stored only as a hash. Asking again sends another link and earlier links keep working, so nobody can cancel your link by asking for one with your address; an account has at most three working links, and a fourth retires the oldest. Links stop working, and a reset email still waiting to be sent is never sent, when the password changes or is reset by any route, when an administrator changes the account's email address, when the account is deactivated or offboarded, when reset, email or password sign-in is turned off, when the public URL is cleared or changed to a different origin, and when the organization reverts to personal mode. A link already being sent when email was turned off is the exception: it was delivered, so it keeps working. Turning a setting back on or reactivating the account does not bring old links back. Choosing a new password signs the person out of every browser, CLI and desktop session, including refresh tokens; API and connector keys keep working.

The answer to a reset request is the same whether or not an account uses that address, and whether that account is deactivated or signs in only with SSO, so it can't be used to find out who has an account. Requests are limited to ten per client every 15 minutes (`429`) and three emails per address an hour; past the address limit Signet still answers normally but sends nothing.

Reset by email is offered only while password sign-in is allowed and a public URL is set; otherwise a reset request is refused exactly as it is with email off. Administrators can turn it off under **Settings → Email** or with `signet org email set --password-reset off`; outstanding links stop working at once and stay dead if you turn it back on. `signet org password reset` on the host remains available when you are the only user.

Signet doesn't email people when their role changes or when they are offboarded.

## Join from the dashboard

Accepting an invitation asks for your name, a username, and a password, or offers your organization's SSO button when one is configured. Before the dashboard opens, members see one screen, **How sharing works**: where your sessions are written, what you read from, who can read your memories, and how classifications restrict access. Turn on the acknowledgement and continue. Signet records the acknowledgement through the daemon under your signed-in identity; a failed request leaves you on that screen. API keys and narrowed sessions cannot acknowledge it for you. The versioned audit record survives daemon restarts. If audit retention removes it, Signet asks again rather than assuming consent.

Connecting a harness is not part of joining. Until your first connector key is used, Home shows **Connect a harness** under Needs attention. Run `signet login` and `signet connect` on your own computer, then send a prompt from your harness. Joining does not replace your local workspace or automatically copy personal memories. Choose the destination for each harness in the CLI; a harness connects to one daemon at a time. Your display name is in Settings → Profile. Members are not asked to configure organization providers or embeddings. Personal-mode onboarding is unchanged.

## Copy selected personal memories

In Settings → **Data & files**, optionally choose the `memories.jsonl` file from `signet --local export` on your own computer. The browser accepts at most 4 MiB and 1,000 records. Choose the original agent, select individual memories, and choose a destination classification. Nothing is selected by default.

**Preview selected copy** is a local dry run: it shows the selected records, evidence size, and your organization write agent without uploading anything. Changing the selection, original agent, or classification clears the preview. **Copy selected memories** then submits only that selection to the existing document importer. The daemon rechecks write scope and classification admission before creating evidence. Preview does not reserve access or promise a successful import.

The import preserves each selected export record, including its original ID, agent, author fields, source fields, and timestamps, as source evidence. Those fields do not become organization identity or restored semantic claims; the importing organization user is the recorded author, and Dreaming derives memory from the evidence. The original export and local workspace are never modified or deleted. Remove the resulting imported source through Sources to purge its evidence and derived state.

## Roles and teams

- **Admin** manages people, policy, agents, credentials, and audit. Admin does not include the `classify` permission.
- **Operator** has operational permissions without organization administration.
- **Member** can remember, recall, modify, forget, recover, and work with documents.
- **Readonly** can recall.
- **Compliance** is an additional flag, not a role. It adds `classify` and `audit`; it does not bypass classification audiences.

Groups are teams. The Teams page's empty state walks new owners through creating a team, adding members, and creating a team agent. An organization administrator creates the team; its owners manage membership and shared agents. Team owners can add members and use **Create team agent** directly on their team's page. A team always keeps at least one owner: removing or demoting its last owner is refused until someone else is made an owner, or the team is deleted. SSO-synced teams can appear automatically.

A role says what someone can do; teams decide which shared agents they can do it in. Settings names permissions in plain words: **Read memories** (`recall`), **Save memories** (`remember`), **Edit memories** (`modify`), **Forget memories** (`forget`), **Restore memories** (`recover`), **Add documents** (`documents`), **Connect tools** (`connectors`), **See diagnostics**, **See usage**, **Administer** (`admin`), **Read the audit log** (`audit`) and **Classify** (`classify`).

### Who can use an agent

| Agent | Who can use it |
|---|---|
| The organization agent | Every active person. It needs no team. |
| An agent for everyone | Every active person, through the built-in **Everyone** team. |
| A team agent | Everyone in its team. |
| A personal agent | Only its owner. |
| An imported organization agent or a legacy agent | Administrators, and only when they name it. |

An agent classification narrows this further: people outside the classification's audience cannot see the agent at all.

**Everyone** is a built-in team that always contains every active person. People join it when their account is created (claim, conversion, invitation or SSO sign-in) and when they are reactivated, and leave it when they are offboarded. Nobody can rename or delete it or change its members by hand; those requests return `409 everyone_team`, and it cannot be mapped to an identity-provider group. An agent for everyone is an ordinary team agent owned by Everyone, with its own memories: every active person can read and write through it, and people who join later get it automatically. An organization can have any number of them, such as a support bot and a docs bot. Only administrators create them. Its team id is `everyone`.

The organization agent is different. It is not a shared agent with its own memories: reading through it reads every agent's material your classifications allow, and in the `personal` agent model writes addressed to it land in your personal agent. There is exactly one, and it stays as it is.

In Settings → **Agents**, **New agent** asks who will use it: everyone in the organization (offered first, to administrators), a team, or only you. Choose an existing team or **New team…** to create the team and the agent together. Each agent opens a page that lists everyone who can use it, what their role lets them do there, and why (for example "Through Platform"). **Give access** adds a person to the agent's team, and **Remove** takes them out of it; both say which other team agents the change affects. **Remove** never removes a team owner: it is refused with a message pointing to the team page, where you change their role first. The page also shows the agent's team, classification and bound keys, and **Check someone** explains in one sentence why a person can or cannot use it.

Each person in **People** opens a page with their role and what it allows, their teams, every agent they can use and why, the classified material they can read, and their devices and keys. Change their role, add them to a team or offboard them from that page. **Access** answers the same questions for anyone, including compliance users who cannot manage people.

These are daemon operations: `GET /api/org/agents/:id/access`, `POST /api/org/agents/:id/access` with `{ "userId" }`, `DELETE /api/org/agents/:id/access/:userId`, and `GET /api/org/access/:userId/agents/:agentId`. Viewing requires admin or compliance; changing access requires an administrator or an owner of the agent's team. Grant and revoke apply only to team agents and return `409` with `everyone_has_access` (the organization agent and agents for everyone), `personal_agent`, `administrators_only` or `not_through_team` otherwise. To take an agent for everyone away from one person, offboard them or move the agent to another team. An agent you cannot see answers every one of these routes exactly like an agent that does not exist.

Any member of a group may act through that group's team agent. Group owners may manage membership using a signed-in session with `modify`; connector keys and key-derived sessions cannot use group ownership to change membership, create team agents, or issue shared keys. Administrator actions also require the credential’s `admin` permission. When an identity provider manages a group, manual membership changes return `409 managed_by_idp`.

## Agents and attribution

The default agent model is `personal`:

- Reads default to the organization agent. A new instance uses `default` as its organization agent; a converted personal workspace gets a separate organization agent, because `default` stays your private agent. `whoami` reports it as `organization.agentId`.
- Writes default to your personal agent.
- A write addressed to the organization agent is filed in your personal agent instead.
- You may act through your personal agents and the team agents whose groups you belong to.
- Archived agents cannot receive writes.

The `single` agent model stores default writes in the organization agent. Administrators choose the model and whether personal-agent self-service is allowed under organization settings.

Connector keys bind an agent. A different agent in a request body, query, session key, or `x-signet-agent-id` is rejected, not silently substituted. Conflicting request aliases return `400 agent_conflict`. The daemon records the user from the credential, not a submitted author or actor header. The `x-signet-agent-id` response header on memory capture reports the agent actually used.

Hook session operations check the agent-scoped stored session and its project, including after a daemon restart. A session's project is fixed when it is created and is never retagged. A later hook may send the same project or a path inside it, such as a subdirectory `cwd` after resuming; the session keeps its stored project. Any other project is refused with `403`. Project-limited credentials cannot stop, clear, remember into, or finalize another project's session; an ended session returns the same denial as an open one. They also cannot touch a session that has no project, whether it is stored or only live in presence; such sessions are hidden from their presence lists as well. The agent's unrestricted credentials keep access to those legacy sessions, and Signet does not guess a project for them.

A project-limited credential always writes into a project. When a request names none, a credential bound to one project uses that project; this covers remembers, documents, saved aggregate recall answers, compaction summaries, and new hook sessions. A credential bound to several projects must name one and otherwise gets `403 project is required for this credential`. A project outside the credential's list gets `403 project_not_permitted`.

Session keys are namespaced by agent. Another agent's live session key behaves exactly like an unused key: the same status, body, and side effects, with a separate session created for the caller's agent. Cross-agent session inspection, presence lists, and presence streams use the same stored-session check. Sessions the caller cannot read are omitted from lists and counts, and inspecting one returns the same `404` as a session that does not exist. Transcript capture job status follows the same rule. A message or session inspection that names only a session key resolves within the caller's own agent. To reach another agent's session, name that agent too (`toAgentId` with `toSessionKey`, or `target_agent_id`); the caller's presence visibility must allow it, and otherwise the reply equals the one for an unused key. Naming only `toAgentId` still delivers durably to that agent. Removing presence with `DELETE /api/cross-agent/presence/:sessionKey` requires an explicit `agent_id` in organization mode and returns `400` without one; it never falls back to a default agent. In local mode a removal without `agent_id` removes that key for every agent, as before.

## Authentication freshness

Signet reuses validated identity metadata in bounded process memory. Role and group changes, deactivation, credential rotation or revocation, and ancestry changes invalidate that metadata before the mutation is acknowledged. They take effect on the next request, without a revocation TTL. Expiration is still checked against the current clock. An owner restart invalidates earlier entries, and an unavailable owner cannot authorize requests from cached metadata. Memory visibility and classification checks are never served from this cache.

Last-use timestamps are observational, not proof of authorization. They are coalesced in memory and flushed about once a second through maintenance admission, in turns of at most 128 rows with a 20-ms admission budget. The buffer holds at most 2,048 pending IDs plus one in-flight batch; saturation rejects new observation admission rather than growing without limit. Shutdown, owner replacement, or a failed flush can lose buffered timestamps, and a failed flush is logged. Timestamps may lag while the owner is busy. Credential expiration changes, revocation, source evidence, and authored audit events remain synchronous durable operations. Request rate-limit windows remain bounded in process memory and reset on restart; durable credential-issuance quotas still use their durable audit records.

## Generated session context

Repeated session starts can reuse a rendered generated head inside the database owner. Entries are keyed by the agent and the reader's effective scope, including active classification fences; readers with different visible content never share a cached head. The cache retains only the filtered result, not the unscoped projection or source bodies. Projection changes, visibility changes, and changes to cited evidence invalidate affected entries before the owner acknowledges them. Revocation has no cache TTL. Owner restart drops the cache, and oversized heads are read without caching. Authored memory files keep their existing preservation rules.

## Provision a connector

1. Start a CLI or desktop sign-in with `POST /api/auth/device/start`.
2. Open the returned verification URL and approve its user code while signed in.
3. Poll `POST /api/auth/device/token` no more frequently than the returned interval.
4. Use the resulting user session to call `POST /api/auth/connector-keys` with `harness` and `deviceId`, and optionally an agent.
5. Store the returned secret in the client's credential store. It is shown once; never put it in harness configuration, command arguments, or a repository.

A connector key binds one agent. Without one it uses your default write agent, normally your personal agent. To have a harness use an agent for everyone or a team agent, pass it on the device: `signet connect codex --agent "Support bot"` (an agent's name or ID; `signet agent list` shows the agents you can use, and `usedBy: "everyone"` marks agents for everyone). If several agents you can use share a name, the command lists their IDs and asks for one. **Connect a device** in Settings offers the same choice and adds `--agent` to the command it shows. Run it again to change the agent. Harnesses that read one key per installation use one agent at a time; see [Convert a workspace](/cli/operations/) for harnesses bound to several agents.

Connector keys grant `recall`, `remember`, `documents`, and `modify`, limited by their user's permissions. They expire after 30 days by default. An eligible key renews silently while its issuing CLI or desktop session remains renewable. Device-approved sessions use the organization’s refresh lifetime (30 days by default), independently of the approving browser session’s expiry or revocation. The approval limits permissions and scope, not lifetime. Revoking the device session or device still ends its access. Signing out does not revoke connector keys. Revoke the connector key or its device to stop capture.

Personal API keys choose a subset of their user’s permissions and an explicit expiry no more than 365 days after issuance. Existing keys are not shortened. Shared-agent keys require the credential’s `admin` permission or a signed-in owning-team owner with `modify`. Shared keys must identify their agent. Effective-access inspection requires `audit` as well as the administrator role or compliance authority. Session, device, and key management requires an interactive session or the credential’s `admin` permission.

### Transcript snapshot uploads

A connector must read its transcript on the caller; an organization daemon cannot open a caller's file path. The existing session-end upload flow also accepts turn snapshots. Its declaration includes `boundary: "turn" | "final"`, `baseOffset`, and `baseSha256`, alongside the size and SHA-256 of the uploaded delta. The 256 MiB limit applies to the resulting complete snapshot, not just the delta.

A turn snapshot durably captures the uploaded prefix without ending the session. A final snapshot captures the last prefix and ends the session. Acknowledgments include `transcriptOffset` and `transcriptSha256` for the complete captured bytes. Identical retries return the same durable receipt.

The TS and Python transports save the acknowledged offset and hash atomically in the connector's private state directory, separately for each target origin, agent, and session. Later snapshots send only new bytes. Missing or corrupt acknowledgment state starts with a full snapshot. If delivery stops after upload but before acknowledgment, the durable outbox resumes the same upload and receipt instead of retransmitting accepted bytes. Local-mode hook path payloads are unchanged.

Prompt recall waits only for durable evidence admission, never for transcript materialization. Materialization continues through the daemon's capture owner even when the semantic pipeline is disabled. A failed admission is reported in the prompt response's warnings; recall remains available. Clear/reset waits for admitted prompts in the preceding matching harness/project session before reporting completion, even when the new session has a different key.

Canonical captures run single-flight for each agent and session, including the transcript projection. The owner admits at most four concurrent callers per session and 128 overall. An already covered snapshot shares its committed result. A queued capture has two seconds to start; expiration removes it without a late write. Saturation returns HTTP 503 with `reason: "transcript_capture_queue_full"`; a queued deadline returns `reason: "transcript_capture_queue_deadline"`. Both include `retryable: true` and `Retry-After: 1`, as does the upload `busy` response. Uploads return `busy` when a principal already has eight open uploads or four chunk transfers in flight, or when the daemon has sixteen transfers in flight. Assistant captures wait until their session's already-admitted prompt turns are committed to the canonical transcript and the session transcript before proceeding. A clear boundary waits only for its own session and the one session it completes, never for other sessions in the same project. Neither waits for a turn that cannot make progress: a quarantined turn, or one whose retries are exhausted, leaves a synthetic gap record (`"synthetic": "capture_gap"`) at its place in the canonical JSONL, later turns follow it, and a requeued capture fills that position with the turn. The gap never appears in the session transcript, search, recall, or Dreaming. A live session's turns become searchable as transcript artifacts once the session goes idle: about two seconds after an assistant reply, 30 seconds after a prompt that gets no reply, and at most 60 seconds after the first unindexed turn while the session stays busy. Session end indexes the session as before. Search can therefore lag the newest turns by that interval. Pending indexes are durable and resume after a daemon restart. At most 32 live turns per session and 128 per agent are in progress at once; turns past those limits are still recorded, in order, and start as earlier ones commit. They are consumed only after canonical evidence and its projection commit. Stuck turns do not count toward those limits; a session with 32 or more of them is reported as `stuckSessions` in the transcript diagnostics. The only hard limit is 64 MiB of queued turn text per agent. A turn past it is not captured: the hook answers with `captured: "dropped"`, the transcript keeps a `[signet: turn not captured (backlog full)]` gap at its place, and the turn is counted as `dropped`. Each user sees these counts for their own captures in `GET /api/status` and on Home, without the `diagnostics` permission.

The daemon checks the agent-scoped base before reserving space for the delta, and checks it again when committing the snapshot, capture job, and receipt. A changed base returns HTTP 409 with `reason: "transcript_base_mismatch"`; rejection releases the reservation in the same owner transaction and purges the staged bytes in bounded batches before the response returns. Retry once with `baseOffset: 0`, the empty-byte SHA-256, and the complete current transcript. Before a session has ever been finalized, this can replace its transcript rather than append incompatible history. Finalized history remains append-only permanently, including after a resumed turn reopens the session. Uploads remain bound to the original principal, credential, agent, harness, and session. A turn after finalization or idle settlement returns non-retryable HTTP 409 `session_closed`, unless its base is exactly the closed head. A resumed session sends such a turn; the daemon appends it and reopens the head. When the closed transcript held hidden memory context, that exact delta gets `transcript_base_mismatch`, and the full-snapshot retry is accepted only if its canonical form, with hidden context removed, extends the stored transcript turn for turn. The daemon then appends it and reopens the head. The comparison streams the staged upload and the stored transcript outside the commit transaction, so its memory is bounded by the longest transcript line rather than the transcript size, and other requests keep running while it proceeds. The commit only checks that the head and stored transcript did not change in between. At most two comparisons run at once and up to eight more wait in a queue; one principal can hold at most four of these slots. Time spent waiting does not count against a comparison. A running comparison has no total deadline: it continues while it makes progress and stops after 30 seconds without progress. A comparison that cannot be admitted returns retryable HTTP 503 `transcript_capture_queue_full`. One stopped by the progress timeout, by a concurrent change to the stored transcript, or by daemon shutdown returns retryable HTTP 503 `transcript_capture_queue_deadline`. Both keep the sealed upload for redelivery. Retrying has a terminal end only for comparisons that ran and failed: after three admitted comparisons of the same upload stall or see the stored transcript change, the delivery ends with non-retryable HTTP 409 `transcript_comparison_unavailable`. The upload is discarded, its reservation released, and the receipt records the failed capture, so redelivery returns the same 409. Refusal by admission and shutdown never count toward that end, however long the daemon stays busy or down; the sealed upload stays retryable until the 24-hour sweep reclaims uploads that were never delivered. The failure count is held in memory, so a restart starts it again. A JSON transcript record longer than 32 Mi characters cannot be compared and ends the same way with non-retryable HTTP 413 `transcript_record_too_large`. Completed stored evidence is compared even when the session has no upload head, for example an imported transcript, so a full snapshot cannot silently replace it. A stored transcript without a recorded content hash is hashed during the comparison and again at commit, and the commit records that hash. A full snapshot that would rewrite finalized evidence returns non-retryable HTTP 409 `transcript_rewrite_on_closed_session`; the stored transcript is unchanged, the upload is discarded, and the receipt records the failed capture. Clients stop delivering that snapshot and keep their acknowledged offset.

An upload that has not been delivered expires two minutes after its last declaration or chunk, whether or not any bytes arrived. Expiration releases the unreceived part of the reservation in the same transaction, purges staged chunks in bounded batches, and then releases the rest. Each principal can reserve at most one 256 MiB snapshot plus chunk overhead across all undelivered uploads; declarations exceeding that budget return retryable `busy`. Expiration runs on access, new declaration, or maintenance. Staged bytes and their capacity reservation are released when canonical capture commits, including turn-only sessions. The head retains the acknowledged hash and offset. Pending snapshots reference their predecessor's chunks rather than copying their base. A later delta uses canonical evidence as its base when those bytes match; normalization or removed hidden context can require full-snapshot recovery instead. Receipts are reused only for the current head, so repeating an earlier full snapshot after a rewind is processed again.

The owner settles idle hook heads during the daemon's 15-minute maintenance sweep. The default idle TTL is 12 hours. Set `SIGNET_HOOK_HEAD_IDLE_TTL_MS` before starting the daemon to choose an integer duration from 1 through 604800000 milliseconds (seven days). Settlement closes the head and finalizes retained canonical evidence, clears staging, and releases reservations. Failed captures retain their uncommitted staged evidence and reservation until recovery or explicit session purge; idle settlement never discards evidence that has not committed.

## SSO

Configure OIDC through organization settings with `issuer`, `clientId`, `allowedDomains`, and optional `scopes`, `groupClaim`, and `groupMap`. Store the client secret in Signet Secrets first, then set `clientSecretRef` to that secret's name. Never put a client secret value in settings.

Register `<publicUrl>/api/auth/sso/callback` with your identity provider. Signet uses PKCE, one-use state, and nonce validation. State expires after ten minutes. It validates the identity token's signature, issuer, audience, and expiry. Joining requires a verified email address in an allowed domain. Accounts are linked by issuer and subject; an existing account with the same email, in any letter case, is not silently linked, and the sign-in is refused instead of creating a second account.

An allowed-domain user can join on first sign-in. Mapped identity-provider groups synchronize during sign-in, including removing stale provider-managed memberships. Manually managed memberships are retained. The identity provider is authoritative for the memberships it manages: sign-in removes a provider-managed membership the provider no longer lists, even when that person is a team owner. Everyone is never synchronized from a provider.

Signet rejects disabling password login until an OIDC provider is configured. New or changed local-account passwords require at least 12 characters and use 600,000 PBKDF2 iterations. Existing passwords are not rewritten or rejected for their length and continue to verify using their stored iteration count. Login throttling is per account and client IP, with an additional per-IP limit; an attacker cannot exhaust a username-wide bucket for other networks. Unknown accounts return the same invalid-credential response. Device-start accepts at most 20 requests per client IP and 100 globally per minute, in addition to the 1,000 outstanding-authorization limit.

Keep password login enabled until SSO is working. `requireSso` prevents password sign-in. Changing authentication policy does not revoke existing sessions; use session or device revocation when needed.

## Agents and API keys from the CLI

Against an organization, `signet agent list` shows each agent's owner IDs and `canActAs` result. `signet agent add notes` creates a personal agent without scaffolding local files; `signet agent add payments --team <group-id>` creates a team agent. `signet org agents create payments --new-team Payments` creates the team and its agent in one step, and `signet org agents create "Support bot" --everyone` creates an agent for everyone. `signet agent use <name-or-id>` changes your default read agent. An agent-target classification also hides the agent’s identity from callers outside its audience: agent lists, the switcher, preferences, upgrade inventories, and MCP views omit it. By-ID access returns the same `404 not_found` as an unknown agent, including for administrators. A newly hidden default read agent falls back to a visible organization agent, or no default when none is visible. User-directory agent references become null, bound-key inventories omit hidden agents, and saved upgrade previews containing hidden agent identities are absent from job and MCP views. Writes still default to your personal agent.

Administrators can rename with `signet agent set <name-or-id> --name <new-name>`, archive with `signet agent remove <name-or-id>`, and transfer with `signet agent transfer <name-or-id> --user <user-id>` or `--team <group-id>`. Transfer changes ownership, not evidence authorship. Local read policies do not apply in organization mode. Organization agent purge is not yet available through the CLI; it refuses without changing local files.

A key may mint child keys only within its existing permissions, agent, project, and expiry limits. Child expiry is capped at the parent's expiry. Revoking a key also revokes its descendants, and every request validates the live ancestry. Keys created directly by interactive sessions have no parent-key dependency. On upgrade, parent links recover from retained key-creation audit events; lineage cannot be reconstructed after those events have been deleted.

In desktop organization mode, create API keys, shared-agent keys, and invitations from the browser dashboard or the CLI. The main-process proxy refuses credential-issuing requests from the renderer; existing key lists and revocation remain available.

`signet api-key create --name CI` creates a personal key using your permissions and a 30-day expiry. Restrict it with `--permission recall remember`, or set `--expires-at <ISO timestamp>`. `--agent <id>` requests a shared-agent key, which the daemon allows only for administrators or the owning team's owner. `signet api-key list` lists your keys; `--all` requires admin. Revoke by ID with `signet api-key revoke <id>`. The secret is printed once; JSON creation also prints a warning on stderr. List responses never include secrets.

## Organization commands

The CLI resolves its target once: `--url` or `--local`, then `SIGNET_DAEMON_URL` and credentials, then the stored `daemon.url` from login. `--org` requires an organization target. `--local` ignores organization credentials and selects the loopback daemon. Switching targets does not rebind connected harnesses. Explicit remote HTTP targets are allowed, including LAN and tailnet origins. HTTP sends API keys and session tokens in clear text; use HTTPS or an encrypted private tunnel whenever possible. The SDK and CLI print one warning per process for a non-loopback HTTP target, without printing credentials. Requests refuse implicit redirects, so Authorization is never forwarded to another origin. An environment API key does not follow an explicit `--url` to another origin unless `SIGNET_DAEMON_URL` names that origin.

Only explicitly supported daemon-backed commands run against a remote target. Memory search and listing, session search and listing, source listing, Dreaming status, and staged transcript uploads use the selected instance. Local skill and source configuration, session mutations, Dreaming management, updates, and desktop management refuse before their actions run. Pass `--local` or run those operations on the instance host. Existing JSON memory commands use the selected instance and accept a global `--agent` override; omitted agent selection is resolved by the daemon under your identity.

Remote streaming requests use the selected instance and its resolved credential; they never fall back to the local daemon. `signet pause` and `signet resume` (also under `signet daemon`) control the organization's pipeline through authenticated API calls and support `--json`. They require an administrator without agent or project restrictions. Remote operator commands (`restart`, `repair`, and `embed`) use tracked daemon operations; portable bundle import/export transfers evidence through the selected instance. Organization imports require an explicit `--agent`.

Administrators can use:

```bash
signet org users list --json
signet org users invite --email bob@example.com --role member --team grp_engineering --json
signet org users role usr_bob readonly
signet org users deactivate usr_bob
signet org users deactivate usr_bob --mode transfer --transfer-to usr_alice --confirm --wait
signet org users reactivate usr_bob
signet org teams list
signet org teams create payments --description "Billing and payouts"
signet org teams add grp_payments usr_bob --role owner
signet org teams remove grp_payments usr_bob
signet org teams show grp_payments
signet org teams rename grp_payments billing
signet org teams delete grp_payments
signet org access usr_bob --json
signet org agents create "Payments bot" --team grp_payments
signet org agents create "Research assistant" --new-team Research
signet org agents show agent-123
signet org access explain usr_bob agent-123
signet org access grant usr_bob agent-123
signet org access revoke usr_bob agent-123
signet org jobs job_id --json
signet audit --actor usr_bob --action user.deactivated --since 2026-11-01T00:00:00Z --json
```

Use server IDs for users and teams. Deactivation prints a plan unless `--confirm` is supplied. `--wait` follows the job for up to five minutes; a timeout does not cancel server work. Inspect its job ID before retrying.

`signet org access` and the person, agent and **Access** pages answer only within what you can read yourself. An agent or classification whose audience you are not in never appears there, not even as a count, so a person's access looks the same to you as if it did not exist. Ask someone in that audience to check it.

`signet classify memory:<id> --agent <agent-id> --as HR --wait` previews readable impact before submitting a classification job. Targets also accept `session:<key>`, `source:<id>`, and `agent:<id>`. `--json` returns the preview, job ID, and terminal job when waiting. Without `--json`, the preview is printed before dispatch. Classification authority and audience visibility are checked by the daemon, not inferred by the CLI.

Classification jobs checkpoint after each owner turn and resume after a restart. Each turn admits at most 1,024 changed rows and stops starting new row or evidence-closure work after 20 ms. Agent-wide apply preserves existing labels and visits every content table behind the whole-agent visibility fence; completing the job publishes the fully labeled agent. Other targets and removals keep each evidence closure and its index moves atomic. Interactive work uses the owner's foreground queue between turns, with up to 32 foreground jobs before the next queued maintenance turn so maintenance also makes progress. After a foreground request finishes, queued maintenance waits up to 15 ms for the next request of the same interactive chain; maintenance still gets a turn at least every 250 ms. Within the foreground queue, read-only SQL queries can pass corpus operations in bursts of eight; a waiting corpus operation gets the next turn after each burst. Active operations are not preempted. A single atomic closure larger than the row budget fails explicitly with `classification_fanout_budget_exceeded` instead of blocking the owner or publishing a partial closure. Inspect the durable job before retrying; a failed apply keeps its visibility fence. Job reads report classification progress only as `{"done": boolean}`: row counts and cursors would count material the reader may not see.

Classification never leaves a superseded memory pointing at a successor its readers cannot see. A memory can only be superseded by one that all of its readers can read, so superseding public material with HR material is refused with `supersede_narrows_audience`. Classifying an existing successor detaches the link instead: the predecessor becomes current for everyone, and the successor's history keeps a `supersede_detached` record that only its audience can read. Removing the classification restores the link. Upgraded organizations detach existing narrowing links in a background repair. See [Supersede audiences](/api/#supersede-audiences).

Authorized classification maintenance can move existing material into an audience the caller does not belong to. This does not grant read access or allow new evidence to be written into an unreadable destination.

`signet status` against an organization starts with its name, your identity, default read agent, and credential expiry. `signet dashboard` opens the selected instance through a short-lived one-time handoff in the URL fragment, never a bearer token. The browser exchanges it for cookie authentication. `--non-interactive` refuses browser sign-in and dashboard opening; credential resolution refuses keychain access instead of prompting. Environment credentials and protected credential files remain usable for scripting.

`signet classification list` shows definitions visible to your identity. Compliance users see every definition, here and on the **Classifications** page, so they can manage them; seeing a definition does not let them read the material it covers. Compliance users can create a definition with `signet classification create HR --audience group:<group-id> user:<user-id>` and replace its audience with `signet classification audience <classification-id> --audience group:<group-id>`. These commands do not grant the caller classification access automatically.

Agents can use MCP tools `signet_org_access`, `signet_org_audit`, `signet_org_job`, and `signet_classify` (including `preview: true`). `signet_org_access` takes a `userId` for everything a person can reach, an `agentId` for who can use an agent, or both for one explanation. They call the same HTTP operations and retain the caller's permissions and scopes; forbidden responses never fall back to local access.

Classification definition reads (`GET /api/classifications` and `GET /api/classifications/:id`) include `audience` and `appliers` arrays with `{ kind, id, displayName }` only when the caller has classification-management authority. Other readers keep the existing definition shape. Classification definitions outside the caller's visibility remain absent from lists and return `404` when requested directly.

## Server tasks

Organization administration does not grant access to the instance host. Host features are server-only by default. A network request receives `403` with reason `host_operation_local_only` unless the server operator has allowed its feature. Loopback TCP and headers claiming a local principal are not exceptions. Undeclared routes fail closed.

On Unix, the daemon also serves its routes through a private socket. Its directory is owned by the daemon's OS user with mode `0700`; the socket has mode `0600`. The path is `$XDG_RUNTIME_DIR/signet/<workspace-hash>.sock`, or a short path under the temporary directory when the runtime path is too long or unset. Unsafe directories and occupied sockets are refused. The daemon removes a verified stale socket before binding and removes its socket on shutdown. `/health` reports `localEndpoint` as an available path or an unavailable reason.

The host CLI automatically uses an owned socket for its local workspace, including a workspace selected by `--path`. An explicit `--url`, `SIGNET_DAEMON_URL`, or configured daemon URL uses TCP instead; only an explicit `--socket` overrides that choice for a loopback target. Use `--local` when a remote organization is your usual target, `--socket <path>` to select a socket explicitly, or `--no-socket` to force TCP. Remote targets never use a local socket. `signet daemon status` reports the transport for an organization host. The socket is unavailable on Windows, so host tasks there require stopping the daemon. Signet does not substitute privileged TCP access.

The socket refuses any request carrying `Forwarded`, `X-Forwarded-*`, `X-Real-IP`, or `Tailscale-*` headers with `403 proxied_local_socket`, so it can never be the target of a reverse proxy or `tailscale serve`. It also checks the connecting process's user (`SO_PEERCRED` on Linux, `LOCAL_PEERCRED` on macOS) and refuses any other user with `403 local_peer_refused`. The socket needs the Bun runtime the daemon ships with; elsewhere it reports itself unavailable instead of running without the check.

Socket requests have the `local` principal and administrator permissions, with host operations enabled. Audit events record the OS uid and username. Agent-targeted operations still need `--agent <id>`; the host identity never becomes `default`. Content reads still enforce classifications. Being the server operator does not make the local identity an audience member.

### Allow a feature remotely

Run these commands on the server while its daemon is running:

```bash
signet --local org remote-features list
signet --local org remote-features allow git.sync
signet --local org remote-features deny git.sync
```

Changes take effect immediately and survive a restart. Invalid or unsafe `remote-host-features.json` disables every remote feature without preventing boot; `/health` reports `remoteFeatures: invalid(reason)`. Local mode ignores this file. Only the private socket can change the policy. Organization administrators can inspect it remotely, and the dashboard's organization health view shows it read-only with the host command to copy. Using an allowed feature remotely requires an unrestricted human administrator's device or SSO session with the `admin` permission. Direct API keys, all key-derived sessions (including unbound administrator keys), and agent- or project-bound sessions receive `403 host_operation_local_only` for workspace-global host features. It does not elevate a member or bypass classification. Remote feature calls appear in the organization audit log.

Features are grouped by capability:

- `sources.github`, `sources.filesystem`, and `sources.discord`: repository, Obsidian/filesystem connector, and Discord host integrations.
- `git.sync`: Git status, configuration, pull, push, and sync.
- `plugins.manage`, `skills.manage`, and `graphiq.manage`: installed plugin/skill management and managed GraphIQ status, installation, removal, and updates.
- `secrets.providers`: installed Bitwarden and 1Password integrations, not arbitrary secret command execution.
- `inference.local`: host-backed inference, model discovery, and provider sign-in.
- `harness.repair`: host harness inspection, configuration, repair, reinitialization, and Codex-native notes.
- `config.apply`: the bounded operator-settings sections. Remote `POST /api/config` accepts the same section payloads as operator settings, not raw configuration files or authentication changes. Raw host configuration stays on the socket.
- `daemon.update`: update checks, settings, and managed updates.

### Always server-only

No feature can enable these over the network:

- `POST /api/secrets/exec`, `POST /api/secrets/:name/exec`, and `GET /api/secrets/exec/:jobId`.
- `POST /api/troubleshoot/exec`.
- Server-path imports through `POST /api/sources/import`; upload file bytes instead.
- Hook requests containing `transcriptPath` or `transcript_path`; use inline content or staged uploads instead.
- Arbitrary project-path indexing through `POST /api/graphiq/index`, direct GraphIQ MCP code tools and their aliases, and native directory/file pickers.

The separately supervised `POST /api/org/operator/restart` retains its existing supervisor verification. It never falls back to an unsupervised host command. Scoped repairs, embedding backfills, evidence uploads, and organization settings continue to use their existing daemon owners. Personal/local mode retains its existing authorization behavior.

## Harness transcript capture

Organization connectors read transcript files on the caller and send bytes, never host paths. Turn snapshots keep a session open; final snapshots close it. Acknowledged offsets and hashes are stored atomically per target, agent, and session. Later turns upload only new bytes. A changed base gets one full-snapshot retry; missing or corrupt caller state also sends a full snapshot. Lost acknowledgments resume the existing upload instead of duplicating evidence. Personal/local path payloads are unchanged.

Each integration owns its event mapping. Shared capture code applies the supplied mapping without importing another harness's lifecycle data. Explicit Signet final reasons are `clear`, `session_shutdown`, and `stale-session-sweep` for lifecycle-capable connectors; these are not claims of native callbacks.

| Connector | CLI session-end event | Turn boundary | Final boundary |
| --- | --- | --- | --- |
| Claude Code (`claude-code`) | `SessionEnd` | `Stop` | `SessionEnd`, `prompt_input_exit`, `clear`, `resume`, `logout`, `other`, `bypass_permissions_disabled` |
| Codex (`codex`) | `Stop` | `Stop` | Explicit Signet final reasons only |
| Muse Code (`muse-code`) | `Stop` | `Stop` | Explicit Signet final reasons only |
| Kimi (`kimi`) | `SessionEnd` | None | `SessionEnd` |
| Hermes Agent (`hermes-agent`) | `on_session_end` | Existing live-turn recording | `on_session_end`, even without a textual reason |
| OpenCode (`opencode`) | None | `session.idle` | `session.deleted` |
| OpenClaw (`openclaw`) | None | `agent_end` | Explicit Signet final reasons only |
| Pi (`pi`) | None | Existing live prompt recording | `session_shutdown`, `session_switch`, `session_fork` |
| Oh My Pi (`oh-my-pi`) | None | Existing live prompt recording | `session_shutdown`, `session_switch`, `session_fork`, `session_branch` |
| Forge (`forge`) | None | No lifecycle hook emitter | None |
| Gemini (`gemini`) | None | No lifecycle hook emitter | None |
| Unreal (`unreal`) | None | No lifecycle hook emitter | None |

Pi's switch/fork handling captures the old session as final before refreshing the destination session. Those event names remain compatibility inputs for older Pi releases; current upstream emits `session_shutdown` before replacing the session runtime. Oh My Pi's switch/branch callbacks capture the previous session file after replacement; `session_branch` is not a Pi event. Its `session_fork` mapping remains a compatibility input. Codex, Muse Code, and OpenClaw have no verified native final callback; explicit Signet finalization remains available.

Snapshots are evidence, not automatic semantic claims. Prompt injection remains entity-based: Dreaming must derive supported claims before they appear as semantic context. Explicit recall can retrieve readable transcript evidence directly.

## Operator log feeds

`signet logs` (also `signet daemon logs`) reads a bounded snapshot from the selected organization. Use `--follow` to stream new events; Ctrl-C cancels the request, releases the server subscription, and exits cleanly. `--lines` accepts 1–500 events (default 50); `--level` and `--category` filter the feed. `--json` returns one JSON snapshot, or newline-delimited JSON when following, starting with a `connected` record. A stream ends after at most 60 seconds; it does not reconnect automatically. Authentication and permission failures are returned without reading local log files or starting a daemon. JSON log output is organization-only; existing local text logging behavior is unchanged.

Organization log feeds require both `admin` and `diagnostics`, without an agent or project restriction. `GET /api/logs` returns up to 500 recent operational events; `GET /api/logs/stream` uses server-sent events. Snapshot and stream opens share one audit event per principal per minute. Remote events contain only timestamp, severity, category, and an explicit redaction notice—not messages, request bodies, credential values, or other log metadata. Unattributed entries are visible only from the explicitly system-scoped categories `system`, `resources`, `system-pressure`, `startup-recovery`, `db-vacuum`, and `config-migration`, and only when they carry no data fields. Other entries need a subject agent and compartment that the reader can access. Hook and write logs inherit their admitted subject, including asynchronous work. Unknown or unresolved subjects fail closed. Subject-isolated bounded history prevents classified events from evicting public history. Local-mode logging is unchanged.

A stream ends after at most 60 seconds or the requested event limit (1–500, default 100). Each user can hold two streams, with 32 streams across the instance. Buffered data is limited to 64 KiB; overflow closes the stream. At most eight eligible events can await authorization; saturation ends with a terminal `log_capacity` event. Credentials and authority are rechecked every two seconds with a one-second owner deadline and again before each eligible event is delivered. Delivery also rechecks the subject agent's current ownership. Revocation, deactivation, permission loss, or a changed audience closes the stream with a terminal `scope_changed` event within five seconds. Cancelling the request or response releases its listener, timer, and capacity. The MCP tool `signet_operator_logs` reads the same bounded snapshot through HTTP authorization.

## Memory review filters

`GET /api/memories` accepts `author` (user ID), `team` (owning team ID), and `classification` (classification ID), together with the existing type, agent, and pagination options. Filters are combined before pagination in the read owner. `stats.total`, `stats.critical`, and `stats.withEmbeddings` describe only matching readable memories, not hidden material. Unknown and unreadable classifications both return no matches. Classified rows include `classifications: [{ id, name }]` only for audience members; unclassified rows and existing local responses do not gain that key. The MCP `memory_list` tool accepts the same filters.

## Classified imported material

Classification material enumeration (`GET /api/classifications/:id/items`) includes source IDs backed by readable imported transcripts, even when there is no artifact row. The same agent, project, and audience predicates apply before pagination; restricted callers do not receive inaccessible source IDs.

## Dreaming review metadata

Organization Dreaming status and pass responses include the system author (`{ kind: "system", name: "Dreaming" }`) and the owning `team` (`{ id, name }`, or `null`). A visible classified pass also includes `classifications: [{ id, name }]`. These labels come from the pass's inherited compartment and are returned only to its audience. Hidden passes remain absent without hidden counts or placeholder metadata. Local responses are unchanged. Metadata lookup is capped at 100 passes per request and rechecks the read scope inside the owner.

## User lookup for compliance

`GET /api/org/users/lookup?q=<name-or-email>` lets administrators and compliance officers find active people without granting the full user directory. Results contain only `id`, `displayName`, and `email`. Search is literal, case-insensitive, and requires 2–128 characters. Each principal may make 30 queries per minute; excess requests return 429 with `Retry-After`. Pages default to 20 people with a maximum `limit` of 50; pass the returned `nextCursor` as `cursor` for the next page. Agent- or project-restricted credentials cannot search this organization-wide directory. Queries are audited without recording the search text. `GET /api/org/users` remains admin-only. Agents can use the same operation through `signet_org_user_lookup`.

## Worker pause controls

Administrators without an agent or project restriction can call `POST /api/pipeline/pause` or `POST /api/pipeline/resume` with an empty JSON body. The daemon persists the setting before restarting its pipeline runtime; it survives a daemon restart. Repeating the current setting succeeds with `changed: false`. A failed runtime transition restores the previous configuration and runtime rather than reporting success. Start, completion, and failure events are audited. Pause/resume writers serialize under a bounded configuration lock and use the shared durable atomic-write helper. A symlinked configuration is refused with `config_symlink`; it is never followed or replaced. YAML formatting and unrelated settings are preserved.

Dreaming pass lists apply audience, agent, and project restrictions in SQL before paging. Pass records have no project ownership, so project-restricted credentials receive no passes. Optional author, team, and classification review metadata enriches admitted rows; missing metadata never silently shortens a page.

## Offboarding and audit

Deactivation is a dry run by default. `POST /api/org/users/:id/deactivate` returns a plan for `keep`, `transfer`, or `purge`; send `dryRun: false` to execute it as a tracked job. Keep retains evidence, transfer moves personal-agent ownership to another active person without rewriting the original authors or speakers, and purge invokes the evidence deletion owners. Purge publishes removed counts only after durable deletion and cleanup complete. Running jobs report their phase; an incomplete job does not claim completed removal counts. Pinned evidence or a derivation beyond the bounded batch can leave a job `incomplete`; inspect its readable residuals instead of assuming it completed.

Preview and purge both run through the deletion owner's planner under the actor's read scope. Unreadable rows stay untouched. When hidden material remains, only the initiating actor can read the purge job, which ends `incomplete` with reason `hidden_material_remains`. Its progress never contains hidden row counts or IDs; compartment-specific counts are confined to owner audit events visible to audience managers. Cold retention copies inherit the source memory’s compartment and author when copied, remain part of classification-owner relabeling, and are included in purge previews and residual checks. Derived memories with surviving evidence are retained, marked stale for recomputation, and detached only from removed evidence. A classification manager in its audience can use **Purge departed author's material** in the classification detail view to preview and purge a deactivated author's readable material in that classification. `POST /api/classifications/:id/purge-author` accepts `{ userId, dryRun? }` (preview by default); execution returns 202 with a tracked job ID. The MCP tool `signet_classification_purge_author` calls the same operation. Each preview and job is audited.

Offboarding previews use the deletion owner's planner, including copied memories and summary descendants, rather than a separate direct-row count. They include readable impact counts for memories, summaries, transcripts, artifacts, documents, active keys and sessions, and owned agents. The synchronous preview admits at most 1,000 reachable objects; a larger plan fails explicitly with `plan_limit` instead of returning a partial count. `ownedAgents` lists each readable agent and its transfer recipient. Counts respect the requesting administrator's agent, project, and classification scope: content outside an HR audience does not contribute, and no hidden totals are returned. Expired sessions without a valid refresh token do not count as active. Previewing is audited without deactivating the user.

Deactivation revokes credentials before returning. The next request from a deactivated user fails, including a previously valid connector request. Reactivation does not restore revoked sessions or keys.

Credential and administrative changes are audited with their transaction. Read events are buffered and flushed every two seconds; the buffer is capped at 10,000 events. Overflow is visible in status and an `audit.dropped` event. Audit queries require `audit`; exports use NDJSON. Administrators can configure audit retention.

CLI and desktop refresh retries survive a lost response or client crash for up to 24 hours, including daemon restarts. The old refresh token returns the same current pair until that pair is first used. An authenticated request with the new access token, or a refresh with the new refresh token, ends the grace; subsequent reuse revokes the session.

## Request safety and reverse proxies

JSON API mutations require `Content-Type: application/json` when a body is present; other media types return `415 unsupported_media_type`. Empty JSON bodies are accepted. Multipart source uploads (`POST /api/sources/import`), streamed import file uploads (`PUT` and `PATCH /api/sources/imports/:id/files/:id`), and the MCP transport use their own parsers and limits.

Open authentication mutations accept the daemon origin (including the browser-facing origin supplied by a trusted proxy) or `publicUrl`. Local and hybrid deployments also allow the development dashboard origins; team deployments do not. Other origins are rejected. Cookie names carry a per-instance suffix, so two Signet instances on one host keep separate sessions. Secure deployments use `__Host-signet_session_<suffix>`, `__Host-signet_csrf_<suffix>`, and `__Host-signet_oidc_state_<suffix>` cookies; HTTP loopback uses the names without the prefix. Cookie-authenticated mutations still require the CSRF header.

Open authentication endpoints are rate-limited by client address. Login allows five attempts per minute per username/client-address pair and 30 per username across clients. Device lookups and approvals also have signed-in limits. Configure `auth.trustedProxies` in `agent.yaml` with the IPs or CIDRs of your controlled proxies (empty by default). A trusted socket peer enables the rightmost untrusted `X-Forwarded-For` hop and forwarded protocol/host; otherwise these headers do not change addressing or origin, so clients share the proxy’s bucket. Require your proxy to replace incoming forwarding headers. Forwarded headers never restore loopback trust in hybrid mode. See [reverse proxy configuration](/auth/#reverse-proxies-and-browser-origins). Pending device flows are capped at 1,000 and expired flows are pruned. OIDC discovery is cached for five minutes.

## Upgrade an existing team workspace

This section is about hybrid or team workspaces that already had API keys and agents when they were claimed. A personal workspace uses [`signet org convert`](#convert-a-personal-workspace) instead.

Claiming does not delete or remap old data. In **Organization → Agents**, choose **Review upgrade**. Map existing agents to people, teams, or organization memory, assign or revoke unowned API keys, then set the legacy-key deadline. The daemon saves a dry run before anything changes. You can edit every mapping or cancel the draft until you confirm its exact revision. If the inventory changes, review a fresh revision rather than applying a stale plan.

Organization mappings, including unmapped agents, become retained organization stores. Their IDs, evidence, provenance, classifications, citations, and indexes stay in place; nothing is merged or rewritten. Organization reads include their readable material at query time, without bypassing classification audiences. Dashboard and CLI agent lists label them **(imported)** and show organization ownership. New organization writes use `default`; a retained store accepts only an administrator's explicitly targeted writes. It cannot become a default or personal write destination. Existing personal-mode write routing is unchanged. The older one-agent map API still restricts organization mappings to `default`.

Confirmation starts an audited, bounded daemon-owner job. The progress counter counts ownership, key, and deadline steps, not memories. Closing the wizard does not cancel confirmed work. Committed progress resumes after a daemon restart; a stopped job retains its completed steps and can continue with **Retry continuation** after its reported conflict is resolved. Completion reports the exact saved preview as the applied plan. Upgrades admit up to 256 legacy agents and 1,000 unowned keys, with one confirmed upgrade running at a time.

Existing API keys receive a migration grace period of fourteen days after claim. Assigning a key retains its permissions and bindings, bounded by its new owner's access; it cannot grant that owner write access to someone else's agent. You can revoke keys on confirmation or leave them unassigned until the displayed deadline. After the deadline, remaining unassigned legacy keys are rejected on their next request. A past deadline is shown as an immediate-expiry warning. The bootstrap administrator password remains usable. Legacy signed tokens do not authenticate after claim; replace them with user sessions or owned API keys.

## Tracked operator jobs

`POST /api/org/operator/jobs` accepts `action`, an optional `agentId`, and
`options`. Actions are `queue.requeue`, `queue.cancel`, `queue.prune`,
`embed.audit`, and `embed.backfill`. `options.tables` selects `memory`
(default), `capture`, or both. With `queue.requeue`, `capture` retries the
selected agent's quarantined transcript captures that the caller can read, within the caller's projects and classifications. `GET /api/diagnostics/transcripts?agentId=<agent>` reports how many there are (`capture.quarantined`). Queue changes require `admin`; embedding
audits require `diagnostics`. These organization operations are available to
administrators. A bound credential cannot select a different agent or project.
Reads and mutations exclude classifications outside the caller's audience,
including previews and totals.

The response is HTTP 202 with `{jobId}`. Poll `/api/org/jobs/:id` for durable
completion. The job and its audit events are committed with each owner batch;
acceptance is not completion. Queue repairs share the existing repair owner
implementation. Legacy unscoped repair endpoints refuse organization requests.
MCP exposes `signet_operator_job` and `signet_org_job`. Jobs outside your act-as reach are absent from lists; fetching one returns the same 404 as a nonexistent ID, including through MCP.

Admission reserves DB-owner maintenance capacity for non-operator work. At most eight operator owner requests are admitted globally and two per principal. Job starts also have a rolling one-minute budget of 20 per principal and 100 globally, including immediately completed dry runs. Excess requests return `503 busy` or `429 capacity` with `Retry-After`, never an internal error. Operator activity sweeps terminal job rows and operator audit events through the owner in batches of at most 100 each: retention is 30 days, with count targets of 1,000 finished jobs and 10,000 operator audit events. Lists also reap up to 100 orphaned or expired jobs per request. Existing backlogs converge across bounded sweeps; pending work is not deleted.

Embedding backfills resolve their active profile from the pinned database profile before fetching or committing vectors. Each provider response has a 10-second deadline and a 1-MiB body bound; cancellation remains attached until the body is consumed. The whole backfill has a 60-second deadline, including multi-item batches.

Queue actions default to a dry run, 20 rows, with a maximum of 100. Embedding
backfill defaults to a dry run through the API and selects at most 20 memories,
32 KiB each. It runs at most two jobs concurrently, with a 60-second deadline
and a 10-second deadline per provider request. It rechecks live user, credential,
agent, project, audience, source hash, and active embedding profile before writes.
An interrupted run reports `failed` after restart; unfinished coverage reports
`incomplete`, never success. Source contents and provider secrets are not stored
in job parameters. Scoped job reads omit the internal authorization snapshot.

`signet repair queue requeue|cancel|prune --wait --json` follows the remote job.
Without `--apply`, queue repair is a preview. `signet embed audit --wait --json`
and `signet embed backfill --dry-run --wait --json` use the same job interface.
Pass `--agent` to select an agent; backfill otherwise uses the personal write
default. Remote embedding-profile migrations remain host operations; run them
with `--local` on the instance host. A non-preview backfill that needs more than
one bounded batch reports incomplete coverage, so scripts must inspect its job.

## Supervised restarts

`signet restart --org --wait --json` requests a restart from the instance's
supervisor. An unrestricted administrator's device or SSO session is required;
API keys and key-derived sessions are refused. The daemon verifies its
own systemd service's main PID and control group, or its workspace-specific
launchd job's PID and `KeepAlive` setting. A daemon started directly refuses;
the CLI never tries a local restart instead.

`GET /api/org/operator/capabilities` reports whether a verified supervisor is
available. `POST /api/org/operator/restart` returns HTTP 202 with a durable job
ID. That response means accepted, not restarted. The old process records the
request before dispatch; the new process marks the job complete only after it
is listening. `--wait` tolerates the bounded connection interruption. An
unconfirmed dispatch remains incomplete. Requests, dispatches, and completion
are audited. MCP exposes `signet_operator_restart`.

## Organization doctor

`signet doctor --org --json` reports your identity, credential expiry, the
instance's database-owner availability, and estimated clock skew with its
round-trip uncertainty. It inspects local harness configurations for inline
keys and validates protected connector key files. Only connectors targeting
this instance are probed; other instances are never contacted. Recent 401/403
history is shown when your user session owns that connector key. Unavailable
history and incomplete local scans are labeled explicitly. No key value is
printed, no local daemon starts, and no local database is opened. Findings
include suggested fixes and produce exit code 2; authentication and permission
errors retain exit codes 3 and 4.

`GET /api/org/operator/doctor` requires `diagnostics` and audits the inspection.
It returns an explicit server timestamp and identity, not global content counts.
MCP exposes `signet_operator_doctor`.

## Exporting organization evidence

`signet export --org --output my-evidence.ndjson --json` exports your authored
memories, transcripts, and artifacts through your current agent, project, and
classification read scope. Administrators can select `--author <user-id>` or
`--all`; whole-organization exports require an unrestricted administrator and
still exclude classifications outside that administrator's audience.

Organization exports use NDJSON evidence records, not local workspace bundles.
They contain no regenerated embedding vectors or local identity/configuration
files. Without `--output`, records stream to stdout. File outputs use private
permissions, publish only after successful completion, and never overwrite an
existing file. A server-side terminal error, truncated record, cancellation, or
byte-limit failure exits unsuccessfully without publishing a completed file.
The default byte limit is 64 MiB; `--max-bytes` accepts up to 1 GiB. Individual
records are limited to 64 MiB and each request has a two-minute deadline.

Legacy local bundle imports remain refused against an organization. They can
otherwise overwrite author identity and restore derived rows without source
provenance. Use the classified document/transcript import API for source evidence;
do not stop the organization instance or open its database from a client.

## Hosting and joining

On the instance host, run `signet setup --host --local --public-url https://memory.example.com`.
Use `--path` for a separate workspace and `--port <port>` to select its listen
port. Port selection is resolved once: `--port` overrides `SIGNET_PORT`, then the
port in a loopback `SIGNET_DAEMON_URL`, then the default. A remote URL never chooses
its HTTP or HTTPS port for the host listener. A listener already using the port
makes setup fail before creating or launching a workspace; choose an unused
`--port`. Readiness must report the PID and workspace of the daemon just launched.
Without `--public-url`, the setup link uses that resolved loopback origin. Supply
`--public-url` for a reverse proxy's externally reachable origin; it does not
change the daemon's listen port. Host setup creates a team-mode workspace without
installing harnesses, starts that workspace's daemon, and checks the public URL
with its setup nonce. A mismatch or unreachable URL fails rather than silently
configuring SSO and device-approval links for the wrong host. Before rerunning
setup, stop that workspace's daemon through its service manager. `--host` refuses an
existing personal workspace; use `signet org convert` for that. Configure providers,
embeddings, and shared sources after claiming.

The command prints a setup URL and the one-time setup token separately; the token
is never put in the URL. A service-started daemon stores it in its private runtime
`setup-token` file instead of printing it into service logs. Claiming revokes the
token and removes that file. Keep team mode behind reverse proxies; do not expose
hybrid mode through an untrusted proxy.

Developers run `signet setup --join https://memory.example.com`. This invokes the
same device sign-in flow as `signet login`, without creating a local workspace,
configuring local inference providers, or starting a local daemon. `--device-code`
prints the approval URL instead of opening a browser. `--non-interactive` refuses
human approval and keychain prompts; use an already provisioned credential for
unattended commands instead. Connect local harnesses after signing in.

After sign-in, the CLI explains personal-agent visibility, shows the read and
write defaults, detects installed harnesses, and asks about each one separately.
An existing personal or other-instance connection is kept unless you explicitly
approve switching that harness. Nothing is imported automatically. In a pipe or
JSON mode, detection is reported without changing connectors; use `signet connect`
explicitly afterward.

The selected instance is saved as `daemon.url` in the client's
`~/.config/signet/config.yaml` (the Signet application-data directory on Windows).
Signing in does not create `~/.agents`, rewrite a personal workspace's `agent.yaml`,
or start local services. An existing workspace `daemon.url` remains readable for
compatibility until a client target is saved. Flags and environment credentials
still take precedence.

### A Signet for one person

An organization with exactly one active user and no pending invitation is a single-user Signet. `whoami` reports `organization.solo: true`. Settings works the same as for a larger organization: People, Teams, Agents and Access are always there. People shows **Just you so far** with **Invite someone** and **Create a team**, and you can create teams and team agents before anyone joins. **Devices & sessions** offers the commands for using Signet from your other devices.

To use it from your other devices, turn on **Settings → Devices → Remote access** in the dashboard on the instance host, or run `signet remote enable` there. Both call the daemon's remote access operation (`POST /api/org/remote/enable`), which accepts only the host's private socket or an administrator's browser session at a loopback address on that machine; remote sessions get `403 host_operation_local_only`. The daemon adds a `tailscale serve` HTTPS handler for the loopback daemon (or uses the public URL of your own HTTPS proxy, `--public-url`), sets `auth.trustedProxies` to loopback, proves the public URL answers over HTTPS with a one-time check through it, saves it, and returns `signet setup --join https://<host>.<tailnet>.ts.net` for the other device. It refuses while Tailscale Funnel is on, and it never replaces another app's `tailscale serve` handler (`tailscale_handler_taken`). Each `tailscale` call has a deadline and is cancelled when the daemon shuts down. On a workspace that is still in local mode the daemon refuses with `local_mode`; the CLI offers to run `signet org convert` first, then enables remote access. Decline, or run it without a terminal and without `--yes`, and it changes nothing and prints the `signet org convert` command instead. `signet remote disable` (or **Turn off**) removes only Signet's serve handler and clears the public URL; `signet remote status` shows the current state. See [Use Signet from another device](/getting-started/setup/#use-signet-from-another-device).

## Permanently purging an agent

Archive with `signet agent remove <agent>` first. Then an unrestricted admin can
run `signet agent purge <agent> --confirm --wait --json`. This destroys the archived
agent's evidence, derived memory, and connector credentials through an audited
owner job. It never deletes files in your local workspace. The organization agent
is protected; agent-bound and project-restricted credentials cannot start or read
this instance-wide job. Audit history is retained.

Purge admission is limited to 1,000 agent-scoped rows. Evidence is removed in
bounded batches, and transcript deletion follows its durable cleanup phases before
completion is reported. Pinned or over-limit data, owner interruption, a revoked
operator, or cleanup that exceeds the one-minute deadline leaves a refused or
incomplete result rather than claiming successful deletion. Use the job ID to
inspect the result; resolve the blocker before retrying. Purge responses never
include counts of content outside the caller's audience.

## Configuring SSO from the CLI

Run `signet auth sso set --issuer https://idp.example.com --client-id signet
--client-secret-ref SIGNET_OIDC_CLIENT_SECRET`. The reference is resolved by the
instance's secret store, not the developer's machine. Alternatively, pipe a
secret-manager command into the same command with `--client-secret-stdin`.
There is no secret-value argument. Stdin is bounded to 16 KiB and ten seconds;
`--non-interactive` does not request keychain authorization. A locked instance
store fails with `secret_store_unavailable` rather than opening an OS prompt.

Settings and their audit event commit together through the DB owner with current,
unrestricted admin authorization. A staged secret is read back before publication,
and failed publication removes it only after confirming it is not referenced.
If publication cannot be checked, `sso_publication_uncertain` retains the secret
rather than risking a broken live configuration. Successful replacement does not
delete older operator-managed secret references; retire them explicitly through
Signet's secret store after verifying the new configuration. Secret values never
appear in settings, audit output, or command output.

## Importing organization evidence

`signet import notes.md --agent <id> --classification <id> --json` uploads source
evidence through the instance's existing document-import owner. Use
`--unclassified` to make that choice explicit instead. Interactive imports offer
only classifications available to you. Pipes, JSON output, and `--non-interactive`
require an explicit classification choice. The server applies the label before
any evidence is visible and checks your identity, agent, and classification rights.

The client admits one regular file up to 16 MiB, never sends a host filesystem
path, and never opens or migrates a local database for this command. The response
reports the instance's durable import acknowledgement, not just dispatch.

Organization exports are scoped evidence, not a privileged database backup.
To bring a JSON, JSONL, or NDJSON file back as immutable source evidence, explicitly
add `--as-evidence`. Its original bytes and claimed provenance remain evidence;
foreign author IDs, entity rows, relationships, configuration, and derived claims
are not restored as authority. Remote restoration of derived-state bundles is
permanently refused with `derived_state_restore_forbidden`, not deferred to a
future restore implementation. Use `--as-evidence` for source-evidence ingestion;
Dreaming is the only automatic author of semantic claims and rebuilds the graph
from evidence. Bundled graph rows and foreign authors are not authoritative
evidence. Local offline portable restore keeps its current behavior.

## Failures and scripts

Authentication failures exit **3** and name the instance: `Session expired for
acme.example. Run signet login.` Permission failures exit **4**, identify the
missing requirement, and direct team membership changes to a team owner. There
is no retry against a local daemon after either failure. Other failures exit 1;
`doctor` uses 2 when it successfully reports degraded health.

With `--json`, request and argument errors are JSON objects on stderr with
`error`, `reason`, and `status`;
403 responses also include `required` when available. This also applies to command
syntax errors (`invalid_arguments`). Partial transitions remain explicit rather
than being reported as complete. One-time key-creation warnings also use stderr;
those warnings are not operation failures. Put global
flags before or after the command, for example `signet --json whoami`.

`--non-interactive` refuses browser sign-in, dashboard opening, keychain prompts,
and unconfirmed agent purge. Supply credentials through `SIGNET_API_KEY` or a
protected `SIGNET_API_KEY_FILE` for unattended calls. JSON login keeps approval
instructions and browser-unavailable notices on stderr, leaving one final JSON
result on stdout. JSON onboarding detects harnesses without changing them;
connection remains an explicit choice. Use explicit classification flags for
scripted imports and `--confirm --wait` for destructive organization jobs.

## Local request profiling

`/health` reads in-process state and never submits owner work or waits for authentication lookups. `dbOwnerLiveness` reports the last owner measurement time, its age, and whether it is stale. Measurements older than five seconds, or missing measurements, make health degraded. Completed owner traffic refreshes the measurement; an idle owner receives at most one background probe per second, with a 500-ms deadline. A stalled owner cannot make health wait for that probe. Readiness checks remain separate at `/health/ready`.

For local performance diagnosis, start the daemon with `SIGNET_DB_PROFILE=1`. Responses include an `x-signet-owner-profile` header with bounded per-request owner operation counts, completed owner busy time, and queue time. The profile records operation names and table names, never SQL parameters or credentials. A count without a matching measured operation means the operation had not reported completion when the response finished; its duration is unknown, not zero. Identity-denial responses omit the header. Profiling is off by default; enable it only for a controlled local diagnostic run.

## Names in terminal results

Recall, memory list/show, search, sessions, sources, Dreaming passes, and audit text show canonical author and agent names. A different user handle follows the display name. Authors outside your directory access appear as **Another person**, never an inferred identity from a harness name. `--json` retains identifiers for scripts. Local results without attribution keep their previous text format.

Running `signet setup` interactively without options asks whether to create a personal workspace, host an organization, or join one. Personal continues the existing setup wizard. Host asks for its public URL; join asks for the instance URL and uses the existing sign-in flow. Explicit configuration flags, including `--skip-git`, and headless `--non-interactive`, `--file`, `--json`, `--schema`, and `--dry-run` paths do not enter the chooser. Cancelling the entry choice changes no workspace.
