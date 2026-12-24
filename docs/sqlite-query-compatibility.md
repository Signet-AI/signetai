# Bundled SQLite query compatibility

Owner: `platform/core/crates/signet-core-sqlite/Cargo.toml`; executable contract: `platform/core/binding/connection.test.ts`.

SQLite 3.54.1 counts repeated sibling CTE references against its subquery nesting limit. Signet's scoped knowledge queries can exceed that counter without deep nesting: the same generated query succeeds on SQLite 3.53.2 and fails on 3.54.1. Keep the bundled engine pinned to 3.53.2 until an upstream fix passes the sibling-reference contract and the organization noninterference suites. Pin `libsqlite3-sys` as well as `rusqlite`, since the wrapper version alone does not fix the bundled engine version.

Do not raise or disable expression limits, weaken scope predicates, or materialize whole readable corpora to evade this failure. SQLite introduced the affected counter to protect against hostile CTE chains; this compatibility pin retains 3.53.2 behavior rather than claiming that newer protection. Bun 1.5 bundles 3.54.1 in `bun:sqlite`, so workspace databases must keep going through the core binding rather than any Bun-provided SQLite. A later engine upgrade needs both the compatibility proof and its own security review.

Upstream reproductions: SQLite bug forum `2026-10-04T04:58:58Z`; Cloudflare workerd issue `8389` and its SQLite 3.54.1 backout `8347`.
