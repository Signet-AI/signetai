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

For scripted installs, see [Headless setup](/getting-started/setup/#headless-setup).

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
4. Prints the setup URL (`<public URL>/auth/setup`) and a one-time setup token.

Errors you may see:

- `workspace_exists`: the workspace is a personal one. Use [`signet org convert`](#convert-a-personal-workspace) instead.
- `public_url_unverified`: the public URL answered, but not as this daemon. Check your proxy.

Before you run setup again, stop that workspace's daemon through its service manager.

### Claim the organization

Open the setup URL from your own computer. Enter the setup token, the organization name, and the first administrator's display name, username, email, and password. Choosing **Create organization** signs you in and opens Home.

- The token works once. Keep it private.
- A daemon started by a service manager does not print the token. Read it from `runtime/setup-token` in the workspace on the server. Claiming removes the file.
- Restarting an unclaimed daemon replaces the token.
- Keep the administrator password until [SSO](/organization/people/#single-sign-on) works and you have [linked your account](/organization/people/#link-your-account).

Usernames use lowercase letters, numbers, dots, or dashes, start and end with a letter or number, and have at most 64 characters. Passwords need at least 12 characters.

Claiming turns the existing `default` agent into the organization agent and creates the administrator's personal agent. Existing memory stays where it is.

### After claiming

Home shows a **Set up** checklist for administrators: invite people, choose an AI provider, turn on single sign-on, create teams, add shared sources, and write organization instructions. Every item is optional. Without an AI provider, keyword search still works.

**Settings → General** holds the organization name and its instructions (the instance's `AGENTS.md`). Use **Inference** for the AI provider and search profile, and **Data & files** for shared-source defaults. Provider keys are stored in **Secrets**.

## Convert a personal workspace

Conversion turns the personal Signet on this machine into an organization in place. Your memory is not moved or rewritten. You become its first administrator.

Run it on the machine where Signet runs:

```bash
signet org convert
```

Or open the dashboard on that machine and go to **Settings → Organization**.

Both ask for an organization name, a username, a display name, and a password. The username and password rules are the same as for [claiming](#claim-the-organization). The workspace must be in `local` mode.

### What conversion changes

1. The daemon writes a snapshot of the workspace to `~/.signet/backups`, or to the absolute directory outside the workspace that you pass with `--backup-root`. To undo conversion, use [revert](#return-to-personal-mode), not the snapshot.
2. Every agent you have, including `default`, becomes your personal agent and keeps its ID. A new, empty organization agent is created for shared memory.
3. Everything you already had is labeled **Private (your name)**. Nobody else can read it or see those agents, including other administrators.
4. The CLI signs this machine in and keeps your harnesses connected. If you converted in the dashboard, run `signet connect` afterward for each harness.
5. Your identity files, such as `SOUL.md` and `AGENTS.md`, move to `agents/default/`, so only your own sessions see them. The root `AGENTS.md` becomes an empty organization instructions file.
6. `auth.mode` becomes `team`.

Existing API keys are assigned to you. Pass `--legacy-keys revoke` to revoke them instead. Old signed tokens stop working.

### Private labeling

After the switch, a background job labels each of your agents as private. Harnesses keep working while it runs. You can invite people once it finishes. To check progress:

```bash
signet org convert --status
```

If conversion or labeling stops partway, run `signet org convert` again. It continues from the step it reached.

### Return to personal mode

You can undo a conversion while you are still the only person who has ever had an account. Run:

```bash
signet org convert --revert
```

Or choose **Return to personal mode** under **Settings → General**. The option appears only while revert is possible.

Revert:

- Turns off remote access.
- Removes the private labels.
- Revokes the credentials conversion created and expires unused invitations.
- Moves identity files back. A file you edited after conversion is kept beside the original as `<name>.after-conversion`.
- Sets `auth.mode` back to `local`.

Everything captured after the conversion stays. Email settings also stay; turn email off before you revert if you want them removed.

If revert stops partway, check `signet org convert --status`, fix the reported cause, then run `signet org convert --revert` again.

A claimed or converted organization cannot drop back to `local` or `hybrid` by editing `agent.yaml`. See [Modes](/auth/#modes).

## Upgrade an existing team workspace

This applies to a `team` or `hybrid` workspace that already had API keys and agents before it was claimed. Claiming works only in `team` mode. On a `hybrid` workspace, set `auth.mode: team` in `agent.yaml` and restart the daemon first.

[Claim it](#claim-the-organization), then review the upgrade:

1. Open **Settings → Agents** and choose **Review upgrade**.
2. Map each existing agent to a person, a team, or organization memory.
3. Assign each unowned API key to a person, or revoke it.
4. Set the deadline for legacy keys.
5. Confirm the exact revision you reviewed.

Agents and keys do not change until you confirm. If the upgrade stops on a conflict, fix the conflict and choose **Retry continuation**.

Agents mapped to organization memory keep their memory and classifications, and agent lists show them as **(imported)**. Only an administrator who names one can write to it.

Keys:

- API keys from a Signet version without organizations keep working for 14 days after the claim. After the deadline you set, unassigned legacy keys are rejected.
- An assigned key keeps its permissions and agent, limited by its new owner's access.
- Old signed tokens stop working at the claim. Replace them with user sessions or owned API keys.

To do this from the CLI, see [`signet org upgrade`](/cli/organization/#signet-org-upgrade).

## Join an organization

### From the CLI

On your own computer:

```bash
signet setup --join https://memory.example.com
```

Approve this computer in your browser. On a machine without a browser, add `--device-code` to print the approval URL instead.

After sign-in, the CLI explains what others can read and asks about each harness it finds. Nothing is imported, and a personal workspace on this computer is not changed.

To connect harnesses later, see [Connect a harness](/organization/people/#connect-a-harness).

### From the dashboard

Open your invitation link. Enter your name, a username, and a password, or use your organization's SSO button.

Read **How sharing works**, turn on the acknowledgement, and continue.

Joining does not connect a harness or copy personal memories. To connect one, see [Connect a harness](/organization/people/#connect-a-harness). To bring selected memories from a personal Signet, see [Copy personal memories](/organization/people/#copy-personal-memories).

## A Signet for one person

An organization can have just one person. To reach it from your other devices, see [Use Signet from another device](/getting-started/setup/#use-signet-from-another-device).

## Run behind a reverse proxy

- Keep the instance in `team` mode. Do not put a `hybrid` daemon behind a proxy you do not control.
- Serve it over HTTPS.
- Set the public URL to the proxy's origin. Use `signet setup --host --public-url` when you create the instance. On an existing instance, use `signet remote enable --public-url`, which needs the proxy to reach Signet at a loopback address. Use an `https://` address without a path.
- List the proxy's addresses in `auth.trustedProxies`. See [Reverse proxies and browser origins](/auth/#reverse-proxies-and-browser-origins).

Set the public URL before you configure SSO or send invitations; their links use it.

## Troubleshooting

### API keys fail with `401 empty_scope` after claiming

Keys you created on the unclaimed `team` daemon with a current version of Signet stop working when you claim it. Issue new keys after claiming ([#2398](https://github.com/Signet-AI/signetai/issues/2398)).
