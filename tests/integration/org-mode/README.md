# Organization-mode real-daemon acceptance

These tests check organization mode against real daemons: credential binding,
classification and read isolation, Dreaming citation rules, attribution, and
harness connection without leaked secrets. The `acceptance*.test.ts` files hold the
AC1 to AC10 acceptance cases; `self.test.ts` checks the harness mechanics. The
other `*.test.ts` files in this directory cover narrower organization-mode
behavior with the same isolation.

Run from the repository root on Linux with `setsid` and `ps` available. The
harness never connects to an existing daemon. Each run creates its own HOME,
XDG directories, workspace, database, auth secret, and ephemeral loopback port.
It checks that `/health` reports its own child PID and workspace, then waits for
the DB owner. Teardown signals only the process group it started and checks
that both the daemon and the DB owner are gone. Port 3850 and your real
workspace are not used.

## Build and run

```sh
BUN=$(command -v bun)
"$BUN" install
"$BUN" run build:core
(cd surfaces/cli && "$BUN" run build:workspace-deps)

"$BUN" scripts/run-hermetic-tests.ts tests/integration/org-mode/self.test.ts
"$BUN" scripts/run-hermetic-tests.ts tests/integration/org-mode/acceptance*.test.ts
"$BUN" x tsc -p tests/integration/org-mode/tsconfig.json --noEmit
"$BUN" x biome check tests/integration/org-mode evals/org-load
```

These use the same hermetic runner as `bun run test:hermetic`. Calling one Bun
executable directly avoids an older dependency-local `bun` taking over inside a
package script. Check the Bun version the test runner prints, not only the
outer shell's.

No separate service, external inference provider, or credentials are needed.
The tests generate their own passwords and keys and do not print secrets. A
green self-test proves only the harness mechanics, not organization isolation.

To test a compiled native binary:

```sh
SIGNET_DAEMON_BIN=/absolute/path/to/signet-linux-x64 \
  "$BUN" scripts/run-hermetic-tests.ts tests/integration/org-mode/acceptance*.test.ts
```

The binary runs directly with `SIGNET_DAEMON_ENTRYPOINT=1`, the same isolated
configuration, and the same health and teardown checks. Database initialization
still uses the checkout's core migrations, so the binary and the checkout must
have the same schema. Build the binary with the repository's native build
first. A passing source daemon is not evidence that the compiled binary passes.

## Fixture and proof boundaries

`fixture.ts` claims the organization and creates Alice, Bob, Carol, Cora, and Audra through invites. Alice and Bob belong to engineering; Carol belongs to HR and is an ordinary member, not compliance. Cora has compliance permission but is outside the HR audience. Audra is an HR-audience admin, paired with the non-audience bootstrap admin for administrative read surfaces; Carol remains the positive control for member-readable surfaces. The fixture obtains CLI sessions through device approval and issues connector keys under those sessions. Project memories and transcripts enter through authenticated remember and lifecycle hook routes. Get-by-id and transcript readback verify capture and author attribution rather than assuming an accepted write was completed.

Evidence-backed manual ontology operations under each admitted owner's credential create the fixture entity/aspect/claim graph. The helper requires an applied proposal with the requested agent, operation, and evidence count; it does not impersonate a running Dreaming pass or promote members. Claims are derived before their source is classified, so fixture setup does not rely on the bootstrap admin bypassing an HR audience. AC5 creates a visible derived claim first, classifies its evidence through the tracked job API, and checks the claim disappears before success and remains hidden after restart. AC6 exercises the native Dreaming capability under an explicitly authorized administrator targeting its own agent. It requires a foreign citation to return the identical rejection after the source owner deletes that evidence, an unchanged readable target graph, and a persisted native same-agent positive control. Separate native-worker tests exercise actual scoped inference passes.

For read surfaces whose data normally requires an inference run, `derived-seed.ts` writes explicitly synthetic, fixed derived-read fixtures: summaries, reflection, document/chunk relationship, assertions, community, pass/tool/history/policy rows, and deterministic vector rows. It runs only after the real daemon and DB-owner group have stopped, then restarts that daemon. It uses the HR memory's actual compartment and existing shard; it does not invent organization API responses or report inference quality. This tests reads over persisted content, not Dreaming scheduling, generation quality, or derivation rebuild. The synthetic running-pass row is dated one hour ahead so startup orphan recovery does not remove the active-pass read fixture; it is not a claim that an inference process is running. The managed source is an empty, disabled vault under the disposable root, never a real vault. Runtime fixtures and keys are removed at teardown.

`noninterference.ts` catalogs the actual memory/search, vector, graph/navigation/ontology, sessions, source health, documents, Dreaming, reflection, transcript export, per-user export, MCP, and hook injection routes. It verifies an unchanged baseline, snapshots non-audience members and admins, adds/grows/reclassifies HR-only content and adds HR-cited claims, then snapshots again. It preserves result IDs, scores, order, counts, cursor/has-more fields, evidence timestamps, HTTP status, and ETags. Only named request-volatility fields and the prompt probe's clock are normalized; embedded MCP JSON retains its counts and scores. Hook reads use the supported sessionless request form, so every probe gets full fresh-context injection without consuming session deduplication or creating probe sessions. The self-test repeats both hook reads and requires identical full responses.

Each surface also requires a successful HR-audience content or changed-aggregate control under a credential authorized for that route. Private detail/subresource responses must equal absent-target controls, including stable aspect/dependency counts; aggregate responses must not contain private fixture identifiers. Twelve visible FTS matches and four visible vectors compete with more than twenty closer hidden vector/FTS matches. Bounded top-k reads require nonempty visible controls and retain scores/order; hidden growth adds new embedding IDs rather than only changing unexposed vector metadata. Positive keyword probes use an HR-specific query on the same route to ensure HR content is observable even when a small public-query top-k would legitimately choose only public rows. A missing/empty fixture, denied audience request, missing endpoint, or 5xx is a failure, not a silent pass.

The fixture includes Alice-authored HR-hidden rows as an own-export negative control. The per-user export probe uses each caller's own author ID: the contract forbids Alice from exporting Carol's material even when unclassified. AC9 repeats binding, read isolation, classification propagation/restart, unnamed-speaker attribution, and deactivation with `agentModel=single`; all three users' default writes must actually resolve to `default`.

AC10 builds the CLI and invokes `connect` for each supported harness in a fresh isolated client HOME. The first pass provisions a key using a real device session saved through LoginStore. The reinstall pass supplies a separately issued, harness-bound connector key through stdin and seeds the old inline credential to prove migration. It scans files and sampled `ps -eo args` output for both secrets and their unique prefixes and checks key-file permissions. The designated credential/key storage directories are allowed to contain their secret; harness configuration, registry metadata, hook commands, and other files are not.

## AC8 eval artifact

AC8 seeds ten fixed Atlas facts across Alice, Bob, Carol, and the engineering agent, runs ten fixed organization-agent recall questions, and writes `atlas-recall.json` under `SIGNET_ORG_EVAL_OUTPUT_DIR`. The default is a `signet-org-mode-results` directory under the system temporary directory. Set the variable to an absolute scratch directory to keep the artifact after the hermetic runner cleans up. The score is the presence of required facts in the returned recall context, not an LLM answer judge. Quality does not fail the test; request and fixture errors do. The JSON is a generated artifact and is not committed: attach the actual file to a pull request instead of quoting a score.
