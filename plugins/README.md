# Signet plugins

This directory is reserved for Signet-native plugins: plugins that the Signet
plugin host loads, as opposed to plugins that other tools load to talk to
Signet.

| Location | Contents |
|---|---|
| `plugins/` | Signet-native plugins. Today it holds only this README and `core/secrets/README.md`. |
| `platform/daemon/src/plugins/` | The plugin host, manifest validation, and audit |
| `platform/daemon/src/plugins/bundled/` | Plugins compiled into the daemon: `secrets.ts` (Signet Secrets, `core` trust tier) and `graphiq.ts` (GraphIQ code retrieval, `verified` trust tier) |
| `integrations/<tool>/plugin/` | Plugins loaded by external tools, such as Codex and OpenCode |

Core plugins are privileged first-party capabilities that ship with Signet.
They stay bundled in the daemon until core plugins are split into separately
built packages.

The plugin API routes are documented in
[Runtime extensions](https://docs.signetai.sh/api/runtime-extensions/#plugins).
