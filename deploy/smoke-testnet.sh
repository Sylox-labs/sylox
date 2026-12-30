#!/usr/bin/env bash
# Reads deployments/testnet.json and checks the live deployment it
# describes. Every check prints PASS or FAIL; exits non-zero if any
# check fails.
#
# It posts nothing: every call is a read except the last, which the
# oracle must reject. So it can run at any time, also right after a
# deployment, when the check on posted hours fails because there are
# none yet.
#
# Usage: deploy/smoke-testnet.sh

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RECORD="$REPO_ROOT/deployments/testnet.json"
STELLAR_BIN="${STELLAR_CLI_BIN:-stellar}"

if [[ ! -f "$RECORD" ]]; then
  echo "FATAL: $RECORD not found; run deploy/deploy.sh testnet first" >&2
  exit 1
fi

RO_ID="$(jq -r '.contracts.risk_oracle.id' "$RECORD")"
ST_ID="$(jq -r '.contracts.staking.id' "$RECORD")"
TR_ID="$(jq -r '.contracts.treasury.id' "$RECORD")"
ER_ID="$(jq -r '.contracts.event_registry.id' "$RECORD")"
TUSD_ID="$(jq -r '.tusd.contract_id' "$RECORD")"
ADMIN_ADDR="$(jq -r '.identities.admin' "$RECORD")"
KEEPER_ADDR="$(jq -r '.identities.keeper' "$RECORD")"
ASSET_ID="$(jq -r '.tracked_asset.contract_id' "$RECORD")"

FAILED=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; FAILED=1; }

invoke_view() {
  "$STELLAR_BIN" contract invoke --id "$1" --source-account "$ADMIN_ADDR" --network testnet --send=no -- "${@:2}" 2>&1
}

# -- Reads --
#
# Every check below is a real call against the live contract, not a
# check that its id merely looks like a contract id: a dead or wrong
# address fails the call itself (confirmed against a syntactically
# valid but non-existent address: "contract not found", exit 1), so
# there's no separate liveness check needed on top of the value
# checks already here. TUSD has no other call anywhere in this
# script, so it gets one of its own.

out="$("$STELLAR_BIN" contract invoke --id "$TUSD_ID" --source-account "$ADMIN_ADDR" --network testnet --send=no -- decimals 2>&1)"
if [[ "$out" == "7" ]]; then
  pass "TUSD responds (decimals() == 7)"
else
  fail "TUSD.decimals() failed or returned an unexpected value, contract may be dead or misaddressed: $out"
fi

out="$(invoke_view "$ST_ID" is_active_keeper --keeper "$KEEPER_ADDR")"
if [[ "$out" == "true" ]]; then
  pass "Staking.is_active_keeper(keeper) == true"
else
  fail "Staking.is_active_keeper(keeper) == $out, expected true"
fi

out="$(invoke_view "$TR_ID" balance --bucket '"KeeperRewards"')"
out_num="${out//\"/}"
if [[ "$out_num" =~ ^[0-9]+$ ]] && (( out_num > 0 )); then
  pass "Treasury KeeperRewards bucket balance is $out_num (> 0)"
else
  fail "Treasury KeeperRewards bucket balance is $out, expected a positive amount"
fi

out="$(invoke_view "$RO_ID" assets)"
if [[ "$out" == *"$ASSET_ID"* ]]; then
  pass "RiskOracle.assets() includes the tracked asset"
else
  fail "RiskOracle.assets() does not include $ASSET_ID: $out"
fi

out="$(invoke_view "$ER_ID" current_version --asset "$ASSET_ID" --kind '"Depeg"')"
if [[ "$out" == "1" ]]; then
  pass "EventRegistry.current_version(asset, Depeg) == 1"
else
  fail "EventRegistry.current_version(asset, Depeg) == $out, expected 1"
fi

out="$(invoke_view "$ER_ID" cover_gate --asset "$ASSET_ID")"
if [[ $? -eq 0 && -n "$out" ]]; then
  pass "EventRegistry.cover_gate(asset) returned without error ($out)"
else
  fail "EventRegistry.cover_gate(asset) failed: $out"
fi

out="$(invoke_view "$ER_ID" active_event_count --asset "$ASSET_ID")"
if [[ "$out" == "0" ]]; then
  pass "EventRegistry.active_event_count(asset) == 0"
else
  fail "EventRegistry.active_event_count(asset) == $out, expected 0"
fi

# -- Posted hours --

EPOCH_SECS=3600

# The oracle calls a score stale once the hour it was computed from is
# more than this many hours back (SCORE_STALE_AFTER_EPOCHS in
# contracts/risk-oracle/src/lib.rs). That hour is never newer than the
# newest posted one, so a failure here means a stale score. A pass does
# not prove a fresh one.
MAX_HOURS_BEHIND=5

# An hour posted in five minute steps can be the newest one while it is
# still open, one ahead of the last closed hour. That counts as 0.
hours_behind() {
  local newest="$1" now="$2"
  local behind=$(( now / EPOCH_SECS - 1 - newest ))
  echo $(( behind > 0 ? behind : 0 ))
}

newest="$(invoke_view "$RO_ID" newest_epoch --asset "$ASSET_ID")"
if [[ ! "$newest" =~ ^[0-9]+$ ]]; then
  fail "found no posted hour for the tracked asset (newest_epoch answered: $newest)"
else
  behind="$(hours_behind "$newest" "$(date +%s)")"
  if (( behind > MAX_HOURS_BEHIND )); then
    fail "the newest posted hour ($newest) is $behind hours behind the last closed hour (limit $MAX_HOURS_BEHIND): nothing newer has been posted, so the score is stale"
  else
    pass "the newest posted hour ($newest) is $behind hour(s) behind the last closed hour (limit $MAX_HOURS_BEHIND)"
  fi
fi

# -- Negative: a non-admin address calling add_asset must be rejected --

# Auth is checked before anything else in add_asset, so the asset
# config's own content doesn't matter here; reuse the real tracked
# asset and issuer so this test depends on nothing but the identities
# the deployment record already names.
ISSUER_ADDR_FOR_NEGATIVE_TEST="$(jq -r '.tusd.issuer' "$RECORD")"
fake_cfg="{\"asset\":\"$ASSET_ID\",\"issuer\":\"$ISSUER_ADDR_FOR_NEGATIVE_TEST\",\"reference\":\"Usd\",\"home_domain\":\"example.com\",\"amm_adapters\":[],\"fx_adapter\":null,\"min_liquidity\":\"1\",\"issuer_flags\":{\"auth_revocable\":false,\"clawback_enabled\":false},\"enabled\":true}"
reject_out="$("$STELLAR_BIN" contract invoke --id "$RO_ID" --source-account sylox-testnet-keeper --network testnet -- add_asset --cfg "$fake_cfg" 2>&1)"
if [[ $? -ne 0 ]]; then
  pass "RiskOracle.add_asset from a non-admin (keeper) address is rejected"
else
  fail "RiskOracle.add_asset from a non-admin address SUCCEEDED (auth is not wired to the admin key): $reject_out"
fi

echo
if [[ "$FAILED" -eq 0 ]]; then
  echo "All smoke checks passed."
  exit 0
else
  echo "One or more smoke checks FAILED."
  exit 1
fi
