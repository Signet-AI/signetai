---
title: "Set up an organization"
description: "Host a new organization instance, convert a personal workspace, upgrade a team workspace, or join an existing organization."
---

This guide covers every way to start using [organization mode](/organization/). Pick the path that matches where you are.

## Choose a path

| You have | Do this |
|---|---|
| A server for a new shared Signet | [Host a new organization](#host-a-new-organization) |
| A personal Signet you want to share or reach from other devices | [Convert a personal workspace](#convert-a-personal-workspace) |
| A `team` or `hybrid` daemon with API keys, from before organizations | [Upgrade an existing team workspace](#upgrade-an-existing-team-workspace) |
| An invitation, or the URL of your organization | [Join an organization](#join-an-organization) |

Running `signet setup` without options asks the same question: personal workspace, host an organization, or join one. The dashboard's Setup page offers **Personal workspace**, **Join an organization**, and **Host an organization instance**. The join and host choices show the command to run; the browser does not change your workspace. Headless setup is described in [Headless setup](/getting-started/setup/#headless-setup).

## Host a new organization

Run this on the server:

```bash
signet setup --host --public-url https://memory.example.com
```

`--public-url` is the HTTPS origin people will use, usually your reverse proxy. Without it, setup uses the daemon's loopback address. Use `--path` for a separate workspace and `--port` to choose the listen port. See [`signet setup`](/cli/getting-started/) for every flag.

Host setup:

1. Creates a workspace in `team` mode, or reuses an existing one that is already in `team` mode. It does not install harnesses.
2. Starts that workspace's daemon.
3. Checks that the public URL reaches this daemon. If it does not, setup fails instead of saving a wrong address.
4. Prints the daemon address, the setup URL (`<public URL>/auth/setup`), and a one-time setup token.

Errors you may see:

- `workspace_exists`: the workspace is a personal one. Use [`signet org convert`](#convert-a-personal-workspace) instead.
- `invalid_host_options`: you passed personal setup options such as `--harness` or `--embedding-provider`. Configure providers after claiming.
- `public_url_unverified`: the public URL answered, but not as this daemon. Check your proxy.

Before you run setup again, stop that workspace's daemon through its service manager.

### Claim the organization

Open the setup URL from your own computer. Enter the setup token, the organization name, and the first administrator's display name, username, email, and password. Choosing **Create organization** signs you in and opens Home.

- The token works once. Keep it private.
- A daemon started by a service manager does not print the token. Read it from `runtime/setup-token` in the workspace on the server. Claiming removes the file.
- Restarting an unclaimed daemon replaces the token.
- Keep the administrator password until [SSO](/organization/people/#single-sign-on) works.

Usernames use lowercase letters, numbers, dots, or dashes, start and end with a letter or number, and have at most 64 characters. Passwords need at least 12 characters.

Claiming turns the existing `default` agent into the organization agent and creates the administrator's personal agent. Existing memory stays where it is.

### After claiming

Home shows a **Set up** checklist for administrators: invite people, choose an AI provider, turn on single sign-on, create teams, add shared sources, and write organization instructions. Every item is optional. Without an AI provider, keyword search still works. Dismiss the checklist when you are done.

**Settings → General** holds the organization name, organization instructions, the AI provider, the search profile, and shared-source defaults. Provider keys are stored in **Secrets**; these settings hold only the secret's name. Organization instructions are saved as the instance's `AGENTS.md`.

## Convert a personal workspace

Conversion turns the personal Signet on this machine into an organization in place. Your memory is not moved or rewritten. You become its first administrator.

Run it on the machine where Signet runs:

```bash
signet org convert
```

Or open **Settings → Organization** in the dashboard. The dashboard runs conversion only when you open it at a loopback address (`127.0.0.1`, `localhost`, or `[::1]`) on that machine. From anywhere else it answers `403 host_operation_local_only`.

Both ask for an organization name, a username, a display name, and a password. The username rules are the same as for [claiming](#claim-the-organization).

Conversion needs a workspace in `local` mode. It refuses with `null_agent_rows` while any memory, transcript, or artifact has no agent; attribute those rows first.

### What conversion changes

1. The daemon writes a snapshot of the workspace to `~/.signet/backups`, or to `--backup-root`. It is a disaster backstop, not the way to undo conversion.
2. Every agent you have, including `default`, becomes your personal agent and keeps its ID. A new, empty organization agent is created for shared memory.
3. Everything you already had is labeled **Private (your name)**. Nobody else can read it or see those agents, including other administrators.
4. The CLI signs this machine in and keeps your harnesses connected, so they keep capturing as you. It connects the harnesses listed in `agent.yaml`, or the ones you name with `--harness name` or `--harness name=agent`. The dashboard signs you in but connects no harnesses; run `signet connect` afterward.
5. Your identity files (`SOUL.md`, `USER.md`, `IDENTITY.md`, `AGENTS.md`, and the others except `MEMORY.md`) move to `agents/default/`, so only your own sessions see them. The root `AGENTS.md` becomes an empty organization instructions file.
6. `auth.mode` becomes `team`. The running daemon switches without a restart.

Existing API keys are assigned to you. Pass `--legacy-keys revoke` to revoke them instead. Old signed tokens stop working.

After conversion, CLI commands on this machine keep working without `--local`.

### Private labeling

After the switch, a background job labels each of your agents as private. Harnesses keep working while it runs, and it resumes after a restart. On a busy machine it takes a few minutes for tens of thousands of memories.

Until labeling finishes, invitations are refused with `conversion_labeling`.

`signet org convert` waits for labeling and prints each agent's state. `--no-wait` returns once the mode has switched. To check progress later:

```bash
signet org convert --status
```

If labeling fails, the status shows `labeling_failed` with the reasons. Run `signet org convert` again, or choose **Retry labeling** in the dashboard. A daemon restart also retries.

If conversion stops partway, run `signet org convert` again. It continues from the step it reached.

### Return to personal mode

You can undo a conversion while you are still the only person who has ever had an account. Run:

```bash
signet org convert --revert
```

Or choose **Return to personal mode** under **Settings → General**. The option appears only while revert is possible.

Revert:

- Removes the remote access Signet set up (its `tailscale serve` handler, the public URL, and `auth.trustedProxies`). If that fails, revert refuses with `503 remote_teardown_failed` and nothing changes.
- Removes the private labels. This takes about as long as labeling did.
- Revokes the credentials conversion created and expires unused invitations.
- Moves identity files back. A file you edited after conversion is kept beside the original as `<name>.after-conversion`.
- Sets `auth.mode` back to `local`.

Everything captured after the conversion stays. Email settings also stay; turn email off before you revert if you want them removed.

Revert refuses with:

- `conversion_has_members`: someone else has joined. Export your material or transfer the administrator role instead.
- `conversion_labeling`: private labeling has not finished yet. Wait, then try again.
- `503 conversion_unlabeling`: removing the private labels did not finish. Any remote access is already removed and some labels may be gone, but the mode has not switched. Run it again. If a removal job failed, revert does not retry it and keeps returning this error ([#2421](https://github.com/Signet-AI/signetai/issues/2421)).
- `503 revert_incomplete`: revert did not finish. The message gives the reason, for example `authority_busy` when a harness turn was still running after 30 seconds. Remote access and private labels may already be removed. Fix the cause and run it again.

If revert stops partway, the daemon tries to finish it at the next start, or you can run `signet org convert --revert` again. Neither retries a failed label-removal job (see `conversion_unlabeling` above). `signet org convert --status` shows the error recorded for a stalled revert, such as `unlabeling_incomplete`; it does not show why a removal job failed.

A claimed or converted organization cannot drop back to `local` or `hybrid` by editing `agent.yaml`. See [Modes](/auth/#modes).

## Upgrade an existing team workspace

This applies to a `team` or `hybrid` workspace that already had API keys and agents before it was claimed. Claiming works only in `team` mode. On a `hybrid` workspace, set `auth.mode: team` in `agent.yaml` and restart the daemon first.

[Claim it](#claim-the-organization), then review the upgrade:

1. Open **Settings → Agents** and choose **Review upgrade**.
2. Map each existing agent to a person, a team, or organization memory.
3. Assign each unowned API key to a person, or revoke it.
4. Set the deadline for legacy keys.
5. Confirm the exact revision you reviewed.

Signet saves a dry run before anything changes. You can edit every mapping or cancel until you confirm. If the inventory changes, review the new revision.

Confirmation starts a tracked job. Closing the wizard does not cancel it, and it resumes after a restart. If it stops on a conflict, fix the conflict and choose **Retry continuation**. One upgrade runs at a time, with up to 256 legacy agents and 1,000 unowned keys.

Agents mapped to organization memory become retained stores. Their IDs, memory, and classifications stay in place. Agent lists show them as **(imported)**. Only an administrator who names one can write to it.

Keys:

- Existing API keys keep working for 14 days after the claim. After the deadline you set, unassigned legacy keys are rejected.
- An assigned key keeps its permissions and agent, limited by its new owner's access.
- Old signed tokens stop working at the claim. Replace them with user sessions or owned API keys.
- API keys created on the unclaimed `team` daemon by this version of Signet are not part of the review and stop working with `401 empty_scope` when you claim ([#2398](https://github.com/Signet-AI/signetai/issues/2398)). Issue new credentials after claiming.

The same steps are available from the CLI with `signet org upgrade` and `signet org keys`. Both currently run only on the instance host ([#2405](https://github.com/Signet-AI/signetai/issues/2405)). See [Organization commands](/cli/organization/).

## Join an organization

### From the CLI

On your own computer:

```bash
signet setup --join https://memory.example.com
```

This uses the same device sign-in as `signet login`. It approves this computer in your browser. It does not create a local workspace, configure providers, or start a local daemon. Add `--device-code` on a machine without a browser to print the approval URL instead.

After sign-in, the CLI explains what others can read, shows your read and write defaults, and asks about each detected harness. It keeps a harness's existing connection unless you approve switching it. Nothing is imported. Without a terminal (for example in a pipe), it reports what it found and changes nothing. For JSON output, sign in with `signet login --url https://memory.example.com --json` instead; it also changes nothing. Run `signet connect` afterward.

The instance is saved as `daemon.url` in `~/.config/signet/config.yaml` (the Signet application-data directory on Windows). Signing in does not create `~/.agents` or change a personal workspace.

To connect harnesses later, see [Connect a harness](/organization/people/#connect-a-harness).

### From the dashboard

Open your invitation link. Enter your name, a username, and a password, or use your organization's SSO button.

Before the dashboard opens, members see **How sharing works**: where your sessions are written, what you read, who can read your memories, and how classifications restrict access. Turn on the acknowledgement and continue.

Joining does not connect a harness or copy personal memories. Until your first connector key is used, Home shows **Connect a harness**. To bring selected memories from a personal Signet, see [Copy personal memories](/organization/people/#copy-personal-memories).

## A Signet for one person

An organization with one active person and no pending invitations is a single-person Signet. `signet whoami --json` reports `organization.solo: true`. Settings work the same as for a larger organization. **People** shows **Just you so far**, and you can create teams and team agents before anyone joins.

To use it from your other devices, turn on remote access on the instance host:

```bash
signet remote enable
```

Or use **Settings → Devices & sessions → Remote access** in a dashboard opened at a loopback address on the host. Signet adds a `tailscale serve` HTTPS handler in front of the loopback daemon, checks that the address answers, and prints the `signet setup --join` command for your other devices. To use your own HTTPS proxy instead, pass `--public-url`.

- Remote access refuses while Tailscale Funnel is on, and never replaces another app's `tailscale serve` handler (`tailscale_handler_taken`).
- On a workspace still in `local` mode, the CLI offers to run `signet org convert` first. Pass `--yes` to convert without asking.
- `signet remote status` shows the current state. `signet remote disable` removes Signet's handler and clears the public URL.

See [Use Signet from another device](/getting-started/setup/#use-signet-from-another-device) and [Tailscale serve and network binding](/auth/#tailscale-serve-and-network-binding).

## Run behind a reverse proxy

- Keep the instance in `team` mode. Do not put a `hybrid` daemon behind a proxy you do not control.
- Serve it over HTTPS.
- Set the public URL to the proxy's origin. Use `signet setup --host --public-url` when you create the instance. On an existing instance, use `signet remote enable --public-url` or **Remote access**. It must be an origin only: `https://` (or `http://` for a loopback host), with no path, query, user name, or password. Anything else is refused: `signet setup --host` rejects it before starting, and the API returns `400 invalid_public_url`. `signet remote enable --public-url` and **Remote access** check the scheme first: a valid URL that is not `https://`, even on loopback, returns `400 public_url_not_https`. They then check that a request to the URL reaches this Signet, and they accept the proxy's forwarded headers only when the proxy connects to Signet from a loopback address. A connection from any other address fails the check with `503 public_url_unverified`.
- List the proxy's addresses in `auth.trustedProxies` so rate limits and browser origins use the real client. See [Reverse proxies and browser origins](/auth/#reverse-proxies-and-browser-origins).
- Never point a proxy at the private local socket.

Set the public URL before you configure SSO or send invitations; their links use it.
