# Organization mode

## Conversion keeps agent IDs; privacy is a classification

Converting a personal workspace (`signet org convert`) never rewrites `agent_id`. Every existing agent, `default` included, becomes a personal agent of the claimant, and a new empty agent becomes the organization agent. Its id lives in `organization.organization_agent_id`; nothing in organization code may assume the organization agent is `default` (a ratchet test enforces this). The claimant's material is private through one owner-only classification, assigned to each converted agent in the same transaction that claims the instance, so the existing in-flight classification fence hides it before any row is labeled.

Why: rewriting `agent_id` would touch every evidence, derived, index, session-key, and transcript-path row, and a second visibility flag would duplicate the classification predicate across every read site. Both would leave more ways to leak or lose the owner's memory than a finite set of `"default"` literals.

Consequences: invites and new accounts wait until labeling completes, because a staged vector classification is not fenced until its shards are prepared. Revert is logical, not a snapshot restore, and is allowed only while the claimant is the only user who has ever existed, so evidence captured after conversion survives and no other person's material can be exposed to a local-mode daemon. A claimed database never runs outside team mode.

Owner: `platform/daemon/src/workspace/conversion-owner.ts` (transactions) and `platform/daemon/src/workspace/conversion.ts` (phases, files, config).

## Mode changes happen in the running daemon

Every `auth.mode` change runs through the applier `daemon.ts` registers after bootstrap: cutover and revert call `applyOrganizationMode` after writing `auth.mode`, and a hot `agent.yaml` reload calls `reloadAuthority`. The applier plans listen addresses for the next mode, closes the listeners it drops, and only then commits the new auth state, starts or stops the organization runtime, reloads remote host features, and binds what the plan adds. Changing into local first tears down Signet's remote exposure and refuses the change if that fails. No supervisor or restart is involved, so conversion behaves the same under systemd, launchd, a plain `signet daemon start` or a sandbox. Status reports `modeApplied` by comparing the live mode with the conversion phase, so a failed switch is visible and rerunning the conversion completes it.

Why: a restart-based switch depended on how the daemon was launched and left unsupervised daemons converted on disk but not in memory. Committing authority before closing listeners, or a reload path that skipped the applier, let LAN and tailnet peers get unauthenticated local-mode answers. As a second line, the listener refuses non-loopback peers and forwarded requests whenever the mode is local (`platform/daemon/src/http/server/local-authority.ts`).

Owner: `platform/daemon/src/auth/organization-mode-transition.ts` (serialization) and the applier in `platform/daemon/src/daemon.ts`.

## Remote access is a host-only daemon operation

`tailscale serve`, the public URL and `auth.trustedProxies` change together in `platform/daemon/src/http/server/remote-access.ts`. Only the private socket or an admin browser session at a loopback `Host`, same-origin and not forwarded, may call it, because the operation runs a host binary and widens who can reach the daemon. The public URL is proven by an unauthenticated one-time probe the daemon sends to itself through that URL before anything is persisted; the probe alone trusts loopback forwarding headers, so a failed check leaves no trusted proxy behind, and any later failure undoes the serve handler, trusted proxies and URL. Enable refuses when any serve, Funnel or TCP entry on any port other than Signet's own `:443` handler reaches the daemon's port. Teardown (disable, revert, any change into local) removes only Signet's own handler; it consults Tailscale on a mode change only when the saved public URL is a `*.ts.net` origin, so personal workspaces that never enabled remote access never call `tailscale`.

Browser cookie names follow the request's own transport, never the configured public URL (`platform/daemon/src/auth/cookies.ts`). Deriving the `__Host-` prefix from an HTTPS public URL signed out the loopback dashboard the moment remote access was turned on. An HTTPS front end is recognized only when it is a trusted proxy that sends `X-Forwarded-Proto`; `signet remote enable` records loopback as trusted for `tailscale serve`.

## Agents for everyone are team agents of a built-in Everyone team

An organization shares any number of agents with every active person by giving them to the built-in team `everyone` (`groups.id = 'everyone'`). Membership is a schema invariant, not application code: migration 195 creates the team and installs triggers on `users` that add a person when they become active and remove them when they are deactivated or deleted, plus guards that refuse renaming, deleting, provider management, owners, or hand edits of its membership. Every existing path that creates, claims, converts, invites, reactivates, offboards, or reverts a person therefore keeps Everyone correct without knowing about it, and every SQL authority check that joins `group_members` (act-as, classification audiences, explain, effective access) treats Everyone like any team.

Why not make the organization agent "the first Everyone agent": it is not a shared agent with its own memories. Reads through it use `{kind:"all"}` reach, in the `personal` model writes addressed to it are filed to the writer's personal agent, and Dreaming skips it. Turning it into a team agent would silently narrow every member's default read scope and start storing and dreaming over writes it never held, so it keeps its own kind and semantics, and Everyone agents are ordinary team agents.

Owner: `platform/core/src/migrations/195-everyone-team.ts` (membership and guards); `platform/daemon/src/auth/organization-admin.ts` (refusals with `everyone_team` / `everyone_has_access`).
