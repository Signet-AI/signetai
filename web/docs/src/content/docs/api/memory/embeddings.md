---
title: "Memory embeddings"
description: "Inspect embedding status, health, vectors, and projection data."
---

Routes that export memory embeddings and report on the embedding provider and
index. For similarity search, see
[`GET /memory/similar`](/api/memory/recall-search/#get-memorysimilar). For
re-embedding and vector repair, see [Operations](/api/operations/#repair).

[Back to HTTP API overview](/api/).

In organization mode, `GET /api/embeddings/status` and
`GET /api/embeddings/health` return only
`{ "status": "unavailable", "reason": "scoped_embedding_diagnostics" }`.

### GET /api/embeddings

Page through the embeddings of memories in the resolved agent's read scope,
newest memory first. The agent is resolved as for
[`GET /api/memories`](/api/memory/write-lifecycle/#get-apimemories), without
`all`. Deleted memories are excluded, and so are memories superseded by one the
caller can read.

**Query parameters**

| Parameter | Type | Default | Range | Description |
|---|---|---|---|---|
| `limit` | integer | 600 | 50–5000 | Page size |
| `offset` | integer | 0 | 0–100000 | Page offset |
| `vectors` | string | — | — | `true` includes each raw vector |
| `agentId` | string | resolved agent | — | Agent whose read scope applies |

**Response**

```json
{
  "embeddings": [
    {
      "id": "uuid",
      "content": "User prefers dark mode",
      "text": "User prefers dark mode",
      "who": "claude-code",
      "importance": 0.8,
      "type": "preference",
      "tags": ["preference"],
      "sourceType": "manual",
      "sourceId": "uuid",
      "createdAt": "2026-02-21T10:00:00.000Z",
      "authorUserId": null,
      "vector": [0.1, 0.2]
    }
  ],
  "count": 1,
  "total": 1200,
  "limit": 600,
  "offset": 0,
  "hasMore": true
}
```

- `content` and `text` are the same memory content, with detected credentials replaced by `[redacted credential]`.
- `tags` is an array. `who` defaults to `unknown`, `importance` to `0.5`, `sourceType` to `memory`, and `sourceId` to the memory ID.
- `vector` is present only with `vectors=true`.
- On a read failure the route still returns `200`, with `error` set and an empty page.

### GET /api/embeddings/status

The configured embedding provider's availability, the background embedding
worker, and the embedding index state.

**Response**

```json
{
  "provider": "ollama",
  "model": "nomic-embed-text",
  "base_url": "http://localhost:11434",
  "available": true,
  "dimensions": 768,
  "checkedAt": "2026-02-21T10:00:00.000Z",
  "tracker": {
    "running": true,
    "processed": 120,
    "failed": 0,
    "skippedCycles": 0,
    "lastCycleAt": "2026-02-21T09:59:30.000Z",
    "queueDepth": 0
  },
  "index": {
    "active": { "fingerprint": "...", "provider": "ollama", "model": "nomic-embed-text", "dimensions": 768, "baseUrl": "http://localhost:11434" },
    "staging": null,
    "state": "ready",
    "lastError": null
  }
}
```

| Field | Description |
|---|---|
| `available` | Whether the provider produced an embedding. When `false`, `error` describes why. `error` can also be set when a fallback provider is in use. |
| `dimensions` | Vector size reported by the provider, when available. |
| `modelCached` | Native provider only: whether the model is already downloaded. |
| `checkedAt` | When the provider was last probed. Provider results are cached for 30 seconds. |
| `tracker` | Background embedding worker counters, or `null` when the worker was not started. |
| `index` | Embedding index state, or `null`. `state` is `ready`, `building`, or `failed`. `active` and `staging` are the embedding profiles in use and being built. |
| `index.coverage` | Present while a staging index exists: `active` (rows in the active index), `staged` (rows in the staging index), `missing` (active rows with no staged row), `wrongDimensions`, `quarantined` (rows the target provider rejected permanently; they count toward `ready`), and `ready`. |

### GET /api/embeddings/health

A scored health report for embeddings.

**Response**

```json
{
  "status": "healthy",
  "score": 0.95,
  "checkedAt": "2026-02-21T10:00:00.000Z",
  "config": { "provider": "ollama", "model": "nomic-embed-text", "dimensions": 768 },
  "checks": [
    { "name": "provider-available", "status": "ok", "message": "ollama (nomic-embed-text) is reachable" }
  ]
}
```

- `score` is 0–1, a weighted sum of the checks. `status` is `healthy` at 0.8 or above, `degraded` at 0.5 or above, otherwise `unhealthy`.
- `checks` has one entry per check: `provider-available`, `coverage`, `dimension-mismatch`, `model-drift`, `null-vectors`, `vec-table-sync`, and `orphaned-embeddings`. Each has `status` (`ok`, `warn`, or `fail`) and `message`, and may have `detail` and `fix`.

### GET /api/embeddings/projection

A 2D or 3D UMAP projection of memory embeddings in the resolved agent's read
scope, for the dashboard's embedding view. Requires `admin` permission, which
`local` mode grants. `agentId=all` is not accepted.

**Query parameters**

| Parameter | Type | Default | Description |
|---|---|---|---|
| `dimensions` | integer | 2 | `3` for a 3D projection; any other value gives 2D |
| `limit` | integer | 5000 | 1–5000 memories |
| `offset` | integer | 0 | 0–100000 |
| `agentId` | string | resolved agent | Agent whose read scope applies |
| `q` | string | — | Text filter |
| `who`, `harness` | CSV | — | Author filter; the two lists are merged |
| `types` (or `type`) | CSV | — | Memory types |
| `sourceTypes` (or `source_type`, `sourceType`) | CSV | — | Source types |
| `tags` | CSV | — | Tags |
| `pinned` | boolean | — | `true`/`1` or `false`/`0` |
| `since`, `until` | ISO 8601 | — | Creation time bounds |
| `importanceMin`/`importance_min`, `importanceMax`/`importance_max` | number | — | 0–1; swapped if min is greater than max |

**Response**

```json
{
  "status": "ready",
  "dimensions": 2,
  "count": 847,
  "total": 847,
  "limit": 5000,
  "offset": 0,
  "hasMore": false,
  "nodes": [
    {
      "id": "uuid",
      "x": 42.1,
      "y": -18.7,
      "content": "User prefers vim keybindings",
      "who": "claude-code",
      "importance": 0.8,
      "type": "preference",
      "tags": ["preference"],
      "pinned": false,
      "sourceType": "manual",
      "sourceId": "uuid",
      "createdAt": "2026-02-21T10:00:00.000Z",
      "authorUserId": null
    }
  ],
  "edges": [[0, 3], [0, 7]]
}
```

- 3D nodes also have `z`. `edges` are pairs of indexes into `nodes`.
- Node `content` has detected credentials replaced by `[redacted credential]`.
- Identical requests over unchanged data reuse the computed projection for 30 seconds.
- On failure, including inputs too large to project, the route returns `500` with `{ "status": "error", "message": "..." }`.
- `403` without `admin` permission; `400` for `agentId=all`.
