# Hermes Agent Integration

Signet connector for [Hermes Agent](https://github.com/NousResearch/hermes-agent). It installs Signet as a memory provider plugin.

- Adds your identity and Signet memory at session start
- Registers memory tools: `memory_search`, `memory_store`, `memory_get`, `memory_list`, `memory_modify`, `memory_forget`, `signet_session_search`, `recall`, and `remember`
- Copies writes from Hermes's built-in memory into Signet

## Installation

```bash
signet connect hermes-agent
```

See the [Hermes Agent guide](https://docs.signetai.sh/harnesses/hermes-agent/) for configuration and troubleshooting.

## Uninstallation

`signet disconnect hermes-agent` removes the plugin and restores the previous memory provider configuration. Your memories stay in Signet.

## Package

| Field | Value |
|-------|-------|
| Package | `@signetai/connector-hermes-agent` |
| License | Apache-2.0 |

The connector installs its bundled Python plugin in `<hermes-home>/plugins/signet/`.
