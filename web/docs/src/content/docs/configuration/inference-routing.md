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
3. Picks the task class: the request's task class, then the workload's `taskClass`, then the first
   task class whose `keywords` match the prompt, then a built-in class that fits the request.
4. Builds the candidate list in this order: explicit request targets, the agent's pin, the agent's
   `preferredTargets`, then the workload's `target`. Without a workload `target`, the task class
   `preferredTargets`, policy `taskTargets`, policy `defaultTargets`, and the rest of the roster
   follow instead. The policy's `fallbackTargets` come last.
5. Blocks candidates that cannot serve the request: privacy, tool use, streaming, multimodal input,
   context window, cost ceiling, latency, an unavailable executor, or a missing, expired, or
   rate-limited account.
6. Selects a candidate. `strict` takes the first one in order. `automatic` takes the highest score,
   which favors earlier preference order, a reasoning depth that fits the task, local executors,
   healthy targets, and fitting the latency and cost limits.

If the selected route fails when it runs, the router tries the remaining candidates in order. A
streaming request that has already opened its stream returns the error instead.

## Reference

### inference

| Key | Default | Meaning |
|-----|---------|---------|
| `enabled` | `true` when at least one valid target exists, otherwise `false` | Turns routing on or off. With routing off, every routed call fails. |
| `defaultPolicy` | First policy in `policies` | Policy used when nothing more specific applies. Must name a defined policy. |
| `accounts` | none | [Accounts](#inferenceaccounts). |
| `targets` | none | [Targets](#inferencetargets). |
| `policies` | synthesized `default` | [Policies](#inferencepolicies). |
| `taskClasses` | none | [Task classes](#inferencetaskclasses). |
| `workloads` | none | [Workload bindings](#inferenceworkloads). |
| `agents` | none | [Per-agent routing](#inferenceagents). |

When `targets` has entries and neither `policies` nor `defaultPolicy` is set, the router
synthesizes a `default` policy with `mode: automatic` and every route ref in both `defaultTargets`
and `fallbackTargets`.

The config is invalid when `defaultPolicy` names a missing policy, a workload `target` names a
missing route ref, or a target is incomplete, for example has no model. If it is invalid when the
daemon starts, every routed call fails until you fix it. If you save an invalid change later, the
last valid config stays in use. Other names that do not exist are logged as warnings.
After you edit targets or workloads, run `signet route list` to check that each one appears as you
expect.

### inference.accounts

Named credentials that targets reference with `account`.

| Field | Required | Meaning |
|-------|----------|---------|
| `kind` | yes | `api` or `subscription_session`. |
| `providerFamily` | yes | pi-ai provider id, for example `anthropic`, `openrouter`, `openai-codex`, or `github-copilot`. |
| `credentialRef` | no | Name of the API key. Signet reads the environment variable with this name first, then the encrypted secret with this name. With `kind: subscription_session` and an OAuth `providerFamily`, a signed-in OAuth credential is used first, and `credentialRef` applies only when none is available. |
| `label` | no | Display name. |

For an OAuth subscription, set `kind: subscription_session`, use the OAuth provider id as
`providerFamily`, and omit `credentialRef`. List the OAuth providers with
`GET /api/inference/oauth/providers` and connect one with `POST /api/inference/oauth/login/:id`.
Signet stores the OAuth credential in its encrypted secret store and refreshes it when needed.

`anthropic`, `openrouter`, remote `openai-compatible`, and OAuth-backed targets need a credential.
Without one the target is blocked with `missing credential`.

A ChatGPT account signed in through `openai-codex` may not offer every model in the catalog.
`signet route doctor` warns when the account does not list a target's model, but the list alone
never blocks a target. When the provider rejects a model at request time, Signet blocks that target
for 15 minutes, and doctor shows the provider's message. The block ends sooner when the
daemon accepts a new configuration, when you sign in or out of that provider, or, for an account
with a `credentialRef`, when you change any stored secret. Refreshing the status does not end it. An API key read from an environment variable changes only when the daemon
restarts.

### inference.targets

| Field | Required | Default | Meaning |
|-------|----------|---------|---------|
| `executor` | yes | | How the target runs. See [Executors](#executors). |
| `models` | yes | | Map of model id to [model entry](#model-entries). At least one entry must have `model`. |
| `account` | no | | Account id from `inference.accounts`. |
| `endpoint` | no | provider default | Base URL. For OpenAI-compatible servers, Signet adds `/v1` only when the URL has no path. |
| `kind` | no | inferred | `local`, `gateway`, `api`, or `subscription_session`. Inferred as `local` for `ollama`, `llama-cpp`, and `openai-compatible` on a loopback or empty endpoint, `gateway` for other `openai-compatible` endpoints, `subscription_session` for `acpx`, and `api` otherwise. |
| `privacy` | no | inferred | `remote_ok`, `restricted_remote`, or `local_only`. Inferred as `local_only` for `ollama`, `llama-cpp`, and `openai-compatible` on a loopback or empty endpoint; `restricted_remote` for `acpx`; `remote_ok` otherwise. |
| `thinking` | no | | Local chat-template thinking control. See [Local thinking](#local-thinking). |
| `openrouter` | no | | OpenRouter options. See [OpenRouter](#openrouter). |
| ACPX fields | for `acpx` | | See [ACPX targets](#acpx-targets). |

A `local_only` task only runs on a target whose `kind` is `local`.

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

For a pi-ai provider id outside the first five, a `model` that is not in the pi-ai catalog for that
provider needs an `endpoint`, which Signet calls as an OpenAI-compatible server. Without one, the
target fails with `Unknown pi-ai model`.

#### Model entries

| Field | Required | Default | Meaning |
|-------|----------|---------|---------|
| `model` | yes | | Provider-native model id. |
| `label` | no | | Display label. |
| `reasoning` | no | `medium` | `low`, `medium`, or `high`. |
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
| `reasoning.maxTokens` | Turns reasoning on with this token limit. |
| `provider.order`, `provider.only`, `provider.ignore` | Non-empty arrays of non-empty strings. |
| `provider.allowFallbacks`, `provider.requireParameters` | `true` or `false`, unquoted. |
| `provider.dataCollection` | `allow` or `deny`. |
| `provider.quantizations` | Non-empty array of `fp32`, `fp16`, `bf16`, `fp8`, `fp6`, `int8`, `int4`, `fp4`. |
| `provider.sort` | A non-empty string, or an object with `by` (non-empty string), `partition` (non-empty string or `null`), or both. |
| `provider.maxPrice.prompt`, `provider.maxPrice.completion` | Non-negative numbers or numeric strings. |

#### Local thinking

For `ollama`, `llama-cpp`, and `openai-compatible`, `thinking` controls chat-template thinking.

| Field | Required | Meaning |
|-------|----------|---------|
| `format` | yes | `qwen-chat-template`, `chat-template`, or `qwen`. |
| `budgetTokens` | no | Thinking token budget sent with each request. |
| `budgetField` | no | Request field for the budget: `thinking_token_budget` (default), `thinking_budget`, or `thinking_budget_tokens`. |
| `chatTemplateKwargs` | no | For `chat-template`, the template kwargs. Default: `enable_thinking` set from the thinking state. |

With `thinking` set, the model's `reasoning` picks the thinking level (`low`, `medium`, or `high`).

### inference.policies

All fields are optional.

| Field | Default | Meaning |
|-------|---------|---------|
| `mode` | `automatic` | `strict` or `automatic`. See [How a route is chosen](#how-a-route-is-chosen). |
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
| `streamingPreferred` | | `true` ranks models with `streaming: true` higher. |
| `multimodalRequired` | | `true` blocks models without `multimodal: true`. |
| `privacy` | `remote_ok` | Minimum target privacy. `local_only` also requires a target with kind `local`. |
| `maxLatencyMs` | | Latency budget. Overrides the policy's. |
| `costCeiling` | | `low`, `medium`, or `high`. Overrides the policy's. |
| `expectedInputTokens` | | Blocks models whose `contextWindow` is smaller. |
| `preferredTargets` | | Preferred route refs for this class. |
| `keywords` | | Case-insensitive substrings that select this class from the prompt. |

The router also knows these task class names without a definition: `interactive`,
`memory_extraction`, `session_synthesis`, `hard_coding`, and `local_sensitive`. Define them to give
them requirements.

### inference.workloads

A workload binding connects one of Signet's jobs to the router. Set at least one of these fields:

| Field | Meaning |
|-------|---------|
| `policy` | Policy id for this workload. |
| `taskClass` | Task class for this workload's requests. |
| `target` | Route ref (`target/model`) to prefer. Must name a configured target and model. The policy's `fallbackTargets` still apply when it is unavailable. |

| Workload key | Used by | Falls back to |
|--------------|---------|---------------|
| `interactive` | Dashboard chat and interactive API requests | `default`, then `memoryExtraction` |
| `memoryExtraction` | Dreaming passes and session synthesis | `default` |
| `aggregateRecall` | Aggregate recall answers | `memoryExtraction`, then `default` |
| `repair` | Repair work | `memoryExtraction`, then `default` |
| `default` | Requests with no more specific workload, such as reflections | none |

When no binding applies, the router picks a policy as described in
[How a route is chosen](#how-a-route-is-chosen). There is no built-in fallback model: with no
targets, routing is off and background model work has no provider.

`aggregateRecall` cannot use an `acpx` target.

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

Dashboard chat runs as the `interactive` workload with tools required. The selected route must be a Pi provider target
(not `acpx`) whose model does not set `toolUse: false`. An ACPX route fails with
`ACPX agent target requires the scoped Signet MCP binding`.

## ACPX targets

`executor: acpx` runs a harness CLI (Claude Code, Codex, OpenCode, and others) through
[ACPX](https://www.npmjs.com/package/acpx), one command per call. Set the ACPX fields on the target
directly, or inside an `acpx:` block. Use one form per target. For example, under
`inference.targets`:

```yaml
codex-cli:
  executor: acpx
  agent: codex
  hooks: disabled
  models:
    default:
      model: gpt-5.4-mini
```

| Field | Default | Meaning |
|-------|---------|---------|
| `agent` | required | ACPX agent name, for example `claude`, `codex`, `opencode`, `gemini`, `pi`, `openclaw`, or `kimi`. |
| `version` | `0.12.0` | ACPX package version. Used only when `bin` is unset. |
| `bin` | `npx` | Launcher. Set it to an installed `acpx` binary to skip the package fetch. A relative path starts at the daemon's working directory, not at `cwd`. |
| `package` | `acpx@<version>` | Package ref passed to the launcher. |
| `mode` | `exec` | `exec` or `session`. |
| `session` | | ACPX session name for `mode: session`. |
| `cwd` | | Working directory. Without one, and with `hooks` unset or `disabled`, Signet uses an `acpx-background` directory in the workspace runtime directory. |
| `permissions` | not passed | `inherit`, `deny-all`, `approve-reads`, or `approve-all`. |
| `hooks` | not set | `inherit`, `enabled`, or `disabled`. Unset and `disabled` turn off Signet hooks in the harness. `disabled` also defaults `allowedTools` to an empty list. |
| `terminal` | `inherit` | `inherit`, `true`, or `false`. `false` turns off terminal access. |
| `allowedTools` | | List of tools the agent may use, passed to ACPX as given. |
| `format` | depends on the target | `quiet` or `json`. |
| `emptyResponseRetries` | `1` | Retries in a fresh session after an empty reply, up to 3. Applies only to [sterile targets](#sterile-acpx-target). |
| `modelSelection` | `agent` for OpenCode, `acp` otherwise | `acp` passes the route's model to ACPX. `agent` does not. |
| `timeoutMs` | `60000` | Deadline per call when the caller sets none. A caller deadline, such as the Dreaming pass timeout, takes precedence. |
| `extraArgs` | | Extra ACPX arguments, placed after Signet's flags and before the agent name. |

An ACPX target is available only when its launcher (`npx` or `bin`) is on the daemon's `PATH` or at the path `bin` names.

Signet recognizes its own runs only by the `acpx-background` directory. With a `cwd`, `hooks: inherit`, or
`hooks: enabled`, a run can be captured as one of your sessions.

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

### ACPX target for Dreaming

A Dreaming pass gives an ACPX agent its tools through an MCP server named `signet_dreaming`. The
target must let the agent call those tools.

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

With `hooks: disabled`, always set `allowedTools`; otherwise the agent cannot call the Dreaming
tools. In Claude Code, `mcp__signet_dreaming` matches every tool of that server. Other agents name
MCP tools differently, so check the agent's own naming first.

## Retired executors

The `claude-code`, `codex`, `opencode`, `kimi`, and `command` executors are retired. A target that
names one still loads, but it is unavailable and `signet route doctor` shows the error. Replace it
by hand with `executor: acpx` and an `agent` (`claude`, `codex`, `opencode`, or `kimi`). `command`
has no direct replacement. See [Upgrading](/upgrading/).

## Inspect routes

`signet route` talks to the running daemon.

| Command | Does |
|---------|------|
| `signet route list` | Shows policies, task classes, workload bindings, targets, and runtime health. `--json` for raw output. |
| `signet route doctor` | Lists unavailable route refs with the reason, including models the provider rejected. Warns about ACPX targets with agent-managed model selection, models the signed-in account does not list or that could not be checked, targets whose last request in the past hour failed, and routing that relies on the synthesized `default` policy. With or without `--json`, exits 1 when a route ref is unavailable or the daemon cannot be reached. Warnings alone exit 0. |
| `signet route explain <prompt>` | Dry-runs a decision and shows each candidate's reasons and blocks. Options: `--agent`, `--task-class`, `--operation` (default `interactive`), `--privacy`, `--policy`, `--target`, `--refresh`, `--debug`, `--json`. |
| `signet route test <prompt>` | Runs a real routed prompt. Same options as `explain`, plus `--max-tokens` and `--timeout <ms>` (up to 600000). |
| `signet route pin <targetRef>` | Writes `inference.agents.<agent>.pinnedTargets.<taskClass>`. `--agent` and `--task-class` default to `default`. |
| `signet route unpin` | Removes that pin. |

`pin` and `unpin` rewrite `agent.yaml` and may change comments and formatting. If the file exists,
they refuse unless you pass `--rewrite-agent-yaml`.
