# Contributing to Signet

This is the reference for working on the `signetai` monorepo from source: setup,
build, tests, the checks CI runs, code conventions, and the release procedure.

- [`AGENTS.md`](AGENTS.md) holds the project rules: invariants, how changes land,
  where code lives, and how to run a daemon without touching your real data.
  Read it first. This page does not repeat it.
- New to Git or GitHub? Start with
  [Your First PR](https://docs.signetai.sh/first-pr/).
- Only want to use Signet? Follow the
  [Quickstart](https://docs.signetai.sh/quickstart/) instead of cloning the repo.
- AI-assisted work follows the [AI Policy](AI_POLICY.md).

## Development Setup

You need:

- Bun at the version pinned by `packageManager` in the root `package.json`, or
  newer. `bun run test:hermetic` refuses an older Bun. `bun run` puts every
  `node_modules/.bin` above the repository ahead of `PATH`, so a stray `bun`
  package in a parent directory, such as your home directory, can replace the
  Bun you meant to use.
- A Rust toolchain from [rustup](https://rustup.rs). `platform/core` pins its
  toolchain in `rust-toolchain.toml`. The dashboard's graph layout compiles
  `surfaces/app` to WebAssembly and adds the `wasm32-unknown-unknown` target
  through rustup when it is missing.

```bash
git clone https://github.com/Signet-AI/signetai.git
cd signetai
bun install
bun run build
```

`bun install` runs the `prepare` script, which installs the tracked Git hooks
for the current worktree. Use Bun for every package operation, not npm or pnpm.

## Building

| Command | What it builds |
| --- | --- |
| `bun run build` | Core, connectors, native accelerators, graph layout, SDK, daemon, and the `signetai` package |
| `bun run build:core` | `@signet/core` and its Rust binding |
| `bun run build:native` | Native accelerators in `platform/native`; set `SIGNET_SKIP_NATIVE_BUILD=1` to skip |
| `bun run build:dashboard` | The React dashboard in `surfaces/dashboard` |
| `bun run build:native-bun` | The compiled `signet` binary (build the dashboard first) |
| `cd platform/daemon && bun run build` | The daemon bundle only; it does not build the workspace packages it imports and fails without the core binding, so run `bun run build` first |

Build output under `dist/` is partly tracked. Check `git status` before a
build and restore only the tracked files your build changed.

For the websites, run `bun run dev:web` (marketing site) or
`cd web/docs && bun run dev` (this documentation).

## Running a source daemon

The daemon scripts in `platform/daemon` (`bun run dev`, `bun run start`) use
your normal `HOME` and port 3850 unless you override them. Never point a source
daemon at your real workspace or your running daemon. Follow
[Running a daemon](AGENTS.md#running-a-daemon) in `AGENTS.md` for the isolated
environment, scratch database, and shutdown steps. Environment variables are
listed in
[Environment variables](https://docs.signetai.sh/configuration/environment/).

## Testing

Run tests through the hermetic runner. It supplies a temporary `HOME` and XDG
directories and clears the Signet and harness environment variables listed in
`CLEARED_ENV_KEYS` in `scripts/run-hermetic-tests.ts`. Other variables pass
through, including harness path overrides such as `KIMI_SHARE_DIR`, so run it
from a shell with no other `SIGNET_*` or harness home variables set:

```bash
bun run test:hermetic platform/daemon/src/recall/search/memory-search.test.ts
bun run test:hermetic platform/daemon/
```

Each test file runs in its own Bun process with its own temporary home. By
default up to four files run at once, on at most half the CPU threads, because
many tests assert real deadlines. `--jobs=<n>` overrides that, and `--timeout`
and `-t` work as they do in `bun test`.

Do not run bare `bun test` from the repository root. It skips that isolation,
and the untracked `references/` checkout contains third-party test suites.

A test cannot rely on what another file imported or registered, or on
downloading a model: the runner points model downloads at an unreachable host.
React DOM and Radix decide whether a DOM exists when they are first imported,
and Radix keeps a no-op layout effect for the rest of the file if it was
imported without one: its dialogs and popovers then never open. The hermetic
runner and the dashboard `bunfig.toml` preload
`surfaces/dashboard/src/test/browser-modules.ts`, which imports both under a
temporary happy-dom window before any test file runs. Add any other dashboard
dependency that checks for `document` at import time to that preload.

`bun run test` builds everything and runs every workspace test plus the docs
search tests. It is slow; CI runs it on every pull request, split into shards
that each run part of the test files. `scripts/test-timings.json` records the
slow files so the shards finish at about the same time. A file missing from it
still runs. When the shards drift apart, refresh it from a finished PR Baseline
run with `bun scripts/update-test-timings.ts <run id>`.

A bug fix starts with a test that fails on the old code. On a pull request
whose title starts with `fix` or that carries the `bug` label, the
**Bugfix Regression Guard** workflow fails when no test file changed.

## Checks before you push

[Verifying](AGENTS.md#verifying) in `AGENTS.md` lists the gates to run. This is
what each one does and where CI runs it:

| Command | What it checks | CI workflow |
| --- | --- | --- |
| `bun run lint` | Biome over the whole repository. `bun run lint:fix` applies safe fixes; `bun run format` formats | Biome |
| `bun run typecheck` | Every workspace's `typecheck` script. Build first so workspace imports resolve | PR Baseline |
| `bun run comments:check` | The repository comment policy (see [Comments](#comments)) | PR Baseline |
| `bun run check:production-comments --base <base> --head HEAD` | Comments added in the diff; the base defaults to the merge-base with `origin/main` | PR Baseline |
| `bun run audit:database-ownership` | SQLite imports only from owner modules | PR Baseline, Rust core |
| `bun run audit:agent-identity` | No harness name used as a fallback agent ID | PR Baseline |
| `bun run audit:ratchet` | Per-file debt counts in committed `HEAD` (see [Architecture ratchet](#architecture-ratchet)) | PR Baseline |
| `bun scripts/audit-event-loop-contract.ts` | The event-loop ledger (see [Event-loop ledger](#event-loop-ledger)) | Event-loop Contract Audit |
| `bun scripts/sync-root-docs.ts --check` | Mirrored root documents (see [Root documents in the docs site](#root-documents-in-the-docs-site)) | Root Docs Sync, Deploy Documentation |
| `bun run test` | Build and the complete workspace test suite | PR Baseline |

Rust changes have their own gates. CI runs these in `platform/core` (Rust core
workflow) and in `surfaces/app` (App Rust workflow):

```bash
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
```

`platform/core` also passes `--all-features` to clippy and builds `signet-core`
for `wasm32-unknown-unknown`; `surfaces/app` also runs clippy with
`--target wasm32-unknown-unknown`.

### Git hooks

The pre-commit hook (`.githooks/pre-commit`, which runs
`bun run hooks:pre-commit`) does three things:

1. Prints a reminder to update documentation when a commit changes
   user-visible behavior, APIs, schemas, configuration, or lifecycle. It checks
   nothing.
2. Runs Biome on the staged files Biome supports.
3. Typechecks the workspaces that own staged TypeScript or JavaScript files,
   after building the workspace packages they depend on. A staged root
   `package.json`, `tsconfig.json`, `biome.json`, `bunfig.toml`, or `bun.lock`,
   or any file under `scripts/` or `tests/`, typechecks every workspace.
   Documentation- and asset-only commits skip the typecheck.

The typecheck reads the working tree, not the staged index, so unstaged edits
can change its result. The full `bun run typecheck` stays in CI.

The commit-msg hook rejects the default `Co-Authored-By: Claude
<noreply@anthropic.com>` trailer; use the `Assisted-by:` trailer from the
[AI Policy](AI_POLICY.md) instead.

```bash
bun run hooks:install      # reinstall the hooks for this worktree
bun run hooks:pre-commit   # run the pre-commit checks without committing
```

### Event-loop ledger

`scripts/event-loop-contract-baseline.json` lists every synchronous
filesystem, process, and database call in `platform/daemon/src`, identified by
file, API, statement text, and site token. Line numbers are kept for
diagnostics only, so moving code does not fail the check. The Event-loop
Contract Audit workflow runs `bun scripts/audit-event-loop-contract.ts` and
`scripts/audit-event-loop-contract.test.ts` and fails when the source and the
ledger disagree.

When you add, remove, or change one of those calls:

1. Run `bun scripts/audit-event-loop-contract.ts --write-baseline`. It rewrites
   the ledger and the report in `scripts/event-loop-contract-audit.md`.
2. Update any count that `scripts/audit-event-loop-contract.test.ts` pins.
3. Commit the ledger and the report with the change.

The same audit ratchets the remaining synchronous `withReadDb` and
`withWriteTx` call sites, each marked with
`@ts-expect-error LEGACY_SYNC_DB_ACCESS`. The count in
`scripts/legacy-sync-db-baseline.json` may only go down, and a new unmarked
synchronous call fails. To convert a site, switch it to `withReadDbAsync` or
`withWriteTxAsync`, thread an async wrapper up to the nearest `await`, delete
the marker, and run `bun scripts/legacy-sync-db-baseline.ts` in the same
change.

### Architecture ratchet

`bun run audit:ratchet` compares committed `HEAD` with its merge-base with
`origin/main`; pass `--base <ref>` to use another ref. Commit before you run
it. Per-file counts of raw SQL, swallowed errors, and unchecked request or
database casts may only go down. There is no baseline file to update.

- Renames and copies that Git detects share their source's count, so copying a
  file cannot duplicate debt. New files start at zero.
- SQL text is allowed only in the owner files listed in
  `scripts/sql-owners.json` and in the numbered core migrations under
  `platform/core/crates/signet-core/src/migrations`. Raw owner requests
  (`ownerReadAll`, `ownerReadOne`, `ownerRun`, `ownerBatch`, and the `query`,
  `transaction`, and `batch` request kinds) and legacy accessor calls count in
  every file, owner files included.
- An empty `catch` counts as a swallowed error. Use `attempt` or
  `attemptAsync` from `@signet/core` for an expected miss.
- The cast check is syntactic. Field-level casts such as `row.id as string`
  are out of scope; casts on `.all`, `.get`, `.run`, and `.values` results
  count as database casts.
- Paths in `scripts/retired-paths.json` must not exist again, and no tracked
  file outside Markdown, `docs/`, and the registry may mention them. When you
  delete a package, script, or file someone could revive, add an entry with
  `path`, `reason`, and `retiredIn`.

`bun run audit:database-ownership` separately limits runtime SQLite imports
(`bun:sqlite`, `node:sqlite`, `better-sqlite3`) to the exact owner modules it
lists. Type-only imports are allowed. A new owner is an architecture change,
not a directory exception.

### Comments

Maintained source, tests, scripts, and configuration contain no comments.
`bun run comments:write` strips them; `bun run comments:check` fails when any
remain. Both skip documentation, assets, generated output, vendored and
reference trees, lockfiles, and license files, and keep shebangs, legal
notices, and directives that change tool behavior (`@ts-expect-error`,
`biome-ignore`, `@license`, bundler hints, and similar). Run
`bun run comments:write` after a rebase, then `bun run comments:check`.

### Root documents in the docs site

`CONTRIBUTING.md` and `ROADMAP.md` are mirrored into
`web/docs/src/content/docs/contributing.md` and `roadmap.md`. After editing
either root file, run `bun scripts/sync-root-docs.ts` and commit both files.
Never edit the generated copies. Relative links to Markdown files resolve to
the matching docs page when one exists and to GitHub otherwise.

## Conventions

These apply on top of the rules in [Taste](AGENTS.md#taste) in `AGENTS.md`.

**TypeScript:** the root `tsconfig.json` sets `strict` and
`noUncheckedIndexedAccess`; keep both in every workspace config. No `any` (use
`unknown` and narrow), no unsafe `as` casts (`as const` is fine), no non-null
assertions (`!`). Prefer explicit return types on exported functions,
`readonly` where mutation is not intended, and `as const` unions over `enum`.
Biome formats
with tabs and a 120-character line width.

**File size:** aim to keep files under about 700 lines. Split a file when it
grows hard to test.

### Naming

Use single-word names by default. Use more words only when one word would be
ambiguous. Inline values that are used once.

```ts
const foo = 1
function journal(dir: string) {}
const journal = await Bun.file(path.join(dir, "journal.json")).json()
```

Avoid:

```ts
const fooBar = 1
function prepareJournal(dir: string) {}
const journalPath = path.join(dir, "journal.json")
const journal = await Bun.file(journalPath).json()
```

### Destructuring

Avoid unnecessary destructuring. Dot notation keeps the context.

```ts
obj.a
obj.b
```

Avoid `const { a, b } = obj`.

### Variables

Prefer `const`. Use a ternary or an early return instead of reassignment.

```ts
const foo = condition ? 1 : 2
```

Avoid:

```ts
let foo
if (condition) foo = 1
else foo = 2
```

### Control Flow

Avoid `else`. Return early.

```ts
function foo() {
  if (condition) return 1
  return 2
}
```

## Pull Requests

[Landing changes](AGENTS.md#landing-changes) in `AGENTS.md` says who may push
to `main`, which changes always need a pull request, and the commit format.
For a pull request:

- Fill in `.github/pull_request_template.md`. Keep one concern per PR. If you
  are unsure whether an architectural change fits, open an issue first.
- Include screenshots for UI changes (dashboard, desktop, websites).
- A PR that changes a file in `platform/core/crates/signet-core/src/migrations`
  must tick **Migration is idempotent** and **Rollback / compatibility note
  included in PR description** in its description, or the **Migration Guard**
  workflow fails.
- Maintainers can apply `checklist-exception` to bypass the bugfix and
  migration guards for a deliberate exception.
- Before adding a connector, read an existing one such as
  `integrations/claude-code/connector`. Connectors extend
  `libs/connector-base`, and installing one twice must leave the same result
  as installing it once.

Commit types decide the next stable version (see
[Versioning](#versioning)): `feat` is a minor bump, so use it only for new
user-facing features. Use `fix`, `refactor`, `perf`, `chore`, `docs`, `test`,
`build`, `ci`, or `revert` for everything else. Scope the subject to the area
changed, for example `fix(daemon): bound recall batch size`.

## Issue Triage

Use the issue forms in `.github/ISSUE_TEMPLATE/`. A useful issue separates the
observed behavior from its explanation and has enough evidence for someone else
to reproduce it on current `main`.

Apply one label from each axis that applies:

| Axis | Labels |
| --- | --- |
| Type | `bug`, `enhancement`, `documentation`, `refactor`, `regression`, or another type label |
| Priority | `priority: P0` to `priority: P3`, by user impact and urgency |
| Component | `component: core`, `daemon`, `cli`, `dashboard`, `desktop`, `connector`, `dreaming`, `inference`, `native`, `browser-extension`, or `cross-cutting` |
| Risk | Every `risk:` label for an invariant the fix could damage |
| Blast radius | `blast: contained`, `blast: subsystem`, `blast: broad`, or `blast: invariant` |
| Triage state | One `triage:` label while evidence or a decision is missing |

Priority and risk are separate. A P2 configuration issue can still carry a
security-boundary risk, and a P1 delivery issue can be contained. Do not infer
one from the other.

Before calling an issue a confirmed bug:

1. Search for duplicates and related work.
2. Reproduce on current `main`, or record why you cannot.
3. Trace the code path and separate confirmed behavior from a root-cause
   hypothesis.
4. Check adjacent callers and sibling paths for the same failure.
5. Record the smallest regression test the fix must add.

Use `triage: needs-repro`, `triage: needs-decision`, or `triage: blocked` when
that is the honest state. `triage: implemented-on-main`,
`triage: cannot-reproduce`, and `triage: incoherent` need evidence in an issue
comment. Closing an issue as unwanted or out of scope is a maintainer
decision. Use `duplicate` only after naming the canonical issue and what
differs.

For a new capability, prefer the smallest correct route: extend an existing
surface, then a CLI command or skill, a connector or plugin, MCP, and only then
a daemon or core API. Telemetry and usage-attribution work gets the
`telemetry` label and `risk: privacy-telemetry`, and needs an explicit opt-in
and privacy contract before implementation.

## Release Workflow

Releases are manual. Merging to `main` never bumps a version, creates a tag,
or publishes anything. Do not publish packages or push release tags by hand.

### Versioning

Stable releases use SemVer: a major version changes an incompatible public
contract, a minor version adds a feature, and a patch fixes behavior or makes
compatible maintenance changes.

The root `package.json` holds the committed version. A maintainer changes it
only in a release preparation pull request. Development and check builds stamp
their version into the build workspace and never commit it:

- If `vX.Y.Z` for the committed version `X.Y.Z` is not tagged yet, a
  development build is `X.Y.Z-next.N`.
- If `vX.Y.Z` exists, a development build is `X.Y.(Z+1)-next.N`.
- A check build is `X.Y.Z-check.N`.

`N` is the Release workflow run number, which a re-run keeps.

`bun run release:prepare` picks the next stable version from the commit
subjects since the last stable tag: `BREAKING CHANGE:` in a subject or `!`
after the type (`feat!:`) is a major bump, `feat:` is a minor bump, and
anything else is a patch. Prerelease tags never shorten that range.

### Dispatch channels

The **Release** workflow (`.github/workflows/release.yml`) runs only through
`workflow_dispatch`. Its one input, `channel`, takes:

| Channel | Result |
| --- | --- |
| `check` (default) | Builds, signs, and smoke-tests the candidate. Publishes no release, tag, or npm package |
| `next` | Publishes a development prerelease from `main` and advances npm `next` |
| `stable` | Publishes the committed version from `main` and advances npm `latest` and `next` |

`check` runs from any branch and skips the stable planning checks (changelog
section, npm ordering, existing releases). A green check proves the builds,
not that a stable plan will pass.

Every job builds the same planned commit. Native binaries for five platforms,
desktop packaging, macOS signing and notarization, and the runtime smoke tests
are release gates. The Desktop Build workflow can also be dispatched by hand
for an unpublished build of its ref. AUR metadata drops the hyphen from
prerelease versions in `pkgver` (for example `1.0.1next.42`) because Arch
forbids hyphens there; download URLs keep the exact version.

### Cut a stable release

1. Start a branch from current `main` with release tags fetched
   (`git fetch --tags`).
2. Run `bun run release:prepare [version]`. With no argument it computes the
   version from commit subjects. An explicit version must be plain `x.y.z` and
   greater than the committed version. The script syncs workspace and Cargo
   versions, writes the `CHANGELOG.md` section, and runs `bun install` to
   update lockfiles.
3. Review the changelog section and the version and lockfile diff.
4. Open a pull request titled `chore: release <version>` and merge it after
   review and checks. Do not push a tag.
5. Dispatch **Release** on `main` with `channel=check` and inspect the result.
6. Dispatch **Release** on `main` with `channel=stable`.
7. Confirm the run succeeded, the GitHub release has every native and desktop
   asset, and the npm dist-tags point where you expect:

   ```bash
   npm view signetai dist-tags --json
   gh release view v<version>
   ```

To ship a development build, dispatch **Release** with `channel=next`. It needs
no preparation commit.

### Publication and resume

The `plan` job runs `scripts/release-plan.ts`. For `next` and `stable` it
checks that the run is on `main`, and refuses when the release for the tag is
already public, when a draft targets a different commit, or when the version is
already on npm without a draft for this commit. For `stable` it also requires a
real `CHANGELOG.md` section, a remote tag (if one exists) on the planned
commit, and a version no older than npm `latest`. It then creates or reuses a
draft release on the planned commit. No Git tag exists yet.

Native and desktop jobs upload to the draft. The `publish` job then:

1. Checks that every expected native, desktop, and manifest asset is present
   and verifies the merged macOS update manifest.
2. Builds and stages the npm packages and publishes each missing version under
   the `release-staging` dist-tag, so `latest` and `next` users do not get it
   yet. The required set is `signetai` plus the scoped packages that
   `scripts/stage-npm-publish.ts` stages. The OpenClaw memory adapter is
   optional and its failure does not block the release. Native npm tarballs are
   release assets, not registry packages. A new required package must be added
   to the publish list in `release.yml` and to the required list in
   `promote-release.yml`, with tests.
3. Publishes the GitHub release, which creates the tag. Stable is marked latest;
   next is marked prerelease and not latest. If the API call errors but the
   release did become public, the step succeeds.

After `publish`, two jobs run:

- `promote` advances npm dist-tags for the published packages: `latest` and
  `next` for stable, `next` only for development builds. Tags only move forward
  in SemVer order: `1.0.1` replaces `1.0.1-next.5`, but `1.0.2` does not
  replace `1.1.0-next.3`. Concurrent `promote` jobs run one at a time.
- `docker` calls the **Docker Image** workflow, which builds
  `ghcr.io/signet-ai/signet` from the new tag and pushes `vX.Y.Z` (and `X.Y.Z`
  for stable). It moves `latest`, `X.Y`, and `X` only for a stable version that
  is GitHub's latest release, and moves `next` forward in SemVer order, read
  from the current `next` image's `org.opencontainers.image.version` label. If
  only this job fails, dispatch **Docker Image** with the released version.

To recover from a failure:

- A build or upload failure leaves no tag and at most a draft. A later npm
  failure can also leave versions published under `release-staging` only.
  Re-run the failed jobs: the run keeps its commit, version, draft, and
  already-published npm versions.
- A fresh stable dispatch can resume the same version only from the same commit
  and only while the release is a draft. For `next`, use GitHub's re-run so the
  run number, and so the version, stays the same. Do not advance `main` and
  expect it to resume an old draft.
- Once a release is public, `plan`, `publish`, and asset uploads refuse to run
  for it, so public assets are never rebuilt or replaced.
- If `promote` fails, re-run only that job. For a stable release, if `publish`
  fails after the release is public, or `promote` cannot succeed, run
  **Point Stable at Release** with the version. That workflow accepts only
  stable `x.y.z` versions; for a `next` release, re-run `promote`.

### Shipped dependency audit

The linux-x64 native job gates on the third-party packages the release ships.
Every bundler that produces a release artifact records what it bundled in
`dist/shipped-packages/`. To reproduce the gate after a native build:

```bash
bun scripts/sbom.ts generate dist/native/signetai-sbom.cdx.json
bun scripts/sbom.ts audit dist/native/signetai-sbom.cdx.json
```

`audit` fails on any high or critical npm advisory. The `publish` job downloads
that SBOM from the release, rebuilds the npm package, and runs
`bun scripts/sbom.ts verify dist/signetai/sbom.cdx.json daemon dashboard signet-mcp daemon-js-vendor`,
which fails if the build differs from the audited SBOM. The weekly
**Shipped Dependency Audit** workflow re-audits the SBOMs of the published npm
`latest` and `next` versions.

The SBOM step traces inlined code back to its packages and refuses a bundle it
has no record for:

- A workspace bundle that another artifact imports from `dist/` must build with
  `--metafile=.bundle-inputs/<name>.json`.
- A generated source file that embeds another bundle must be named
  `*-bundle.ts` and written through `recordEmbeddedBundle` from
  `scripts/shipped-packages.ts`, as the Pi, Oh My Pi, and OpenCode connector
  embed scripts do.

Fix an advisory by updating the package, not by pinning it. Root `overrides`
are floors such as `^3.1.9`, used only when a parent's range excludes the fixed
version, because an exact pin also keeps every later advisory.

### Roll back stable

**Point Stable at Release** (`.github/workflows/promote-release.yml`) moves the
stable pointer to an already-published release. It does not promote a
development build. Give it a plain `x.y.z` version whose required npm packages
exist and whose GitHub release is public. It points npm `latest` for each
required package (and the OpenClaw memory adapter, if published) at that
version, verifies the tags, and marks the GitHub release latest. It moves npm
`next` only when `next` is older, so a rollback never moves `next` backward. It
does not rebuild or publish anything.

Clients that already installed a newer version are not downgraded. Verify npm
`latest` and the GitHub release afterward.

## Scripts

Release and maintenance scripts in `scripts/`:

| Command | Purpose |
| --- | --- |
| `bun run release:prepare [version]` | Prepare a stable release commit (see [Cut a stable release](#cut-a-stable-release)) |
| `bun scripts/changelog.ts --version <x.y.z>` | Write the changelog section for a version |
| `bun scripts/changelog.ts --rebuild` | Rebuild `CHANGELOG.md` from stable tags |
| `bun scripts/changelog.ts --bump-only` | Write the computed bump level to `.bump-level` |
| `bun run version:sync` | Set workspace `package.json` and Cargo versions to the root version; `--to <version>` sets an explicit one, `--check` only reports drift |
| `bun scripts/extract-changelog-section.ts <version>` | Print one version's changelog section; the release plan uses it for release notes |
| `bun scripts/check-install-guide.ts` | Check that the install guide, README, and landing page carry the expected install prompt |
| `bun scripts/sync-root-docs.ts` | Regenerate the docs-site copies of `CONTRIBUTING.md` and `ROADMAP.md` |
| `bun scripts/doc-drift.ts --markdown` | Compare daemon routes with the HTTP API pages and check the latest migration named on the Pipeline storage page; exits `1` on drift. A route counts as documented only as a `### METHOD /path` heading or a table row starting with the method and the backticked path. Run it after adding or changing a route |
