# @signet/connector-openclaw

Signet connector for [OpenClaw](https://github.com/openclaw/openclaw) and its earlier names (clawdbot, moldbot, moltbot).

This package patches OpenClaw config files so OpenClaw loads the Signet memory plugin, `signet-memory-openclaw`, and can point OpenClaw's agent workspace at your Signet workspace. The plugin itself is a separate package, `@signetai/signet-memory-openclaw`, in `../memory-adapter`. The plugin records turns and sends hook events to the daemon; it does not write memories from transcripts.

Full guide: [OpenClaw harness docs](https://docs.signetai.sh/harnesses/openclaw/).

## Connect

```bash
signet setup --non-interactive --harness openclaw
```

`signet setup`, `signet connect openclaw`, and `signet connector install openclaw` all run this connector, which also installs the plugin package. The connect commands store a connector target too. Restart OpenClaw afterward.

Remove it with `signet disconnect openclaw`.

The package also ships a standalone installer: `npx -y @signetai/connector-openclaw [install|status|uninstall]`. It also installs the plugin package, in its own version. With `--url` or `--api-key-stdin`, it runs `signet connect openclaw`, so a remote install still needs the Signet CLI.

## What install changes

The connector patches every OpenClaw config file it finds that already exists. It does not create one. It looks at `OPENCLAW_CONFIG_PATH`, `CLAWDBOT_CONFIG_PATH`, the OpenClaw-family state and home variables, `~/.openclaw/openclaw.json`, `~/.clawdbot/clawdbot.json`, `~/.moldbot/moldbot.json`, `~/.moltbot/moltbot.json`, and the same names under `XDG_CONFIG_HOME` and `XDG_STATE_HOME`. Config files are parsed as JSON5, and the connector saves the previous bytes in its install ledger before a write. If that backup cannot be saved, the config is not patched.

On the default plugin path, each config gets:

- `plugins.slots.memory` set to `signet-memory-openclaw`, with the plugin entry enabled and added to `plugins.allow`
- the plugin's `hooks.allowConversationAccess: true`, which lets it read conversation turns to record them
- the plugin's `config.daemonUrl`
- `agents.defaults.memorySearch.enabled: false`, so OpenClaw's own memory search does not run beside Signet
- the legacy `signet-memory` internal hook disabled
- `agents.defaults.workspace` set to the Signet workspace, unless `configureWorkspace` is `false`

The connector also writes `HOOK.md`, `handler.js`, `package.json`, and `MIGRATION.md` to `<workspace>/hooks/agent-memory/`. These serve only the legacy hook path.

## API

```typescript
import { OpenClawConnector } from "@signetai/connector-openclaw";

const connector = new OpenClawConnector();
await connector.install("~/.agents");
```

| Method | Behavior |
|---|---|
| `install(basePath, options?)` | Patches configs and writes the hook files. Options: `runtimePath` (`"plugin"` by default, or `"legacy"`), `configureWorkspace` (default `true`), `configureHooks` (default `true`). Safe to run again. |
| `uninstall()` | Restores each config file to its earlier bytes if it did not change since connect. Otherwise it puts back the earlier `plugins.slots.memory` (or `memory-core`), disables the Signet plugin entries and the legacy hook, turns OpenClaw memory search back on, and removes the plugin from `plugins.allow`. It removes the hook files Signet wrote to the workspace's `hooks/agent-memory/` and its extension link. |
| `isInstalled()` | `true` when any found config enables the Signet plugin entry or the legacy `signet-memory` hook. |
| `getRuntimeState()` | `"plugin"`, `"legacy"`, `"dual"` (both enabled), or `null`. |
| `configureWorkspace(basePath)` | Sets `agents.defaults.workspace` in every found config. |

## Develop

| Task | Command |
|---|---|
| Build | `bun run build`. The root `bun run build` builds its dependencies first. |
| Typecheck | `bun run typecheck` |
| Test | `bun run test`, or `bun run test:hermetic ./integrations/openclaw` from the repo root |

| Field | Value |
|---|---|
| Published as | `@signetai/connector-openclaw` |
| Runtime plugin | `@signetai/signet-memory-openclaw` |
| License | Apache-2.0 |
