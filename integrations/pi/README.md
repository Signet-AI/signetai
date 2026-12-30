# Pi Integration

Signet connector for Pi. It installs a Signet extension, `signet-pi.js`, in the Pi extensions directory. The extension adds these tools: `signet_recall`, `signet_source_search`, `signet_session_search`, and `signet_remember`.

## Installation

```bash
signet connect pi
```

For a remote daemon, run `signet login --url <url>` first.

To install only the Pi integration on a machine, use the npm installer. For a remote daemon, add `--url <url>`; that path needs the Signet CLI:

```bash
npx -y @signetai/connector-pi install
```

See the [Pi guide](https://docs.signetai.sh/harnesses/pi/) for configuration and troubleshooting.

## Uninstallation

Run `signet disconnect pi` to remove the integration. Your memories stay in Signet.

## Package

| Field | Value |
|-------|-------|
| Package | `@signetai/connector-pi` |
| License | Apache-2.0 |

## Compatibility

The extension works with both **pi** (`@earendil-works/pi-coding-agent`) and the older **pi-mono** (`@mariozechner/pi-coding-agent`).
