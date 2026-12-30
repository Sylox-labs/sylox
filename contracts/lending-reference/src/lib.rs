#![no_std]

//! Reference lending integration, technical-doc.md Section 20.2.
//! `oracle.rs` is the part to copy: it turns an asset's Sylox risk score
//! into a collateral factor. This contract only shows it in use, and
//! lets `test.rs` run it against the real `RiskOracle`. It holds no
//! funds and has no deposits, borrows or liquidations of its own.

mod oracle;

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, Address, Env,
};

const MAX_BPS: u32 = 10_000;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    /// The oracle could not be read. Treat it as "cannot price this
    /// borrow", never as a factor.
    OracleCallFailed = 1,
    /// A base factor above 100%.
    BaseFactorTooHigh = 2,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Oracle,
    BaseFactorBps,
}

#[contract]
pub struct LendingReference;

#[contractimpl]
impl LendingReference {
    /// `base_factor_bps` is the collateral factor for `Band::Normal`,
    /// for example 7_500 for 75%.
    pub fn __constructor(env: Env, oracle: Address, base_factor_bps: u32) {
        if base_factor_bps > MAX_BPS {
            panic_with_error!(&env, Error::BaseFactorTooHigh);
        }
        sylox_types::ttl::extend_instance(&env);
        let storage = env.storage().instance();
        storage.set(&DataKey::Oracle, &oracle);
        storage.set(&DataKey::BaseFactorBps, &base_factor_bps);
    }

    /// The collateral factor, in basis points, for a new borrow against
    /// `asset` right now. `oracle.rs` explains when it is 0.
    pub fn collateral_factor_bps(env: Env, asset: Address) -> Result<u32, Error> {
        let risk_oracle = Self::oracle(env.clone());
        let base_factor_bps = Self::base_factor_bps(env.clone());
        oracle::collateral_factor_bps(&env, &risk_oracle, &asset, base_factor_bps)
            .map_err(|_| Error::OracleCallFailed)
    }

    pub fn oracle(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Oracle).unwrap()
    }

    pub fn base_factor_bps(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::BaseFactorBps)
            .unwrap()
    }
}

#[cfg(test)]
mod test;
