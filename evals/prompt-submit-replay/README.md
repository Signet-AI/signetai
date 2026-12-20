# Prompt-submit replay eval

This eval replays real user prompts from your own harness sessions through the installed Signet connectors against two daemon builds. It measures what `user-prompt-submit` injects on each turn. Both daemons run on the same read-only snapshot of your workspace database.

It reports:

- memory items delivered more than once in a session. Each item starts with `- ` and ends with the source reference the daemon appends, such as `(memory-id)`, so line breaks, bullets, and headings inside a memory stay part of that item;
- prompt turns that carry plugin guidance targeted at `user-prompt-submit`, and whether each session received guidance targeted at `session-start` (some connectors deliver session-start context with the first prompt);
- characters of injected memory per prompt, excluding plugin guidance;
- dedupe-ledger claims and duplicates;
- per-turn engine decisions and prompt-submit latency from the daemon log, and prompt submits that failed, which have no latency or engine record.

## Privacy

Every input and output is your private data: the database snapshot, the extracted prompts, and the injected memories. All of it is written to `runs/`, which is gitignored. If you pass `--dir` or `REPLAY_DIR`, choose a directory outside the repository. The scripts create files readable only by you and refuse a replay directory that you do not own or that other users can read. Do not commit or share the output.

## Requirements

- Python 3 with PyYAML, Bun, `sqlite3`, `curl`, `ss`, and `setsid`.
- The connectors you want to replay, installed as usual: `signet` on `PATH` for Claude Code and Codex, the Hermes Signet plugin, the Pi extension, and the OpenCode plugin.
- Two compiled daemon binaries, for example a baseline and a branch built with `bun scripts/build-native-bun.ts`. Use compiled binaries for both sides: only the compiled build loads the native ONNX runtime and the CUDA accelerator.

## Run

```bash
cd evals/prompt-submit-replay
python3 prepare.py
./run.sh base 3871 /path/to/signet-base
./run.sh branch 3872 /path/to/signet-branch
python3 analyze.py base branch
```

`prepare.py` reads the workspace given by `--agents` (default `~/.agents`), finds its database and runtime directory with Signet's own layout resolver, opens the database read-only, and takes a `VACUUM INTO` snapshot of it. It writes a scratch `agent.yaml` from yours, with localhost networking, no harness sync, automatic updates off, the memory pipeline paused, and Dreaming disabled, plus a default workspace layout with no path overrides. It copies your plugin registry, then picks the session window per harness that names the most known people and projects. Use `--hermes-session <id>` (repeatable) to rank a specific Hermes session first, `--hermes-sessions N` (default 2) for how many Hermes sessions to pick (forced sessions count toward this limit, so raise it to include all of them), `--turns N` (default 12) for prompts per session, `--agent-id` (default `default`) for the agent whose known people and projects rank sessions, `--skip-snapshot` to reuse the current snapshot (only when it came from the same workspace database), and `--dir` to write elsewhere. To use a directory other than `runs/`, pass the same path as `--dir` to `prepare.py` and `analyze.py` and as `REPLAY_DIR` to `run.sh`. It refuses a directory that overlaps your workspace or any path its layout points to (database, transcripts, runtime, and the rest), including through a symlink, and refuses `datasets/`, `home/`, `ws/`, or `.replay.lock` inside it when they are symlinks; `analyze.py` will not write its reports through a symlink either. Cleanup removes only the harness's own dataset directories. Everything is staged together and published as `datasets/<id>/` with a `manifest.json` of file digests; `dataset` points at it only after every step succeeds, so a failed run leaves the previous dataset in place.

`run.sh` resolves `dataset` once and copies that snapshot into a fresh, writable workspace. The daemon and every driver run with `HOME`, `XDG_*`, `HERMES_HOME`, and `SIGNET_PATH` pointed inside `runs/`, and without any inherited Signet, Hermes, Pi, OpenCode, Claude, or Codex environment variables. Every connector and the warm-up run as the agent in `REPLAY_AGENT_ID` (default `default`), so no connector has to infer an identity. Connector code loads from your installation; the drivers refuse a connector bundle that sets its own Signet environment at import, such as an OpenCode plugin installed with a baked daemon URL or API key. It then waits until startup integrity checks finish: the incremental check must complete with no failed objects, and migration verification must pass when the daemon ran it. It fails the run if either reports a problem. It warms recall, then replays every session in its copy of the transcripts through its connector. When the replay finishes, it exports the daemon log and the dedupe ledger and stops the daemon. A run writes into `attempt-<run>/` with a copy of the transcripts and manifest it replayed; only a finished run moves to `run-<run>/` with a `complete.json` marker that records the dataset and transcript digests. A run that fails or is interrupted is kept as `failed-<run>-<time>/` for diagnosis. Only one replay, preparation, or analysis can use a directory at a time. Set `PROBE=1` to also record the top direct recall candidates per turn with `probe.py`. Each run starts from the same snapshot, so runs never see each other's writes.

`analyze.py` holds the directory lock while it reads, reads only completed `run-<run>/` directories, refuses to compare runs that replayed different datasets or transcripts, prints the per-session table and totals, and writes `per-turn-evidence.md` and `summary.json` to `runs/`.

`python3 -m unittest test_harness` checks the harness itself against scratch workspaces: directory refusal, dataset publication and reuse, locking, the startup integrity gate, memory item parsing, and run comparison.

Recall scores near `hooks.userPromptSubmit.minScore` can move between runs, because delivering a memory updates its access statistics. Compare the dedupe and plugin-guidance results across runs; treat single deliveries at the threshold as noise.
