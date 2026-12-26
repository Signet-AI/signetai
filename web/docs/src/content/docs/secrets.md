---
title: "Secrets"
description: "Store and use sensitive values without writing them into configuration or prompts."
---

Signet keeps secrets in an encrypted store in your workspace. The CLI and API show secret names and status, never stored values.

## Basic commands

```bash
# Prompt for a value without echoing it
signet secret put OPENAI_API_KEY

# Names only
signet secret list
signet secret has OPENAI_API_KEY

# Asks for confirmation
signet secret delete OPENAI_API_KEY
```

These work whether or not the daemon is running. While a daemon owns the workspace, `put` and `delete` go through it. If that daemon cannot be reached or serves another workspace, the command fails without changing the store: set `SIGNET_DAEMON_URL` to the right daemon, or stop it to work offline. With `--org` or another remote target, secret commands never touch the local store.

Use a stored value from `agent.yaml` by reference:

```yaml
embedding:
  api_key: $secret:OPENAI_API_KEY
```

Do not place provider keys directly in YAML, shell history, screenshots, task prompts, or source control.

## Use a secret in a command

`signet secret exec` runs a command with the secrets you name in its environment. Put every `--secret` before the command:

```bash
signet secret exec --secret DEPLOY_TOKEN my-deploy-script --env prod
```

The program must read the secret from its environment; `$DEPLOY_TOKEN` on the command line is not expanded. `--timeout` sets the run limit in seconds (default 300, maximum 1800).

With the daemon running, the command is usually queued and the CLI prints a job ID. Check it with:

```bash
signet secret exec-status <job-id>
```

Without the daemon, the command runs directly and prints its result.

Any program that receives a secret can disclose it. Treat its output as sensitive.

## External providers

Signet can also use 1Password and Bitwarden. Both need a running daemon.

```bash
# 1Password, with a service account token
signet secret onepassword connect
signet secret onepassword status
signet secret onepassword vaults

# Bitwarden, with a session token
bw unlock --raw | signet secret bitwarden connect --session-stdin
signet secret bitwarden status
signet secret bitwarden use bitwarden
signet secret bitwarden use local
```

`bitwarden use` switches the active provider. Keep service and session tokens out of process arguments and committed files. For importing, migrating, and disconnecting, see [`signet secret`](/cli/integrations-security/#signet-secret).

## Storage and recovery

Secrets are stored in `$SIGNET_WORKSPACE/.secrets/`. Keep this directory private and out of source control. The key that decrypts them is stored in your system keychain as `ai.signet.secrets`:

- macOS: Keychain.
- Windows: Credential Manager.
- Linux: Secret Service, such as GNOME Keyring or KWallet.

On a headless Linux host with no Secret Service, Signet derives the key from a machine ID saved in `.secrets/.machine-id`. This is much weaker than a keychain: anyone who copies the whole `.secrets/` directory can decrypt it. When a keychain becomes available, Signet moves the store to it the next time a secret is used or saved.

To back up or move a workspace, take `.secrets/`. If the key is in your keychain, take that entry too; the secrets can't be decrypted without it.

## Use secrets over HTTP

The routes under `/api/secrets` list, store, and delete secrets, run commands, and manage providers. See the [secrets API](/api/runtime-extensions/#secrets).

## Troubleshooting

### Signet reports a locked keyring

Background reads never open a password prompt. Unlock your system keychain, then retry.

On macOS, if the login keychain is already unlocked, open Keychain Access and give the program that needs it access to the `ai.signet.secrets` item: the `signet` executable for the CLI, or the bundled Bun runtime for Signet Desktop. When you save an API key or sign in to a provider in the dashboard, Signet can ask for access itself. Choose **Always Allow**; a one-time **Allow** does not last.
