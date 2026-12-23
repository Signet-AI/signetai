# Signet Secrets core plugin

`signet.secrets` is the reference core plugin for the Signet plugin system. Its
manifest declares daemon routes, CLI commands, MCP tools, a dashboard settings
panel, SDK clients, connector capabilities, and a session-start prompt
contribution for encrypted secrets.

The implementation is bundled into the daemon at
`platform/daemon/src/plugins/bundled/secrets.ts`; this directory holds no code
yet. The plugin host lives in `platform/daemon/src/plugins/`.

User documentation: [Secrets](https://docs.signetai.sh/secrets/). Routes:
[Runtime extensions](https://docs.signetai.sh/api/runtime-extensions/#secrets).
