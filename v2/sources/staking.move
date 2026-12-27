/// Sui native staking adapter. Compile one production adapter per package.
module anemone_v2::staking;

use anemone_v2::market::{Self, Market, Pool, Position, Rules};
use sui::coin::Coin;
use sui::package::UpgradeCap;
use sui::sui::SUI;
use sui_system::staking_pool::{Self, StakedSui};
use sui_system::sui_system::{Self, SuiSystemState};

public struct Receipt has store { validator: address, stake: StakedSui }

public fun seal(cap: UpgradeCap, treasury: address, rules: Rules, ctx: &mut TxContext) {
    assert!(market::minimum(&rules) >= 1_000_000_000, 0);
    market::seal<SUI, Receipt>(cap, @0x5, treasury, rules, ctx);
}

public fun open(
    m: &Market<SUI, Receipt>, pool: &mut Pool<SUI, Receipt>, system: &mut SuiSystemState,
    principal: Coin<SUI>, payment: Coin<SUI>, validator: address, term: u64,
    flexible: bool, reviewed_epoch: u64, ctx: &mut TxContext,
) {
    assert!(object::id_address(system) == market::venue(m), 1);
    let amount = principal.value();
    let stake = sui_system::request_add_stake_non_entry(system, principal, validator, ctx);
    assert!(staking_pool::staked_sui_amount(&stake) == amount, 2);
    let activation = staking_pool::stake_activation_epoch(&stake);
    market::open(m, pool, Receipt { validator, stake }, amount, payment,
        activation, term, flexible, reviewed_epoch, ctx);
}

public fun close(
    m: &Market<SUI, Receipt>, pool: &mut Pool<SUI, Receipt>, system: &mut SuiSystemState,
    p: Position<SUI, Receipt>, early: bool, reviewed_epoch: u64, ctx: &mut TxContext,
) {
    assert!(object::id_address(system) == market::venue(m), 1);
    let (receipt, claim) = market::release(m, p, early, reviewed_epoch, ctx);
    let Receipt { validator: _, stake } = receipt;
    let payout = sui_system::request_withdraw_stake_non_entry(system, stake, ctx);
    market::settle(m, pool, claim, payout, ctx);
}
