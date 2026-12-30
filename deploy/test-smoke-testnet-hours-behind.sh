#!/usr/bin/env bash
# Tests smoke-testnet.sh's check on posted hours: the arithmetic in
# hours_behind(), that its limit is still the oracle's own, and the
# whole script run against stand-ins for the stellar CLI and the clock,
# so nothing here reaches the network.
#
# A posted hour cannot be taken back, so every run also checks that the
# only call able to send a transaction is the add_asset one that must be
# rejected.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SMOKE_SH="$REPO_ROOT/deploy/smoke-testnet.sh"
ORACLE_RS="$REPO_ROOT/contracts/risk-oracle/src/lib.rs"

FAILED=0

check() {
  local label="$1" got="$2" expected="$3"
  if [[ "$got" != "$expected" ]]; then
    echo "FAIL: $label - expected \"$expected\", got \"$got\"" >&2
    FAILED=1
  else
    echo "PASS: $label -> \"$got\""
  fi
}

# -- The arithmetic --

# Takes the real function out of the script, same as the other
# deploy/test-*.sh files, so there is no second copy to drift.
func_src="$(sed -n '/^hours_behind() {/,/^}/p' "$SMOKE_SH")"
[[ -n "$func_src" ]] || { echo "FATAL: could not extract hours_behind() from $SMOKE_SH - has it been renamed?" >&2; exit 1; }
eval "$func_src"

EPOCH_SECS=3600
# The first second of hour 500000, so 499999 is the last closed hour.
now=$(( 500000 * EPOCH_SECS ))

check "the last closed hour is posted" "$(hours_behind 499999 "$now")" 0
check "the same, in the last second of the open hour" "$(hours_behind 499999 $(( now + 3599 )))" 0
check "one hour behind as soon as the next hour closes" "$(hours_behind 499999 $(( now + 3600 )))" 1
check "five hours behind" "$(hours_behind 499994 "$now")" 5
check "six hours behind" "$(hours_behind 499993 "$now")" 6
check "the newest hour is still open" "$(hours_behind 500000 "$now")" 0

# -- The limit --

limit="$(sed -n 's/^MAX_HOURS_BEHIND=\([0-9]*\)$/\1/p' "$SMOKE_SH")"
oracle_limit="$(sed -n 's/^const SCORE_STALE_AFTER_EPOCHS: u64 = \([0-9]*\);$/\1/p' "$ORACLE_RS")"
[[ -n "$oracle_limit" ]] || { echo "FATAL: could not read SCORE_STALE_AFTER_EPOCHS from $ORACLE_RS - has it been renamed?" >&2; exit 1; }
check "the limit is the oracle's SCORE_STALE_AFTER_EPOCHS" "$limit" "$oracle_limit"

# -- The whole script --

STAND_INS="$(mktemp -d)"
trap 'rm -rf "$STAND_INS"' EXIT

# Writes down every call and answers like a healthy deployment, except
# for the newest hour, which each run sets. Anything it does not know is
# refused, as add_asset must be.
cat > "$STAND_INS/stellar" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$STAND_IN_CALLS"
while [[ $# -gt 0 && "$1" != "--" ]]; do shift; done
case "${2:-}" in
  decimals) echo 7 ;;
  is_active_keeper) echo true ;;
  balance) echo '"10000000000"' ;;
  assets) echo "[\"$STAND_IN_ASSET\"]" ;;
  newest_epoch) echo "$STAND_IN_NEWEST" ;;
  current_version) echo 1 ;;
  cover_gate) echo '"Clear"' ;;
  active_event_count) echo 0 ;;
  *) echo "error: refused" >&2; exit 1 ;;
esac
EOF
cat > "$STAND_INS/date" <<'EOF'
#!/usr/bin/env bash
echo "$STAND_IN_NOW"
EOF
chmod +x "$STAND_INS/stellar" "$STAND_INS/date"

export STAND_IN_CALLS="$STAND_INS/calls"
export STAND_IN_NOW="$now"
STAND_IN_ASSET="$(jq -r '.tracked_asset.contract_id' "$REPO_ROOT/deployments/testnet.json")"
export STAND_IN_ASSET

check_run() {
  local label="$1" newest="$2" want_exit="$3" want_line="$4"
  local out rc
  : > "$STAND_IN_CALLS"
  out="$(PATH="$STAND_INS:$PATH" STELLAR_CLI_BIN="$STAND_INS/stellar" STAND_IN_NEWEST="$newest" bash "$SMOKE_SH" 2>&1)"
  rc=$?
  check "$label, exit code" "$rc" "$want_exit"
  check "$label, verdict" \
    "$(grep -oE '^(PASS|FAIL): (the newest posted hour \([0-9]+\) is [0-9]+|found no posted hour)' <<<"$out")" \
    "$want_line"
  check "$label, calls that could send a transaction" \
    "$(grep -v -e ' --send=no -- ' "$STAND_IN_CALLS" | sed 's/.* -- \([a-z_]*\).*/\1/')" \
    "add_asset"
}

check_run "run with the last closed hour posted" 499999 0 "PASS: the newest posted hour (499999) is 0"
check_run "run at the limit" 499994 0 "PASS: the newest posted hour (499994) is 5"
check_run "run one hour past the limit" 499993 1 "FAIL: the newest posted hour (499993) is 6"
check_run "run with nothing posted" null 1 "FAIL: found no posted hour"
check_run "run when the read fails" "error: request timed out" 1 "FAIL: found no posted hour"

if (( FAILED )); then
  echo "" >&2
  echo "One or more hours_behind checks failed." >&2
  exit 1
fi
echo ""
echo "All hours_behind checks passed."
