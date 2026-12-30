//! Turns an asset's Sylox risk score into a collateral factor,
//! technical-doc.md Section 20.2. Copy this file into your lending
//! contract as it is, and call `collateral_factor_bps` at borrow time.
//!
//! It declares the oracle's types itself. Importing them from
//! `sylox-types` would tie your contract to that crate's soroban-sdk
//! version. `test.rs` checks these copies against the originals.
//!
//! It reads `RiskOracle::score` rather than `band` plus `is_stale`. For
//! an asset with under 7 days of history, `band` returns a placeholder
//! `Band::Normal` while `is_stale` returns `false`, so that pair would
//! lend at the full factor against a token that has never been scored.

use soroban_sdk::{contractclient, contracterror, contracttype, Address, Env};

/// The oracle scores an asset once an hour.
pub const EPOCH_SECS: u64 = 3_600;

/// Matches `score_stale_after_epochs` (technical-doc.md Section 23).
/// `RiskScore::stale` says the same since version 3 of `RiskOracle`.
/// Before that it went back to `false` as soon as a stopped feed
/// resumed, up to days before the old score was replaced.
pub const MAX_SCORE_AGE_EPOCHS: u64 = 5;

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RiskScore {
    /// The hour this score is for, counted from 1970. 0 if never scored.
    pub epoch: u64,
    /// 0 (calm) to 100 (severe).
    pub score: u32,
    pub band: Band,
    pub formula_version: u32,
    pub stale: bool,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Band {
    Normal,
    Watch,
    Warning,
    Distress,
    Event,
}

/// The only `RiskOracle::score` error with its own meaning here. Any
/// other failure decodes as `InvokeError` instead.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum OracleError {
    UnknownAsset = 100,
}

#[contractclient(name = "RiskOracleClient")]
#[allow(dead_code)]
pub trait RiskOracle {
    fn score(env: Env, asset: Address) -> Result<RiskScore, OracleError>;
}

/// The oracle could not be read. Treat it as "cannot price this
/// borrow", never as a factor.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct OracleCallFailed;

/// The collateral factor, in basis points, for a new borrow against
/// `asset` right now. `base_factor_bps` is your factor for a `Normal`
/// asset. 0 means no new borrows: the asset is unregistered, has never
/// been scored, has an out of date score, or is in `Distress` or
/// `Event`. Use it for new borrows and limits only, never to liquidate.
///
/// Disabling an asset in the oracle does not change its last score, so
/// its factor can stay above 0 for a little over five hours.
pub fn collateral_factor_bps(
    env: &Env,
    oracle: &Address,
    asset: &Address,
    base_factor_bps: u32,
) -> Result<u32, OracleCallFailed> {
    let score = match RiskOracleClient::new(env, oracle).try_score(asset) {
        Ok(Ok(score)) => score,
        Err(Ok(OracleError::UnknownAsset)) => return Ok(0),
        _ => return Err(OracleCallFailed),
    };
    if !is_current(env, &score) {
        return Ok(0);
    }

    Ok(match score.band {
        Band::Normal => base_factor_bps,
        Band::Watch => base_factor_bps * 9 / 10,
        Band::Warning => base_factor_bps / 2,
        Band::Distress | Band::Event => 0,
    })
}

/// Rejects a score that was never computed, which carries epoch 0, and
/// one from the future, which no oracle on the same clock can return.
fn is_current(env: &Env, score: &RiskScore) -> bool {
    let current_epoch = env.ledger().timestamp() / EPOCH_SECS;
    let age = current_epoch.checked_sub(score.epoch);
    !score.stale && age.is_some_and(|epochs| epochs <= MAX_SCORE_AGE_EPOCHS)
}
