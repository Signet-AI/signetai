# Unreal Integration

Signet Unreal is a beta Unreal Engine 5 C++ code plugin, version 0.0.1, that lets a game use Signet as memory for NPCs. Each NPC is a Signet agent. The game stays the source of truth for its own state; the plugin saves NPC identity and events as Signet memories and recalls them for the NPC.

This is not a harness connector. There is no `signet connect unreal` and no hooks or transcript capture. You copy the plugin into an Unreal project and call its Blueprint nodes.

## What it does

- Adds a `Signet Agent Component` for NPC actors.
- Adds four Blueprint async nodes: `Signet Health Check`, `Register Signet NPC Agent`, `Observe NPC Event`, and `Recall NPC Context`.
- Calls three daemon routes: `GET /health`, `POST /api/memory/remember`, and `POST /api/memory/recall`.
- Scopes memories as `world:{WorldId}` for world facts and `world:{WorldId}:player:{PlayerId}` for player-specific memories.

The default daemon URL is `http://127.0.0.1:3850`. Setup and the Blueprint flow are in the [plugin README](plugin/SignetUnreal/README.md).

## Layout

| Path | Contents |
|---|---|
| `plugin/SignetUnreal/` | The Unreal plugin: `SignetUnreal.uplugin`, the `SignetUnrealRuntime` module, and default settings |
| `plugin/__tests__/` | Bun checks for the plugin descriptor, required source files, the recall request limits, and the daemon routes the plugin calls |
| `hook-lifecycle.ts` | An empty lifecycle mapping: the plugin sends no hook events |

## Develop

| Task | Command |
|---|---|
| Source checks | `bun test` in `plugin/`, or `bun run test:hermetic ./integrations/unreal` from the repo root |
| In-engine test | Automation test `Signet.Recall.RequestContract`, run in the Unreal Editor |

The Bun checks do not compile the plugin. Build it by adding it to an Unreal project.

| Field | Value |
|---|---|
| Plugin | `SignetUnreal` (`IsBetaVersion: true`) |
| Runtime module | `SignetUnrealRuntime` |
| Target platforms | Win64, Mac, Linux |
| Repo package | `@signet/unreal-plugin` (private, not published) |
| License | Apache-2.0 |
