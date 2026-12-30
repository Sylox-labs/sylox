# Testnet deploy order

1. `deploy/deploy.sh testnet`
   Deploys and wires the four contracts, issues TUSD, registers the
   tracked asset, and writes `deployments/testnet.json`.

2. `deploy/smoke-testnet.sh`
   Checks the live deployment. It posts nothing, so it can run at any
   time. One of its checks fails when the newest posted hour is more
   than 5 hours behind the last closed one: by then the oracle calls the
   score stale (`SCORE_STALE_AFTER_EPOCHS`).

**Nothing posts hours yet.** A fresh deployment has no hours, so it has
no score, and step 2 fails on that one check. It stays that way until
`services/keeper` posts to it, and posting is not switched on yet: the
keeper's README says how that is done. The check fails on the shared
testnet deployment too: its newest hour is from 25 December 2026, 02:00
UTC.

## `deploy.sh testnet-demo`: a separate target directory

A separate, self-contained path (`deploy/deploy.sh testnet-demo` plus
`deploy/demo/scenario.sh`): own testnet identities
(`sylox-demo-time-*`), own `deployments/testnet-demo.json`, never
touching anything the steps above use. Its build sets
`CARGO_TARGET_DIR` to `target/demo-time`, never the default
`target/wasm32v1-none/release/` step 1 above and CI's own
`build-contracts` job both read from: `cargo`/`stellar contract build`
write each contract's Wasm to a fixed path regardless of which feature
set produced it, so a demo-time build sharing that directory would
silently replace the real, no-features release artifact with one that
must never reach a real deployment (`RiskOracle.demo_build()`). After
a `testnet-demo` run, `target/wasm32v1-none/release/` still holds only
normal-build Wasm.

## Post the oldest hour first: `first_epoch` is write-once

`RiskOracle.first_epoch(asset)` is set exactly once, by whichever post
reaches the contract first for that asset
(`storage::set_first_epoch_if_unset`), and it never moves afterward.
`score()`'s 7 day history requirement (`AGGREGATE_SLOTS_7D`, 168
epochs, technical-doc.md Section 6.5) counts forward from `first_epoch`,
not from "now" and not from the oldest epoch ever posted.

So whatever posts the first hours of an asset must start with the
oldest one and go forward from there. The oracle takes hours up to 72
hours back (`check_epoch_window`), so a start with the oldest of those
leaves about 96 more hours to wait: 168 in total, 72 of them filled in
at once. If a recent hour is posted first and the older ones after it,
the older data lands fine in the ring and signal archive, but
`first_epoch` has already been claimed and never moves back. The asset
then needs a full 168 hours counted forward from that late
`first_epoch`.

This happened once already during this project's testnet redeploy
(PR #35) and cost a full redeploy-and-backfill cycle to fix. Known gap,
tracked separately (not fixed here): `set_first_epoch_if_unset` could
instead lower `first_epoch` when an older epoch is posted after the
fact, but `first_epoch` is also read by the aggregation's missing-hour
accounting, so that change needs its own review, likely alongside
`upgrade()`.

## DEMOUSD's 1 hour challenge window

`deploy/demo-asset.sh` registers DEMOUSD's `IssuerFreeze` definition
with `challenge_secs = 3600` (1 hour, `CHALLENGE_SECS_MIN_EPOCHS`, the
shortest allowed), not the 24 hour window USDC's own `Depeg`
definition uses. This is deliberate and DEMOUSD-only, so `finalize`
becomes reachable within an hour of `propose_tier1` rather than a full
day; it exists purely so a demo can be walked through quickly, not
because it reflects a real challenge period. `checkpoint_cure` is not
relevant here regardless of `challenge_secs`: it explicitly rejects
any non-`Depeg` event (`WrongState`), so `finalize` is the only call
that moves an `IssuerFreeze` event forward. Never change USDC's own
definitions to match this short window.

## DEMOUSD: real fields vs. sample fields, and running it once

`deploy/demo-asset-trigger.sh` is a ONE-TIME script: it creates a
holder, mints it DEMOUSD, and claws part of it back for real. Running
it again does not "redo" the demo cleanly — minting a second time
would corrupt the holder's own real balance relative to what the
script's own math assumes (this happened once, see below), so the
mint step only mints if the holder's real on-chain balance is still
zero. Resetting the demo means a fresh holder identity and a fresh
DEMOUSD asset (`deploy/demo-asset.sh` again, under a different
issuer), not re-running this script.

Once the script has run, nothing posts new hours for DEMOUSD, so it
reads as stale once its last posted hour ages out (`stale_after_epochs`,
Section 5.5). That is expected: its `IssuerFreeze` check has no history
minimum (see the script's own header comment). A Depeg cure demo would
need new hours all through its challenge window, because
`checkpoint_cure` and `finalize` read the asset's ring going forward.

Which posted fields are REAL (read from the chain at posting time,
never invented) and which are SAMPLE (plausible placeholders, since
DEMOUSD has no real market):

| Field | Real or sample |
|---|---|
| `supply` | Real. Read from Horizon's asset-stats endpoint (`authorized + authorized_to_maintain_liabilities + unauthorized`) immediately before each post. |
| `issuer_actions.clawback_amount` | Real. Read back from the clawback transaction's own Horizon effects (`account_debited`), never the amount requested. |
| `issuer_actions.auth_revocations` | Real: exactly one real `set-trustline-flags --clear-authorize` happened. |
| `revoke_tx_hash`, `clawback_tx_hash` (folded into the posted inputs) | Real, stellar.expert-linkable transaction hashes. |
| `peg_ratio`, `peg_ratio_p10`, `liquidity_2pct` | Sample. DEMOUSD has no real peg or liquidity to observe. |

Review finding (this session): an earlier version of this script
posted an invented `supply` of 1,000,000 units, unrelated to what was
actually minted (100) and clawed back (50). `check_issuer_freeze`
computes `clawback_amount * 10000 / supply` in INTEGER arithmetic; the
real 50-of-100 (50%) became a fictional 50-of-1,000,000 (truncating to
0 bps), so `propose_tier1` failed. The script now also refuses to post
the triggering signal at all if the real numbers, checked against the
registered definition's own `freeze_pct_bps` with the same integer
arithmetic `check_issuer_freeze` uses, would not actually clear the
threshold — so this specific mistake cannot happen silently again.

## `deploy/extend-ttl.sh`: renewing storage by hand

Every contract storage entry has a time to live (TTL) and runs out
unless something renews it. Each live contract renews its own instance
and code on every state-changing call, and every entry it writes (issue
#28, technical-doc.md Section 15.2). What gets no such call or write for
weeks still ages toward expiry, and while nothing posts hours that is
most of the deployment.

`deploy/extend-ttl.sh testnet` renews those entries from outside. Run it
by hand; nothing runs it on a schedule. The `sylox-testnet-keeper`
account signs and pays, so its key must be in the local `stellar keys`
store. One `getLedgerEntries` call reads every tracked entry's current
TTL; only entries with less than 14 days left are extended, to about 30
days, via `stellar contract extend`. So every tracked entry has at least
14 days left after a run, and the next run is due within that time. If
extending fails partway, the script stops and prints when the first
tracked entry runs out, which is how long there is to try again. An
entry that has already run out cannot be extended: the script extends
the rest, names that one and fails, and `stellar contract restore`
brings it back.

The contracts' code entries are looked up by the Wasm hashes in
`deployments/testnet.json`. After an upgrade the script looks after the
old code until that record is updated (step 4 of the upgrade procedure
below). That is the case today: the four contracts were upgraded in
place on 18 October 2026 and the record still lists the code from
before, so a run does not renew the code they run now. The code
`EventRegistry` runs has already run out; the next transaction that
uses it restores it and pays for that.

**Entry scope: current-state keys only.** Current-state keys (one
entry per asset/id, never growing) are tracked; per-epoch, per-hour or
per-dispute history keys (`Signals`, `Overturned`, `Dispute`,
`SubSignals`, `SubOverturned`, `SubDispute`, `SubRepostUsed`,
`HeldHour`, `HourPostedVia`, `CommitteeMisses`, `Accrued`) are not -
enumerating every epoch or hour ever posted would make this script's
own cost grow forever, instead of staying flat. A history key ages out
on its own and is individually restorable later if something rare (a
dispute, an audit) ever needs it again; that is an acceptable cost
here, not a live-read outage. The contracts keep every write-once
history key (`Signals`, `HourPostedVia`, `SubSignals`, `Overturned`,
`SubOverturned`, `SubRepostUsed`) for 10 days from its write, and an
overturn re-extends the other `SubSignals` of its hour (technical-doc.md
Section 15.2). The longest a live call needs one is the 2h dispute
window plus the 6 day ruling window (`SIGNAL_DISPUTE_RULING_SECS` =
518,400s), so that leaves almost 4 days of slack.

**Token balances: every one of our own contracts x every token, never
a classic account's.** A SAC's `Balance(Address)` key is a real
Soroban `ContractData` entry, with its own TTL, only when the holder
is itself a contract; for a plain classic account (the keeper, the
DEMOUSD holder), the SAC's `balance()` reads the classic trustline
balance straight off the classic ledger instead - confirmed
empirically while reviewing this script (`getLedgerEntries` and even
`stellar contract restore` both report no such entry for the keeper's
own TUSD or the DEMOUSD holder, while Horizon's own account balance
shows the real, current, non-zero amount: nothing archived, nothing
lost, just never a Soroban entry in the first place). This is exactly
why Staking's own TUSD balance matters and the keeper's own TUSD
balance doesn't: `stake()`'s own `usdc.transfer` moves the keeper's
bond out of the keeper's classic account and into Staking's contract
address, which is where it actually needs a TTL extended. The cross
product (`CONTRACT_NAMES` from `testnet.json`'s own `.contracts`
object x `TUSD`/`USDC`/`DEMOUSD`) is built the same way the contract
instance/code tracking is, so a contract added later (protection
markets) is covered automatically, not a hardcoded pairing. Most
combinations don't exist (RiskOracle holds no tokens today) and are
skipped quietly, the same as `Score(USDC)`.

**Manual extra keys**, off by default: `SYLOX_EXTRA_TTL_KEYS`, a
space-separated list of `contract_id:key_json:durability` triples,
extends those alongside the standard set. For when a specific
historical entry (e.g. a disputed `Signals(asset, epoch)` while its
dispute is open) needs to survive past its own natural expiry, without
widening this script's own standard scope. See the script's own header
comment for the exact format.

**Known-fixed: the `NextEventId` read on a brand new EventRegistry.**
Found during the testnet redeploy that shipped issues #12 and #21: on
an EventRegistry that has never had `propose_tier1` called at all
(`storage::next_event_id` is written only there, never by
`register_definition`), the script's own `jq` read for `NextEventId`
came back empty and the whole run died. `|` binds more loosely than
`//`, so the unparenthesized `storage[] | select(...) | .val.u64 //
"0"` put the fallback inside the per-element pipe; when no element
matches, that pipe produces nothing, so the whole read came back
empty. Parenthesizing the pipeline moves `//` outside it, around the
whole expression - and `//` also fires on a genuinely empty result,
not only on `null`, so `(storage[] | select(...) | .val.u64) // "0"`
reads `"0"` when `NextEventId` was never written. Every previous
deploy this was tested against already had a real event posted by the
time `extend-ttl.sh` first ran, so this path was never exercised
before. `deploy/test-extend-ttl-jq.sh` reads the real filter directly
out of `extend-ttl.sh`'s own `NEXT_EVENT_ID_JQ` constant (so the test
can't drift from the real one) and runs it against small JSON samples
(key missing, key present with a real value, key present storing a
literal `0`) - audited every other `jq` lookup in `extend-ttl.sh` for
the same `select(...) // default` shape at the same time; this was the
only one.

## Dispute timeouts

A signal dispute nobody closes before its ruling deadline stays open, with its bonds locked and its hour unbuilt, until someone calls `RiskOracle.resolve_signal_dispute_timeout` or `resolve_sub_dispute_timeout`; both are permissionless. The keeper service is to call every due one each epoch alongside `checkpoint_cure` (issue #20). It does not do that yet, so someone has to call them by hand. A call made after the dispute record's TTL restores the archived records at the caller's cost (`docs/design/held-repost-disputes.md` D4).

## Upgrading a contract (issue #12)

Every core contract (`RiskOracle`, `EventRegistry`, `Treasury`,
`Staking`) exposes `upgrade(new_wasm_hash)`, `version()`, and
`migrate(target_version)`, per technical-doc.md Section 17.3. The
actual swap and the `Upgraded` event live in one shared implementation,
`sylox_types::upgrade::do_upgrade` / `do_migrate`; each contract's own
`upgrade()`/`migrate()` is a 2-3 line wrapper that checks its own
`config.governor.require_auth()` first (each contract's `Config` and
`Error` are distinct types this shared module cannot name generically,
so the auth check and the `AlreadyMigrated` mapping stay in the
caller).

**Procedure, per contract:**

1. **Build and upload the new WASM.**
   ```
   stellar contract upload --wasm target/wasm32v1-none/release/<contract>.wasm \
     --source-account <upgrading identity> --network testnet
   ```
   This prints the new WASM's hash. Record it.
2. **Call `upgrade`**, authorized by the contract's own governor:
   ```
   stellar contract invoke --id <contract id> --source-account <governor identity> \
     --network testnet -- upgrade --new_wasm_hash <new hash from step 1>
   ```
3. **Verify `version()`** reads the new value (bumped by hand in the
   new code, alongside the `upgrade()` that ships it):
   ```
   stellar contract invoke --id <contract id> --source-account <any identity> \
     --network testnet --send=no -- version
   ```
4. **Update `deployments/testnet.json`** with the new `wasm_hash` for
   that contract (and the old one, kept alongside it in a `history`
   list or similar, for the full audit trail - the on-chain `Upgraded`
   event itself only carries `old_version`, a small integer, never a
   wasm hash: there is no SDK call that reads a contract's own current
   wasm hash from within its own execution, so the event cannot verify
   one even if a caller supplied it).

**Known gap: no 14 day timelock.** Section 17.2 assigns `Upgrade` a 14
day timelock through `Governor` for every core contract, and
specifically calls out `Staking` and `Treasury` (they hold funds) as
needing it. `Governor` is built and tested but not deployed yet, and the
testnet admin key stands in for it. Until the handover
(`docs/design/governor.md` Section 10), `upgrade()`/`migrate()` here are
direct, immediately-effective calls by that key: there is no queueing,
approval threshold, or waiting period of any kind. After it, these calls
route through `Governor`'s own `Action::Upgrade` queue instead.

**Migration notes.** Every future upgrade that changes a stored
type's own shape must ship with a migration note here (what changed,
which keys, how `migrate()` fixes them up) and a storage test proving
existing keys still decode under the new types (see
`upgrade_keeps_existing_storage` in each contract's own `test.rs` for
the pattern this repeats: write real data under the OLD code, swap to
a fresh wasm hash via `env.upload`, read the same keys back through
the same client and confirm they still decode correctly). No storage
shape changes ship with issue #12 itself; `migrate()` is wired and
tested but its own body is empty until a future upgrade needs it.

**EventRegistry gets the real `factory` address through a one-time
setter.** `config.factory` (set at construction, D4 in
`deploy/deploy.sh`'s own header) holds a placeholder on testnet, the
address of `sylox-testnet-admin`, because `MarketFactory` is not deployed
there yet (issue #23). `set_factory(Address)` replaces it: only the
governor can call it, it works once, and it is locked after that. The
address is a call argument, not a constant in the code, so the same Wasm
works on every network.

### The live contracts already have `upgrade()`

This section previously said the live contracts had no `upgrade()`
and needed a fresh redeploy before the procedure above could be used
at all. That was true when written, but is no longer: PR #63 (issue
#12, "Add upgrade(), version(), migrate() to all four core
contracts") merged 2026-10-11T04:53:29Z, and the testnet redeploy
recorded in `deployments/testnet.json` (`git_commit`: `9dbeba7`,
`deployed_at`: 2026-10-11T15:00:08Z) happened afterward and includes
it - confirmed directly, not assumed: `version()` answered `1` on all
four live contracts then (it answers `2` since they were upgraded in
place later that month), and a fresh build of `9dbeba7` produces
the exact same WASM hash as each one's own `wasm_hash` in
`deployments/testnet.json`. The procedure above (build, `upgrade`,
verify `version()`, update the deployment record) is the real,
usable path for every fix today - no fresh redeploy needed first.

**The fresh-redeploy procedure below is kept for the situation it
actually applies to**: a change that needs a NEW contract address
outright (a constructor argument shape change, for instance), not an
in-place code upgrade. It does not apply to #12 itself anymore, and
should not be read as a current blocker - it was one, once, and the
note above exists so a future reader does not repeat this mistake
from a stale comment the same way this plan's own first draft did.

**Everything that needs re-running, in order, if a fresh redeploy
is ever genuinely needed again:**

1. `deploy/deploy.sh testnet` - fresh contract addresses, fresh
   `deployments/testnet.json`. Deploys through the constructor flow
   (issue #21; see the "Constructor flow" comment block in
   `deploy/deploy.sh` itself for the full mechanism): every contract's
   address is precomputed from a deterministic salt BEFORE any of the
   four is deployed, each is deployed with its constructor args
   already known (including the other three's precomputed addresses),
   and there is no longer a separate `initialize` call or a window
   where a deployed contract sits unconfigured. `CONSTRUCTOR_NONCE` in
   `deploy.sh` must be bumped from whatever the last real run used
   (recorded in the previous `deployments/testnet.json`'s own
   `constructor_nonce` field) - the script refuses to run if any
   precomputed address already has a contract, which a reused nonce
   against the same deployer always triggers.
2. `deploy/smoke-testnet.sh`. Every check must pass except the one on
   posted hours, which fails until something posts to the new oracle.
   Whatever posts first must start with the oldest hour (see "Post the
   oldest hour first" above).
3. DEMOUSD setup from scratch: `deploy/demo-asset.sh testnet`, then
   `deploy/demo-asset-trigger.sh testnet` (a fresh holder, a fresh
   mint, a fresh real revocation/clawback - this script is not meant
   to be re-run against an existing holder, see its own header), then
   `deploy/demo-asset-propose.sh testnet` once the triggering signal's
   dispute window has passed.
4. The TTL entries: `deploy/extend-ttl.sh testnet` once, by hand, right
   after the DEMOUSD setup (on a brand new deploy, an entry no contract
   call has renewed yet starts with a short TTL).
5. The files generated from `deployments/testnet.json`, regenerated and
   committed: `npm run generate:networks -w packages/sdk`,
   `npm run bindings:generate -w packages/sdk` and
   `npm run generate:contract-reference -w web/docs`. The app and the
   docs site deploy from `main` on Vercel, so merging that updates both.

**Before any of the above runs: record event 0's details in `docs/`**
(event id, the `propose_tier1`/`finalize` transaction links, the
revocation and clawback transaction links - everything needed to find
the real history again on stellar.expert once the contract address
that served it is no longer the live one) - so the real DEMOUSD
IssuerFreeze event's history survives on paper even though the next
section's "what is lost" below is still genuinely lost from the new
contract's own storage.

**What is lost, with no way to carry it forward:**

- **`EventRegistry` event 0 and its finalize history** - the real
  DEMOUSD IssuerFreeze event this session's work produced. A fresh
  deploy starts `NextEventId` back at 0; the old event's own id, its
  ruling/cure history, and the real transaction trail linking it to
  the actual on-chain revocation and clawback are gone from the new
  contract (still findable on stellar.expert against the OLD contract
  address, for as long as that address and its own history stay
  queryable, but no longer reachable through `event(id)` on whichever
  address is live after the redeploy).
- **DEMOUSD's current state** - the holder's remaining balance, the
  issuer's clawback/revocation history, all of it tied to the OLD
  `EventRegistry`/`RiskOracle` addresses DEMOUSD's own definition and
  canonical version were registered against. Step 3 above is a full
  reset, not a migration: a fresh holder, a fresh mint, a fresh real
  trigger.
- **USDC's scoring progress** - `FirstEpoch`,
  the ring buffer's accumulated history, `NewestFinal`, all reset to
  nothing on the new `RiskOracle` address. The 7 day score baseline
  and the 168-epoch Tier 1 windows start counting from zero again from
  the first hour posted there, not from
  wherever the old deploy's own history had already gotten to.

**Issue #21 (constructor instead of `initialize`) ships in this same
redeploy** - both need fresh contract addresses anyway, so doing them
together avoids a second full redeploy and a second round of
everything above. `deploy/deploy.sh` already deploys through the
constructor flow; there is nothing left to fold in separately.
