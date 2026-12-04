# Organization mode

## Conversion keeps agent IDs; privacy is a classification

Converting a personal workspace (`signet org convert`) never rewrites `agent_id`. Every existing agent, `default` included, becomes a personal agent of the claimant, and a new empty agent becomes the organization agent. Its id lives in `organization.organization_agent_id`; nothing in organization code may assume the organization agent is `default` (a ratchet test enforces this). The claimant's material is private through one owner-only classification, assigned to each converted agent in the same transaction that claims the instance, so the existing in-flight classification fence hides it before any row is labeled.

Why: rewriting `agent_id` would touch every evidence, derived, index, session-key, and transcript-path row, and a second visibility flag would duplicate the classification predicate across every read site. Both would leave more ways to leak or lose the owner's memory than a finite set of `"default"` literals.

Consequences: invites and new accounts wait until labeling completes, because a staged vector classification is not fenced until its shards are prepared. Revert is logical, not a snapshot restore, and is allowed only while the claimant is the only user who has ever existed, so evidence captured after conversion survives and no other person's material can be exposed to a local-mode daemon. A claimed database never runs outside team mode.

Owner: `platform/daemon/src/workspace/conversion-owner.ts` (transactions) and `platform/daemon/src/workspace/conversion.ts` (phases, files, config).

## Mode changes happen in the running daemon

Every `auth.mode` change runs through the applier `daemon.ts` registers after bootstrap: cutover and revert call `applyOrganizationMode` after writing `auth.mode`, and a hot `agent.yaml` reload calls `reloadAuthority`. The applier plans listen addresses for the next mode, closes the listeners it drops, and only then commits the new auth state, starts or stops the organization runtime, reloads remote host features, and binds what the plan adds. Changing into local first tears down Signet's remote exposure and refuses the change if that fails. No supervisor or restart is involved, so conversion behaves the same under systemd, launchd, a plain `signet daemon start` or a sandbox. Status reports `modeApplied` by comparing the live mode with the conversion phase, so a failed switch is visible and rerunning the conversion completes it.

Why: a restart-based switch depended on how the daemon was launched and left unsupervised daemons converted on disk but not in memory. Committing authority before closing listeners, or a reload path that skipped the applier, let LAN and tailnet peers get unauthenticated local-mode answers. As a second line, the listener refuses non-loopback peers and forwarded requests whenever the mode is local (`platform/daemon/src/http/server/local-authority.ts`).

The applier runs in the daemon's own async scope, never in the scope of the request that asked for the change. Listeners, timers and workers inherit the `AsyncLocalStorage` stores of the scope that creates them, so a listener bound while serving a private-socket request (`signet org convert` cuts over that way) would hand that request's host identity to every TCP client it later accepts, LAN peers included.

Owner: `platform/daemon/src/auth/organization-mode-transition.ts` (serialization) and the applier in `platform/daemon/src/daemon.ts`.

## Revert switches authority in one held step

Revert first tears down Signet's remote exposure, as every change into local does, and changes nothing if that fails. It then enters `reverting`: it expires unused invites, archives the private classification and enqueues one `unclassify` job per converted agent, while the claimant's keys and sessions stay valid and the daemon stays in team mode. The unlabel jobs run in the classification owner on the maintenance lane; an agent-level removal uses the same per-row compartment publish as labeling whenever no other assignment or cross-agent dreaming pass can still grant the label, so it costs about what labeling did. In the daemon both directions are bounded by per-row shard moves (FTS and vector shard membership follow each row's compartment) rather than by computing labels: at 10,000 memories both take one to three minutes. `switchAuthority` in `organization-mode-transition.ts` closes the gap between the database and the in-process authority: hook requests (`POST /api/hooks/*`) hold an admission while they run, the switch stops admitting new requests, waits up to 30 s for admitted hooks to finish, and only then runs one transaction that unclaims the organization, revokes the claimant's sessions, devices and keys, deactivates the claimant and clears their session speaker bindings and queued live-turn authors, followed by `auth.mode: local` and the applier. Requests that arrived meanwhile are evaluated afterwards under local authority, including the loopback-only listener check.

Why: revoking credentials at the start of revert and applying local mode only after unlabeling refused every harness turn for the whole unlabel (about 100 s at 10,000 memories), and a hook admitted just before revocation could bind its session to the deactivated claimant after the unbind, so that session's next local turn was dropped as a speaker conflict. Keeping the organization serving during unlabeling means membership must be fenced in SQL: the `reverting` transaction expires unused invites and SSO sign-up refuses a running conversion in its user insert.

Consequences: a daemon restarted during `reverting` comes back in team mode with valid credentials and finishes the revert itself once classification recovery has run: it resumes the unlabel jobs or, if the switch transaction already committed (the organization no longer names the job), finishes files and mode. A boot resume and an operator's rerun share one revert per job. With `SIGNET_BIND=0.0.0.0`, requests held on the wildcard listener are inside the drain of the listener the switch closes, so they can wait for its close deadline and end with a connection error instead of a local answer.

Owner: `platform/daemon/src/workspace/conversion.ts` (order), `platform/daemon/src/workspace/conversion-owner.ts` (transactions), `platform/daemon/src/auth/organization-mode-transition.ts` (admission hold).

## Remote access is a host-only daemon operation

`tailscale serve`, the public URL and `auth.trustedProxies` change together in `platform/daemon/src/http/server/remote-access.ts`. Only the private socket or an admin browser session at a loopback `Host`, same-origin and not forwarded, may call it, because the operation runs a host binary and widens who can reach the daemon. The public URL is proven by an unauthenticated one-time probe the daemon sends to itself through that URL before anything is persisted; the probe alone trusts loopback forwarding headers, so a failed check leaves no trusted proxy behind, and any later failure undoes the serve handler, trusted proxies and URL. Enable refuses when any serve, Funnel or TCP entry on any port other than Signet's own `:443` handler reaches the daemon's port. Teardown (disable, revert, any change into local) removes only Signet's own handler; it consults Tailscale on a mode change only when the saved public URL is a `*.ts.net` origin, so personal workspaces that never enabled remote access never call `tailscale`.

Browser cookie names follow the request's own transport, never the configured public URL (`platform/daemon/src/auth/cookies.ts`). Deriving the `__Host-` prefix from an HTTPS public URL signed out the loopback dashboard the moment remote access was turned on. An HTTPS front end is recognized only when it is a trusted proxy that sends `X-Forwarded-Proto`; `signet remote enable` records loopback as trusted for `tailscale serve`.

## Agents for everyone are team agents of a built-in Everyone team

An organization shares any number of agents with every active person by giving them to the built-in team `everyone` (`groups.id = 'everyone'`). Membership is a schema invariant, not application code: migration 194 creates the team and installs triggers on `users` that add a person when they become active and remove them when they are deactivated or deleted, plus guards that refuse renaming, deleting, provider management, owners, or hand edits of its membership. Every existing path that creates, claims, converts, invites, reactivates, offboards, or reverts a person therefore keeps Everyone correct without knowing about it, and every SQL authority check that joins `group_members` (act-as, classification audiences, explain, effective access) treats Everyone like any team.

Why not make the organization agent "the first Everyone agent": it is not a shared agent with its own memories. Reads through it use `{kind:"all"}` reach, in the `personal` model writes addressed to it are filed to the writer's personal agent, and Dreaming skips it. Turning it into a team agent would silently narrow every member's default read scope and start storing and dreaming over writes it never held, so it keeps its own kind and semantics, and Everyone agents are ordinary team agents.

Owner: `platform/core/src/migrations/194-everyone-team.ts` (membership and guards); `platform/daemon/src/auth/organization-admin.ts` (refusals with `everyone_team` / `everyone_has_access`).

## Email is SMTP only, sent from a daemon outbox

Signet sends invitation and password reset email through one SMTP transport (`nodemailer`) with provider presets. It does not call provider HTTP APIs: every provider in scope accepts SMTP, so one transport, one credential shape and one failure model cover them. A provider API transport can be added behind `sendSmtp`'s caller without touching the outbox.

Messages go through the `email_outbox` table, owned by the daemon's organization runtime. A run claims at most five due rows by moving `next_attempt_at` forward (a lease), sends each with a deadline, and records `sent`, a retry with backoff, or `failed`. Claims are atomic, so no message is sent twice by one daemon; a crash mid-send retries after the lease, so delivery is at-least-once. The stored body holds the plaintext link, so it is cleared on every terminal state and on expiry, which matches the link's own expiry. Invitation and reset tokens themselves are stored only as hashes, which is why **Resend** issues a new link.

Password reset requests do all lookups in a bounded background queue after the response is chosen, so the response and its latency never depend on whether the address belongs to an account (A14). Reset links use the configured public URL, or the daemon's loopback address, never a request header, so a forged `Host` can't redirect a link.

Revert to local mode keeps `email_settings` and the SMTP secret it names. Revert removes only what the conversion created, and local mode sends no email, so a later conversion finds email already set up; an administrator who wants them gone turns email off before reverting, which retires the secret.

Owner: `platform/daemon/src/auth/organization-email.ts` (settings, outbox, reset) and `platform/daemon/src/auth/smtp.ts` (transport and presets).
