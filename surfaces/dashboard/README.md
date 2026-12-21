# signet-dashboard

Web dashboard for Signet: React 19, Vite, shadcn/ui, Tailwind v4, and
`next-themes`. Pages are hash routes handled in `src/lib/view-context.tsx`.
User documentation lives at [Dashboard](https://docs.signetai.sh/dashboard/).
This is a private workspace package; the daemon and desktop app ship its
build output.

## Build contract (do not change without updating the daemon + Electron)

`bun run build` emits static assets to **`build/index.html`** (Vite
`build.outDir: "build"`, `base: "/"`). Three consumers key off that path:

- `scripts/prepare-dashboard-bundle.ts` — copies `build/` into a target package.
- `platform/daemon/src/http/routes/dashboard.ts` — serves `build/` with SPA fallback
  to `index.html` (dev path + published `dashboard/` paths).
- `surfaces/desktop/src/main.ts` — serves `dashboardRoot()` over the privileged
  `app://signet/` scheme with the same SPA fallback; `/health`, `/api/*`,
  `/memory/*` are proxied to the daemon.

## Design system

`src/index.css` is the single source of truth, lifted from
`web/marketing/public/redesign-home-mockup.html`. Light is `:root`, dark is the
`.dark` class (next-themes `attribute="class"`). One-off `color-mix()` overlays
from the mockup are promoted to named tokens (`--hover-overlay`,
`--active-overlay`, `--accent-subtle`, `--border-glow`).

Schibsted Grotesk and Geist Mono are self-hosted via `@fontsource` so the
sandboxed Electron renderer works offline.

## Graph layout

The constellation's force layout runs in `src/lib/graph-worker.ts`. Its forces
come from the Rust crate `signet-app-model` in `surfaces/app`. The
`signet-graph-layout-wasm` crate wraps it, and `bun run build:graph-layout`
compiles that crate with `cargo` to `src/lib/graph-layout.wasm` (gitignored).
Every dashboard build and dev server runs this step first, so you need a Rust
toolchain from rustup; the script adds the `wasm32-unknown-unknown` target when
it is missing. The wasm reproduces
`d3-force` bit for bit; `src/lib/graph-layout-kernel.test.ts` checks that
against `d3-force` step by step. If the wasm fails to load, the worker lays out
with `d3-force` and the canvas reports `data-layout-engine="d3"`.

## Scripts

```bash
bun install
bun run dev                 # Vite dev server (proxies /api, /health, /memory to the daemon)
bun run build               # graph layout wasm, tsc --noEmit, vite build → build/index.html
bun run build:graph-layout  # compile surfaces/app to src/lib/graph-layout.wasm
bun run typecheck           # tsc --noEmit
bun run test                # bun test (run build:graph-layout first; the kernel test needs the wasm)
bun run preview             # serve the production build
```

`bun run dev` serves the frontend on its own and proxies `/api`, `/health`, and
`/memory` to `SIGNET_DAEMON_URL`, or `http://127.0.0.1:3850` when it is unset.
Port 3850 is usually your real daemon. Start a disposable daemon (see the root
`AGENTS.md`) and point `SIGNET_DAEMON_URL` at it when you need live data.

## Onboarding preview

```bash
bun run --cwd surfaces/dashboard dev:onboarding -- --port 5174
```

Open `http://127.0.0.1:5174/#setup`. This mode never contacts a daemon. It
shows every supported harness regardless of what is installed, uses demo data,
and simulates harness connections, configuration saves, model sign-in and
testing, and the first remember and recall in browser memory. Actions it does
not simulate fail with an error. Sources can be skipped; file imports are not
simulated. Reload to reset. Normal `dev` and production builds use the real
daemon.
