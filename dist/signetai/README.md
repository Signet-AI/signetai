# Signet

Signet is a local-first memory daemon for AI agents. This npm package is a thin
wrapper for the same compiled Signet binary used by the native installers.

```bash
npm install -g signetai
bun add -g signetai
```

On npm 12, allow the native package and its install script:
`npm install -g --allow-remote=all --allow-scripts=signetai signetai`.

Then run `signet setup`. See the [quickstart](https://docs.signetai.sh/quickstart/).

## How the package installs Signet

Each release sets the wrapper's optional dependency to the native package for
your platform (`signetai-linux-x64`, `signetai-linux-arm64`,
`signetai-darwin-x64`, `signetai-darwin-arm64`, or `signetai-win32-x64`). The
native package is a tarball attached to the same GitHub release, not a package
on the npm registry.

`postinstall` copies the binary to a private staging file, checks its size and
SHA-256 against the release manifest, and then atomically replaces the
installed executable. Missing integrity metadata or a mismatched binary fails
the install and leaves an existing executable in place. The installed copy is
not hard-linked to the package-manager cache. `postinstall` also downloads and
verifies the connector and daemon runtime assets.

If install scripts are disabled, the `signet` command runs the binary from the
native package directly, without the postinstall checks. Set
`SIGNET_SKIP_NATIVE_POSTINSTALL=1` to skip `postinstall`.

The package does not install Bun, does not build Signet from source, and does
not install runtime dependencies such as `better-sqlite3`. It also installs a
`signet-mcp` command that starts Signet's MCP server over stdio.

## Other install methods

Direct installs use the same compiled Signet binary:

```bash
curl -fsSL https://signetai.sh/install.sh | bash
curl -fsSL https://signetai.sh/install.sh | bash -s -- --nightly
```

On Windows x64, use the PowerShell installer. It verifies the release manifest,
installs the binary and connector assets, and adds Signet to your user `PATH`:

```powershell
iwr -useb https://signetai.sh/install.ps1 | iex
```

## Requirements

- Node.js for the npm wrapper, or Bun for the Bun wrapper
- Linux x64, Linux arm64, macOS x64, macOS arm64, or Windows x64

## Telemetry

The installer sends one anonymous install count (version, platform,
deployment role, and install channel). Set `SIGNET_TELEMETRY_OPTOUT=1` before installing to skip
it. Signet sends no other usage data until you opt in. See
[Telemetry](https://docs.signetai.sh/analytics/).

## Documentation

[Install](https://docs.signetai.sh/getting-started/install/) ·
[Upgrading](https://docs.signetai.sh/upgrading/) ·
[Full docs](https://docs.signetai.sh/)

## License

Apache-2.0
