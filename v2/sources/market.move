/// One package, one frozen market, one separate reward pool.
/// Adapters in the sealed package own the external protocol calls.
module anemone_v2::market;

use sui::balance::{Self, Balance};
use sui::coin::{Self, Coin};
use sui::dynamic_field as df;
use sui::event;
use sui::package::{Self, UpgradeCap};

const E_CAP: u64 = 0;
const E_RULES: u64 = 1;
const E_MARKET: u64 = 2;
const E_TERM: u64 = 3;
const E_AMOUNT: u64 = 4;
const E_PAYMENT: u64 = 5;
const E_REVIEW: u64 = 6;
const E_OWNER: u64 = 7;
const E_LOCKED: u64 = 8;
const E_CAPACITY: u64 = 9;
const MAX_U64: u64 = 18_446_744_073_709_551_615;

public struct Rules has copy, drop, store {
    strict_bps: u64, flexible_bps: u64, yield_bps: u64, exit_bps: u64,
    minimum: u64, min_term: u64, max_term: u64, bonus_term: u64,
    strict_weight: u64, flexible_weight: u64, capacity: u64,
}

public struct Market<phantom A, phantom R> has key {
    id: UID, pool: ID, venue: address, treasury: address, rules: Rules,
}

public struct Pool<phantom A, phantom R> has key {
    id: UID, funds: Balance<A>, carry: u64, active: vector<Slot>,
    creation_revenue: u128, yield_revenue: u128, exit_revenue: u128,
}

public struct Slot has store, drop {
    position: ID, start: u64, end: u64, units: u128, bonus: u64,
}

/// No store: the user's position cannot be transferred outside this module.
public struct Position<phantom A, R: store> has key {
    id: UID, market: ID, owner: address, principal: u64, creation_fee: u64,
    activation: u64, unlock: u64, flexible: bool, receipt: R,
}

/// No abilities: receipt withdrawal and settlement must complete together.
public struct Settlement<phantom A, phantom R> {
    market: ID, position: ID, owner: address, principal: u64, early: bool,
}

public struct Sealed has copy, drop {
    market: ID, pool: ID, venue: address, treasury: address, rules: Rules,
}
public struct Opened has copy, drop {
    market: ID, position: ID, owner: address, principal: u64, creation_fee: u64,
    activation: u64, unlock: u64, flexible: bool,
}
public struct Closed has copy, drop {
    market: ID, position: ID, owner: address, returned: u64, early: bool,
    bonus: u64, forfeited: u64, yield_fee: u64, exit_share: u64,
}

fun fee(value: u64, bps: u64): u64 {
    (((value as u128) * (bps as u128) / 10000) as u64)
}

public fun rules(
    strict_bps: u64, flexible_bps: u64, yield_bps: u64, exit_bps: u64,
    minimum: u64, min_term: u64, max_term: u64, bonus_term: u64,
    strict_weight: u64, flexible_weight: u64, capacity: u64,
): Rules {
    assert!(strict_bps <= 10000 && flexible_bps <= 10000 &&
        yield_bps <= 10000 && exit_bps <= 10000, E_RULES);
    assert!(fee(minimum, strict_bps) > 0 && fee(minimum, flexible_bps) > 0, E_RULES);
    assert!(min_term >= 1 && min_term <= max_term && max_term <= 1460 &&
        bonus_term >= 1 && bonus_term <= max_term, E_RULES);
    assert!(strict_weight > 0 && flexible_weight > 0 && strict_weight <= 10000 &&
        flexible_weight <= 10000 && capacity > 0 && capacity <= 64, E_RULES);
    Rules { strict_bps, flexible_bps, yield_bps, exit_bps, minimum, min_term, max_term,
        bonus_term, strict_weight, flexible_weight, capacity }
}

public fun minimum(r: &Rules): u64 { r.minimum }
public fun venue<A,R>(m: &Market<A,R>): address { m.venue }

public(package) fun seal<A,R>(
    cap: UpgradeCap, venue: address, treasury: address, rules: Rules, ctx: &mut TxContext,
) {
    assert!(package::version(&cap) == 1 &&
        object::id_to_address(&package::upgrade_package(&cap)) ==
        std::type_name::original_id<Market<A,R>>(), E_CAP);
    package::make_immutable(cap);
    create<A,R>(venue, treasury, rules, ctx);
}

fun create<A,R>(venue: address, treasury: address, rules: Rules, ctx: &mut TxContext) {
    assert!(treasury != @0x0 && venue != @0x0, E_RULES);
    let pool = Pool<A,R> { id: object::new(ctx), funds: balance::zero(), carry: 0,
        active: vector[], creation_revenue: 0, yield_revenue: 0, exit_revenue: 0 };
    let m = Market<A,R> { id: object::new(ctx), pool: object::id(&pool), venue, treasury, rules };
    event::emit(Sealed { market: object::id(&m), pool: m.pool, venue, treasury, rules });
    transfer::share_object(pool);
    transfer::freeze_object(m);
}

public(package) fun open<A,R: store>(
    m: &Market<A,R>, pool: &mut Pool<A,R>, receipt: R, principal: u64, payment: Coin<A>,
    activation: u64, term: u64, flexible: bool, reviewed_epoch: u64, ctx: &mut TxContext,
) {
    let r = &m.rules;
    assert!(m.pool == object::id(pool), E_MARKET);
    assert!(reviewed_epoch == ctx.epoch(), E_REVIEW);
    assert!(principal >= r.minimum, E_AMOUNT);
    assert!(activation >= reviewed_epoch && term >= r.min_term && term <= r.max_term &&
        activation <= MAX_U64 - term, E_TERM);
    let creation_fee = fee(principal, if (flexible) r.flexible_bps else r.strict_bps);
    assert!(payment.value() == creation_fee, E_PAYMENT);
    let market = object::id(m);
    let owner = ctx.sender();
    let unlock = activation + term;
    let p = Position<A,R> { id: object::new(ctx), market, owner, principal,
        creation_fee, activation, unlock, flexible, receipt };
    let position = object::id(&p);
    sync(pool, reviewed_epoch);
    if (term >= r.bonus_term) {
        assert!(pool.active.length() < r.capacity, E_CAPACITY);
        let weight = if (flexible) r.flexible_weight else r.strict_weight;
        pool.active.push_back(Slot { position, start: activation, end: unlock,
            units: (principal as u128) * (weight as u128), bonus: 0 });
    };
    pool.creation_revenue = pool.creation_revenue + (creation_fee as u128);
    transfer::public_transfer(payment, m.treasury);
    event::emit(Opened { market, position, owner, principal, creation_fee, activation, unlock, flexible });
    transfer::transfer(p, owner);
}

public(package) fun release<A,R: store>(
    m: &Market<A,R>, p: Position<A,R>, early: bool, reviewed_epoch: u64, ctx: &TxContext,
): (R, Settlement<A,R>) {
    assert!(p.market == object::id(m), E_MARKET);
    assert!(p.owner == ctx.sender(), E_OWNER);
    if (early) {
        assert!(reviewed_epoch == ctx.epoch(), E_REVIEW);
        assert!(p.flexible && ctx.epoch() < p.unlock, E_LOCKED);
    } else assert!(ctx.epoch() >= p.unlock, E_LOCKED);
    let position = object::id(&p);
    let Position { id, market, owner, principal, receipt, .. } = p;
    object::delete(id);
    (receipt, Settlement { market, position, owner, principal, early })
}

public(package) fun settle<A,R>(
    m: &Market<A,R>, pool: &mut Pool<A,R>, claim: Settlement<A,R>,
    mut payout: Balance<A>, ctx: &mut TxContext,
) {
    let Settlement { market, position, owner, principal, early } = claim;
    assert!(market == object::id(m) && m.pool == object::id(pool), E_MARKET);
    sync(pool, ctx.epoch());
    let bonus = take_credit(pool, position);
    if (!early) { payout.join(pool.funds.split(bonus)); };
    let income = if (payout.value() > principal) payout.value() - principal else 0;
    let forfeited = if (early) income else 0;
    let yield_fee = if (early) 0 else fee(income, m.rules.yield_bps);
    let exit_share = fee(forfeited, m.rules.exit_bps);
    if (early) {
        let share = forfeited - exit_share;
        pool.funds.join(payout.split(share));
        pool.carry = pool.carry + share + bonus;
        allocate(pool, ctx.epoch());
    };
    pool.exit_revenue = pool.exit_revenue + (exit_share as u128);
    pool.yield_revenue = pool.yield_revenue + (yield_fee as u128);
    let revenue = exit_share + yield_fee;
    if (revenue > 0) {
        transfer::public_transfer(coin::from_balance(payout.split(revenue), ctx), m.treasury);
    };
    event::emit(Closed { market, position, owner, returned: payout.value(), early,
        bonus, forfeited, yield_fee, exit_share });
    transfer::public_transfer(coin::from_balance(payout, ctx), owner);
}

fun weight(slot: &Slot, epoch: u64): u128 {
    if (epoch <= slot.start || epoch >= slot.end) 0
    else slot.units * ((epoch - slot.start) as u128)
}

/// Bounded scan. Use u256 for amount × weight. Assign residual MIST to the
/// largest weight (smallest position ID on ties) so no later cohort can claim dust.
fun allocate<A,R>(pool: &mut Pool<A,R>, epoch: u64) {
    if (pool.carry == 0) return;
    let mut total = 0u128;
    let mut largest = 0;
    let mut best = 0;
    let mut i = 0;
    while (i < pool.active.length()) {
        let w = weight(&pool.active[i], epoch);
        total = total + w;
        if (w > largest || (w == largest && object::id_to_address(&pool.active[i].position).to_u256()
            < object::id_to_address(&pool.active[best].position).to_u256())) {
            best = i;
            largest = w;
        };
        i = i + 1;
    };
    if (total == 0) return;
    let amount = pool.carry;
    i = 0;
    while (i < pool.active.length()) {
        let slot = &mut pool.active[i];
        let part = (((amount as u256) * (weight(slot, epoch) as u256) / (total as u256)) as u64);
        slot.bonus = slot.bonus + part;
        pool.carry = pool.carry - part;
        i = i + 1;
    };
    let slot = &mut pool.active[best];
    slot.bonus = slot.bonus + pool.carry;
    pool.carry = 0;
}

/// Settle carry at the first eligible epoch, even after long inactivity.
/// Move vested credits out of the active set without forcing redemption.
fun sync<A,R>(pool: &mut Pool<A,R>, epoch: u64) {
    let mut first = MAX_U64;
    let mut i = 0;
    while (i < pool.active.length()) {
        let slot = &pool.active[i];
        if (slot.start + 1 < first) first = slot.start + 1;
        i = i + 1;
    };
    if (first <= epoch) allocate(pool, first);
    while (i > 0) {
        i = i - 1;
        if (pool.active[i].end <= epoch) {
            let slot = pool.active.swap_remove(i);
            if (slot.bonus > 0) df::add(&mut pool.id, slot.position, slot.bonus);
        };
    };
}

fun take_credit<A,R>(pool: &mut Pool<A,R>, id: ID): u64 {
    if (df::exists(&pool.id, id)) return df::remove(&mut pool.id, id);
    let mut i = 0;
    while (i < pool.active.length()) {
        if (pool.active[i].position == id) return pool.active.swap_remove(i).bonus;
        i = i + 1;
    };
    0
}

#[test_only]
public(package) fun setup<A,R>(venue: address, treasury: address, r: Rules, ctx: &mut TxContext) {
    create<A,R>(venue, treasury, r, ctx)
}
