---
title: "Secrets"
description: "Store and use sensitive values without writing them into configuration or prompts."
---

Signet secrets use a shared encrypted store in `@signet/core`. Local read, put, list, has, and delete commands can access that store directly when the daemon is not running. The CLI and API deliberately expose names and status, not raw stored values.

## Basic commands

```bash
# Prompt for a value without echoing it
signet secret put OPENAI_API_KEY

# Names only
signet secret list
signet secret has OPENAI_API_KEY

# Confirmation is required
signet secret delete OPENAI_API_KEY
```

Use a stored value from `agent.yaml` by reference:

```yaml
embedding:
  api_key: $secret:OPENAI_API_KEY
```

Do not place provider keys directly in YAML, shell history, screenshots, task prompts, or source control.

## Use a secret in a command

`signet secret exec` injects selected secrets into the child environment. When the daemon and native keyring are available, it keeps the existing asynchronous queue and returns a job id. When the daemon or the native keyring is unavailable, local commands use the same encrypted store directly, execute synchronously in-process, and return the command result. This fallback is intended for headless cron and systemd sessions and does not bypass locked, corrupt, or permission-denied keyrings. The command must name each injected secret before the command token:

```bash
signet secret exec --secret OPENAI_API_KEY \
  curl https://api.openai.com/v1/models
```

When the command was queued on the daemon, the CLI returns a job id. Inspect it with:

```bash
signet secret exec-status <job-id>
```

`exec-status` only applies to queued jobs; a command that ran locally has no job id. Local runs use the CLI's own workspace, environment, and working directory, not the daemon's. `--timeout` sets the run limit in seconds: default 300, minimum 1, maximum 1800.

The command line is constructed so shell-level secret expansion is not used. Treat the child process, its output, and its working directory as sensitive anyway: a process that can read an injected environment variable can disclose it.

1Password, Bitwarden, and daemon queue-status commands still require a running Signet daemon. If the daemon is unavailable, the CLI reports that requirement instead of silently changing provider behavior.

## External providers

The current CLI supports 1Password and Bitwarden integrations in addition to the local encrypted provider.

```bash
# 1Password service-account flow
signet secret onepassword connect
signet secret onepassword status
signet secret onepassword vaults

# Bitwarden session flow
bw unlock --raw | signet secret bitwarden connect --session-stdin
signet secret bitwarden status
signet secret bitwarden use local
signet secret bitwarden use bitwarden
```

Use an integration only when its access boundary matches the deployment. Keep its service token or session token out of process arguments and committed files.

## Storage and recovery

Local secret state is kept under `$SIGNET_WORKSPACE/.secrets/`. Keep this directory private and out of source control. Secret values are intentionally not available through a `get` command; `signet secret get NAME` explains how to use an existing reference instead.

New stores are keyring-first. Signet generates a random 256-bit master key and stores it as a generic credential named `ai.signet.secrets` in the current user account. The encrypted payload remains in `secrets.enc`. Headless Linux hosts without a user D-Bus session, or with a verified service inventory containing neither a registered nor an activatable Secret Service, may create a degraded machine-id-derived store. Selecting the unsupported Linux keyutils backend also uses this degraded mode. A failed, timed-out, or malformed service probe does not establish absence and refuses new secret writes; locked and permission-denied keyrings also fail closed.

The native adapter uses the platform user credential store:

- macOS: Keychain Services.
- Windows: user-scoped Credential Manager. Signet does not use a machine-wide DPAPI scope.
- Linux: Secret Service through the user D-Bus session, such as GNOME Keyring or KWallet. Signet does not silently switch to the kernel keyring.

Background secret reads, token refreshes, and health checks never prompt for an unlock. Completing an explicit OAuth sign-in or confirming an API-key save in the provider connection dialog may request Keychain authorization on macOS if the existing master key is locked or permission-denied. This request is limited to one active prompt, expires after two minutes, and is cancelled when the login session ends or the API-key dialog closes. Before the prompt, Signet explains the authorization choice. Choose Always Allow in the system prompt to persist access for the current helper application; a one-time Allow does not grant persistent access. Signet preserves the key and verifies a fresh noninteractive read of the same key before saving credentials. If access is still denied, it leaves the encrypted store untouched and reports how to retry. Signet does not edit Keychain access lists itself. A locked keyring is reported as a retryable `keyring-locked` condition and is not treated as missing credentials. An unavailable headless Linux keyring is distinct from an empty keyring. Existing local-first deployments can continue in the documented degraded compatibility mode when no native keyring is available. In that mode the key is derived from a machine ID that Signet saves in `.secrets/.machine-id`, and a persistent degraded marker is written that provider health reports. Signet prints no warning when it enters this mode ([#2335](https://github.com/Signet-AI/signetai/issues/2335)). Because the machine ID is stored beside the ciphertext, anyone who copies the whole `.secrets/` directory can decrypt it; this mode is much weaker than a native keyring. A locked or permission-denied keyring never triggers this fallback.

On macOS, the isolated secrets helper disables Keychain Services user interaction for background reads and writes; the explicit credential recovery above is the only exception. Access that requires consent fails closed instead of opening a password dialog. Unlock the login keychain or authorize the executable that runs the secrets helper for the `ai.signet.secrets` item in Keychain Access, then retry. The compiled CLI uses the installed Signet executable; the desktop daemon uses its bundled Bun runtime. A Node-based macOS caller uses the Bun executable resolved from its `PATH`. These executables have separate Keychain application identities, so authorizing Signet does not authorize Bun; sharing a workspace across runtimes may require authorizing each helper executable. Do not delete the item: it contains the key needed to decrypt existing secrets. The compiled Signet executable includes the helper runtime; Node-based macOS installations need Bun on `PATH` to run this noninteractive helper. If Bun is unavailable, secret access fails explicitly.

Secret lookups check the encrypted store for the requested name before accessing the keyring. Concurrent reads for the same workspace share one helper request. Provider health reports the last observed keyring access and master-key validation outcome without retaining the key, launching a helper, or reading a password. For a store that uses the native keyring, it reports degraded status before the first access because access has not been checked. A malformed master key reports unhealthy status and secret reads fail closed. A successful observation is not a guarantee that a subsequent read will succeed: actual reads check keyring access again.

Existing version-1 `secrets.enc` files migrate the first time a secret value is used or saved after the native keyring becomes available; listing names, checking a name, health checks, and deletion don't trigger it. Signet writes or reuses the keyring master key, decrypts and re-encrypts every entry into version 2, and atomically replaces the file. The old file stays unchanged until that replacement, so an interrupted or failed migration can be retried. Repeated access is idempotent. A version-2 file fails closed if its keyring item is missing or inaccessible; Signet never derives a replacement key for it.

Moving a workspace to a different machine or restoring it from backup is a security-sensitive operation. Restoring only `secrets.enc` is not sufficient after migration. Restore the platform keychain or use an explicit recovery export/import flow when available. Verify the recovered secret provider state before restarting automation. Do not hand-copy ciphertext or reset secret files to troubleshoot a provider issue.

## API boundary

The daemon exposes list, store, delete, execution, and external-provider status routes under `/api/secrets`. These routes are permission-protected in authenticated deployments. Use the CLI for ordinary operation and the [HTTP API](/api/) when building a controlled integration.

`POST /api/secrets/:name` accepts `{ "value": "...", "authorizeKeyring": true }`. The optional `authorizeKeyring` field must be a boolean and defaults to false. Ordinary saves remain noninteractive. A locked or denied keyring returns HTTP 423 with `code: "keyring-locked"` and `authorizationRequired: true` on macOS, explaining that the credential has not been saved. The provider connection dialog retains the entered key and offers **Authorize and save key**; only that explicit confirmation requests system consent. Cancellation aborts the helper request, and a fresh noninteractive read of the same master key must succeed before persistence. Provider selection remains unchanged: a locked local provider marker fails closed rather than redirecting a Bitwarden write into local storage.

Related: [Authentication](/auth/), [Self-Hosting](/self-hosting/), [Remote Harness Connectors](/remote-connectors/).
