# Oh My Pi Integration

Signet connector for Oh My Pi.

The connector installs one Signet extension file into Oh My Pi's extensions directory. The extension requests Signet context at session start and recall on each prompt, adds unread agent messages, records a checkpoint before compaction, and sends the transcript when a session ends, switches, or branches. It captures transcripts and sends hook events; it does not write memories. It adds no commands or tools, and the connector registers no MCP server and writes no identity files.

Full guide: [Oh My Pi harness docs](https://docs.signetai.sh/harnesses/oh-my-pi/).

## Connect

```bash
signet connect oh-my-pi
```

`signet connector install oh-my-pi` does the same thing, and `signet setup --harness oh-my-pi` installs the same extension during setup. Remove it with `signet disconnect oh-my-pi`. Start a new Oh My Pi process after connecting.

On a local daemon, `signet connect oh-my-pi --agent <id>` has no effect on which agent the extension uses ([#2494](https://github.com/Signet-AI/signetai/issues/2494)). Set `SIGNET_AGENT_ID` in Oh My Pi's environment instead.

The package also ships a standalone installer: `npx -y @signetai/connector-oh-my-pi [install|status|uninstall]`. With `--url` or `--api-key-stdin`, it runs `signet connect oh-my-pi`, so a remote install still needs the Signet CLI.

## Files it changes

| Path | Change |
|---|---|
| `<agent dir>/extensions/signet-oh-my-pi.js` | The managed extension. Signet rewrites it on every connect. Connect refuses to overwrite a file with this name that Signet did not write. |
| `~/.config/signet/oh-my-pi.json` | Records the agent directory Signet installed into. Uses `$XDG_CONFIG_HOME` when set. |

The agent directory is `PI_CODING_AGENT_DIR`, then the directory recorded in `oh-my-pi.json`, then `~/.omp/agent`. Connect removes managed copies left in the other candidate directories and managed `signet-oh-my-pi.mjs` files from older Signet versions.

## Develop

The extension source is in `extension/` (`@signet/oh-my-pi-extension`). The connector in `connector/` embeds the built extension, so build the extension first.

| Task | Command |
|---|---|
| Build | `bun run build:oh-my-pi-extension && bun run build:connector-oh-my-pi` from the repo root, after `@signet/core` and `@signet/connector-base` are built. The root `bun run build` runs all of these in order. |
| Typecheck | `bun run typecheck` in `extension/` and in `connector/` |
| Test | `bun run test:hermetic ./integrations/oh-my-pi` from the repo root |

| Field | Value |
|---|---|
| Source packages | `@signet/connector-oh-my-pi` (`connector/`), `@signet/oh-my-pi-extension` (`extension/`) |
| Published as | `@signetai/connector-oh-my-pi` |
| License | Apache-2.0 |
