---
title: "Environment variables"
description: "Every user-facing environment variable read by the Signet daemon, CLI, connectors, and hooks, with defaults and effects."
---

Signet reads most settings from `agent.yaml`. The environment variables below override a setting for one process, carry credentials, or tune behavior that has no config key. For how the workspace directory is chosen, see [Workspace selection](/configuration/workspace-identity/#workspace-selection).

Whitespace and empty-value handling vary by variable and by integration. Use the exact values shown below, with no surrounding whitespace. For example, the pi and Oh My Pi extensions compare `SIGNET_ENABLED` to `false` exactly, and pi treats an empty `SIGNET_ENABLED` as enabled even when its config file disables it.

## Where variables take effect

- **Daemon.** The daemon reads its environment when it starts. Restart it after changing a daemon variable.
- **Daemon started by `signet daemon start`.** On Linux the CLI starts the daemon with `systemd-run --user`, and on macOS it writes a launchd job. In both cases the CLI forwards only a fixed set of variables: `SIGNET_PATH`, `SIGNET_PORT` (always `3850`), `SIGNET_HOST`, `SIGNET_BIND`, `SIGNET_DAEMON_RUNTIME`, the four `SIGNET_TELEMETRY_*` variables, `HOME`, `XDG_CONFIG_HOME`, `CODEX_HOME`, `HERMES_HOME`, `KIMI_SHARE_DIR`, `KIMI_CODE_HOME`, and internal runtime variables. The macOS job also gets `SIGNET_DIR` and `SIGNET_DASHBOARD_DIR`. Other variables set only in the shell that runs `signet daemon start`, including log, credential, and provider variables, are not forwarded to the daemon ([#2371](https://github.com/Signet-AI/signetai/issues/2371)). On Linux, the environment of your systemd user manager still applies to the daemon. On Windows, or when `systemd-run` fails, the daemon inherits the full environment.
- **Port.** `signet daemon start` always starts the daemon on port 3850, even when `SIGNET_PORT` is set ([#2370](https://github.com/Signet-AI/signetai/issues/2370)). To use another port, run the daemon directly with `SIGNET_PORT` set.
- **CLI.** Each `signet` command reads the environment of the shell that runs it.
- **Generated harness config.** `signet sync`, `signet setup`, and `signet connector install` write some variables, such as the daemon URL, API key, agent ID, and hook timeouts, into the harness's own config files. Rerun `signet sync` after changing them. See [Remote harness connectors](/remote-connectors/).
- **Runtime plugins.** The OpenCode, pi, Oh My Pi, OpenClaw, and Hermes Agent integrations read variables from the harness process each time they run.

## Workspace

| Variable | Default | Effect | Read by |
|---|---|---|---|
| `SIGNET_PATH` | unset | Workspace directory. Highest precedence | CLI, daemon, connectors, plugins |
| `SIGNET_WORKSPACE` | unset | Workspace directory, used when `SIGNET_PATH` is unset | CLI, daemon, connectors |
| `XDG_CONFIG_HOME` | `~/.config` | Parent of `signet/workspace.json`, the persisted workspace selection | CLI, daemon, connectors |
| `SIGNET_AGENT_WORKSPACE` | `$SIGNET_PATH/agents/<agent>` | Named-agent workspace for the Hermes Agent plugin | Hermes Agent |

The precedence among these is defined in [Workspace selection](/configuration/workspace-identity/#workspace-selection).

Exceptions:

- Connectors that use Signet's shared workspace resolver skip a `SIGNET_PATH` or `SIGNET_WORKSPACE` that does not name an existing directory. They print a warning and use the next source instead. Standalone connector installers and the OpenCode plugin's offline identity fallback do not check: they use `SIGNET_PATH` as given.
- Standalone connector installers (`npx @signetai/connector-<harness> install`) use `--path`, then `SIGNET_PATH`, then `~/.agents`. They do not read `SIGNET_WORKSPACE` or `workspace.json`, so pass `--path` to target any other workspace.
- When `signet mcp` connects to a daemon on the same machine, it replaces `SIGNET_PATH` with the workspace that daemon reports.
- The daemon's default log directory uses `SIGNET_PATH`, then `~/.agents`. It does not follow `SIGNET_WORKSPACE` or `workspace.json` ([#2373](https://github.com/Signet-AI/signetai/issues/2373)). `signet daemon start` always sets `SIGNET_PATH`, so this matters only when you run the daemon directly.
- Queue diagnostics always use the default queue thresholds. Their repair actions read pipeline settings from `SIGNET_AGENTS_DIR`, then `AGENTS_DIR`, then `~/.agents/agent.yaml`, not from the selected workspace ([#1485](https://github.com/Signet-AI/signetai/issues/1485)).

## Network and client connection

| Variable | Default | Effect | Read by |
|---|---|---|---|
| `SIGNET_PORT` | `3850` | Daemon listen port. Clients use it to build the local daemon URL | daemon, CLI, connectors, plugins |
| `SIGNET_HOST` | `127.0.0.1` | Host that clients use for the local daemon URL. A hostname or IP address, not a URL | daemon, CLI, connectors, plugins |
| `SIGNET_BIND` | from `network.mode` | Daemon listen address. `localhost` mode binds `127.0.0.1`. In team mode, an explicit address is used as given. Outside team mode a non-loopback bind is refused and the daemon listens on `127.0.0.1`. `GET /health` reports the result in `binding` | daemon, `signet daemon start` |
| `SIGNET_DAEMON_URL` | unset | Daemon origin for clients, such as `https://signet.example.com` | CLI, connectors, plugins |
| `SIGNET_AGENT_ID` | `default` | Agent that requests act for when they do not name one | daemon, CLI hooks, connectors, plugins |
| `SIGNET_ACP_ALLOWED_ORIGINS` | unset | Comma-separated origins allowed as an ACP `baseUrl` even when they use `http` or a private or local host | daemon |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | Ollama URL for the native-embedding fallback and the Ollama status probe. Must be a full URL | daemon |

CLI commands normally pick the daemon URL for their requests in this order. `--url` takes precedence over the list. `--local` selects `http://127.0.0.1:$SIGNET_PORT` and cannot be combined with `--url` or `--org`. With `--non-interactive`, when no `--org`, URL, `SIGNET_DAEMON_URL`, or API key is set, the CLI uses the local daemon even if `SIGNET_HOST` is set.

1. `SIGNET_DAEMON_URL`.
2. `daemon.url` in the client config file that `signet login` writes (`~/.config/signet/config.yaml`, or `%APPDATA%\signet\config.yaml` on Windows), or in `agent.yaml` when that file does not exist. Skipped when `SIGNET_HOST` or `SIGNET_PORT` is set.
3. `http://$SIGNET_HOST:$SIGNET_PORT`.

Some requests go elsewhere. The check for a running daemon can use a different address (see [Daemon not running](/cli/environment/#daemon-not-running)), and so can `signet daemon logs` (see [Work with a remote daemon](/getting-started/operate/#work-with-a-remote-daemon)).

When no other URL is configured, other clients that use Signet's shared resolver use `SIGNET_DAEMON_URL`, then `http://$SIGNET_HOST:$SIGNET_PORT`.

These clients reject a `SIGNET_DAEMON_URL` that has a path, query, fragment, or embedded credentials. They also reject a `SIGNET_PORT` outside 1–65535. The daemon does not reject a bad port: it falls back to 3850.

The OpenCode, pi, Oh My Pi, and Hermes Agent runtime integrations first use the URL that `signet connect` saved for that harness. Then they use `SIGNET_DAEMON_URL`, and then `http://$SIGNET_HOST:$SIGNET_PORT`.

When `signet daemon start` runs with `SIGNET_HOST` set and `SIGNET_BIND` unset, the daemon binds to `SIGNET_HOST`.

## Authentication credentials

| Variable | Default | Effect | Read by |
|---|---|---|---|
| `SIGNET_API_KEY` | unset | Bearer token sent to the daemon | CLI, connectors, plugins, MCP server |
| `SIGNET_TOKEN` | unset | Legacy name for `SIGNET_API_KEY`, used only when `SIGNET_API_KEY` is unset | CLI, connectors, plugins, MCP server |
| `SIGNET_API_KEY_FILE` | unset | Path to a file holding the bearer token. Used instead of the registry entry's key file when the target daemon matches. Connectors normally use their registry entry | SDK clients, CLI, Hermes Agent |
| `SIGNET_ADMIN_USERNAME` | `auth.login.password.username` (`admin`) | Dashboard password-login username | daemon |
| `SIGNET_ADMIN_PASSWORD` | unset | Plaintext dashboard password. Turns on password login | daemon |
| `SIGNET_ADMIN_PASSWORD_HASH` | `auth.login.password.passwordHash` | `pbkdf2-sha256$...` password hash. Turns on password login | daemon |

Harness integrations resolve their daemon target and key through the Signet registry. Connector installers do not write `SIGNET_API_KEY`, `SIGNET_TOKEN`, or bearer headers into installed hooks, MCP configs, or process arguments. The Hermes Agent provider reads `HERMES_HOME` and the URL and key variables once, when it starts, and uses the registry entry for the active Hermes profile. Store these values in a secret manager or the service environment, not in committed files. Token roles, scopes, and password login are described in [Authentication](/auth/).

## Hook timeouts

These variables set how long a harness waits for the daemon before it gives up and continues without Signet context.

| Variable | Default | Range | Effect |
|---|---|---|---|
| `SIGNET_SESSION_START_TIMEOUT` | `15000` ms | 1000–120000 | Session-start wait |
| `SIGNET_FETCH_TIMEOUT` | `15000` ms | 1000–120000 | Legacy session-start wait, used when `SIGNET_SESSION_START_TIMEOUT` is unset or blank |
| `SIGNET_PROMPT_SUBMIT_TIMEOUT` | `5000` ms | 1000–120000 | Prompt-submit wait |

A non-numeric value, or a value below 1000, uses the default. A value above 120000 is capped at 120000.

When session start times out or the daemon is offline, `signet hook session-start` returns the identity files from disk with a status line.

Who reads them:

| Client | Session start | Prompt submit |
|---|---|---|
| `signet hook` (CLI hooks) | wait budget | wait budget |
| OpenCode plugin, Oh My Pi extension | wait budget | wait budget |
| pi extension | not used | wait budget |
| OpenClaw memory adapter | wait budget | not used |
| Claude Code generated hooks | hook timeout = ⌈(budget + 5000 ms) / 1000⌉ s | hook timeout = ⌈(budget + 5000 ms) / 1000⌉ s |
| Codex, Kimi, Muse Code generated hooks | hook timeout = ⌈budget / 1000⌉ + 5 s | hook timeout = ⌈budget / 1000⌉ + 2 s |

The generated hook timeouts are written when the connector is installed. Rerun `signet sync` after you change a timeout variable so the harness config picks it up. `signet sync` rewrites hooks only for the harnesses listed in the selected workspace's `agent.yaml`. For a connector installed with `npx @signetai/connector-<harness> install --path`, rerun that install with the same options you used the first time, such as `--path`, `--url`, and `--api-key-stdin`, instead. Only the Muse Code hooks also store the variable itself. For Claude Code, Codex, and Kimi, also set it in the environment the harness starts from; otherwise `signet hook` inside the longer hook timeout still waits only the default.

## Hook and connector switches

| Variable | Effect | Read by |
|---|---|---|
| `SIGNET_BYPASS` | `1` makes `signet hook` exit 0 before contacting the daemon. Also turns off pi's lifecycle hooks and the whole Oh My Pi extension | CLI hooks, pi, Oh My Pi |
| `SIGNET_NO_HOOKS` | `1` makes `signet hook` exit 0 before contacting the daemon. Also disables the OpenCode plugin | CLI hooks, OpenCode |
| `SIGNET_ENABLED` | `false` disables the plugin or extension | OpenCode, pi, Oh My Pi |
| `SIGNET_HOOK_COMMAND` | Launcher written into generated hooks and MCP entries. See [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers) | connector install |
| `SIGNET_CLI_PATH` | Single-executable launcher, used when `SIGNET_HOOK_COMMAND` is unset | connector install |
| `SIGNET_RUNTIME_PATH` | `plugin` turns off OpenClaw's legacy hook handlers so only the plugin runs | OpenClaw legacy hooks |
| `SIGNET_CODEX_DISABLE_NATIVE_PLUGIN` | `1` installs Codex compatibility hooks instead of the native Codex plugin | Codex install |
| `SIGNET_CODEX_FORCE_COMPAT_HOOKS` | `1` installs compatibility hooks alongside the native Codex plugin | Codex install |
| `SIGNET_AGENT_READ_POLICY` | `isolated`, `shared` (default), or `group` for an agent the Hermes Agent installer registers. `SIGNET_AGENT_MEMORY_POLICY` is an older name | Hermes Agent install |
| `SIGNET_AGENT_POLICY_GROUP` | Policy group, required with `group` | Hermes Agent install |
| `SIGNET_SKIP_AGENT_REGISTER` | `1` skips registering the named agent during Hermes Agent install | Hermes Agent install |

Session bypass through the API is described in [Bypass](/hooks/#bypass).

## Codex connector

| Variable | Default | Effect | Read by |
|---|---|---|---|
| `CODEX_HOME` | `~/.codex` | Codex state folder the connector writes to. The daemon's `signet_save_note` MCP tool also writes under it | Codex install, daemon |
| `CODEX_CLI_PATH` | unset | Codex executable to try first when the connector looks for one that supports `codex plugin` | Codex install |
| `CODEX_APP_PATH`, `CHATGPT_APP_PATH` | unset | Extra desktop app folders to search for a bundled Codex executable | Codex install |

See [Codex](/harnesses/codex/).

## Runtime and daemon process

| Variable | Default | Effect |
|---|---|---|
| `SIGNET_LOG_FILE` | unset | Write daemon logs to this file. Takes precedence over `SIGNET_LOG_DIR` |
| `SIGNET_LOG_DIR` | `logs` in the workspace runtime directory | Directory for daemon log files |
| `SIGNET_DB_OWNER_START_TIMEOUT_MS` | `15000` | How long the daemon waits for the database owner process to start, in ms |
| `SIGNET_DAEMON_RUNTIME` | `compiled` | Daemon runtime for `signet daemon start`: `compiled` or `bun-js`. Any other value is an error |
| `SIGNET_DAEMON_JS_PATH` | unset | `daemon.js` bundle to run with `bun-js`. The `--daemon-js-path` flag overrides it |
| `SIGNET_INSPECTOR_PUBLIC` | unset | Public Bun inspector address, such as `127.0.0.1:9229/json`, for a daemon you start with the CLI. `BUN_INSPECT` takes precedence. See [Profile the daemon](/cli/profiling/) |
| `SIGNET_FILE_PICKER`, `SIGNET_DIRECTORY_PICKER` | platform picker | Command the daemon runs to open a file or folder picker |
| `SIGNET_DOWNLOAD_BASE` | GitHub release URL | Base URL for native update downloads |
| `SIGNET_SOURCE_DIR` | unset | Source checkout used by `signet desktop` commands when `--repo` is not given |
| `SIGNET_HOOK_HEAD_IDLE_TTL_MS` | `43200000` (12 hours) | How long an unfinished transcript snapshot upload from a hook may sit idle before the daemon deletes it, in ms. Must be an integer from 1 through 604800000 (7 days), or the daemon does not start |
| `SIGNET_DB_PROFILE` | unset | Set to `1` to add `x-signet-owner-profile` and `x-signet-owner-profile-dropped` headers to responses, counting database owner operations per request |

Core bundles SQLite and sqlite-vec; `SIGNET_SQLITE_PATH` and `SIGNET_VEC_PATH` do not select libraries for workspace database connections.

`SIGNET_DB_OWNER_START_TIMEOUT_MS` covers only the owner process's startup handshake. The owner sends it before it opens SQLite, runs migrations, or loads extensions. Those steps run inside the owner and have their own deadlines. A value that is not a positive integer stops the database owner from starting.

## Inference and providers

| Variable | Default | Effect |
|---|---|---|
| `SIGNET_MAX_LLM_CONCURRENCY` | `memory.pipelineV2.worker.maxLlmConcurrency` (`2`) | Concurrent background LLM calls. A positive safe integer overrides the config value and is capped at 256. Any other value logs a warning and the config value applies |
| `SIGNET_INFERENCE_MAX_CONCURRENT_EXECUTE` | `8` | Concurrent `POST /api/inference/execute` requests |
| `SIGNET_INFERENCE_MAX_CONCURRENT_NATIVE_STREAMS` | `8` | Concurrent native streaming requests |
| `SIGNET_INFERENCE_MAX_CONCURRENT_GATEWAY_STREAMS` | `16` | Concurrent OpenAI-compatible gateway streams |
| `SIGNET_INFERENCE_MAX_CONCURRENT_TOTAL` | `24` | Total concurrent inference requests |
| `OPENAI_API_KEY` | unset | API key for `embedding.provider: openai` when `embedding.api_key` is unset |
| Any `credentialRef` name | unset | An inference account's `credentialRef` (for example `ANTHROPIC_API_KEY`) is read from the environment first, then from Signet secrets |
| `SIGNET_EMBEDDING_WARM_NATIVE` | `embedding.warmNative` | Overrides `embedding.warmNative`. Accepts `1`, `true`, `yes`, `on`, `0`, `false`, `no`, `off` |
| `SIGNET_EMBEDDING_REMOTE_HOST` | Hugging Face | Host the native embedding and reranker workers download models from |

The `SIGNET_INFERENCE_MAX_CONCURRENT_*` values must be positive integers. Other values use the default. Accounts and workloads are described in [Inference routing](/configuration/inference-routing/).

## Telemetry

| Variable | Effect |
|---|---|
| `SIGNET_TELEMETRY_OPTOUT` | `1` or `true` turns off usage telemetry for the daemon and CLI |
| `SIGNET_TELEMETRY_ENV` | `dev` marks events as development |
| `SIGNET_TELEMETRY_DEPLOYMENT_ROLE` | `personal`, `service`, `automation`, `development`, `ci`, or `unknown` |
| `SIGNET_TELEMETRY_INSTALL_CHANNEL` | `desktop`, `package-manager`, `source`, `container`, or `unknown` |

What is collected and how to turn it off are described in [Telemetry](/analytics/).
