---
title: "Secrets"
description: "Store and use sensitive values without writing them into configuration or prompts."
---

Signet keeps secrets in an encrypted store in your workspace. The CLI and API list secret names, not values.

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

These work whether or not the daemon is running. You can also add and delete secrets in the dashboard under **Settings → Secrets**.

To use a stored key for embeddings, reference it in `agent.yaml`:

```yaml
embedding:
  api_key: $secret:OPENAI_API_KEY
```

Do not place provider keys directly in YAML, shell history, screenshots, task prompts, or source control.

## Use a secret in a command

`signet secret exec` runs a command with secrets from Signet's own store in its environment. Put every `--secret` before the command:

```bash
signet secret exec --secret DEPLOY_TOKEN my-deploy-script --env prod
```

The program must read the secret from its environment. Shell syntax such as `$DEPLOY_TOKEN`, pipes, and redirects does not work in the command; put it in a script. `--timeout` sets the run limit in seconds (default 300, maximum 1800).

With the daemon running, the CLI usually queues the command and prints a job ID. Check it with:

```bash
signet secret exec-status <job-id>
```

Without the daemon, the command runs directly and prints its result.

Any program that receives a secret can disclose it. Treat its output as sensitive.

Agents can do the same through the MCP tools [`secret_list`](/mcp/#secret_list) and [`secret_exec`](/mcp/#secret_exec).

## External providers

Signet can also use 1Password and Bitwarden. Both need a running daemon.

```bash
# 1Password, with a service account token
signet secret onepassword connect
signet secret onepassword import

# Bitwarden, with a session token
bw unlock --raw | signet secret bitwarden connect --session-stdin
signet secret bitwarden use bitwarden
```

`onepassword import` copies password fields into Signet's store. `bitwarden use bitwarden` saves new secrets in Bitwarden; `bitwarden use local` switches back. Keep service and session tokens out of process arguments and committed files. For every command, see [`signet secret`](/cli/integrations-security/#signet-secret).

## Storage and recovery

Secrets are stored in `$SIGNET_WORKSPACE/.secrets/`. Keep this directory private and out of source control. The key that decrypts them is stored in your system keychain as `ai.signet.secrets`:

- macOS: Keychain.
- Windows: Credential Manager.
- Linux: Secret Service, such as GNOME Keyring or KWallet.

On a Linux host with no Secret Service, such as a headless server, everything needed to read the secrets is in `.secrets/`. Protect that directory and its backups as you would the secrets themselves.

To back up your secrets, copy `.secrets/`. If the key is in your keychain, back up that entry too; the secrets can't be decrypted without it.

The keychain entry works only for the workspace path it was made for. After you move a workspace to another path, remove `.secrets/` from the new location, add your secrets again, and sign in to your AI providers again. Have the values ready before you move, because Signet doesn't print them.

## Use secrets over HTTP

The routes under `/api/secrets` list, store, and delete secrets, run commands, and manage providers. See the [secrets API](/api/runtime-extensions/#secrets).

## Troubleshooting

### Signet reports a locked keyring

Unlock your system keychain, then retry.

On macOS, if the login keychain is already unlocked, open Keychain Access and give the program that needs it access to the `ai.signet.secrets` item: the `signet` executable for the CLI, or the bundled Bun runtime for Signet Desktop. When you save an API key or sign in to a provider in the dashboard, Signet can ask for access itself. Choose **Always Allow**; a one-time **Allow** does not last.
