/// Test-only receipt denominated in an unrelated asset. No external protocol dependency.
#[test_only]
module anemone_v2::lending_tests;

use anemone_v2::market::{Self, Market, Pool, Position};
use sui::balance;
use sui::coin::{Self,Coin};
use sui::test_scenario::{Self,Scenario};

public struct Asset has drop {}
public struct Shares has store { venue: address, units: u64 }
const OWNER: address = @0xa;
const TREASURY: address = @0xb;
const VENUE: address = @0xc;

fun setup(): Scenario {
    let mut s = test_scenario::begin(OWNER);
    let r = market::rules(5, 10, 1000, 2000, 10000, 1, 90, 2, 12, 10, 8);
    market::setup<Asset,Shares>(VENUE,TREASURY,r,s.ctx());
    s.next_tx(OWNER);
    s
}

fun deposit(s: &mut Scenario, flexible: bool, payment: u64) {
    let m = s.take_immutable<Market<Asset,Shares>>();
    let mut pool = s.take_shared<Pool<Asset,Shares>>();
    let receipt = Shares { venue: market::venue(&m), units: 10000 };
    let coin = coin::mint_for_testing<Asset>(payment,s.ctx());
    market::open(&m,&mut pool,receipt,10000,coin,0,2,flexible,0,s.ctx());
    test_scenario::return_shared(pool);
    test_scenario::return_immutable(m);
    s.next_tx(OWNER);
}

fun withdraw(s: &mut Scenario, early: bool, review: u64, proceeds: u64) {
    let m = s.take_immutable<Market<Asset,Shares>>();
    let mut pool = s.take_shared<Pool<Asset,Shares>>();
    let p = s.take_from_sender<Position<Asset,Shares>>();
    let (receipt,claim) = market::release(&m,p,early,review,s.ctx());
    let Shares { venue, units } = receipt;
    assert!(venue == VENUE && units == 10000);
    market::settle(&m,&mut pool,claim,balance::create_for_testing(proceeds),s.ctx());
    test_scenario::return_shared(pool);
    test_scenario::return_immutable(m);
    s.next_tx(OWNER);
}

fun check(s: &Scenario, who: address, amount: u64) {
    let c = test_scenario::take_from_address<Coin<Asset>>(s,who);
    assert!(c.value() == amount);
    coin::burn_for_testing(c);
}

#[test]
fun same_asset_lending_settlement() {
    let mut s = setup();
    deposit(&mut s,false,5);
    check(&s,TREASURY,5);
    deposit(&mut s,true,10);
    check(&s,TREASURY,10);
    s.next_epoch(OWNER);
    withdraw(&mut s,true,1,11000);
    check(&s,OWNER,10000);
    check(&s,TREASURY,200);
    s.next_epoch(OWNER);
    withdraw(&mut s,false,2,10100);
    check(&s,OWNER,10810);
    check(&s,TREASURY,90);
    s.end();
}

#[test]
fun loss_is_not_yield() {
    let mut s = setup();
    deposit(&mut s,true,10);
    check(&s,TREASURY,10);
    s.next_epoch(OWNER);
    s.next_epoch(OWNER);
    withdraw(&mut s,false,2,9100);
    check(&s,OWNER,9100);
    s.end();
}

#[test, expected_failure(abort_code = 8, location = anemone_v2::market)]
fun strict_early() {
    let mut s = setup();
    deposit(&mut s,false,5);
    withdraw(&mut s,true,0,10000);
    s.end();
}

#[test, expected_failure(abort_code = 6, location = anemone_v2::market)]
fun stale_exit() {
    let mut s = setup();
    deposit(&mut s,true,10);
    s.next_epoch(OWNER);
    withdraw(&mut s,true,0,10000);
    s.end();
}

#[test, expected_failure(abort_code = 5, location = anemone_v2::market)]
fun wrong_fee() {
    let mut s = setup();
    deposit(&mut s,true,5);
    s.end();
}

#[test, expected_failure(abort_code = 1, location = anemone_v2::market)]
fun invalid_fee() { market::rules(5,10,10001,0,10000,1,90,2,12,10,8); }

#[test, expected_failure(abort_code = 1, location = anemone_v2::market)]
fun zero_rounded_payment() { market::rules(5,10,1000,2000,1,1,90,2,12,10,8); }
