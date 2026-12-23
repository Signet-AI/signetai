---
title: "CLI Reference"
description: "Every signet command, what it does, and where it is documented."
---

`signet` is the command-line interface to Signet. It sets up a workspace, runs the daemon, reads and writes memory, connects harnesses, and administers organizations. Run `signet <command> --help` for the options in your installed release, and `signet --version` for its version.

> Workspace note: check which workspace a command will use with `signet workspace status`. The resolution order is in [Workspace selection](/configuration/workspace-identity/#workspace-selection).

Global options such as `--json`, `--local`, `--org`, `--url`, and `--agent` are listed in [Choose a target](/cli/organization/#choose-a-target). Exit codes are in [Exit codes and automation](/cli/environment/).

## Commands

| Command | Purpose | Page |
|---|---|---|
| `signet install` | Put the compiled `signet` binary on `PATH`. | [Install and configure](/cli/getting-started/#signet-install) |
| `signet setup` | Create or reconfigure a workspace, or join or host an organization. | [Install and configure](/cli/getting-started/#signet-setup) |
| `signet configure` | Open setup in the dashboard. Alias `config`. | [Install and configure](/cli/getting-started/#signet-configure) |
| `signet workspace` | Show or change the default workspace. | [Install and configure](/cli/getting-started/#signet-workspace) |
| `signet index` | Index a project with GraphIQ. | [Install and configure](/cli/getting-started/#signet-index) |
| `signet graphiq` | Manage the optional GraphIQ code retrieval plugin. | [Install and configure](/cli/getting-started/#signet-graphiq) |
| `signet remember` | Save a memory. | [Memory and search](/cli/memory-search/#signet-remember) |
| `signet recall` | Search memories. | [Memory and search](/cli/memory-search/#signet-recall) |
| `signet search` | Search memories you can see. | [Memory and search](/cli/memory-search/#signet-search) |
| `signet memory` | List or show memories. | [Memory and search](/cli/memory-search/#signet-memory) |
| `signet session` | List active sessions or search transcripts. | [Memory and search](/cli/memory-search/#signet-session) |
| `signet accelerate` | Turn on native, CUDA, or Metal acceleration for recall. | [Memory and search](/cli/memory-search/#signet-accelerate) |
| `signet knowledge` | Browse the knowledge graph. | [Knowledge](/cli/knowledge/#signet-knowledge) |
| `signet ontology` | Inspect and change the ontology. | [Knowledge](/cli/knowledge/#signet-ontology) |
| `signet dream` | Run and inspect Dreaming. | [Knowledge](/cli/knowledge/#signet-dream) |
| `signet context` | Compile identity files into a short context file. | [Knowledge](/cli/knowledge/#signet-context-compile) |
| `signet status` | Show daemon and workspace status. | [Runtime operations](/cli/operations/#signet-status) |
| `signet doctor` | Run health checks. | [Runtime operations](/cli/operations/#signet-doctor) |
| `signet dashboard` | Open the dashboard. Alias `ui`. | [Runtime operations](/cli/operations/#signet-dashboard) |
| `signet daemon` | Start, stop, restart, pause, resume, and read logs of the daemon. | [Runtime operations](/cli/operations/#daemon-commands) |
| `signet start`, `stop`, `restart`, `pause`, `resume`, `logs` | Aliases for the `signet daemon` commands. | [Runtime operations](/cli/operations/#daemon-commands) |
| `signet route` | Inspect and control inference routing. Alias `inference`. | [Runtime operations](/cli/operations/#signet-route) |
| `signet repair queue` | Repair the memory job queue. | [Runtime operations](/cli/operations/#signet-repair-queue) |
| `signet repair migration-verify` | Re-verify a parked migration backup. | [Runtime operations](/cli/operations/#signet-repair-migration-verify) |
| `signet update` | Check for and install updates. | [Runtime operations](/cli/operations/#signet-update) |
| `signet telemetry` | Show or change usage data consent. | [Runtime operations](/cli/operations/#signet-telemetry) |
| `signet desktop` | Build and install the desktop app from source. | [Runtime operations](/cli/operations/#signet-desktop) |
| `signet bypass` | Turn hooks off for one session. | [Runtime operations](/cli/operations/#signet-bypass) |
| `signet browse` | Read from Chrome through its debugging port. | [Runtime operations](/cli/operations/#signet-browse) |
| `signet export` | Export a portable bundle or session transcripts. | [Data and portability](/cli/data-portability/) |
| `signet import` | Import a bundle or organization evidence. | [Data and portability](/cli/data-portability/#export-and-import-a-portable-bundle) |
| `signet embed` | Audit and backfill embeddings. | [Data and portability](/cli/data-portability/#audit-embedding-coverage) |
| `signet migrate-schema` | Check the database schema; upgrade it with the daemon stopped. | [Data and portability](/cli/data-portability/#schema-and-vector-migrations) |
| `signet migrate-vectors` | Rebuild vector storage offline. | [Data and portability](/cli/data-portability/#schema-and-vector-migrations) |
| `signet login`, `logout`, `whoami` | Sign in to an organization and check who you are. | [Integrations and security](/cli/integrations-security/#login-and-session-management) |
| `signet remote` | Make this Signet reachable from your other devices. | [Integrations and security](/cli/integrations-security/#signet-remote) |
| `signet connect`, `disconnect`, `connector` | Connect harnesses and manage their keys. | [Integrations and security](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector) |
| `signet hook` | Lifecycle hooks that harnesses call. | [Integrations and security](/cli/integrations-security/#signet-hook) |
| `signet sync` | Reinstall built-in hooks, templates, and skills. | [Integrations and security](/cli/integrations-security/#signet-sync) |
| `signet secret` | Store secrets and run commands with them. | [Integrations and security](/cli/integrations-security/#signet-secret) |
| `signet skill` | Install and manage skills. | [Integrations and security](/cli/integrations-security/#signet-skill) |
| `signet git` | Sync the workspace with a Git remote. | [Integrations and security](/cli/integrations-security/#signet-git) |
| `signet api-key` | Create and revoke API keys. | [Integrations and security](/cli/integrations-security/#signet-api-key) |
| `signet sources` | Add and manage read-only knowledge sources. | [Integrations and security](/cli/integrations-security/#signet-sources) |
| `signet org` | Administer an organization. | [Organization commands](/cli/organization/) |
| `signet audit` | Read the organization audit log. | [Organization commands](/cli/organization/#signet-audit) |
| `signet classification`, `classify` | Manage and apply classifications. | [Organization commands](/cli/organization/#signet-classification) |
| `signet agent` | Manage agents. | [Organization commands](/cli/organization/#signet-agent) |
| `signet auth` | Manage your devices, sessions, password, and SSO. | [Organization commands](/cli/organization/#signet-auth) |

For a first local install, start with [Quickstart](/quickstart/). To profile the daemon, see [Profile the daemon](/cli/profiling/).
