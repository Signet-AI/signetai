# Organization mode

## Conversion keeps agent IDs; privacy is a classification

Converting a personal workspace (`signet org convert`) never rewrites `agent_id`. Every existing agent, `default` included, becomes a personal agent of the claimant, and a new empty agent becomes the organization agent. Its id lives in `organization.organization_agent_id`; nothing in organization code may assume the organization agent is `default` (`platform/daemon/src/auth/organization-agent-ratchet.test.ts` enforces this). The claimant's material is private through one owner-only classification, assigned to each converted agent in the same transaction that claims the instance, so the in-flight classification fence hides it before any row is labeled.

Why: rewriting `agent_id` would touch every evidence, derived, index, session-key, and transcript-path row, and a second visibility flag would duplicate the classification predicate across every read site. Both would leave more ways to leak or lose the owner's memory than a finite set of `"default"` literals.

Consequences: invites and new accounts wait until labeling completes (`conversion_labeling`), because a staged vector classification is not fenced until its shards are prepared. Revert is logical, not a snapshot restore, and is allowed only while the claimant is the only user who has ever existed, so evidence captured after conversion survives and no other person's material can be exposed to a local-mode daemon. A claimed database never runs outside team mode.

Owner: `platform/daemon/src/workspace/conversion-owner.ts` (transactions) and `platform/daemon/src/workspace/conversion.ts` (phases, files, config).

## Mode changes happen in the running daemon

Every `auth.mode` change runs through the applier `daemon.ts` registers after bootstrap: cutover and revert call `applyOrganizationMode` after writing `auth.mode`, and a hot `agent.yaml` reload calls `reloadAuthority`. The applier plans listen addresses for the next mode, closes the listeners it drops, and only then commits the new auth state. It then binds what the plan adds, applies the organization guard, starts or stops the organization runtime, and reloads remote-host features. Changing into local first tears down Signet's remote exposure and refuses the change if that fails. No supervisor or restart is involved, so conversion behaves the same under any launcher. Status reports `modeApplied`, so a failed switch is visible and rerunning the conversion completes it.

Why: a restart-based switch depended on how the daemon was launched. Closing dropped listeners before the auth state changes, and sending every reload path through the applier, keeps each listener serving only under the mode it was planned for. As a second line, the listener refuses non-loopback peers and forwarded requests whenever the mode is local (`platform/daemon/src/http/server/local-authority.ts`).

Trap: the applier runs in the daemon's own async scope, never in the scope of the request that asked for the change. Listeners, timers, and workers inherit the `AsyncLocalStorage` stores of the scope that creates them, so anything the applier creates must not carry a request's identity.

Owner: `platform/daemon/src/auth/organization-mode-transition.ts` (serialization) and the applier in `platform/daemon/src/daemon.ts`.

## Revert switches authority in one held step

Revert first tears down Signet's remote exposure and changes nothing if that fails. It then enters `reverting`: it expires unused invites, archives the private classification, and enqueues one `unclassify` job per converted agent, while the claimant's keys and sessions stay valid and the daemon stays in team mode. Unlabeling is bounded by per-row shard moves, like labeling.

`switchAuthority` then closes the gap between the database and the in-process authority. Hook requests (`POST /api/hooks/*`) hold an admission while they run; the switch stops admitting new ones, waits up to 30 seconds for admitted hooks to finish, and only then runs one transaction that unclaims the organization, revokes the claimant's sessions, devices, and keys, deactivates the claimant, and clears their session speaker bindings and queued live-turn authors. `auth.mode: local` and the applier follow. Requests that arrived meanwhile are evaluated under local authority.

Why: revoking credentials at the start of revert refused every harness turn for the whole unlabel, and a hook admitted just before revocation could bind its session to the deactivated claimant after the unbind, dropping that session's next local turn as a speaker conflict. Keeping the organization serving during unlabeling means membership must be fenced in SQL: the `reverting` transaction expires unused invites, and SSO sign-up refuses a running conversion in its user insert.

Consequences:

- A daemon restarted during `reverting` comes back in team mode and finishes the revert itself after classification recovery: it resumes the unlabel jobs or, if the switch already committed, finishes files and mode. Until the switch commits, `auth.mode` edited to local is refused like any downgrade of a claimed organization.
- Restoring identity files must be idempotent: a root `AGENTS.md` whose hash is the archived original, with the archive copy gone, was restored by an earlier run and is left alone.
- A revert failure is recorded on the job as `revert_incomplete: <reason>`. After the switch the organization is unclaimed, so `identity-middleware.ts` admits the host's verified socket identity to that job's status and revert routes only while it is `reverting`, letting the operator rerun without a restart.
- While a conversion job past `prepared` is open, claim and bootstrap refuse with `conversion_in_progress`, and no setup token is minted while reverting; otherwise a setup token could claim the organization mid-revert. A `prepared` job owns nothing, so claim cancels it in the same transaction (`abandonPreparedConversionStatements`).
- With `SIGNET_BIND=0.0.0.0`, requests held on the wildcard listener drain with the listener the switch closes, so they can end with a connection error instead of a local answer.

Owner: `platform/daemon/src/workspace/conversion.ts` (order), `platform/daemon/src/workspace/conversion-owner.ts` (transactions), `platform/daemon/src/auth/organization-mode-transition.ts` (admission hold), `platform/daemon/src/auth/organization-store.ts` (claim refusal).

## Remote access is a host-only daemon operation

`tailscale serve`, the public URL, and `auth.trustedProxies` change together. Only the private socket or an admin browser session at a loopback `Host`, same-origin and not forwarded, may call the operation, because it runs a host binary and widens who can reach the daemon. The public URL is proven by a one-time probe the daemon sends to itself through that URL before anything is persisted; a failed check leaves no trusted proxy behind, and any later failure undoes the serve handler, trusted proxies, and URL. Enable refuses Tailscale Funnel and any other serve or TCP entry that reaches the daemon's port. Teardown removes only Signet's own handler, and a mode change consults Tailscale only when the saved public URL is a `*.ts.net` origin, so workspaces that never enabled remote access never call `tailscale`.

Trap: browser cookie names follow the request's own transport, never the configured public URL. Deriving the `__Host-` prefix from an HTTPS public URL signs out the loopback dashboard the moment remote access is turned on. An HTTPS front end is recognized only when it is a trusted proxy that sends `X-Forwarded-Proto`.

Owner: `platform/daemon/src/http/server/remote-access.ts`; cookies: `platform/daemon/src/auth/cookies.ts`, `platform/core/src/auth-cookies.ts`.

## Agents for everyone are team agents of a built-in Everyone team

An organization shares agents with every active person by giving them to the built-in team `everyone` (`groups.id = 'everyone'`). Membership is a schema invariant, not application code: migration 194 creates the team and installs triggers on `users` that add a person when they become active and remove them when they are deactivated or deleted, plus guards that refuse renaming, deleting, provider management, owners, or hand edits of its membership. Every path that creates, claims, converts, invites, reactivates, offboards, or reverts a person therefore keeps Everyone correct without knowing about it, and every SQL authority check that joins `group_members` treats Everyone like any team.

Why the organization agent is not "the first Everyone agent": it is not a shared agent with its own memories. Reads through it use `{kind:"all"}` reach, in the `personal` model writes addressed to it are filed to the writer's personal agent, and Dreaming skips it. Turning it into a team agent would narrow every member's default read scope and start storing and dreaming over writes it never held.

Owner: `platform/core/crates/signet-core/src/migrations/v194_everyone_team.rs` (membership and guards); `platform/daemon/src/auth/organization-admin.ts` (refusals with `everyone_team` / `everyone_has_access`).

## Email is SMTP only, sent from a daemon outbox

Signet sends invitation and password reset email through one SMTP transport (`nodemailer`) with provider presets. It does not call provider HTTP APIs: every provider in scope accepts SMTP, so one transport, one credential shape, and one failure model cover them. A provider API transport can be added behind `sendSmtp`'s caller without touching the outbox.

Outbox (`email_outbox`, owned by the organization runtime):

- A run claims at most five due rows by moving `next_attempt_at` forward (a lease) and is bounded by a 60-second deadline that aborts the send in flight and releases unfinished rows. Delivery is at-least-once.
- Queued invitation and reset rows hold no link. The worker mints the token in its own transaction right before each attempt and keeps only the hash, so a database copy cannot redeem a queued message, and a retry voids the previous attempt's link. This is why **Resend** issues a new link. An invitation therefore has two hashes: `token_hash` for the link returned to the administrator and `mail_token_hash` (migration 196) for the mailed one, so a re-mint never kills the administrator's link.
- Turning email off cancels queued mail except the row being sent; that row ends with its real outcome, and the worker's `sent` write wins over a cancel for the row it holds, so a message the server accepted never reads as not sent. The cancel statements re-check their condition in SQL (`emailOffStatements`, the stored `public_url`) because the worker decided from an earlier read.

Links and tokens:

- Password reset requests do all lookups in a bounded background queue after the response is chosen, so the response and its latency never depend on whether the address belongs to an account.
- Links in mail use only the configured public URL, never a request header. Without a public URL nothing is mailed. The public URL is normalized once by `normalizePublicUrl` (an origin only); `readOrganization` and `organizationFromRow` apply it at the read boundary and report `public_url_invalid`, so every consumer sees a checked origin or null. Every public URL write runs `publicUrlChangeSql` in its own transaction: clearing it cancels queued mail and voids reset tokens, and changing it voids reset tokens because their links name the old origin.
- A new reset request never voids a live link, because anyone can request one for any address; an account keeps at most three live links. Every change that should end a link (password change or reset, email change, deactivation, turning reset, email, or password sign-in off, revert) voids the person's tokens and cancels their queued mail in the same transaction.
- Changing the SMTP host, port, security, or username requires the password again, so an admin cannot send the stored secret to a server of their choosing.
- Revert keeps `email_settings` and its SMTP secret; it removes only what conversion created.

Trap: email identity ignores letter case, but `users.email` keeps the typed case and its `UNIQUE` constraint compares bytes. Every check that treats an address as an account goes through `EMAIL_MATCH_SQL` / `emailInUseSql` in `organization-store.ts`, and writes repeat it inside their own statement. A database written before this rule can already hold case-variant duplicates; they are left as they are, and reset mails each matching active account.

Owner: `platform/daemon/src/auth/organization-email.ts` (settings, outbox, reset), `platform/daemon/src/auth/smtp.ts` (transport and presets), `platform/daemon/src/auth/organization-store.ts` (public URL and email matching).

## Single sign-on is linked by the person, never by email

An SSO identity is `(oidc_issuer, oidc_subject)`. A password account gets one only when its owner confirms the password in a session and then answers at the provider in that same session. Email never links, and an administrator cannot link someone else, because either would hand an account to whoever controls an address or a role. The provider has one registered redirect URI, so linking and signing in share the callback; the purpose stored with the state decides which one an answer completes, and the session that asked must be the one that returns. The CLI therefore opens a signed-in browser instead of printing a provider address: an address that worked in any browser would let someone link a victim's identity to their own account.

While SSO is the only way in, one active administrator must be linked to the configured issuer. The check is SQL inside the transaction that changes the policy, the role, or the status (`linkedAdministratorInDb`, `lastLinkedAdministratorSql`), because a check before the transaction lets two changes at once pass. Claiming and converting switch password sign-in back on, since a revert keeps the old policy and the new claimant has only a password.

Trap: the provider's email is not stored, so the check cannot see that a change to the allowed domains excludes the last linked administrator. It also counts password sign-in as a way in without checking that an administrator has a password; accounts created through SSO have none and can never link another identity, so a provider change needs an administrator with a password first. There is no host command that turns the requirement off.

Owner: `platform/daemon/src/auth/oidc.ts` (attempts, linking), `platform/daemon/src/auth/organization-operations.ts` (unlinking), `platform/daemon/src/auth/organization-store.ts` (administrator check), `platform/daemon/src/runtime/operator/jobs-owner.ts` (policy changes).
