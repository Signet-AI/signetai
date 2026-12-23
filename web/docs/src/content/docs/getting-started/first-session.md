---
title: "Your first session"
description: "Save, tag, recall, and pin memories from the CLI, then see them in an agent session."
---

Save two memories from the terminal, find them again, and see them in an agent session. Before you start, complete [setup](/getting-started/setup/) and [connect a harness](/harnesses/).

## 1. Check that Signet is running

```bash
signet status
```

Look for `Daemon running`. If it says `Daemon stopped`, run `signet daemon start`. For other problems, see [Operate your installation](/getting-started/operate/).

## 2. Save a preference

```bash
signet remember "Keep pull requests small" --tags first-session
```

The CLI prints the new memory's ID and tags. The ID is shortened here:

```text
✔ Saved memory: 114a3b6d-… (no embedding)
  Tags: first-session
```

`(no embedding)` means search by meaning cannot find this memory yet. The memory is saved, and keyword search can find it. If Signet created an embedding, the line ends in `(embedded)`. If you save the same text again, the line can start with `Already saved`.

## 3. Find it again

```bash
signet recall "pull requests" --tags first-session
```

The result lists the memory with its score, ID, type, and date. `--tags` limits the search to memories with that tag.

If you see `No memories found`, use words from the memory itself. Without embeddings, `"code review size"` does not match it.

## 4. Pin a rule

```bash
signet remember "Never commit credentials" --critical --tags first-session
```

The output includes `Marked as critical`. `--critical` pins the memory. To search only pinned memories, add `--pinned`:

```bash
signet recall "credentials" --pinned
```

## 5. See them in a session

Start a new session in your connected harness and ask:

```text
What does Signet remember about how I work?
```

If the harness runs a session-start hook, Signet adds a limited set of saved memories to the agent's context. Memories for the current project and pinned memories get priority. If the agent does not mention yours, ask it to search Signet for "pull requests". See your [harness page](/harnesses/) for what it supports.

## Next steps

- [Memory and recall](/memory/): correct, forget, and recover memories.
- [Memory and search commands](/cli/memory-search/): every `remember` and `recall` option.
- [Connect sources and import documents](/getting-started/connect-sources/): add your notes and files.
- [Secrets](/secrets/): store credentials outside prompts and memory.

Previous: [Connect a harness](/harnesses/). Next: [Operate your installation](/getting-started/operate/).
