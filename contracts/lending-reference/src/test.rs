//! Runs against the real `RiskOracle`, `Staking` and `Treasury`. Of the
//! two stubs, `broken_oracle` plays a contract that is not a
//! `RiskOracle`, and `version_2_oracle` plays one from before version 3.
//! Three oracle rules shape the fixtures: nothing is scored
//! until an asset has 168 hours of its own history, hours only become
//! final when a later post sweeps them, and a keeper cannot set the
//! endpoint status (with no reporters it is always `Unknown`, a fixed
//! 30 points for component E).

extern crate std;

use soroban_sdk::testutils::{storage::Instance as _, Address as _, Ledger as _};
use soroban_sdk::{token, Address, BytesN, Env, IntoVal, String, TryFromVal, Val, Vec};
use sylox_types::time::{AGGREGATE_SLOTS_7D, EPOCH_SECS};
use sylox_types::{
    AssetConfig, Band, EndpointStatus, IssuerActions, IssuerFlags, Reference, SignalSet,
};

use crate::oracle::{self, OracleError, MAX_SCORE_AGE_EPOCHS};
use crate::{Error, LendingReference, LendingReferenceClient};

const BASE_FACTOR_BPS: u32 = 7_500;
const FIRST_EPOCH: u64 = 497_000;
const BASELINE: u64 = AGGREGATE_SLOTS_7D as u64;
/// Private in `staking::params` and `risk_oracle`; mirrored the way
/// `contracts/series/src/test/integration.rs` mirrors them.
const KEEPER_BOND: i128 = 50_000_000_000;
const SIGNAL_DISPUTE_SECS: u64 = 7_200;

/// The fields of one posted hour that move the score.
#[derive(Clone, Copy)]
struct Hour {
    peg_ratio: i128,
    supply: i128,
    redemption_net: i128,
    auth_revocations: u32,
}

const HEALTHY: Hour = Hour {
    peg_ratio: 10_000_000,
    supply: 10_000_000_000_000,
    redemption_net: 0,
    auth_revocations: 0,
};
const HALF_PEG: Hour = Hour {
    peg_ratio: 5_000_000,
    ..HEALTHY
};
/// Maxes component R: 24 of these exceed 10% of supply.
const HEAVY_REDEMPTIONS: i128 = 41_666_666_667;

struct Fixture<'a> {
    env: &'a Env,
    oracle: risk_oracle::RiskOracleClient<'a>,
    lending: LendingReferenceClient<'a>,
    keeper: Address,
}

impl<'a> Fixture<'a> {
    fn new(env: &'a Env) -> Self {
        env.mock_all_auths();
        let governor = Address::generate(env);
        let registry = Address::generate(env);
        let usdc = env
            .register_stellar_asset_contract_v2(Address::generate(env))
            .address();
        let oracle_id = Address::generate(env);
        let staking_id = Address::generate(env);
        let treasury_id = env.register(
            treasury::Treasury,
            (governor.clone(), staking_id.clone(), usdc.clone()),
        );
        env.register_at(
            &staking_id,
            staking::Staking,
            (
                governor.clone(),
                oracle_id.clone(),
                registry.clone(),
                treasury_id,
                usdc.clone(),
            ),
        );
        env.register_at(
            &oracle_id,
            risk_oracle::RiskOracle,
            (governor, registry, staking_id.clone()),
        );

        let keeper = Address::generate(env);
        let staking = staking::StakingClient::new(env, &staking_id);
        staking.add_keeper(&keeper);
        token::StellarAssetClient::new(env, &usdc).mint(&keeper, &KEEPER_BOND);
        staking.stake(&keeper, &KEEPER_BOND);

        Self {
            env,
            oracle: risk_oracle::RiskOracleClient::new(env, &oracle_id),
            lending: lending(env, &oracle_id),
            keeper,
        }
    }

    fn registered_asset(&self) -> Address {
        let issuer = Address::generate(self.env);
        let asset = self
            .env
            .register_stellar_asset_contract_v2(issuer.clone())
            .address();
        self.oracle.add_asset(&AssetConfig {
            asset: asset.clone(),
            issuer,
            reference: Reference::Usd,
            home_domain: String::from_str(self.env, "example.com"),
            amm_adapters: Vec::new(self.env),
            fx_adapter: None,
            min_liquidity: 100_000_000_000,
            issuer_flags: IssuerFlags::default(),
            enabled: true,
        });
        asset
    }

    /// Posts `epoch` once it has closed, `delay_secs` after the close.
    fn post(&self, asset: &Address, epoch: u64, hour: Hour, previous_supply: i128, delay: u64) {
        self.env
            .ledger()
            .set_timestamp((epoch + 1) * EPOCH_SECS + delay);
        self.oracle.post_signals(
            &self.keeper,
            asset,
            &SignalSet {
                epoch,
                posted_at: 0,
                peg_ratio: hour.peg_ratio,
                peg_ratio_p10: hour.peg_ratio,
                liquidity_2pct: 500_000_000_000,
                redemption_net: hour.redemption_net,
                supply: hour.supply,
                supply_change_bps: ((hour.supply - previous_supply) * 10_000 / previous_supply)
                    as i32,
                issuer_actions: IssuerActions {
                    auth_revocations: hour.auth_revocations,
                    ..IssuerActions::default()
                },
                endpoint: EndpointStatus::Unknown,
                inputs_hash: BytesN::from_array(self.env, &[7; 32]),
                poster: self.keeper.clone(),
            },
        );
    }

    fn post_hours(&self, asset: &Address, first: u64, count: u64, hour: Hour) {
        for epoch in first..first + count {
            self.post(asset, epoch, hour, hour.supply, 0);
        }
    }

    /// An asset with a full baseline of `hour_at(0..=168)` and a real,
    /// current score. The last hour is posted after the dispute window,
    /// which finalizes the 168 before it.
    fn scored_asset(&self, hour_at: impl Fn(u64) -> Hour) -> Address {
        let asset = self.registered_asset();
        let mut previous_supply = hour_at(0).supply;
        for i in 0..=BASELINE {
            let hour = hour_at(i);
            let delay = if i == BASELINE {
                SIGNAL_DISPUTE_SECS
            } else {
                0
            };
            self.post(&asset, FIRST_EPOCH + i, hour, previous_supply, delay);
            previous_supply = hour.supply;
        }
        let score = self.oracle.score(&asset);
        assert_eq!(score.epoch, FIRST_EPOCH + BASELINE - 1);
        assert!(!score.stale);
        asset
    }

    fn band(&self, asset: &Address) -> Band {
        self.oracle.score(asset).band
    }

    fn factor(&self, asset: &Address) -> u32 {
        self.lending.collateral_factor_bps(asset)
    }
}

fn lending<'a>(env: &Env, oracle: &Address) -> LendingReferenceClient<'a> {
    let id = env.register(LendingReference, (oracle.clone(), BASE_FACTOR_BPS));
    LendingReferenceClient::new(env, &id)
}

#[test]
fn normal_band_gets_the_full_factor() {
    let env = Env::default();
    let fx = Fixture::new(&env);
    let asset = fx.scored_asset(|_| HEALTHY);
    assert_eq!(fx.band(&asset), Band::Normal);
    assert_eq!(fx.factor(&asset), BASE_FACTOR_BPS);
}

#[test]
fn watch_band_gets_nine_tenths() {
    let env = Env::default();
    let fx = Fixture::new(&env);
    // P = 80: score 34.
    let asset = fx.scored_asset(|_| Hour {
        peg_ratio: 9_200_000,
        ..HEALTHY
    });
    assert_eq!(fx.band(&asset), Band::Watch);
    assert_eq!(fx.factor(&asset), 6_750);
}

#[test]
fn warning_band_gets_half() {
    let env = Env::default();
    let fx = Fixture::new(&env);
    // P = R = 100: score 56.
    let asset = fx.scored_asset(|_| Hour {
        peg_ratio: 9_000_000,
        redemption_net: HEAVY_REDEMPTIONS,
        ..HEALTHY
    });
    assert_eq!(fx.band(&asset), Band::Warning);
    assert_eq!(fx.factor(&asset), 3_750);
}

#[test]
fn distress_band_gets_nothing() {
    let env = Env::default();
    let fx = Fixture::new(&env);
    // P = R = I = S = 100: score 76. The 25% supply drop has to land
    // inside the last 24 hours to count towards component S.
    let asset = fx.scored_asset(|i| Hour {
        peg_ratio: 9_000_000,
        redemption_net: HEAVY_REDEMPTIONS,
        auth_revocations: 1,
        supply: if i < 150 {
            HEALTHY.supply
        } else {
            HEALTHY.supply * 3 / 4
        },
    });
    assert_eq!(fx.band(&asset), Band::Distress);
    assert_eq!(fx.factor(&asset), 0);
}

#[test]
fn credit_event_stops_new_borrowing_until_cleared() {
    let env = Env::default();
    let fx = Fixture::new(&env);
    let asset = fx.scored_asset(|_| HEALTHY);
    assert_eq!(fx.factor(&asset), BASE_FACTOR_BPS);

    fx.oracle.set_event_in_progress(&asset, &true);
    assert_eq!(fx.band(&asset), Band::Distress);
    assert_eq!(fx.factor(&asset), 0);

    fx.oracle.set_event_in_progress(&asset, &false);
    fx.oracle.set_event_band(&asset);
    assert_eq!(fx.band(&asset), Band::Event);
    assert_eq!(fx.factor(&asset), 0);

    fx.oracle.clear_event_band(&asset);
    assert_eq!(fx.factor(&asset), BASE_FACTOR_BPS);
}

#[test]
fn unregistered_asset_gets_nothing() {
    let env = Env::default();
    let fx = Fixture::new(&env);
    let asset = Address::generate(&env);
    assert_eq!(
        fx.oracle.try_score(&asset),
        Err(Ok(risk_oracle::Error::UnknownAsset))
    );
    assert_eq!(fx.factor(&asset), 0);
}

#[test]
fn asset_without_a_score_yet_gets_nothing() {
    let env = Env::default();
    let fx = Fixture::new(&env);
    let asset = fx.registered_asset();
    fx.post_hours(&asset, FIRST_EPOCH, 20, HALF_PEG);
    // The trap: `band` and `is_stale` both look healthy.
    assert_eq!(fx.band(&asset), Band::Normal);
    assert!(!fx.oracle.is_stale(&asset));
    assert_eq!(fx.factor(&asset), 0);
}

#[test]
fn event_cleared_before_the_first_score_still_gets_nothing() {
    let env = Env::default();
    let fx = Fixture::new(&env);
    let asset = fx.registered_asset();
    fx.post_hours(&asset, FIRST_EPOCH, 20, HALF_PEG);
    fx.oracle.set_event_band(&asset);
    fx.oracle.clear_event_band(&asset);
    // The trap: `band` looks healthy, although no score was ever computed.
    let score = fx.oracle.score(&asset);
    assert_eq!(
        (score.epoch, score.band, score.stale),
        (0, Band::Normal, true)
    );
    assert_eq!(fx.factor(&asset), 0);
}

#[test]
fn old_score_gets_nothing_when_a_stopped_feed_resumes() {
    let env = Env::default();
    let fx = Fixture::new(&env);
    let asset = fx.scored_asset(|_| HEALTHY);
    let scored_at = fx.oracle.score(&asset).epoch;

    // Six days dark, then ten hours at half the peg: too little of the
    // last week is present to compute a new score.
    fx.post_hours(&asset, FIRST_EPOCH + BASELINE + 145, 10, HALF_PEG);
    let score = fx.oracle.score(&asset);
    assert_eq!(
        (score.epoch, score.band, score.stale),
        (scored_at, Band::Normal, true)
    );
    assert_eq!(fx.factor(&asset), 0);
}

mod version_2_oracle {
    use soroban_sdk::{contract, contractimpl, Address, Env};
    use sylox_types::RiskScore;

    /// Answers with the score it was given. Before version 3 the real
    /// oracle could call an old score up to date.
    #[contract]
    pub struct Version2Oracle;

    #[contractimpl]
    impl Version2Oracle {
        pub fn __constructor(env: Env, score: RiskScore) {
            env.storage().instance().set(&0, &score);
        }

        pub fn score(env: Env, _asset: Address) -> Result<RiskScore, risk_oracle::Error> {
            Ok(env.storage().instance().get(&0).unwrap())
        }
    }
}

#[test]
fn old_score_gets_nothing_even_if_the_oracle_calls_it_up_to_date() {
    let env = Env::default();
    let asset = Address::generate(&env);
    let score = sylox_types::RiskScore {
        epoch: FIRST_EPOCH,
        score: 6,
        band: Band::Normal,
        formula_version: 1,
        stale: false,
    };
    let oracle = env.register(version_2_oracle::Version2Oracle, (score,));
    let lending = lending(&env, &oracle);
    let too_old_from = (FIRST_EPOCH + MAX_SCORE_AGE_EPOCHS + 1) * EPOCH_SECS;

    env.ledger().set_timestamp(too_old_from - 1);
    assert_eq!(lending.collateral_factor_bps(&asset), BASE_FACTOR_BPS);

    env.ledger().set_timestamp(too_old_from);
    assert_eq!(lending.collateral_factor_bps(&asset), 0);
}

#[test]
fn credit_stops_at_the_same_moment_the_oracle_calls_the_score_stale() {
    let env = Env::default();
    let fx = Fixture::new(&env);
    let asset = fx.scored_asset(|_| HEALTHY);
    let limit = fx.oracle.score(&asset).epoch + MAX_SCORE_AGE_EPOCHS;

    env.ledger().set_timestamp((limit + 1) * EPOCH_SECS - 1);
    assert!(!fx.oracle.score(&asset).stale);
    assert_eq!(fx.factor(&asset), BASE_FACTOR_BPS);

    env.ledger().set_timestamp((limit + 1) * EPOCH_SECS);
    assert!(fx.oracle.score(&asset).stale);
    assert_eq!(fx.factor(&asset), 0);
}

#[test]
fn score_from_the_future_gets_nothing() {
    let env = Env::default();
    let fx = Fixture::new(&env);
    let asset = fx.scored_asset(|_| HEALTHY);
    let scored_at = fx.oracle.score(&asset).epoch;
    env.ledger().set_timestamp(scored_at * EPOCH_SECS - 1);
    assert_eq!(fx.factor(&asset), 0);
}

#[test]
fn disabled_asset_keeps_its_factor_until_the_score_is_too_old() {
    let env = Env::default();
    let fx = Fixture::new(&env);
    let asset = fx.scored_asset(|_| HEALTHY);
    let limit = fx.oracle.score(&asset).epoch + MAX_SCORE_AGE_EPOCHS;
    fx.oracle.disable_asset(&asset);
    assert_eq!(fx.factor(&asset), BASE_FACTOR_BPS);

    env.ledger().set_timestamp((limit + 1) * EPOCH_SECS);
    assert_eq!(fx.factor(&asset), 0);
}

#[test]
fn unreadable_oracle_is_an_error_not_a_factor() {
    let env = Env::default();
    let asset = Address::generate(&env);
    let not_a_contract = Address::generate(&env);
    let not_an_oracle = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    for oracle in [not_a_contract, not_an_oracle] {
        assert_eq!(
            lending(&env, &oracle).try_collateral_factor_bps(&asset),
            Err(Ok(Error::OracleCallFailed))
        );
    }
}

mod broken_oracle {
    use soroban_sdk::{contract, contractimpl, Address, Env};

    /// Answers `score` with a number, or fails with a code that has no
    /// meaning here. The real oracle does neither.
    #[contract]
    pub struct BrokenOracle;

    #[contractimpl]
    impl BrokenOracle {
        pub fn __constructor(env: Env, fails: bool) {
            env.storage().instance().set(&0, &fails);
        }

        pub fn score(env: Env, _asset: Address) -> Result<u32, risk_oracle::Error> {
            if env.storage().instance().get(&0).unwrap() {
                return Err(risk_oracle::Error::NotInitialized);
            }
            Ok(0)
        }
    }
}

#[test]
fn answer_that_is_not_a_score_is_an_error_not_a_factor() {
    let env = Env::default();
    let asset = Address::generate(&env);
    for fails in [false, true] {
        let oracle = env.register(broken_oracle::BrokenOracle, (fails,));
        assert_eq!(
            lending(&env, &oracle).try_collateral_factor_bps(&asset),
            Err(Ok(Error::OracleCallFailed))
        );
    }
}

#[test]
fn deploying_extends_the_instance_ttl() {
    let env = Env::default();
    let id = lending(&env, &Address::generate(&env)).address;
    env.as_contract(&id, || {
        assert_eq!(
            env.storage().instance().get_ttl(),
            sylox_types::ttl::INSTANCE_TTL_EXTEND_TO
        );
    });
}

#[test]
fn base_factor_of_100_percent_is_allowed() {
    let env = Env::default();
    let id = env.register(LendingReference, (Address::generate(&env), 10_000u32));
    assert_eq!(
        LendingReferenceClient::new(&env, &id).base_factor_bps(),
        10_000
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #2)")]
fn base_factor_over_100_percent_is_rejected() {
    let env = Env::default();
    env.register(LendingReference, (Address::generate(&env), 10_001u32));
}

#[test]
fn unknown_asset_code_matches_the_oracle() {
    assert_eq!(
        OracleError::UnknownAsset as u32,
        risk_oracle::Error::UnknownAsset as u32
    );
}

/// `oracle.rs` repeats these so that a lender can copy it without any
/// Sylox crate.
#[test]
fn copied_types_match_the_originals() {
    let env = Env::default();
    for (original, copy) in [
        (Band::Normal, oracle::Band::Normal),
        (Band::Watch, oracle::Band::Watch),
        (Band::Warning, oracle::Band::Warning),
        (Band::Distress, oracle::Band::Distress),
        (Band::Event, oracle::Band::Event),
    ] {
        // Stops compiling if the oracle gains a band.
        match original {
            Band::Normal | Band::Watch | Band::Warning | Band::Distress | Band::Event => {}
        }
        let score: Val = sylox_types::RiskScore {
            epoch: 1,
            score: 2,
            band: original,
            formula_version: 3,
            stale: true,
        }
        .into_val(&env);
        assert_eq!(
            oracle::RiskScore::try_from_val(&env, &score).unwrap(),
            oracle::RiskScore {
                epoch: 1,
                score: 2,
                band: copy,
                formula_version: 3,
                stale: true,
            }
        );
    }
    assert_eq!(oracle::EPOCH_SECS, EPOCH_SECS);
}
