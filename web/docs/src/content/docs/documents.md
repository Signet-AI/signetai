---
title: "Documents"
description: "Add text or a web page to recall over the HTTP API, check the outcome, and remove it."
---

Use the documents API when a script or an app should add text or a web page to an agent's memory. Signet splits each document into chunks that recall can find.

To add files such as PDFs, or a web page you want to refresh later, [use the dashboard](/getting-started/connect-sources/) instead.

With authentication on, these requests need a credential with the `documents` permission. The [Documents API](/api/documents-sources/#documents) describes each endpoint.

## Add a document

Send the text itself:

```bash
curl -s http://localhost:3850/api/documents \
  -H 'Content-Type: application/json' \
  -d '{"source_type": "text", "title": "Release checklist", "content": "Tag the release, then publish the notes."}'
```

To add a public web page, send `"source_type": "url"` and its `url` instead.

The response contains the document's `id`. Signet processes the document in the background.

If Signet already has a matching document for that URL, it returns the existing one. To fetch the page again, remove the document first.

## Check the outcome

```bash
curl -s 'http://localhost:3850/api/documents/<document-id>'
```

- `done`: recall can find the document.
- `failed`: Signet couldn't process it, for example because the page didn't load or had no text. If the status stays `failed`, fix the cause and add the document again.
- Any other status: Signet is still working on it.

## Remove a document

A `reason` is required:

```bash
curl -s -X DELETE 'http://localhost:3850/api/documents/<document-id>?reason=outdated'
```

This removes the document and its chunks from recall. A chunk that another document also uses stays.

## Change the chunk size

Set `chunkSize` and `chunkOverlap` under [`memory.pipelineV2.documents`](/configuration/pipeline/#documents). They apply to new documents only. To apply them to an existing document, remove it and add it again.
