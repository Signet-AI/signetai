---
title: "Inference and routing"
description: "Configure inference accounts, targets, policies, workloads, and agent routes."
---

Signet sends every text-generation model call through one router, configured under the top-level
`inference` key in `agent.yaml`. Embeddings do not use the router; they follow the `embedding`
settings. The config has four layers:

- **Accounts** hold credentials: an API key name or an OAuth subscription.
- **Targets** say how to run a model: a provider API, a local server, or a harness through ACPX. Each
  target lists one or more named **models**. A route ref is `target/model`, for example
  `local/qwen`.
- **Policies** and **task classes** list route refs and set their order.
- **Workloads** bind Signet's own jobs (chat, Dreaming, recall aggregation) to a policy or a route
  ref. **Agents** add per-agent rosters and pins.

The daemon watches `agent.yaml` and reloads the routing config when the file changes. No restart is
needed.

## Minimal example

One local model is enough. With targets, no policies, and no `defaultPolicy`, the router creates a `default` policy over
all route refs, so every workload has a route. Streaming requests, such as `/api/inference/stream`,
only use models that declare `streaming: true`.

```yaml
inference:
  targets:
    local:
      executor: ollama
      endpoint: http://127.0.0.1:11434
      models:
        qwen:
          model: qwen3:4b
          streaming: true
```

A setup that uses an API model for chat and keeps background work on the local model:

```yaml
inference:
  defaultPolicy: main

  accounts:
    anthropic-api:
      kind: api
      providerFamily: anthropic
      credentialRef: ANTHROPIC_API_KEY

  targets:
    sonnet:
      executor: anthropic
      account: anthropic-api
      models:
        default:
          model: claude-sonnet-5-5
          reasoning: medium
          toolUse: true
          streaming: true
    local:
      executor: ollama
      endpoint: http://127.0.0.1:11434
      models:
        qwen:
          model: qwen3:4b

  policies:
    main:
      mode: automatic
      defaultTargets:
        - sonnet/default
        - local/qwen

  workloads:
    interactive:
      target: sonnet/default
    memoryExtraction:
      target: local/qwen
    default:
      target: local/qwen
```

Check the result with `signet route doctor` and `signet route explain "hello"`. See
[Inspect routes](#inspect-routes).

## How a route is chosen

For each request the router:

1. Finds the workload binding for the operation (see [inference.workloads](#inferenceworkloads)).
2. Picks the policy: the request's explicit policy, then the workload's `policy`, then the agent's
   `defaultPolicy`, then `inference.defaultPolicy`, then the first policy in the file.
3. Picks the task class: the request's task class, then the workload's `taskClass` (each only if it
   is defined under `taskClasses`), then the first task class whose `keywords` match the prompt, then
   `hard_coding` for code-like prompts, `local_sensitive` for `local_only` requests, and finally
   `memory_extraction`, `session_synthesis`, or `interactive` by operation.
4. Builds the candidate list in this order: explicit request targets, the agent's pin for the task
   class (or its `default` pin), the agent's `preferredTargets` for the task class, then either the
   workload's `target` or the task class `preferredTargets` + policy `taskTargets` + policy
   `defaultTargets`. When the workload has no `target`, the rest of the roster follows. Then come
   the policy's `fallbackTargets` that are not already in the list. A ref that appears more than
   once keeps its earliest position.
5. Blocks candidates that fail a hard gate: privacy, `local_only` on a target whose kind is not
   `local`, tool use, streaming, multimodal input, context window, cost ceiling, latency (an estimate
   above twice the budget), an unavailable executor, or a missing, expired, or rate-limited account.
6. Selects a candidate. `strict` takes the first candidate in order that passes the gates.
   `automatic` and `hybrid` take the highest score; the score favors earlier preference order, a
   reasoning depth that fits the task, local executors, healthy runtime state, and fits within
   latency and cost limits. `hybrid` currently behaves the same as `automatic`.

If the selected route fails when it runs, the router tries the remaining candidates in order.
Cancellation stops the retries, and so do Pi provider and Pi agent-session deadlines. An ACPX
timeout moves on to the next candidate. A streaming request that has already opened its stream
returns the error instead of switching routes.

## Reference

Most keys also accept a snake_case spelling, for example `default_policy`, `task_classes`,
`credential_ref`, and `allowed_tools`.

### inference

| Key | Default | Meaning |
|-----|---------|---------|
| `enabled` | `true` when at least one valid target exists, otherwise `false` | Turns routing on or off. With routing off, every routed call fails. |
| `defaultPolicy` | First policy in `policies` | Policy used when nothing more specific applies. If it names a policy that does not exist while other policies are defined, the whole routing config is invalid. |
| `accounts` | none | [Accounts](#inferenceaccounts). |
| `targets` | none | [Targets](#inferencetargets). |
| `policies` | synthesized `default` | [Policies](#inferencepolicies). |
| `taskClasses` | none | [Task classes](#inferencetaskclasses). |
| `workloads` | none | [Workload bindings](#inferenceworkloads). |
| `agents` | none | [Per-agent routing](#inferenceagents). |

When `targets` has entries and neither `policies` nor `defaultPolicy` is set, the router
synthesizes a `default` policy with `mode: automatic` and every route ref in both `defaultTargets`
and `fallbackTargets`. `signet route list` shows it like any other policy, and `signet route doctor`
warns that routing relies on it.

A config error makes every routed call return `invalid-config` until it is fixed. Errors are a
`defaultPolicy` that names a missing policy and an invalid `openrouter` block. Missing references
elsewhere (a workload, policy, agent, or task class that names a route ref, policy, account, or task
class that does not exist) are logged as warnings.

A target that does not parse (for example `executor: acpx` without `agent`, or no model with a
`model` value) is dropped without a warning; it does not appear in `signet route list`
([#2377](https://github.com/Signet-AI/signetai/issues/2377)).

### inference.accounts

Named credentials that targets reference with `account`.

| Field | Required | Meaning |
|-------|----------|---------|
| `kind` | yes | `api` or `subscription_session`. |
| `providerFamily` | yes | pi-ai provider id, for example `anthropic`, `openrouter`, `openai-codex`, or `github-copilot`. |
| `credentialRef` | no | Name of the API key. Signet reads the environment variable with this name first, then the encrypted secret with this name. With `kind: subscription_session` and an OAuth `providerFamily`, a signed-in OAuth credential is used first, and `credentialRef` applies only when none is available. |
| `label` | no | Display name. |
| `sessionRef` | no | Parsed; not used by routing. |
| `usageTier` | no | Parsed; not used by routing. |

An account without `kind` or `providerFamily` is ignored.

For an OAuth subscription, set `kind: subscription_session`, use the OAuth provider id as
`providerFamily`, and omit `credentialRef`. List the OAuth providers with
`GET /api/inference/oauth/providers` and connect one with `POST /api/inference/oauth/login/:id`.
Signet stores the OAuth credential in its encrypted secret store and refreshes it through pi-ai at
request time. An account whose `providerFamily` is an OAuth provider also uses OAuth when it has no
`credentialRef`, whatever its `kind`.

`anthropic`, `openrouter`, remote `openai-compatible`, and OAuth-backed targets need a credential.
Without one the target is blocked with `missing credential`.

### inference.targets

| Field | Required | Default | Meaning |
|-------|----------|---------|---------|
| `executor` | yes | | How the target runs. See [Executors](#executors). Lowercase letters, digits, `.`, `_`, `-`. |
| `models` | yes | | Map of model id to [model entry](#model-entries). At least one entry must have `model`. |
| `account` | no | | Account id from `inference.accounts`. |
| `endpoint` | no | provider default | Base URL. `baseUrl` is accepted too. |
| `kind` | no | inferred | `local`, `gateway`, `api`, or `subscription_session`. Inferred as `local` for `ollama` and `llama-cpp`, `gateway` for `openai-compatible`, `subscription_session` for `acpx`, and `api` otherwise. |
| `privacy` | no | inferred | `remote_ok`, `restricted_remote`, or `local_only`. Inferred as `local_only` for `ollama`, `llama-cpp`, and `openai-compatible` on a loopback or empty endpoint; `restricted_remote` for `acpx`; `remote_ok` otherwise. |
| `thinking` | no | | Local chat-template thinking control. See [Local thinking](#local-thinking). |
| `openrouter` | no | | OpenRouter options. See [OpenRouter](#openrouter). |
| ACPX fields | for `acpx` | | See [ACPX targets](#acpx-targets). |

A `local_only` task only runs on a target whose `kind` is `local`. A local `openai-compatible`
server is inferred as `gateway`, so set `kind: local` on it to serve `local_only` tasks
([#2380](https://github.com/Signet-AI/signetai/issues/2380)).

#### Executors

| Executor | Runs through |
|----------|--------------|
| `anthropic` | Anthropic API (pi-ai). |
| `openrouter` | OpenRouter API (pi-ai). |
| `ollama` | Ollama server. |
| `llama-cpp` | llama.cpp server. |
| `openai-compatible` | Any OpenAI-compatible endpoint. |
| `acpx` | A harness CLI through ACPX. See [ACPX targets](#acpx-targets). |
| any other pi-ai provider id | That pi-ai provider. `GET /api/inference/catalog` lists the ids under `providers` and their models under `models`. |

For a pi-ai provider id outside the first five, the `model` must exist in the pi-ai catalog for that
provider; otherwise the target fails with `Unknown pi-ai model`. The provider family is the
account's `providerFamily` when the target has an account, otherwise the executor.

The `claude-code`, `codex`, `opencode`, `kimi`, and `command` executors are retired. See
[Retired executors](#retired-executors).

#### Model entries

| Field | Required | Default | Meaning |
|-------|----------|---------|---------|
| `model` | yes | | Provider-native model id. Entries without it are ignored. |
| `label` | no | | Display label. |
| `reasoning` | no | `medium` | `low`, `medium`, or `high`. Other values become `medium`. |
| `contextWindow` | no | | Maximum prompt tokens. A task class `expectedInputTokens` above it blocks the model. |
| `toolUse` | no | undeclared | `false` blocks the model for tool-required requests. Omitted does not block. |
| `streaming` | no | undeclared | Only `true` passes a streaming requirement. |
| `multimodal` | no | undeclared | Only `true` passes a multimodal requirement. |
| `costTier` | no | | `low`, `medium`, or `high`. Compared with cost ceilings. |
| `averageLatencyMs` | no | by kind | Latency estimate for routing. Without it: `local` 50, `gateway` 250, `api` 350, `subscription_session` 900. |

#### OpenRouter

For `executor: openrouter`, an `openrouter` block sets reasoning and OpenRouter provider routing.

| Field | Meaning |
|-------|---------|
| `reasoning.enabled` | `true` requests `medium` reasoning, whatever the model's `reasoning` value. |
| `reasoning.maxTokens` | Parsed but not sent ([#2379](https://github.com/Signet-AI/signetai/issues/2379)). |
| `provider.order`, `provider.only`, `provider.ignore` | Non-empty arrays of non-empty strings. |
| `provider.allowFallbacks`, `provider.requireParameters` | JSON booleans. `"false"` is invalid. |
| `provider.dataCollection` | `allow` or `deny`. |
| `provider.quantizations` | Non-empty array of `fp32`, `fp16`, `bf16`, `fp8`, `fp6`, `int8`, `int4`, `fp4`. |
| `provider.sort` | A non-empty string, or an object with `by` (non-empty string), `partition` (non-empty string or `null`), or both. |
| `provider.maxPrice.prompt`, `provider.maxPrice.completion` | Non-negative numbers or numeric strings. |

`allow_fallbacks`, `require_parameters`, `data_collection`, and `max_price` are accepted too. A
`provider` value that breaks any rule invalidates the whole routing config: every routed call returns
`invalid-config` until it is fixed.

#### Local thinking

For `ollama`, `llama-cpp`, and `openai-compatible`, `thinking` controls chat-template thinking.

| Field | Required | Meaning |
|-------|----------|---------|
| `format` | yes | `qwen-chat-template`, `chat-template`, or `qwen`. Without a valid `format` the block is ignored. |
| `budgetTokens` | no | Thinking token budget sent with each request. |
| `budgetField` | no | Request field for the budget: `thinking_token_budget` (default), `thinking_budget`, or `thinking_budget_tokens`. |
| `chatTemplateKwargs` | no | For `chat-template`, the template kwargs. Default: `enable_thinking` set from the thinking state. |

With `thinking` set, the model's `reasoning` picks the thinking level (`low`, `medium`, or `high`).

### inference.policies

All fields are optional. An empty policy is valid.

| Field | Default | Meaning |
|-------|---------|---------|
| `mode` | `automatic` | `strict`, `automatic`, or `hybrid`. See [How a route is chosen](#how-a-route-is-chosen). |
| `allow` | all | Route refs listed as allowed. |
| `deny` | none | Route refs listed as denied. |
| `defaultTargets` | none | Preferred route refs, in order. |
| `taskTargets` | none | Map of task class to preferred route refs. |
| `fallbackTargets` | none | Route refs tried after the preferred ones. |
| `maxLatencyMs` | none | Latency budget when the task class sets none. |
| `costCeiling` | none | `low`, `medium`, or `high`. Used when the task class sets none. |

### inference.taskClasses

All fields are optional. A task class tells the router what a kind of request needs.

| Field | Default | Meaning |
|-------|---------|---------|
| `reasoning` | `medium` | Required reasoning depth. Affects the score, not a gate. |
| `toolsRequired` | | `true` blocks models with `toolUse: false`. |
| `streamingPreferred` | | `true` blocks models without `streaming: true`. It is a requirement, not a preference ([#2381](https://github.com/Signet-AI/signetai/issues/2381)). |
| `multimodalRequired` | | `true` blocks models without `multimodal: true`. |
| `privacy` | `remote_ok` | Minimum target privacy. `local_only` also requires a target with kind `local`. |
| `maxLatencyMs` | | Latency budget. Overrides the policy's. |
| `costCeiling` | | `low`, `medium`, or `high`. Overrides the policy's. |
| `expectedInputTokens` | | Blocks models whose `contextWindow` is smaller. |
| `expectedOutputTokens` | | Parsed; not used by routing. |
| `preferredTargets` | | Preferred route refs for this class. |
| `keywords` | | Case-insensitive substrings that select this class from the prompt. |

The router also knows these task class names without a definition: `interactive`,
`memory_extraction`, `session_synthesis`, `hard_coding`, and `local_sensitive`. Define them to give
them requirements.

### inference.workloads

A workload binding connects one of Signet's jobs to the router. Each binding has these optional
fields; a binding with none of them is ignored.

| Field | Meaning |
|-------|---------|
| `policy` | Policy id for this workload. |
| `taskClass` | Task class for this workload's requests. |
| `target` | Route ref (`target/model`) to prefer. Setting `target` replaces the roster and the task class and policy preferences in the candidate list. Explicit request targets, agent pins, and agent `preferredTargets` still come before it, and the policy's `fallbackTargets` still follow. |

| Workload key | Used by | Falls back to |
|--------------|---------|---------------|
| `interactive` | Dashboard chat and interactive API requests | `default`, then `memoryExtraction` |
| `memoryExtraction` | Dreaming passes and session synthesis | `default` |
| `aggregateRecall` | Aggregate recall answers | `memoryExtraction`, then `default` |
| `repair` | Repair work | `memoryExtraction`, then `default` |
| `default` | Requests with no more specific workload, such as reflections | none |

`memory_extraction` and `aggregate_recall` are accepted as spellings of `memoryExtraction` and
`aggregateRecall`. When no binding applies, the router uses the policy chain from
[How a route is chosen](#how-a-route-is-chosen). There is no built-in fallback model: with no
targets, routing is off and background model work has no provider.

`aggregateRecall` cannot use an `acpx` target. ACPX candidates are removed for it.

A `target` that names a missing route ref is a warning, not an error. The router then uses the
policy's `fallbackTargets`; with the synthesized `default` policy that is every target
([#2378](https://github.com/Signet-AI/signetai/issues/2378)).

The Dashboard inference settings write targets named `background` and `aggregation`, bind
`memoryExtraction` and `aggregateRecall` to them, and add a `default` policy when none exists.

### inference.agents

Per-agent routing, keyed by Signet agent id. All fields are optional.

| Field | Meaning |
|-------|---------|
| `defaultPolicy` | Policy for this agent when the workload sets none. |
| `roster` | Route refs listed for this agent. Empty means all. |
| `preferredTargets` | Map of task class to preferred route refs. |
| `pinnedTargets` | Map of task class (or `default`) to one route ref. Placed ahead of all preferences. Usually managed with `signet route pin`. |

### Dashboard chat

Dashboard chat runs as the `interactive` workload with tools required. Without an `interactive`
binding it uses `default`, then `memoryExtraction`. The selected route must be a Pi provider target
(not `acpx`) whose model does not set `toolUse: false`. An ACPX route fails with
`ACPX agent target requires the scoped Signet MCP binding`.

## ACPX targets

`executor: acpx` runs a harness CLI (Claude Code, Codex, OpenCode, and others) through
[ACPX](https://www.npmjs.com/package/acpx). Signet runs one command per call and sends the prompt on
stdin:

```text
npx -y acpx@0.12.0 --format quiet --timeout <s> [flags] <agent> exec --file -
```

Set the ACPX fields on the target directly, or inside an `acpx:` block. Use one form per target.
The automatic migration of retired executors writes the block form. Each example below goes under
`inference.targets`.

Flat form:

```yaml
codex-cli:
  executor: acpx
  agent: codex
  hooks: disabled
  models:
    default:
      model: gpt-5.4-mini
```

Block form:

```yaml
codex-cli:
  executor: acpx
  acpx:
    agent: codex
    hooks: disabled
  models:
    default:
      model: gpt-5.4-mini
```

| Field | Default | Meaning |
|-------|---------|---------|
| `agent` | required | ACPX agent name, for example `claude`, `codex`, `opencode`, `gemini`, `pi`, `openclaw`, or `kimi`. `claude-code` is sent as `claude`. |
| `version` | `0.12.0` | ACPX package version. `acpxVersion` is accepted too. Used only when `bin` is unset. |
| `bin` | `npx` | Launcher. Set it to an installed `acpx` binary to skip the package fetch. |
| `package` | `acpx@<version>` | Package ref passed to the launcher. |
| `mode` | `exec` | `exec` or `session`. With `session` and a `session` name, Signet passes `-s <session>`. |
| `session` | | ACPX session name for `mode: session`. |
| `cwd` | | Working directory. With `hooks: disabled` and no `cwd`, Signet uses an `acpx-background` directory in the workspace runtime directory. |
| `permissions` | not passed | `inherit`, `deny-all`, `approve-reads`, or `approve-all`. The last three pass `--deny-all`, `--approve-reads`, or `--approve-all`. |
| `hooks` | `inherit` | `disabled` sets `SIGNET_NO_HOOKS=1` and `SIGNET_ENABLED=false` for the harness and defaults `allowedTools` to an empty list. `enabled` clears `SIGNET_NO_HOOKS`. |
| `terminal` | `inherit` | `false` or `disabled` passes `--no-terminal`. Also accepts `true`, `enabled`, `inherit`. |
| `allowedTools` | | Passed as `--allowed-tools` (comma-joined). |
| `format` | `quiet`, or `json` for sterile OpenCode targets and when `captureEvents` is `true` | `quiet` or `json`. `json` parses ACPX JSON events and extracts the final reply. `outputFormat` is accepted too. |
| `captureEvents` | `false` | `true` makes `json` the default format. Routed callers, including Dreaming, do not receive the captured events. |
| `maxCapturedEvents` | `200` | Maximum events captured per call. Like `captureEvents`, it has no effect on what routed callers receive. |
| `emptyResponseRetries` | `1` | Fresh-session retries after an exit-0 empty reply. Capped at 3. Applies only to sterile targets: `hooks: disabled`, `permissions: deny-all`, and no allowed tools. |
| `modelSelection` | `agent` for OpenCode, `acp` otherwise | `acp` passes the route's model as `--model`. `agent` leaves model choice to the harness's own config, except that sterile OpenCode targets still receive the route's model through an injected OpenCode config; `signet route doctor` warns about these targets. |
| `timeoutMs` | `60000` | Deadline per call when the caller sets none. A caller deadline, such as the Dreaming pass timeout, takes precedence. |
| `extraArgs` | | Extra ACPX arguments, placed after Signet's flags and before the agent name. |

An ACPX target is available only when its launcher (`npx` or `bin`) is on the daemon's `PATH`.

### Sterile ACPX target

A sterile target runs the harness with Signet hooks off, all permissions denied, and no tools. It
suits plain completions. Dreaming needs tools, so use the [Dreaming target](#acpx-target-for-dreaming)
for the `memoryExtraction` workload instead.

```yaml
inference:
  targets:
    sterile-codex:
      executor: acpx
      agent: codex
      permissions: deny-all
      hooks: disabled
      terminal: false
      format: json
      models:
        mini:
          model: gpt-5.4-mini
```

An empty reply from a sterile target is retried in a fresh session (`emptyResponseRetries`, default
1).

### ACPX target for Dreaming

A Dreaming pass gives an ACPX agent its tools through an MCP server named `signet_dreaming`. For each
attempt the daemon writes a temporary MCP config, passes it with `--mcp-config`, and removes it
afterward. The target must let the agent call those tools.

```yaml
inference:
  defaultPolicy: dreaming
  targets:
    dreaming-claude:
      executor: acpx
      agent: claude
      permissions: deny-all
      hooks: disabled
      terminal: false
      allowedTools:
        - mcp__signet_dreaming
      models:
        default:
          model: haiku
  policies:
    dreaming:
      mode: strict
      defaultTargets:
        - dreaming-claude/default
  workloads:
    memoryExtraction:
      policy: dreaming
```

- `hooks: disabled` without `allowedTools` passes an empty tool list. The agent then cannot call the
  Dreaming tools.
- Signet passes `allowedTools` to ACPX as given. In Claude Code permission rules,
  `mcp__signet_dreaming` matches every tool of the `signet_dreaming` server.
- `permissions` is passed to ACPX as given.

Other agents name MCP tools differently. Check the agent's own naming before you set `allowedTools`.

## Retired executors

The `claude-code`, `codex`, `opencode`, `kimi`, and `command` executors are retired. A target that
names one still loads, but it is unavailable and `signet route doctor` shows the error. Replace it
with `executor: acpx` and an `agent` (`claude`, `codex`, `opencode`, or `kimi`). `command` has no
automatic replacement.

On startup the daemon runs one-time config migrations. One of them rewrites
`inference.targets.*.executor` values `claude-code`, `codex`, `opencode`, and `kimi` to `acpx` with
an `acpx: { agent: ... }` block. It runs only once per workspace: after the first start
`configVersion` is past it, so a retired executor added later is not migrated on restart, even
though the error message says a restart re-runs it ([#2376](https://github.com/Signet-AI/signetai/issues/2376)). Edit such targets by hand. See
[Upgrading](/upgrading/).

## Inspect routes

`signet route` (alias `signet inference`) talks to the running daemon.

| Command | Does |
|---------|------|
| `signet route list` | Shows policies, task classes, workload bindings, targets, and runtime health. `--json` for raw output. |
| `signet route status` | Same output as `list`. |
| `signet route doctor` | Lists unavailable route refs with the reason, ACPX targets with agent-managed model selection, and a warning when routing relies on the synthesized `default` policy. Exits 1 in text mode when a route ref is unavailable. With `--json` it reports the same issues but exits 0 ([#2384](https://github.com/Signet-AI/signetai/issues/2384)). |
| `signet route explain <prompt>` | Dry-runs a decision and shows each candidate's reasons and blocks. Options: `--agent`, `--task-class`, `--operation` (default `interactive`), `--privacy`, `--policy`, `--target`, `--refresh`, `--debug`, `--json`. |
| `signet route test <prompt>` | Runs a real routed prompt. Same options as `explain`, plus `--max-tokens` and `--timeout <ms>` (up to 600000). |
| `signet route pin <targetRef>` | Writes `inference.agents.<agent>.pinnedTargets.<taskClass>`. `--agent` and `--task-class` default to `default`. |
| `signet route unpin` | Removes that pin. |

`pin` and `unpin` rewrite `agent.yaml` and may change comments and formatting. If the file exists,
they refuse unless you pass `--rewrite-agent-yaml`.
