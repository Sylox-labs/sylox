#!/usr/bin/env bash
# Tests what extend-ttl.sh does with an entry that has already run out:
# extending cannot bring it back, so the script has to extend all the
# others, name that one and fail. Runs the whole script against
# stand-ins for the stellar CLI and curl, so nothing here reaches the
# network.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXTEND_TTL_SH="$REPO_ROOT/deploy/extend-ttl.sh"
RECORD="$REPO_ROOT/deployments/testnet.json"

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

STAND_INS="$(mktemp -d)"
trap 'rm -rf "$STAND_INS"' EXIT

# "Encodes" a key by wrapping its JSON in base64, so the stand-in for
# curl can tell which entry is asked for.
cat > "$STAND_INS/stellar" <<'STELLAR'
#!/usr/bin/env bash
case "$1 $2" in
  "xdr encode") base64 | tr -d '\n' ;;
  "xdr decode") echo '{"contract_data":{"val":{"contract_instance":{"storage":[]}}}}' ;;
  "contract invoke") echo "[\"$STAND_IN_ASSET\"]" ;;
  "contract extend") echo "$*" >> "$STAND_IN_CALLS" ;;
  *) echo "error: refused" >&2; exit 1 ;;
esac
STELLAR

# Only instances and code exist. All have 1 day left, except the ones
# that contain one of the words in STAND_IN_RAN_OUT ("all" for every one).
cat > "$STAND_INS/curl" <<'CURL'
#!/usr/bin/env bash
while [[ $# -gt 0 && "$1" != "-d" ]]; do shift; done
jq -c --argjson latest "$STAND_IN_LEDGER" --arg ran_out "$STAND_IN_RAN_OUT" '
  if .method == "getLatestLedger" then {result: {sequence: $latest}}
  else {result: {entries: [
    .params.keys[] as $key | ($key | @base64d) as $json
    | select($json | contains("ledger_key_contract_instance") or contains("contract_code"))
    | {key: $key, xdr: "unused", liveUntilLedgerSeq:
        (if $ran_out == "all" or any($ran_out | split(" ")[]; . as $word | $json | contains($word)) then 0
         else $latest + 17280 end)}
  ]}} end' <<<"$2"
CURL
chmod +x "$STAND_INS/stellar" "$STAND_INS/curl"

export STAND_IN_CALLS="$STAND_INS/calls"
export STAND_IN_LEDGER=1000000
STAND_IN_ASSET="$(jq -r '.tracked_asset.contract_id' "$RECORD")"
export STAND_IN_ASSET

registry="$(jq -r '.contracts.event_registry.id' "$RECORD")"
registry_code="$(jq -r '.contracts.event_registry.wasm_hash' "$RECORD")"

# run RAN_OUT: sets out, rc and the number of extend calls.
run() {
  : > "$STAND_IN_CALLS"
  out="$(PATH="$STAND_INS:$PATH" STELLAR_CLI_BIN="$STAND_INS/stellar" STAND_IN_RAN_OUT="$1" bash "$EXTEND_TTL_SH" testnet 2>&1)"
  rc=$?
  calls="$(grep -c . "$STAND_IN_CALLS")"
}

fatal_line() { grep '^FATAL:' <<<"$out"; }

run ""
all="$calls"
check "nothing has run out, exit code" "$rc" 0
check "nothing has run out, no FATAL line" "$(fatal_line)" ""
check "nothing has run out, more than the four contracts and their code are extended" "$(( all > 8 ))" 1

run "$registry $registry_code"
check "an instance and a code entry have run out, exit code" "$rc" 1
check "both are named, with what to do" "$(fatal_line)" \
  "FATAL: already run out: event_registry instance,event_registry code. Restore each with 'stellar contract restore', then run this again."
check "neither is extended" "$(grep -c -e "$registry" -e "$registry_code" "$STAND_IN_CALLS")" 0
check "all the others are extended" "$calls" "$(( all - 2 ))"
today="$(date -u +%Y-%m-%d)"
earliest="$(sed -n 's/.*earliest now \([0-9-]*\)T.*/\1/p' <<<"$out")"
check "the earliest date still lies ahead" "$([[ "$earliest" > "$today" ]] && echo yes)" yes

run all
check "everything has run out, exit code" "$rc" 1
check "everything has run out, verdict" "$(fatal_line)" "FATAL: every tracked entry has run out"
check "everything has run out, nothing is extended" "$calls" 0

if (( FAILED )); then
  echo "" >&2
  echo "One or more extend-ttl.sh checks failed." >&2
  exit 1
fi
echo ""
echo "All extend-ttl.sh checks passed."
