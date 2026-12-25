---
title: "Develop a harness integration"
description: "Add a connector that installs Signet into a new harness, register it, and test it."
---

A connector is a package that installs Signet into one harness and removes it again. It does not run during sessions. At runtime, the harness calls Signet through hook commands, an in-process plugin, or an MCP server that the connector installed. This page covers adding a connector in the Signet repository. The existing connectors under `integrations/` are working examples.

Read `integrations/AGENTS.md` before you start. Check every event, payload, and config format against the harness's own source, not against another connector.

## Choose how the harness reaches Signet

Pick the paths your harness supports.

- **Hook commands.** If the harness runs shell commands on session events, the connector writes entries that run `signet hook <event> -H <id>`. The events are `session-start`, `user-prompt-submit`, `stop`, `session-end`, `pre-compaction`, `compaction-complete`, `notifications`, and `wake`. The CLI reads the harness's JSON payload on stdin and sends `x-signet-runtime-path: legacy`. Claude Code, Codex, Kimi, and Muse Code work this way.
- **In-process plugin.** If the harness loads plugins or extensions, the plugin calls the hook routes directly and sends `x-signet-runtime-path: plugin`. OpenCode, OpenClaw, Pi, Oh My Pi, and Hermes Agent work this way. Request and response shapes are in [Sessions and hooks API](/api/sessions-hooks/).
- **MCP server.** If the harness supports MCP, register a server named `signet` whose command runs `signet connector mcp <id>`. `resolveHarnessMcpCommand(<id>)` from `@signet/connector-base` builds that entry. The proxy connects to the daemon that `signet connect` saved for the harness.
- **Identity file.** A harness without a session-start hook can still read identity from a file in its config directory. ForgeCode and Gemini CLI work this way. Write the file only when the identity mode is `managed` (`loadIdentityMode()` from `@signet/core`).

A session can have only one active runtime path, so install either a plugin or hook commands, not both.

## Create the package

1. Create `integrations/<id>/connector/` with a `package.json` named `@signet/connector-<id>`. Depend on `@signet/connector-base` and `@signet/core`. Root workspaces already include `integrations/*/*`. Copy the build scripts from an existing connector such as `integrations/gemini/connector/package.json`.
2. In `src/index.ts`, export a class that extends `BaseConnector` and implements these members:

   | Member | Contract |
   |---|---|
   | `name` | Display name, such as `"Gemini"` |
   | `harnessId` | The `<id>` users pass to `signet connect` |
   | `install(basePath)` | Writes hooks, plugin, MCP entry, and identity file through the install ledger. Returns `{ success, message, filesWritten, configsPatched?, warnings?, skipped? }`. `basePath` is the Signet workspace. |
   | `removeSignatures(basePath)` | Removes an install made before the ledger existed. Recognize Signet's files by their contents, never by name. Use `removeFile()` and `this.cleanConfigs()`, so a failed connect can undo it. Returns `{ filesRemoved, configsPatched? }`. |
   | `isInstalled()` | `true` while Signet's entries are present |
   | `getConfigPath()` | The harness's main config file |

3. Override these when the defaults do not fit:

   | Member | Default | Used by |
   |---|---|---|
   | `getConfigPaths()` | `[getConfigPath()]` | `signet connector doctor`, which scans these files for inline keys |
   | `getInstallPaths()` | `getConfigPaths()` | Connect, which snapshots these files and restores them if it fails |
   | `installHome()` | Folder of `getConfigPath()` | The ledger. Each harness home has its own |
   | `configCleaners()` | `{}` | Disconnect, for config files the user also edits. Maps each path to a function `(text, original)` that returns the text without Signet's entries, or `null` if it cannot |
   | `identityTarget()` | `null` | The daemon, which keeps this generated identity file current |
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

   `runConnectorInstaller` accepts `install`, `uninstall`, and `status` with `--url`, `--api-key-stdin`, `--agent-id`, and `--path`. A remote `install` runs `signet connect <id>`.

## Write install and uninstall

Use the `@signet/connector-base` helpers instead of writing config files by hand:

- `this.ledger(basePath)` returns the install ledger. Change harness files only through it: `write()`, `link()`, `remove()`, and `adopt()` around a harness command that edits a file itself. It saves the previous contents first, and does not write if it cannot save them.
- `resolveSignetCliCommand()` finds the `signet` launcher. `readMcpLauncher()` and `cliFromMcp()` keep a launcher the user already registered.
- `buildHookCommand()` builds hook commands, and `isSignetHookCommand()` recognizes them.
- `this.stripLegacySignetBlock(basePath)` removes an old Signet block from the workspace `AGENTS.md`. Call it in `install()`.
- `this.linkWorkspaceSkills(ledger, basePath, harnessHome)` links the workspace skills into `<harnessHome>/skills`.
- `projectIdentity(ledger, basePath, this.identityTarget())` writes the identity file. It does not replace a file Signet did not generate.

Do not write your own uninstall. Disconnect replays the ledger: it removes what Signet created and restores what it changed. A file the user changed since stays, except that `configCleaners()` takes Signet's entries out of a config. It then checks that the harness is no longer connected.

Keep other tools' hooks and MCP servers when you merge entries. Return `success: false` for problems the user can fix, or list the step in `skipped` with `required: true`. Either one fails the connect and restores the files.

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
	sessionExit: "SessionEnd",
} as const;
```

`sessionExit` is the event the harness sends when a session really ends, or `null` if it has none. A harness with no lifecycle hooks uses `sessionEndEvent: null`, `events: {}`, and `sessionExit: null`. Then:

1. Import the mapping in `surfaces/cli/src/lib/hook-lifecycle.ts`.
2. Add a row for the harness to both tables in [Turn and final boundaries](/hooks/#turn-and-final-boundaries) (`web/docs/src/content/docs/hooks.md`).
3. If the harness has lifecycle hooks, add its contract and a simulated host in `tests/support/hook-contract/`.

`tests/integration/hook-lifecycle.test.ts` fails unless the files under `integrations/`, the CLI mapping, and the docs tables match. `tests/integration/hook-contract.test.ts` plays the simulated host against a real daemon.

## Register the connector

Add the harness in each of these places:

| File | What to add |
|---|---|
| `platform/daemon/src/harness/install/registry.ts` | `HARNESS_INSTALLERS`, the catalog that the CLI and the daemon share |
| `surfaces/cli/src/features/setup-shared.ts` | `HarnessChoice` and `SETUP_HARNESS_CHOICES` |
| `surfaces/cli/package.json`, `platform/daemon/package.json` | A `workspace:*` dependency, and the CLI's `build:workspace-deps` script |

Then add a page at `web/docs/src/content/docs/harnesses/<id>.md`, a row on [Harnesses](/harnesses/), and the harness's MCP setup on [MCP](/mcp/) if it has an MCP server.

## Test it

- Run the package's tests and build, then exercise the built `dist/` and `bin/install.js`, not only the TypeScript source.
- Run `bun run test:hermetic tests/integration/hook-lifecycle.test.ts tests/integration/hook-contract.test.ts`.
- Point `HOME` and the harness's own config variable at a temporary directory before you connect or disconnect in a test. Never test against your real harness config.
- Run the real harness against a test daemon. Start a session, send a prompt, and end the session. Confirm the session appears in `GET /api/sessions` and the transcript in `GET /api/sessions/:key/transcript`. If you cannot run the real harness, say so in the pull request.

To see what is connected, run:

```bash
signet connector list
signet connector doctor
```

`signet connector list` shows connected harnesses. `signet connector doctor` checks each registered connector's credential and outbox, and exits with status `1` if any check fails.
