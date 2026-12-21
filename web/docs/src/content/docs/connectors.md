---
title: "Connectors"
description: "The document-source connector API was retired. Use Sources to index folders and services."
---

The filesystem document connectors (`/api/connectors` and the SDK `*Connector` methods) were retired. Every `/api/connectors` route now returns `410 Gone` with `code: "CONNECTORS_RETIRED"` and a `replacement` pointing at the Sources API.

Use [Sources](/sources/) instead. A Markdown folder is an Obsidian source (`POST /api/sources/obsidian` with `{ "root": "/absolute/path" }`), which is indexed in place, reports its health, and is purged when you remove it. See [Sources API](/api/documents-sources/).

To connect a harness on another machine, see [Remote harness connectors](/remote-connectors/).
