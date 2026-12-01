---
title: "Your first session"
description: "Save and recall memories from the CLI and inspect the local daemon."
---

Save a preference, retrieve it, and inspect your installation. Complete
[setup](/getting-started/setup/) before starting this tutorial.

## 1. Check your installation

```bash
signet status
signet dashboard
```

For a configured local workspace, `signet dashboard` starts the daemon if it
is not running and opens the dashboard in your browser. If you configured a
remote daemon, the command opens that target instead of starting a local one.

If status reports a problem, resolve it with
[Operate your installation](/getting-started/operate/) before continuing.

## 2. Save a preference

```bash
signet remember "Use Bun for this project" --tags first-session
```

Wait for the save result. The CLI reports a memory ID, or an existing memory
when the write is deduplicated. It can also report that no embedding was
created; saving a memory and embedding it are separate outcomes.

## 3. Retrieve the preference

```bash
signet recall "Use Bun for this project" --tags first-session --limit 5
```

Look for the preference in the returned results. The tag filter keeps this
search focused on the memory you just saved. See
[Memory and search commands](/cli/memory-search/) for other filters.

## 4. Save a pinned rule

```bash
signet remember "Never commit credentials" --critical --tags first-session
signet recall "Never commit credentials" --pinned --tags first-session --limit 5
```

`--critical` marks the saved memory as pinned. `--pinned` restricts recall to
pinned memories.

## 5. Inspect the daemon

```bash
signet daemon status
signet daemon logs -n 100
```

Use the status and logs to investigate a failed save or recall. Lifecycle and
troubleshooting steps belong in [Operate your installation](/getting-started/operate/).

## Next steps

- [Secrets](/secrets/): store credentials outside prompts.
- [Skills](/skills/): manage instruction packages.
- [Connect sources and import documents](/getting-started/connect-sources/): add outside evidence.
- [Memory and recall](/memory/): understand the memory lifecycle.

Previous: [Connect a harness](/harnesses/). Next: [Operate your installation](/getting-started/operate/).
