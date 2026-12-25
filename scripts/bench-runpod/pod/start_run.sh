#!/usr/bin/env bash
set -u
source /workspace/kit/pod/env.sh
run=$1; shift
conc=$DREAM_CONC; sel=(); resume=0; hours=""; policies=""
case " $* " in *" --resume "*) qids_keep=1 ;; *) qids_keep=0; rm -f /workspace/runs/$run.qids ;; esac
while [ $# -gt 0 ]; do
  case $1 in
    --full) sel=(--full); shift ;;
    --sample) sel=(-s "$2" --sample-type consecutive); shift 2 ;;
    --limit) sel=(-l "$2"); shift 2 ;;
    --shard)
      i=${2%/*}; n=${2#*/}
      [[ "$i" =~ ^[0-9]+$ && "$n" =~ ^[0-9]+$ ]] && [ "$i" -ge 1 ] && [ "$i" -le "$n" ] || { echo "bad shard $2 (want I/N with 1 <= I <= N)"; exit 2; }
      [ $qids_keep = 1 ] || awk -v i="$i" -v n="$n" 'NF && (NR-1) % n == i-1' /workspace/kit/state/qids_all.txt > /workspace/runs/$run.qids
      sel=(--question-ids-file /workspace/runs/$run.qids); shift 2 ;;
    --ids) [ $qids_keep = 1 ] || cp "$2" /workspace/runs/$run.qids || exit 2; sel=(--question-ids-file /workspace/runs/$run.qids); shift 2 ;;
    --max-hours) hours=$2; shift 2 ;;
    --resume) resume=1; shift ;;
    --dream-conc) conc=$2; shift 2 ;;
    --policies) [ -n "${2:-}" ] || { echo "--policies needs a file"; exit 2; }; policies=$2; shift 2 ;;
    *) echo "unknown arg $1"; exit 2 ;;
  esac
done
if [ $resume = 1 ] && [ ${#sel[@]} -gt 0 ]; then echo "a resumed run keeps the questions it started with; drop the selection"; exit 2; fi
if [ ${#sel[@]} -gt 0 ] && [ "${sel[0]}" = --question-ids-file ] && [ ! -s /workspace/runs/$run.qids ]; then echo "empty question id list; refusing (an empty filter could run all 500)"; exit 2; fi
if [ -n "$policies" ]; then
  [ $resume = 1 ] && { echo "a resumed run keeps the policies it started with; drop --policies"; exit 2; }
  python3 -c "import json,sys; d=json.load(open(sys.argv[1])); assert isinstance(d,dict) and d and all(k in ('hygiene','content','combined') and isinstance(v,str) and v.strip() and len(v.encode('utf-16-le')) // 2 <= 64000 for k,v in d.items())" "$policies" \
    || { echo "bad --policies file $policies (want a JSON object of hygiene/content/combined to non-empty text of at most 64,000 characters)"; exit 2; }
fi
[ -f "$SIGNET_DIR/memorybench/src/cli/commands/plan.ts" ] || {
  echo "the Signet checkout in $SIGNET_DIR is older than this kit; not launched. Update it from your machine:"
  echo "  lme push NAME && echo 'rm -f /workspace/.ready/signet; bash /workspace/kit/pod/bootstrap.sh' | lme exec NAME"
  exit 2
}
curl -sf localhost:$PORT_SIGNET_DREAM/v1/models >/dev/null || { echo "inference stack not serving; run serve first"; exit 1; }
pgrep -f "runs/$run.cmd.sh" >/dev/null && { echo "run $run already active"; exit 1; }
phase=(--concurrency-ingest 32 --concurrency-indexing 32 --concurrency-search 128 --concurrency-answer 256 --concurrency-evaluate 256)
if [ $resume = 1 ]; then
  if [ ! -d $WS_ROOT/$run-ws ] && [ -f /workspace/evidence/${run}_ws.tgz ]; then
    echo "restoring $run workspace from /workspace/evidence/${run}_ws.tgz"; tar xzf /workspace/evidence/${run}_ws.tgz -C $WS_ROOT
  fi
  [ -d $WS_ROOT/$run-ws ] || { echo "no workspace for $run"; exit 1; }
  args=(--resume run -r "$run" "${phase[@]}")
else
  [ -e $WS_ROOT/$run-ws ] || [ -e /workspace/runs/$run.meta ] || [ -e /workspace/evidence/$run.tgz ] && { echo "run $run exists; use --resume or a new run id"; exit 1; }
  rm -rf "$SIGNET_DIR/memorybench/data/runs/$run"
  args=(run "${sel[@]}" "${phase[@]}")
fi
if [ $resume = 0 ]; then
  if [ -n "$policies" ]; then
    cp "$policies" /workspace/runs/$run.policies.json.tmp && mv /workspace/runs/$run.policies.json.tmp /workspace/runs/$run.policies.json \
      || { echo "could not save --policies file $policies for $run"; exit 2; }
  else
    rm -f /workspace/runs/$run.policies.json
  fi
fi
policy_file=$([ -f /workspace/runs/$run.policies.json ] && echo /workspace/runs/$run.policies.json)
[ $resume = 1 ] && redir=">>" || redir=">"
cat > /workspace/runs/$run.cmd.sh.new <<EOF
source /workspace/kit/pod/env.sh
cd $SIGNET_DIR
export SIGNET_BENCH_DREAMING_MODEL=$SERVED_NAME
export SIGNET_BENCH_DREAMING_ENDPOINT=http://127.0.0.1:$PORT_SIGNET_DREAM/v1
export SIGNET_BENCH_DREAMING_PROVIDER_FAMILY=openai-compatible
export SIGNET_BENCH_DREAMING_CONCURRENCY=$conc
export SIGNET_BENCH_DREAMING_TIMEOUT_MS=$DREAM_TIMEOUT_MS
export SIGNET_BENCH_DREAMING_MAX_OUTPUT_TOKENS=16384
export SIGNET_BENCH_DREAMING_THINKING='{"format":"chat-template","budgetTokens":$DREAM_THINK,"budgetField":"thinking_token_budget","chatTemplateKwargs":{"enable_thinking":{"\$var":"thinking.enabled"},"preserve_thinking":false}}'
export SIGNET_BENCH_DREAMING_POLICIES_FILE=$policy_file
export SIGNET_BENCH_ANSWERING_MODEL=local:$SERVED_NAME
export SIGNET_BENCH_JUDGE=local:$SERVED_NAME
export LOCAL_LLM_BASE_URL=http://127.0.0.1:$PORT_SIGNET_QA/v1
export MEMORYBENCH_LOCAL_REASONING_EFFORT=low
export MEMORYBENCH_LOCAL_MAX_TOKENS=16000
export MEMORYBENCH_LOCAL_THINKING_BUDGET=$QA_THINK
export MEMORYBENCH_SESSION_CONCURRENCY=4
export SIGNET_BENCH_SKIP_BUILD=1
export SIGNET_BENCH_RUN_ID=$run
export SIGNET_BENCH_KEEP_WORKSPACE=1
export SIGNET_BENCH_DREAMING_WAIT_SECS=604800
export SIGNET_BENCH_CAPTURE_WAIT_SECS=28800
export SIGNET_BENCH_REQUEST_TIMEOUT_MS=300000
bench=(bun scripts/bench-memory.ts --profile dreaming --workspace $WS_ROOT/$run-ws $(printf '%q ' "${args[@]}"))
[ "\${1:-}" = plan ] && exec "\${bench[@]}" --dry-run
touch /workspace/runs/$run.active
"\${bench[@]}"
rc=\$?
echo "{\\"event\\":\\"exit\\",\\"t\\":\$(date +%s),\\"rc\\":\\"\$rc\\"}" >> /workspace/runs/$run.meta
echo \$rc > /workspace/runs/$run.exit
rm -f /workspace/runs/$run.active /workspace/kit/state/deadline.$run
EOF
planned=$(bash /workspace/runs/$run.cmd.sh.new plan 2>&1)
plan=$(sed -n 's/^Run plan: //p' <<< "$planned")
[ -n "$plan" ] || { echo "$planned"; echo "could not resolve the run plan for $run; not launched"; rm -f /workspace/runs/$run.cmd.sh.new; exit 2; }
questions=$(python3 -c "import json,sys; print(json.dumps(json.load(sys.stdin)['questions']['count']))" <<< "$plan")
policy_sha=$(python3 -c "import json,sys; p=json.load(sys.stdin)['policies']; print(p if p == 'default' else p['sha256'][:12])" <<< "$plan")
echo "Run plan: $plan"
rm -f /workspace/runs/$run.exit /workspace/runs/$run.collected /workspace/runs/$run.pulled
mv /workspace/runs/$run.cmd.sh.new /workspace/runs/$run.cmd.sh
eval "cat $redir /workspace/runs/$run.meta" <<EOF
{"run":"$run","system":"signet-dreaming","start":$(date +%s),"resume":$resume,"dream_conc":$conc,"policies":"$policy_sha","selection":"${sel[*]}","questions":$questions,"plan":$plan,"commit":"$(git -C $SIGNET_DIR rev-parse --short HEAD)","ref":"$SIGNET_REF","gpu":"$(nvidia-smi --query-gpu=name --format=csv,noheader | head -1)","cost_per_hr":$COST_PER_HR,"pod":"${RUNPOD_POD_ID:-}"}
EOF
date +%s > /workspace/kit/state/last_activity
if [ -n "$hours" ]; then echo $(( $(date +%s) + $(python3 -c "print(int(float('$hours')*3600))") )) > /workspace/kit/state/deadline.$run; echo "deadline: ${hours}h"
else rm -f /workspace/kit/state/deadline.$run; fi
setsid bash /workspace/runs/$run.cmd.sh >> /workspace/runs/$run.log 2>&1 < /dev/null &
for i in $(seq 1 60); do
  sleep 3
  u=$(grep -a -o "http://127.0.0.1:[0-9]*" /workspace/runs/$run.log | grep -v ":$PORT_SIGNET_DREAM\|:$PORT_SIGNET_QA\|:$PORT_VLLM" | tail -1)
  [ -n "$u" ] && { echo "$u" > /workspace/runs/$run.url; echo "$u" > /workspace/daemon_url; break; }
  [ -f /workspace/runs/$run.exit ] && break
done
echo "launched $run (dream conc $conc, $questions questions) daemon=$(cat /workspace/runs/$run.url 2>/dev/null)"
grep -a "Z\] " /workspace/runs/$run.log | tail -4 | cut -c1-200
