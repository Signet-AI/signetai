---
title: "Environment variables"
description: "Every user-facing environment variable read by the Signet daemon, CLI, connectors, and hooks, with defaults and effects."
---

Signet reads most settings from `agent.yaml`. The environment variables below override a setting for one process, carry credentials, or tune behavior that has no config key. Use the exact values shown, with no surrounding whitespace.

## Where variables take effect

- **Daemon.** The daemon reads its environment when it starts. Restart it after changing a daemon variable.
- **Daemon started by `signet daemon start`.** With systemd or launchd, the CLI passes these variables from your shell to the daemon: `SIGNET_PATH`, `SIGNET_HOST`, `SIGNET_BIND`, `SIGNET_DAEMON_RUNTIME`, the `SIGNET_TELEMETRY_*` variables, `HOME`, `XDG_CONFIG_HOME`, `CODEX_HOME`, `HERMES_HOME`, `KIMI_SHARE_DIR`, and `KIMI_CODE_HOME`. For other variables, see [Troubleshooting](#troubleshooting).
- **CLI.** Each `signet` command reads the environment of the shell that runs it.
- **Generated harness config.** `signet sync`, `signet setup`, and `signet connector install` write some variables, such as the daemon URL, agent ID, and hook timeouts, into the harness's own config files. Rerun `signet sync` after changing them. See [Remote harness connectors](/remote-connectors/).
- **Runtime plugins.** The OpenCode, pi, Oh My Pi, OpenClaw, and Hermes Agent integrations read variables from the harness process.

## Workspace

| Variable | Default | Effect | Read by |
|---|---|---|---|
| `SIGNET_PATH` | unset | Workspace directory. Highest precedence | CLI, daemon, connectors, plugins |
| `SIGNET_WORKSPACE` | unset | Workspace directory, used when `SIGNET_PATH` is unset | CLI, daemon, connectors |
| `XDG_CONFIG_HOME` | `~/.config` | Parent of `signet/workspace.json`, the saved workspace selection | CLI, daemon, connectors |
| `SIGNET_AGENT_WORKSPACE` | `$SIGNET_PATH/agents/<agent>` | Named-agent workspace for the Hermes Agent plugin | Hermes Agent |

The precedence among these is defined in [Workspace selection](/configuration/workspace-identity/#workspace-selection). Standalone connector installers (`npx @signetai/connector-<harness> install`) use only `--path`, `SIGNET_PATH`, and `~/.agents`, so pass `--path` to target any other workspace.

## Network and client connection

| Variable | Default | Effect | Read by |
|---|---|---|---|
| `SIGNET_PORT` | `3850` | Port that clients use for the local daemon URL, and the listen port of a daemon you run directly | daemon, CLI, connectors, plugins |
| `SIGNET_HOST` | `127.0.0.1` | Host that clients use for the local daemon URL. A hostname or IP address, not a URL | daemon, CLI, connectors, plugins |
| `SIGNET_BIND` | from `network.mode` | Daemon listen address. `signet daemon start` uses `SIGNET_HOST` when this is unset. An address other than loopback needs `team` mode. See [Network binding](/daemon/#network-binding) | daemon, `signet daemon start` |
| `SIGNET_DAEMON_URL` | unset | Daemon origin for clients, such as `https://signet.example.com`, without a path or credentials | CLI, connectors, plugins |
| `SIGNET_AGENT_ID` | `default` | Agent that requests act for when they do not name one | daemon, CLI hooks, connectors, plugins |
| `SIGNET_ACP_ALLOWED_ORIGINS` | unset | Comma-separated origins allowed as an ACP `baseUrl` even when they use `http` or a private or local host | daemon |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | Ollama URL for the native-embedding fallback and the Ollama status probe. Must be a full URL | daemon |

CLI commands take the daemon URL from `--url`, or from `--local`, which selects `http://127.0.0.1:$SIGNET_PORT`. Otherwise they use the first of these that is set:

1. `SIGNET_DAEMON_URL`.
2. `daemon.url` in the client config file that `signet login` writes (`~/.config/signet/config.yaml`, or `%APPDATA%\signet\config.yaml` on Windows), or in `agent.yaml` when that file does not exist. Skipped when `SIGNET_HOST` or `SIGNET_PORT` is set.
3. `http://$SIGNET_HOST:$SIGNET_PORT`.

The OpenCode, pi, Oh My Pi, and Hermes Agent integrations first use the URL that `signet connect` saved for that harness, then `SIGNET_DAEMON_URL`, then `http://$SIGNET_HOST:$SIGNET_PORT`.

## Authentication credentials

| Variable | Default | Effect | Read by |
|---|---|---|---|
| `SIGNET_API_KEY` | unset | Bearer token sent to the daemon | CLI, connectors, plugins, MCP server |
| `SIGNET_TOKEN` | unset | Legacy name for `SIGNET_API_KEY`, used only when `SIGNET_API_KEY` is unset | CLI, connectors, plugins, MCP server |
| `SIGNET_API_KEY_FILE` | unset | Path to a file holding the bearer token | SDK clients, CLI, Hermes Agent |
| `SIGNET_ADMIN_USERNAME` | `auth.login.password.username` (`admin`) | Dashboard password-login username | daemon |
| `SIGNET_ADMIN_PASSWORD` | unset | Plaintext dashboard password. Turns on password login | daemon |
| `SIGNET_ADMIN_PASSWORD_HASH` | `auth.login.password.passwordHash` | `pbkdf2-sha256$...` password hash. Turns on password login | daemon |

Store these values in a secret manager or the service environment, not in committed files. Token roles, scopes, and password login are described in [Authentication](/auth/).

## Hook timeouts

These variables set how long a harness waits for the daemon before it gives up and continues without Signet context.

| Variable | Default | Range | Effect |
|---|---|---|---|
| `SIGNET_SESSION_START_TIMEOUT` | `15000` ms | 1000–120000 | Session-start wait |
| `SIGNET_FETCH_TIMEOUT` | `15000` ms | 1000–120000 | Legacy session-start wait, used when `SIGNET_SESSION_START_TIMEOUT` is unset |
| `SIGNET_PROMPT_SUBMIT_TIMEOUT` | `5000` ms | 1000–120000 | Prompt-submit wait |

pi uses only the prompt-submit wait, and OpenClaw uses only the session-start wait.

To change a timeout for Claude Code, Codex, Kimi, or Muse Code:

1. Set the variable in the environment the harness starts from.
2. Run `signet sync` with the variable set, so the timeouts in the generated hooks match. For a connector installed with `npx @signetai/connector-<harness> install`, rerun that install with the same options instead.

## Hook and connector switches

| Variable | Effect | Read by |
|---|---|---|
| `SIGNET_BYPASS` | `1` turns off CLI hooks, pi's lifecycle hooks, and the Oh My Pi extension | CLI hooks, pi, Oh My Pi |
| `SIGNET_NO_HOOKS` | `1` turns off CLI hooks and the OpenCode plugin | CLI hooks, OpenCode |
| `SIGNET_ENABLED` | `false` disables the plugin or extension | OpenCode, pi, Oh My Pi |
| `SIGNET_HOOK_COMMAND` | Launcher written into generated hooks and MCP entries. See [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers) | connector install |
| `SIGNET_CLI_PATH` | Single-executable launcher, used when `SIGNET_HOOK_COMMAND` is unset | connector install |
| `SIGNET_RUNTIME_PATH` | `plugin` turns off OpenClaw's legacy hook handlers so only the plugin runs | OpenClaw legacy hooks |
| `SIGNET_CODEX_DISABLE_NATIVE_PLUGIN` | `1` installs Codex compatibility hooks instead of the native Codex plugin | Codex install |
| `SIGNET_CODEX_FORCE_COMPAT_HOOKS` | `1` installs compatibility hooks alongside the native Codex plugin | Codex install |
| `SIGNET_AGENT_READ_POLICY` | `isolated`, `shared` (default), or `group` for an agent the Hermes Agent installer registers | Hermes Agent install |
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
| `SIGNET_DB_OWNER_START_TIMEOUT_MS` | `15000` | How long the daemon waits for its database process to start, in ms. Must be a positive integer |
| `SIGNET_DAEMON_RUNTIME` | `compiled` | Daemon runtime for `signet daemon start`: `compiled` or `bun-js` |
| `SIGNET_DAEMON_JS_PATH` | unset | `daemon.js` bundle to run with `bun-js`. The `--daemon-js-path` flag overrides it |
| `SIGNET_INSPECTOR_PUBLIC` | unset | Public Bun inspector address, such as `127.0.0.1:9229/json`, for a daemon you start with the CLI. See [Profile the daemon](/cli/profiling/) |
| `SIGNET_FILE_PICKER`, `SIGNET_DIRECTORY_PICKER` | platform picker | Command the daemon runs to open a file or folder picker |
| `SIGNET_DOWNLOAD_BASE` | GitHub release URL | Base URL for native update downloads |
| `SIGNET_SOURCE_DIR` | unset | Source checkout used by `signet desktop` commands when `--repo` is not given |
| `SIGNET_HOOK_HEAD_IDLE_TTL_MS` | `43200000` (12 hours) | How long an open turn-boundary session waits for a new transcript snapshot before it closes, in ms. An integer from 1 through 604800000 (7 days) |
| `SIGNET_DB_PROFILE` | unset | `1` adds response headers that count database operations per request |

## Inference and providers

| Variable | Default | Effect |
|---|---|---|
| `SIGNET_MAX_LLM_CONCURRENCY` | `memory.pipelineV2.worker.maxLlmConcurrency` (`2`) | Concurrent background LLM calls, 1–256. Set `worker.maxLlmConcurrency` in `agent.yaml` for a permanent change |
| `SIGNET_INFERENCE_MAX_CONCURRENT_EXECUTE` | `8` | Concurrent `POST /api/inference/execute` requests |
| `SIGNET_INFERENCE_MAX_CONCURRENT_NATIVE_STREAMS` | `8` | Concurrent native streaming requests |
| `SIGNET_INFERENCE_MAX_CONCURRENT_GATEWAY_STREAMS` | `16` | Concurrent OpenAI-compatible gateway streams |
| `SIGNET_INFERENCE_MAX_CONCURRENT_TOTAL` | `24` | Total concurrent inference requests |
| `OPENAI_API_KEY` | unset | API key for `embedding.provider: openai` when `embedding.api_key` is unset |
| Any `credentialRef` name | unset | An inference account's `credentialRef` (for example `ANTHROPIC_API_KEY`) is read from the environment first, then from Signet secrets |
| `SIGNET_EMBEDDING_WARM_NATIVE` | `embedding.warmNative` | `true` or `false`. Overrides `embedding.warmNative` |
| `SIGNET_EMBEDDING_REMOTE_HOST` | Hugging Face | Host that native embedding and reranker models are downloaded from |

Accounts and workloads are described in [Inference routing](/configuration/inference-routing/).

## Telemetry

| Variable | Effect |
|---|---|
| `SIGNET_TELEMETRY_OPTOUT` | `1` or `true` turns off usage telemetry for the daemon and CLI |
| `SIGNET_TELEMETRY_ENV` | `dev` marks events as development |
| `SIGNET_TELEMETRY_DEPLOYMENT_ROLE` | `personal`, `service`, `automation`, `development`, `ci`, or `unknown` |
| `SIGNET_TELEMETRY_INSTALL_CHANNEL` | `desktop`, `package-manager`, `source`, `container`, or `unknown` |

What is collected and how to turn it off are described in [Telemetry](/analytics/).

## Troubleshooting

### The daemon does not see a variable you exported

With systemd or launchd, `signet daemon start` does not pass most shell variables, such as provider API keys, to the daemon ([#2371](https://github.com/Signet-AI/signetai/issues/2371)). Store API keys as [Signet secrets](/secrets/), and on Linux set other variables in your systemd user environment before you start the daemon.
