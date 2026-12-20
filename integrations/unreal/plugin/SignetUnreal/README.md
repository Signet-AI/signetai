# Signet Unreal

Signet Unreal is a beta Unreal Engine 5 C++ code plugin, version 0.0.1, for using Signet as memory for NPC agents. It talks to a Signet daemon over HTTP. It is not a Signet harness connector: `signet connect` does not install or configure it.

## Install in a project

1. Start the Signet daemon. The plugin uses `http://127.0.0.1:3850` by default.
2. Copy `SignetUnreal/` into your project's `Plugins/` directory.
3. Open the project, enable `Signet Unreal`, and let the editor build the module.
4. Check `Project Settings > Plugins > Signet Unreal`. `Daemon Url` sets the daemon address and `Request Timeout Seconds` sets the HTTP timeout (default `10`).
5. Add `Signet Agent Component` to an NPC actor.

## Signet Agent Component

| Property | Default | Use |
|---|---|---|
| `Agent Id` | The owner actor's name, lowercased, spaces replaced with `-` | The Signet agent for this NPC |
| `World Id` | `default-world` | The world scope |
| `Display Name` | The owner actor's name | Saved with the identity |
| `Role` | `NPC` | Saved with the identity |
| `Default Player Id` | empty | Used by `Make Player Event` when no player ID is passed |

`Make Identity` builds the input for `Register Signet NPC Agent`. `Make Player Event` builds a player-scoped event for `Observe NPC Event`.

## Blueprint nodes

| Node | Daemon route | What it does |
|---|---|---|
| `Signet Health Check` | `GET /health` | Reports whether the daemon answers. |
| `Register Signet NPC Agent` | `POST /api/memory/remember` | Saves a pinned identity memory for the NPC in `world:{WorldId}`. Requires `AgentId` and `WorldId`. |
| `Observe NPC Event` | `POST /api/memory/remember` | Saves the event summary, and the transcript if you pass one, as a memory. Requires `AgentId`, `WorldId`, and `Summary`; a player-scoped event also requires `PlayerId`. |
| `Recall NPC Context` | `POST /api/memory/recall` | Recalls memories for a situation and returns them plus a `Prompt Context` string. Requires `AgentId`, `WorldId`, and `Situation`. |

Each node finishes with a result that has `Success`, `Status Code`, `Error`, and `Response Body`.

## Flow

1. Call `Register Signet NPC Agent` with the component's identity.
2. Call `Observe NPC Event` whenever the NPC sees a relevant player or world event.
3. Call `Recall NPC Context` before dialogue or behavior selection.
4. Feed `Prompt Context` into your dialogue model, dialogue graph, behavior tree, or debug UI.

## Scopes and recall

| Scope | Used for |
|---|---|
| `world:{WorldId}` | The NPC identity and world-scoped events |
| `world:{WorldId}:player:{PlayerId}` | Player-scoped events |

`Recall NPC Context` always searches the world scope. When you pass a `PlayerId`, it also searches that player's scope and returns both result sets together. Each search returns 6 results by default; a `Limit` is clamped to 1 through 20. Recall sets `includeRecalled: true`, so memories already shown in earlier turns can come back.

## Event IDs

When `EventId` is set, the plugin uses it in the memory's source ID and idempotency key, so retrying the same event does not save it twice. When `EventId` is empty, the plugin generates a new GUID for each call, so repeated similar events are saved separately.

## Runtime boundary

The game stays the source of truth for save data, combat, quests, inventory, animation, pathfinding, and replication. Signet holds the NPC's memories and recalls them on request.
