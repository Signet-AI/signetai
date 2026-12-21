---
title: "Your First PR"
description: "Make, check, and submit a first contribution to Signet."
---

This guide takes you from a fork to an open pull request. You need a GitHub account, Git, and Bun 1.5.0 or newer (the version `packageManager` pins in `package.json`). Building the packages also needs a Rust toolchain from [rustup](https://rustup.rs); a docs-only change does not.

If you are new to Git, start with a small documentation fix or an issue that is already clearly scoped.

## 1. Fork, clone, and branch

Fork [Signet-AI/signetai](https://github.com/Signet-AI/signetai) on GitHub, then:

```bash
git clone https://github.com/YOUR-USERNAME/signetai.git
cd signetai
git remote add upstream https://github.com/Signet-AI/signetai.git
bun install
git checkout -b docs/short-description
```

`bun install` also installs the repository's Git hooks. Do not work on `main`.

## 2. Read the rules for the files you touch

Read the root `AGENTS.md`, plus any `AGENTS.md` closer to the files you will change. They describe where code belongs and what the project never compromises. [Packages and data flow](/architecture/packages-data-flow/) maps the repository.

## 3. Make one focused change

Treat the current code and tests as the authority on behavior. For a docs change, check each claim against the code it describes instead of copying older prose. Keep the change small enough to explain in a few sentences.

## 4. Check it

Tests and daemons can reach your real Signet workspace and harness configs unless they are isolated. For a code change, build first so workspace imports resolve for the typecheck, then run tests through the hermetic runner, which uses a temporary `HOME`:

```bash
bun run build
bun run test:hermetic path/to/changed.test.ts
bun run lint
bun run typecheck
bun run comments:check
```

For a docs-only change, you can skip the build and run the docs checks from `web/docs`:

```bash
cd web/docs
bun run validate:content
bun run build
cd ../..
```

`validate:content` checks that internal links point to existing pages (it does not check heading anchors) and finds pages missing from the sidebar. Some pages are generated from root files: edit `CONTRIBUTING.md` or `ROADMAP.md` at the repository root, then run `bun scripts/sync-root-docs.ts` from the repository root.

Fix failures before asking for review. If a failure is unrelated to your change, say so in the PR.

## 5. Commit and push

Use a conventional commit subject of 50 characters or fewer. If an AI tool helped, add an `Assisted-by:` trailer as described in `AI_POLICY.md`.

```bash
git add path/to/file
git commit -m "docs(area): clarify current behavior"
git push origin docs/short-description
```

## 6. Open the pull request

Open a pull request from your branch to `Signet-AI/signetai:main` and fill in the template:

- what changed and why;
- the exact checks you ran;
- screenshots for any UI change;
- migration notes if you touched a migration;
- AI disclosure.

A maintainer may ask for changes. Push follow-up commits to the same branch.

[Contributing](/contributing/) has the full conventions, commands, and release process.
