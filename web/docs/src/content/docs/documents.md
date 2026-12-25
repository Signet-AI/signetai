---
title: "Documents"
description: "Ingest documents into linked, searchable memory chunks."
---

The documents API ingests text and web pages in the background and splits them into linked memories that recall can find. To import files such as PDFs or Word documents, use [file imports](/getting-started/connect-sources/#import-local-documents) instead. For permissions and every field, see the [Documents and sources API](/api/documents-sources/#documents).

## Submit a document

Send `POST /api/documents` with `source_type: "text"` and `content`, or with `source_type: "url"` and `url`. A new document returns `201 Created`:

```json
{
  "id": "<document-id>",
  "status": "queued",
  "jobId": "<memory-job-id>"
}
```

If the URL was already submitted for the same agent and project, the response is `200` with the existing document's ID and status, and `deduplicated: true`.

## Follow its progress

Poll `GET /api/documents/:id`. The status moves through:

```text
queued → extracting → chunking → embedding → indexing → done
```

A document that can't be processed ends as `failed`.

Each chunk is a memory with `type: "document_chunk"`. `GET /api/documents/:id/chunks` returns them in order.

## Delete a document

`DELETE /api/documents/:id?reason=<reason>` deletes the document and its chunks, and returns:

```json
{ "deleted": true, "memoriesRemoved": 3 }
```

A chunk that another document also uses is kept, so `memoriesRemoved` can be lower than the number of chunks.

## Configuration

Document settings are under `memory.pipelineV2.documents` in `agent.yaml`:

| Key | Default | Range | Meaning |
|---|---:|---:|---|
| `chunkSize` | `2000` | 200–50000 | Characters per chunk |
| `chunkOverlap` | `200` | 0–10000 | Characters shared by consecutive chunks. Keep it smaller than `chunkSize`. |
| `workerIntervalMs` | `10000` | 1000–300000 | Time between checks for new documents |
| `maxContentBytes` | `10485760` | 1024–104857600 | Largest page accepted from a URL |

```yaml
memory:
  pipelineV2:
    documents:
      chunkSize: 2000
      chunkOverlap: 200
```

Chunk settings affect new documents only. To apply them to an existing document, delete it and submit it again.
