# LongMemEval on Signet Dreaming, local model, RunPod

`lme` takes a funded RunPod account to a scored LongMemEval run with per-system token and cache counts, and stops the pod when it is idle.

What it runs: Signet's `dreaming` profile through `scripts/bench-memory.ts` and MemoryBench, with `RedHatAI/Qwen3.8-27B-INT4` served by vLLM on the same pod for Dreaming, answering, and judging. Optionally it runs Supermemory Local on the same GPU as a baseline.

The wrapper, profiles, and report fields are documented in [Benchmarks](https://docs.signetai.sh/benchmarking/). This README covers the RunPod kit.

## Prerequisites

- A RunPod account with credit, and your SSH public key added under Settings > SSH Public Keys. `lme` reaches pods through `ssh.runpod.io` with `~/.ssh/id_ed25519`; set `SSH_KEY` to use another key.
- A RunPod API key, either exported as `RUNPOD_API_KEY` or stored in Signet's secret store (`signet secret put RUNPOD_API_KEY`). It is only used locally and never copied to a pod.
- `bash`, `python3`, `ssh`, `git`, and `base64` on the machine you run `lme` from.
- The commit you launch from must be pushed. The pod builds exactly that commit (`git rev-parse HEAD`) unless `SIGNET_REF` names a branch, tag, or SHA. `lme` warns when HEAD is not on any remote branch.
- The local scripts are committed without the executable bit, so `./lme` fails with `Permission denied` on a fresh checkout ([#2510](https://github.com/Signet-AI/signetai/issues/2510)). Run `chmod +x lme rpx.sh pod.sh` in this directory once.

Local state (pod aliases, pulled evidence) lives in `$LME_HOME`, default `~/.local/share/signet-lme`. Defaults come from `config.env`; a variable already set in the environment wins, for example `GPU_TYPE="NVIDIA B200" ./lme up b1`. `lme config` prints the effective values.

## Commands

```
lme config                        effective configuration
lme balance                       balance and running pods
lme gpus                          price and stock per GPU type
lme up NAME                       create pod, push kit, start bootstrap (model + vLLM + Signet build)
lme push NAME                     copy the pod scripts and config onto an existing pod
lme ready NAME                    bootstrap progress
lme serve NAME                    start vLLM + usage proxies + telemetry + watchdog, run smoke test
lme pilot NAME                    12 questions (2 per type) with a 6 h cap; then: lme tokens NAME pilot12
lme run NAME RUN SELECTION        SELECTION: --full | --sample K | --limit N | --shard I/N | --ids FILE | --resume
          [--dream-conc N] [--max-hours H] [--policies POD_FILE]
lme supermemory NAME RUN SEL      Supermemory baseline (SEL: --sample K | --shard I/N | --ids FILE)
lme status NAME [RUN] [--backlog] progress, passes, vLLM rates, per-system usage, RAM, watchdog
lme tokens NAME RUN [--pods N]    token/cache/cost report per system + 500-question projection
lme pull NAME RUN                 collect evidence on the pod and copy it to $LME_HOME/evidence/RUN (sha256 checked)
lme watch NAME                    foreground loop: pull each finished run; ends when the watchdog stops the pod
lme merge RUN...                  combine shard scores and tokens
lme hold|unhold NAME              disable/enable watchdog auto-stop
lme stop|start NAME               stop pod (archives + collects first) / resume pod and bring the stack back up
lme rm NAME                       terminate pod and delete its volume (asks for the name)
lme exec NAME [script]            run a script on the pod (stdin if no file)
lme ls                            local pod aliases
```

## Full run, start to finish

```
cd scripts/bench-runpod
./lme balance
./lme up h1 && ./lme ready h1            # repeat ready until it shows ALL
./lme serve h1                           # must end with SMOKE_OK (checks cached-token reporting)
./lme pilot h1
./lme status h1 pilot12                  # or: ./lme watch h1
./lme tokens h1 pilot12                  # projection for 500: check it fits the balance
```

Always run the pilot first. `lme tokens` measures the pilot's GPU hours per question on your code and hardware and projects GPU hours, wall time, and cost for 500 questions (`--pods N` divides the wall time). Dreaming dominates the token count; answering and judging are small by comparison.

One pod, all 500 questions (`qids_all.txt` is the full question list that bootstrap writes):

```
./lme run h1 lme500 --ids /workspace/kit/state/qids_all.txt --max-hours 140
./lme watch h1                           # leave running; pulls the evidence when the run ends
```

`--full` does not select all questions: `start_run.sh` drops it, so the benchmark wrapper falls back to its one-per-type sample ([#2518](https://github.com/Signet-AI/signetai/issues/2518)).

Several pods in parallel (same GPU hours, less wall time):

```
for i in 1 2 3 4; do ./lme up h$i; done   # then ready + serve each
for i in 1 2 3 4; do ./lme run h$i lme500-s$i --shard $i/4 --max-hours 40; done
./lme watch h1 & ./lme watch h2 & ./lme watch h3 & ./lme watch h4 &
./lme merge lme500-s1 lme500-s2 lme500-s3 lme500-s4
```

`--sample K` takes K questions per question type in dataset order. `--shard I/N` takes every Nth question of the full list starting at I. `--ids FILE` reads a question id file that is already on the pod. An empty id list is refused.

Dreaming pass policies: `--policies /path/on/pod.json` takes a JSON object mapping `hygiene`, `content`, and `combined` to policy text (at most 64,000 characters each) and writes it to the run's `memory.dreaming.policies`. Pass types it leaves out keep the built-in default. The file is copied to `/workspace/runs/<run>.policies.json`, and the first 12 characters of its SHA-256 are recorded in the run meta (`default` without a file). The evidence bundle from `lme pull` does not include the policy file ([#2244](https://github.com/Signet-AI/signetai/issues/2244)), and a run started without `--policies` can still run with custom policies while recorded as `default` ([#2243](https://github.com/Signet-AI/signetai/issues/2243)). Copy the file onto the pod with `lme exec`. A resumed run keeps the policies it started with.

Pod died or hit `--max-hours`? Runs are resumable: `./lme start h1 && ./lme run h1 lme500 --resume`. A resumed run keeps its questions, so do not pass a selection with `--resume`.

## What gets measured (and where)

- Per-system tokens: every system talks to vLLM through its own `usage_proxy.py` port, which writes one JSONL row per request (prompt, cached, completion, reasoning) to `/workspace/usage/<tag>.jsonl`. Tags and ports: `signet-dream` 8091, `signet-qa` 8092, `supermemory-extract` 8093, `supermemory-qa` 8094.
- Cache hits per request: vLLM runs with `--enable-prompt-tokens-details`. Signet's `dreaming_passes.tokens_cache_read` column is also filled from `prompt_tokens_details.cached_tokens`.
- Whole-GPU counters, GPU, and RAM (cgroup and per-process RSS): `telemetry.py` every 10 seconds into `/workspace/telemetry/telemetry.jsonl`.
- Score, answer and judge usage, and retrieved context per question: MemoryBench `report.json`.
- `lme pull` brings all of it home as `$LME_HOME/evidence/<run>/<run>/`: logs, checkpoint, report, results, a database snapshot (`dreaming_passes`, `memories`, evidence consumption, history nodes), usage, telemetry, vLLM log head and tail, and `tokens.txt`/`tokens.json`.

`tokens.py` counts only the time a run executed, summed over its segments (stops and resumes excluded). It does not include bootstrap, serve, or idle time, so the balance drops a little more than the reported run cost. It prints a projection whenever it finds the run's `report.json`, including one left from an earlier segment of a resumed run, so check `lme status` that the run has exited before relying on it.

## Idle-spend protection

`watchdog.sh` starts with bootstrap and with every serve, and only one instance runs. Idle time counts from the latest of these: a run exit, bootstrap, serve, a run start, or an `lme pull` chunk. A restarted pod therefore gets a fresh grace period instead of being stopped for runs that ended days ago. With no run active, it stops the pod:

- `IDLE_MAX_MIN` (default 90) after boot or serve if no run started. This also covers a failed bootstrap or serve.
- `HOLD_AFTER_PULL_MIN` (default 10) after the last run ended, once every finished run has been pulled.
- `GRACE_MIN` (default 30) after the last run ended, if something was not pulled. The evidence stays in `/workspace/evidence`.

While a run is active:

- `--max-hours H` sets a deadline for that run only. At the deadline the watchdog stops just that run's processes; the run stays resumable, is collected, and then the rules above apply. `lme pilot` sets 6 hours.
- A stall stops the Signet runs, which stay resumable with `--resume`. A stall means that for `STALL_MIN` (default 120) there was no vLLM generation, no model call in flight on any proxy, and no write to the run log or the run's database. If telemetry is stale or failing, liveness counts as unknown and the stall check does not fire; only `--max-hours` bounds a hung run then, so set it on long runs.
- On pods whose `/workspace` is a network filesystem, run workspaces (SQLite) live on the container disk. The watchdog archives them to `/workspace/evidence/<run>_ws.tgz` every hour and before any stop, and `--resume` restores from there. If an archive fails while unfinished runs still have their workspace only on the container disk, the watchdog skips the stop up to 3 times (10 minutes apart, `stop_failed: true` in `lme status`), then stops anyway to end the spend. `lme stop` also archives and collects before it stops.

The pod stops itself with `runpodctl` and its own pod-scoped key, so no account key goes onto the pod. If that fails, `lme status NAME` shows `stop_failed: true`; stop it with `lme stop NAME`. `lme hold NAME` turns auto-stop off while you work interactively.

`lme pull` on a running run gives a partial snapshot and does not mark the run pulled. The final evidence is still fetched after it exits, either by `lme watch` or by another `lme pull`.

A stopped pod keeps `/workspace` (model, venv, repo, run databases, evidence) and is billed for storage only. Its GPU can be rented by someone else in the meantime, and RunPod then refuses to start the pod (`not enough free GPUs on the host machine`) until that GPU frees up. That is why evidence is pulled to your machine instead of being left on the volume.

## Recipe and defaults

These are the `config.env`, `pod/env.sh`, and `pod/start_run.sh` defaults the pod uses:

- vLLM 0.32.0 (`+cu129` wheel), pinned with `triton==3.6.0` in `pod/freeze.txt`. The vLLM launch recipe and decode measurements for a single Blackwell card are in [qwen3.8-27b-vllm-blackwell.md](qwen3.8-27b-vllm-blackwell.md).
- Weights `RedHatAI/Qwen3.8-27B-INT4` (`MODEL_REPO`) with fp8 KV cache and MTP speculative decoding.
- Context 262,144 tokens (`MAX_LEN`). Dreaming passes need more than 128K; see the measurement note above. Signet reads the window from the server's `/v1/models`.
- Dreaming concurrency 12 (`DREAM_CONC`, `--dream-conc` per run). Pass throughput is bounded by the 30-minute Dreaming pass timeout (`DREAM_TIMEOUT_MS`), not by request slots. On a bigger GPU, raise it only while per-pass decode stays at or above about 50 tokens per second.
- Thinking stays on: `DREAM_THINK` (2000) tokens per Dreaming turn and `QA_THINK` (4000) for answer and judge, sent per request.
- Run settings: Dreaming max output 16,384 tokens, answer and judge through `local:` models on the QA proxy, session ingest concurrency 4, Dreaming drain wait up to 7 days, capture wait up to 8 hours, and a 300-second daemon request timeout.

## Supermemory baseline notes

- Supermemory Lite caps a server at 10,000 documents. `supermemory.sh` refuses a selection that needs more than 9,500 documents.
- It runs with ingest concurrency 8 and 8 local embedding workers with 4 threads each.
- Documents report `done` before their memories exist. After ingest, the script waits until the extraction proxy has had no new LLM call and nothing in flight for 5 consecutive minutes, then searches.
- Its LLM calls get the same thinking budget as Signet's Dreaming, injected by the proxy, since Supermemory cannot send one itself.

## Files

```
lme, config.env          local CLI and defaults
rp.py, rpx.sh            RunPod GraphQL client; key from RUNPOD_API_KEY or `signet secret exec`
pod.sh                   run a script on a pod over the ssh.runpod.io PTY proxy (no public IP needed)
merge_reports.py         shard merge
pod/env.sh               pod-side defaults (model, ports, paths)
pod/bootstrap.sh         one-time setup on /workspace (idempotent)
pod/serve.sh             vLLM + proxies + telemetry + watchdog + smoke
pod/start_run.sh         Signet run launcher (fresh, shard, resume)
pod/supermemory.sh       Supermemory baseline
pod/usage_proxy.py       per-system usage logging proxy
pod/tokens.py            per-system token/cache/cost report + projection
pod/status.py            live status
pod/collect.sh           evidence bundle
pod/watchdog.sh          idle-spend protection
pod/stop_run.sh          stop Signet runs (resumable)
pod/archive_ws.sh        consistent workspace archive (SQLite backup API) for network-fs pods
pod/telemetry.py         vLLM/GPU/RAM sampler
pod/smoke.py             answer, thinking budget, cached-token reporting, tool call
pod/bench_agents.py      synthetic Dreaming load for sizing concurrency on new hardware
pod/freeze.txt           pinned vLLM environment
```
