#!/usr/bin/env bash
# Run an LLM replay on a primary model profile; survive provider outages without mixing models inside a run.
#
#   scripts/run-llm-with-fallback.sh <primary-profile> <fallback-profile> -- <replay-agent args…>
#   e.g. scripts/run-llm-with-fallback.sh geminiflex nvidia -- agent holdout2 agent --holdout2 --week A --no-regen --yes
#
# 1. Ping the primary; run the replay with --llm-profile <primary>.
# 2. If the run aborts on an LLM outage (the replay's circuit breaker: 3 consecutive sessions whose requests failed
#    after every retry), wait and re-ping the primary for up to PRIMARY_WAIT_MIN minutes (default 30), then re-run it
#    (the failed run is replaced: --force-rerun).
# 3. If the primary stays down, run the same window on the fallback profile (its own run id: the model is in the id),
#    then keep pinging the primary every PING_EVERY_MIN minutes (default 15) for up to RECOVER_MAX_MIN (default 240)
#    and re-run the primary when it answers. Every attempt is logged; nothing is hidden: failed runs stay as 'failed'.
set -uo pipefail
cd "$(dirname "$0")/.."
PRIMARY="$1"; FALLBACK="$2"; shift 2
[[ "${1:-}" == "--" ]] && shift
ARGS=("$@")
PRIMARY_WAIT_MIN="${PRIMARY_WAIT_MIN:-30}"
PING_EVERY_MIN="${PING_EVERY_MIN:-15}"
RECOVER_MAX_MIN="${RECOVER_MAX_MIN:-240}"
MAX_PRIMARY_TRIES="${MAX_PRIMARY_TRIES:-3}"
LOG="data/logs/llm-fallback.log"
mkdir -p data/logs
say() { echo "[$(date -u +%FT%TZ)] $*" | tee -a "$LOG"; }

ping() { npx tsx scripts/llm-ping.ts --llm-profile "$1" >>"$LOG" 2>&1; }

run() { # $1 profile, $2 extra flag
  local out="data/logs/fallback-run-$1-$(date -u +%Y%m%dT%H%M%S)-$$.log"
  say "run: --llm-profile $1 ${ARGS[*]} $2 → $out"
  npx tsx scripts/replay-agent.ts "${ARGS[@]}" --llm-profile "$1" $2 >"$out" 2>&1
  local code=$?
  if [[ $code -eq 0 ]]; then say "run on $1: done"; return 0; fi
  if grep -q "LLM provider unavailable" "$out"; then say "run on $1: aborted by the LLM-outage circuit breaker"; return 10; fi
  say "run on $1: failed with exit $code (not an LLM outage; see $out)"; return "$code"
}

wait_up() { # $1 profile, $2 minutes
  local deadline=$(( $(date +%s) + $2 * 60 ))
  while (( $(date +%s) < deadline )); do
    if ping "$1"; then say "$1 is up"; return 0; fi
    say "$1 still down; next ping in ${PING_EVERY_MIN} min"
    sleep $(( PING_EVERY_MIN * 60 ))
  done
  return 1
}

extra=""
for (( try = 1; try <= MAX_PRIMARY_TRIES; try++ )); do
  if ! ping "$PRIMARY" && ! wait_up "$PRIMARY" "$PRIMARY_WAIT_MIN"; then break; fi
  run "$PRIMARY" "$extra"; code=$?
  [[ $code -eq 0 ]] && exit 0
  [[ $code -ne 10 ]] && exit "$code"
  extra="--force-rerun"
done

say "primary $PRIMARY unavailable: falling back to $FALLBACK for this window"
run "$FALLBACK" ""; fcode=$?
say "fallback finished (exit $fcode); pinging $PRIMARY every ${PING_EVERY_MIN} min for up to ${RECOVER_MAX_MIN} min"
if wait_up "$PRIMARY" "$RECOVER_MAX_MIN"; then
  run "$PRIMARY" "--force-rerun" && exit 0
fi
exit "$fcode"
