---
title: "Develop a harness integration"
description: "Add a connector that installs Signet into a new harness, register it, and test it."
---

A connector is a package that installs Signet into one harness and removes it again. It does not run during sessions. At runtime, the harness calls Signet through hook commands, an in-process plugin, or an MCP server that the connector installed. This page covers adding a connector in the Signet repository. The existing connectors under `integrations/` are working examples.

Read `integrations/AGENTS.md` before you start. Check every event, payload, and config format against the harness's own source, not against another connector.

## Choose how the harness reaches Signet

Pick the paths your harness supports. Most connectors combine two or three.

- **Hook commands.** If the harness runs shell commands on session events, the connector writes entries that run `signet hook <event> -H <id>`. The events are `session-start`, `user-prompt-submit`, `stop`, `session-end`, `pre-compaction`, `compaction-complete`, `notifications`, and `wake`. The CLI reads the harness's JSON payload on stdin and sends `x-signet-runtime-path: legacy`. Claude Code, Codex, Kimi, and Muse Code work this way.
- **In-process plugin.** If the harness loads plugins or extensions, the plugin calls the hook routes directly and sends `x-signet-runtime-path: plugin`. OpenCode, OpenClaw, Pi, Oh My Pi, and Hermes Agent work this way. Request and response shapes are in [Sessions and hooks API](/api/sessions-hooks/).
- **MCP server.** If the harness supports MCP, register a server named `signet` whose command runs `signet connector mcp <id>`. `resolveHarnessMcpCommand(<id>)` from `@signet/connector-base` builds that entry. The proxy connects to the daemon that `signet connect` saved for the harness.
- **Identity file.** A harness without a session-start hook can still read identity from a file in its config directory. ForgeCode and Gemini CLI work this way. Write the file only when the identity mode is `managed` (`loadIdentityMode()` from `@signet/core`).

A session can have only one active runtime path. If a plugin and hook commands both claim the same session, the daemon skips the second path's hooks or rejects them with `409`. Install one path per harness.

## Create the package

1. Create `integrations/<id>/connector/` with a `package.json` named `@signet/connector-<id>`. Depend on `@signet/connector-base` and `@signet/core`. Root workspaces already include `integrations/*/*`. Copy the build scripts from an existing connector such as `integrations/gemini/connector/package.json`.
2. In `src/index.ts`, export a class that extends `BaseConnector` and implements these members:

   | Member | Contract |
   |---|---|
   | `name` | Display name, such as `"Gemini"` |
   | `harnessId` | The `<id>` users pass to `signet connect` |
   | `install(basePath)` | Writes hooks, plugin, MCP entry, and identity file. Returns `{ success, message, filesWritten, configsPatched?, warnings? }`. `basePath` is the Signet workspace. |
   | `uninstall()` | Removes only Signet's entries. Returns `{ filesRemoved, configsPatched? }`. |
   | `isInstalled()` | `true` while Signet's entries are present |
   | `getConfigPath()` | The harness's main config file |

3. Override these when the defaults do not fit:

   | Member | Default | Used by |
   |---|---|---|
   | `getConfigPaths()` | `[getConfigPath()]` | `signet connector doctor`, which scans these files for inline keys |
   | `getInstallPaths()` | `getConfigPaths()` | `signet connect`, which snapshots these files and restores them if the connect fails |
   | `isDetected()` | `getConfigPath()` exists | The daemon's harness list |
   | `inspectHealth()` | `unknown` when installed, `degraded` when only detected | The daemon's harness health route |
   | `repair()`, `reinitialize()` | Run `install()` again | Harness recovery from the daemon |

4. Add `bin/install.js` so the package can be run on its own:

   ```js
   #!/usr/bin/env node
   import { runConnectorInstaller } from "@signet/connector-base";
   import { ExampleConnector } from "../dist/index.js";

   runConnectorInstaller("example", ExampleConnector);
   ```

   `runConnectorInstaller` accepts `install`, `uninstall`, and `status` with `--url`, `--api-key-stdin`, `--agent-id`, and `--path`. It rejects `--api-key` and `--token`. For `install` with `--url` or `--api-key-stdin`, or when `SIGNET_DAEMON_URL` is set, it runs `signet connect <id>` instead of installing directly. `uninstall` and `status` always run in place.

## Write install and uninstall

Use the `@signet/connector-base` helpers instead of writing config files by hand:

- `atomicWriteJson()` and `atomicWriteText()` write through a temporary file and rename. `writeConfigText()` writes in place.
- `resolveSignetCliCommand()` finds the `signet` launcher for hook commands. `readMcpLauncher()` and `cliFromMcp()` keep a launcher the user already registered.
- `this.stripLegacySignetBlock(basePath)` removes an old Signet block from the workspace `AGENTS.md`. Call it at the start of `install()`.
- `this.symlinkSkills(source, target)` links each child directory of `source` into `target`. Pass the skills directories themselves, for example `this.symlinkSkills(join(basePath, "skills"), join(harnessHome, "skills"))`.
- For an identity file, combine `this.generateHeader(sourcePath)`, the workspace `AGENTS.md` passed through `this.stripSignetBlock()`, and `this.composeIdentityExtras(basePath)`. In `uninstall()`, delete the file only if `isSignetGeneratedFile()` returns `true` for its content.

`signet disconnect <id>` calls `uninstall()`, then checks that every path in `filesRemoved` no longer exists and that `isInstalled()` returns `false`. If either check fails, it stops and keeps the connector registered. List a file in `filesRemoved` only if you deleted it. Put files you edited in `configsPatched`.

Keep other tools' hooks and MCP servers when you merge and remove entries. Pass `install()` failures back as `success: false`. Do not throw for problems the user can fix. `signet connect` turns `success: false` into an error and restores the snapshotted files.

## Declare the hook lifecycle

Every integration declares which of its harness events end a turn and which end a session. Add `src/hook-lifecycle.ts`:

```ts
export const hookLifecycle = {
	sessionEndEvent: "SessionEnd",
	events: {
		Stop: "turn",
		SessionEnd: "final",
		clear: "final",
		session_shutdown: "final",
		"stale-session-sweep": "final",
	},
} as const;
```

A harness with no lifecycle hooks uses `sessionEndEvent: null` and `events: {}`. Then:

1. Import the mapping in `surfaces/cli/src/lib/hook-lifecycle.ts`.
2. Add a row for the harness to the table in [Turn and final boundaries](/hooks/#turn-and-final-boundaries) (`web/docs/src/content/docs/hooks.md`).

`tests/integration/hook-lifecycle.test.ts` fails unless the files under `integrations/`, the CLI mapping, and the docs table match.

## Register the connector

Add the harness ID and connector class in each of these places. Searching the repository for an existing connector, such as `connector-forge`, shows the same list.

| File | What to add |
|---|---|
| `surfaces/cli/src/commands/connector.ts` | `supportedHarnesses` and `connectorFor()`, for `signet connect`, `disconnect`, and `connector doctor` |
| `surfaces/cli/src/cli.ts` | A case in `configureHarnessHooks()`, for `signet setup` and `signet sync` |
| `surfaces/cli/src/features/setup-shared.ts` | `HarnessChoice` and `SETUP_HARNESS_CHOICES` |
| `surfaces/cli/src/features/sync.ts` | `detectInstalledHarnesses()` |
| `platform/daemon/src/harness/install/registry.ts` | `HARNESS_INSTALLERS`, for the daemon's harness list and health |
| `surfaces/cli/package.json`, `platform/daemon/package.json` | A `workspace:*` dependency, and the CLI's `build:workspace-deps` script |

Then add a page at `web/docs/src/content/docs/harnesses/<id>.md`, a row on [Harnesses](/harnesses/), and the harness's MCP setup on [MCP](/mcp/) if it has an MCP server.

## Test it

- Run the package's tests and build, then exercise the built `dist/` and `bin/install.js`, not only the TypeScript source.
- Run `bun test tests/integration/hook-lifecycle.test.ts`.
- Point `HOME` and the harness's own config variable at a temporary directory before you run `install()` or `uninstall()` in a test. Never test against your real harness config.
- Run the real harness against a test daemon. Start a session, send a prompt, and end the session. Confirm the session appears in `GET /api/sessions` and the transcript in `GET /api/sessions/:key/transcript`. If you cannot run the real harness, say so in the pull request.

To see what is connected, run:

```bash
signet connector list
signet connector doctor
```

`signet connector list` shows harnesses connected with `signet connect`. `signet connector doctor` checks each registered connector's credential and outbox, and exits with status `1` if any check fails.
