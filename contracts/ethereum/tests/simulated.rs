//! A made-up beacon chain with real BLS keys (`common/sim.rs`): forks at dates nobody
//! configured, thresholds of signers, and situations a recording cannot show.

mod common;

use common::sim::{Chain, Sparse, Spec, SLOTS_PER_EPOCH, SLOTS_PER_PERIOD};
use common::*;
use porthole_ethereum::LightClientClient;
use porthole_types::{EthereumError, Rules, Update};
use soroban_sdk::testutils::Events;
use soroban_sdk::{Bytes, Env};

/// Period of the checkpoint in every test.
const START: u64 = 100;
const EPOCHS_PER_PERIOD: u64 = SLOTS_PER_PERIOD / SLOTS_PER_EPOCH;

fn start_slot() -> u64 {
    START * SLOTS_PER_PERIOD + 2 * SLOTS_PER_EPOCH
}

fn deploy_at<'a>(env: &'a Env, chain: &Chain, slot: u64) -> LightClientClient<'a> {
    set_time(env, Chain::time_of(slot) + 30);
    deploy(env, &chain.config(env), &chain.checkpoint(env, slot))
}

/// Submits `spec` a few seconds after it was signed.
fn submit(
    env: &Env,
    client: &LightClientClient,
    chain: &Chain,
    spec: Spec,
) -> Result<porthole_types::Block, EthereumError> {
    set_time(env, Chain::time_of(spec.signature) + 6);
    let update = chain.update(env, spec);
    match client.try_update(&updates(env, &[update])) {
        Ok(Ok(block)) => Ok(block),
        Ok(Err(error)) => panic!("{error:?}"),
        Err(Ok(error)) => Err(error),
        Err(Err(error)) => panic!("the contract trapped: {error:?}"),
    }
}

/// Follows the chain from the checkpoint to `until`, finalizing every 32 epochs and
/// learning each next committee as early as possible, as a keeper would.
fn follow(env: &Env, client: &LightClientClient, chain: &Chain, until: u64) -> std::vec::Vec<u64> {
    let mut seen = vec![];
    let mut learned = START;
    let mut attested = start_slot() + 4 * SLOTS_PER_EPOCH;
    while attested <= until {
        let finalized = attested - 2 * SLOTS_PER_EPOCH;
        let period = attested / SLOTS_PER_PERIOD;
        let mut spec = Spec::new(attested, finalized, attested + 1);
        if period == finalized / SLOTS_PER_PERIOD && learned == period {
            spec = spec.with_next();
            learned += 1;
        }
        let block = submit(env, client, chain, spec)
            .unwrap_or_else(|error| panic!("slot {attested}: {error:?}"));
        seen.extend(fork_seen(env));
        assert_eq!(block.beacon_slot, finalized);
        let new_rules = chain.fork_at(finalized) == 1;
        assert_eq!(
            block.rules,
            if new_rules {
                Rules::Amsterdam
            } else {
                Rules::Osaka
            }
        );
        assert_eq!(block.slot_number, if new_rules { finalized } else { 0 });
        attested += 32 * SLOTS_PER_EPOCH;
    }
    seen
}

/// Epochs of the `ForkSeen` events of the last call.
fn fork_seen(env: &Env) -> std::vec::Vec<u64> {
    use soroban_sdk::xdr::{ContractEventBody, ScSymbol, ScVal};
    let name = ScVal::Symbol(ScSymbol("fork_seen".try_into().unwrap()));
    env.events()
        .all()
        .events()
        .iter()
        .filter_map(|event| {
            let ContractEventBody::V0(body) = &event.body;
            if body.topics.first() != Some(&name) {
                return None;
            }
            match &body.data {
                ScVal::Map(Some(map)) => match map.0.first()?.val {
                    ScVal::U64(epoch) => Some(epoch),
                    _ => None,
                },
                _ => None,
            }
        })
        .collect()
}

#[test]
fn forks_at_dates_nobody_configured_are_followed() {
    // Within the checkpoint's period, at a period boundary, and at an odd epoch of the next.
    for fork_epoch in [
        START * EPOCHS_PER_PERIOD + 11,
        (START + 1) * EPOCHS_PER_PERIOD,
        (START + 1) * EPOCHS_PER_PERIOD + 137,
    ] {
        let env = unlimited();
        let chain = Chain::new(fork_epoch);
        let client = deploy_at(&env, &chain, start_slot());
        let seen = follow(&env, &client, &chain, (START + 2) * SLOTS_PER_PERIOD + 600);
        assert_eq!(
            client.latest().rules,
            Rules::Amsterdam,
            "fork at epoch {fork_epoch}"
        );
        assert_eq!(seen.len(), 1, "fork at epoch {fork_epoch}");
        assert!(
            seen[0] >= fork_epoch && seen[0] < fork_epoch + 32,
            "fork at epoch {fork_epoch}: seen at {}",
            seen[0]
        );
    }
}

#[test]
fn a_head_of_the_old_fork_signed_under_the_new_one_is_accepted() {
    let fork_epoch = START * EPOCHS_PER_PERIOD + 40;
    let fork_slot = fork_epoch * SLOTS_PER_EPOCH;
    let env = unlimited();
    let chain = Chain::new(fork_epoch);
    let client = deploy_at(&env, &chain, start_slot());
    // Slots were missed across the boundary: the head is still the last block of the old fork.
    let spec = Spec::new(
        fork_slot - 1,
        fork_slot - 1 - 2 * SLOTS_PER_EPOCH,
        fork_slot + 5,
    );
    let update = chain.update(&env, spec);
    assert_eq!(
        (
            update.signature_fork,
            update.attested_fork,
            update.execution.fork
        ),
        (1, 0, 0)
    );
    assert_eq!(
        submit(&env, &client, &chain, spec).unwrap().rules,
        Rules::Osaka
    );
    assert_eq!(fork_seen(&env), [fork_epoch]);
}

/// A client that has seen the old fork up to `fork_slot - 64` and the new one from `fork_slot + 64`.
fn across<'a>(env: &'a Env, chain: &Chain, fork_slot: u64) -> LightClientClient<'a> {
    let client = deploy_at(env, chain, start_slot());
    submit(
        env,
        &client,
        chain,
        Spec::new(fork_slot - 64, fork_slot - 128, fork_slot - 63),
    )
    .unwrap();
    submit(
        env,
        &client,
        chain,
        Spec::new(fork_slot + 64, fork_slot - 32, fork_slot + 65),
    )
    .unwrap();
    client
}

#[test]
fn a_fork_claimed_against_what_signatures_proved_is_refused() {
    let fork_epoch = START * EPOCHS_PER_PERIOD + 40;
    let fork_slot = fork_epoch * SLOTS_PER_EPOCH;
    let env = unlimited();
    let chain = Chain::new(fork_epoch);
    let client = across(&env, &chain, fork_slot);

    // A new header, long after the first signature under the new fork, claimed as old.
    let spec = Spec::new(fork_slot + 200, fork_slot + 100, fork_slot + 201);
    set_time(&env, Chain::time_of(spec.signature) + 6);
    let mut update = chain.update(&env, spec);
    update.attested_fork = 0;
    update.execution.fork = 0;
    assert_eq!(
        refusal(client.try_update(&updates(&env, &[update]))),
        EthereumError::WrongFork
    );

    // An old header, signed under the old fork, claimed as new. It only brings a committee, as
    // every newer finalized header is past the last epoch known to be old.
    let env = unlimited();
    let client = across(&env, &chain, fork_slot);
    let spec = Spec::new(fork_slot - 64, fork_slot - 128, fork_slot - 63).with_next();
    set_time(&env, Chain::time_of(fork_slot + 300));
    let mut update = chain.update(&env, spec);
    update.execution.fork = 1;
    update.attested_fork = 1;
    update.signature_fork = 1;
    assert_eq!(
        refusal(client.try_update(&updates(&env, &[update]))),
        EthereumError::WrongFork
    );
}

#[test]
fn a_wrong_fork_inside_the_window_fails_its_proofs() {
    let fork_epoch = START * EPOCHS_PER_PERIOD + 40;
    let fork_slot = fork_epoch * SLOTS_PER_EPOCH;
    let env = unlimited();
    let chain = Chain::new(fork_epoch);
    let client = deploy_at(&env, &chain, start_slot());
    let spec = Spec::new(fork_slot + 64, fork_slot + 32, fork_slot + 65);
    set_time(&env, Chain::time_of(spec.signature) + 6);
    let honest = chain.update(&env, spec);

    // The window is open: nothing was signed under the new fork yet, and the old fork's last
    // signed header is the checkpoint. The finality branch is cut from the real state at the
    // old fork's index, as a forger would.
    let mut forged = honest.clone();
    forged.attested_fork = 0;
    forged.signature_fork = 0;
    let made_up = Sparse::new(&[], [7; 32]);
    forged.finality_branch = Bytes::from_slice(&env, &made_up.branch(169));
    forged.execution.fork = 0;
    assert_eq!(
        refusal(client.try_update(&updates(&env, &[forged]))),
        EthereumError::BadFinalityProof
    );

    let mut forged = honest.clone();
    forged.execution.fork = 0;
    forged.execution.branch = Bytes::from_slice(&env, &made_up.branch(812));
    assert_eq!(
        refusal(client.try_update(&updates(&env, &[forged]))),
        EthereumError::BadExecutionProof
    );

    assert_eq!(
        client.update(&updates(&env, &[honest])).rules,
        Rules::Amsterdam
    );
}

#[test]
fn days_without_updates_and_a_fork_are_caught_up_in_one_call() {
    let fork_epoch = (START + 2) * EPOCHS_PER_PERIOD + 77;
    let env = unlimited();
    let chain = Chain::new(fork_epoch);
    let client = deploy_at(&env, &chain, start_slot());
    let mut list: std::vec::Vec<Update> = vec![];
    for period in START..START + 5 {
        let attested = period * SLOTS_PER_PERIOD + 300;
        list.push(chain.update(
            &env,
            Spec::new(attested, attested - 64, attested + 1).with_next(),
        ));
    }
    let now = (START + 5) * SLOTS_PER_PERIOD + 900;
    list.push(chain.update(&env, Spec::new(now, now - 64, now + 1)));
    set_time(&env, Chain::time_of(now + 1) + 6);
    let latest = client.update(&updates(&env, &list));
    assert_eq!(fork_seen(&env).len(), 1);
    assert_eq!(
        (latest.beacon_slot, latest.rules),
        (now - 64, Rules::Amsterdam)
    );
    assert_eq!(committees(&client), [START + 5]);
}

#[test]
fn two_thirds_of_the_committee_must_sign() {
    let env = unlimited();
    let chain = Chain::new(u64::MAX);
    let client = deploy_at(&env, &chain, start_slot());
    let slot = start_slot() + 200;
    assert_eq!(
        submit(
            &env,
            &client,
            &chain,
            Spec::new(slot, slot - 64, slot + 1).signers(341)
        ),
        Err(EthereumError::NotEnoughSigners)
    );
    let block = submit(
        &env,
        &client,
        &chain,
        Spec::new(slot, slot - 64, slot + 1).signers(342),
    )
    .unwrap();
    assert_eq!(block.signers, 342);
    let slot = slot + 64;
    assert_eq!(
        submit(
            &env,
            &client,
            &chain,
            Spec::new(slot, slot - 64, slot + 1).signers(512)
        )
        .unwrap()
        .signers,
        512
    );
}

#[test]
fn absent_keys_must_be_the_committee_s_in_its_order() {
    let env = unlimited();
    let chain = Chain::new(u64::MAX);
    let slot = start_slot() + 200;
    let honest = chain.update(&env, Spec::new(slot, slot - 64, slot + 1).signers(400));
    let members = chain.members(START);
    let mut others = members.keys.iter().filter(|key| {
        !honest
            .absent
            .iter()
            .any(|absent| absent.key.to_array() == **key)
    });
    let stranger = *others.next().unwrap();
    type Change = fn(&mut Update, [u8; 96]);
    let changes: [(&str, Change); 4] = [
        ("swapped", |u, _| {
            let (first, last) = (u.absent.first().unwrap(), u.absent.last().unwrap());
            u.absent.set(0, last);
            u.absent.set(u.absent.len() - 1, first);
        }),
        ("a signer's key", |u, key| {
            let mut absent = u.absent.get(3).unwrap();
            absent.key = soroban_sdk::BytesN::from_array(u.absent.env(), &key);
            u.absent.set(3, absent);
        }),
        ("one missing", |u, _| {
            u.absent.remove(50);
        }),
        ("all removed", |u, _| {
            u.absent = soroban_sdk::Vec::new(u.absent.env())
        }),
    ];
    for (name, change) in changes {
        let env = unlimited();
        let client = deploy_at(&env, &chain, start_slot());
        set_time(&env, Chain::time_of(slot + 1) + 6);
        let mut update = chain.update(&env, Spec::new(slot, slot - 64, slot + 1).signers(400));
        change(&mut update, stranger);
        assert_eq!(
            refusal(client.try_update(&updates(&env, &[update]))),
            EthereumError::BadAbsentKey,
            "{name}"
        );
    }
}

#[test]
fn the_next_committee_needs_finality_in_its_period() {
    let env = unlimited();
    let chain = Chain::new(u64::MAX);
    let client = deploy_at(&env, &chain, start_slot());
    // Attested in the client's period, finalized in the one before.
    let attested = START * SLOTS_PER_PERIOD + 40;
    let spec = Spec::new(attested, attested - 100, attested + 1).with_next();
    assert_eq!(
        submit(&env, &client, &chain, spec),
        Err(EthereumError::CommitteeNotFinal)
    );

    // Attested in the next period, whose committee the client knows, finalized in this one.
    let attested = START * SLOTS_PER_PERIOD + 4000;
    submit(
        &env,
        &client,
        &chain,
        Spec::new(attested, attested - 64, attested + 1).with_next(),
    )
    .unwrap();
    let attested = (START + 1) * SLOTS_PER_PERIOD + 10;
    let spec = Spec::new(attested, attested - 64, attested + 1).with_next();
    assert_eq!(
        submit(&env, &client, &chain, spec),
        Err(EthereumError::CommitteeNotFinal)
    );
    submit(
        &env,
        &client,
        &chain,
        Spec::new(attested, attested - 64, attested + 1),
    )
    .unwrap();
}

/// Ethereum's last final block before an outage, and a client that knows it.
fn before_an_outage<'a>(env: &'a Env, chain: &Chain) -> (LightClientClient<'a>, u64) {
    let client = deploy_at(env, chain, start_slot());
    let attested = START * SLOTS_PER_PERIOD + 4000;
    let last = attested - 64;
    submit(
        env,
        &client,
        chain,
        Spec::new(attested, last, attested + 1).with_next(),
    )
    .unwrap();
    assert_eq!(committees(&client), [START, START + 1]);
    (client, last)
}

/// `spec` submitted when Ethereum is at `now`.
fn submit_at(
    env: &Env,
    client: &LightClientClient,
    chain: &Chain,
    spec: Spec,
    now: u64,
) -> Result<porthole_types::Block, EthereumError> {
    set_time(env, Chain::time_of(now));
    match client.try_update(&updates(env, &[chain.update(env, spec)])) {
        Ok(Ok(block)) => Ok(block),
        other => Err(refusal(other)),
    }
}

#[test]
fn days_without_finality_are_survived() {
    let env = unlimited();
    // A fork in the middle of it, as if things were not bad enough.
    let chain = Chain::new((START + 2) * EPOCHS_PER_PERIOD + 77);
    let (client, last) = before_an_outage(&env, &chain);
    let before = client.latest();
    let period = |index: u64| (START + index) * SLOTS_PER_PERIOD;

    // The committee after the next, from a header that is signed but not final: only once nothing
    // was final for a whole period.
    let first = period(1) + 100;
    let spec = Spec::new(first, last, first + 1).with_next();
    let timeout = last + SLOTS_PER_PERIOD;
    assert_eq!(
        submit_at(&env, &client, &chain, spec, timeout),
        Err(EthereumError::CommitteeNotFinal)
    );
    assert_eq!(
        submit_at(&env, &client, &chain, spec, timeout + 1),
        Ok(before.clone())
    );
    assert_eq!(committees(&client), [START + 1, START + 2]);
    assert_eq!(client.latest(), before);
    // Somebody else sends the same.
    assert_eq!(
        submit_at(&env, &client, &chain, spec, timeout + 2),
        Ok(before.clone())
    );

    // The period after that: the wait starts again from the header the client moved to.
    let second = period(2) + 50;
    let spec = Spec::new(second, last, second + 1).with_next();
    let timeout = first + SLOTS_PER_PERIOD;
    assert_eq!(
        submit_at(&env, &client, &chain, spec, timeout),
        Err(EthereumError::CommitteeNotFinal)
    );
    assert_eq!(
        submit_at(&env, &client, &chain, spec, timeout + 1),
        Ok(before.clone())
    );
    assert_eq!(committees(&client), [START + 2, START + 3]);
    assert_eq!(client.latest(), before);

    // Finality returns, first for a block older than the headers above, then for a new one.
    let attested = period(3) + 40;
    let spec = Spec::new(attested, last + 32, attested + 1);
    let block = submit(&env, &client, &chain, spec).unwrap();
    assert_eq!((block.beacon_slot, block.rules), (last + 32, Rules::Osaka));
    assert_eq!(client.block(&block.number), Some(block));
    assert_eq!(committees(&client), [START + 2, START + 3]);
    let attested = period(3) + 500;
    let spec = Spec::new(attested, attested - 64, attested + 1).with_next();
    let block = submit(&env, &client, &chain, spec).unwrap();
    assert_eq!(
        (block.beacon_slot, block.rules),
        (attested - 64, Rules::Amsterdam)
    );
    assert_eq!(committees(&client), [START + 3, START + 4]);
}

#[test]
fn an_outage_nobody_followed_is_caught_up_in_one_call() {
    let env = unlimited();
    let chain = Chain::new(u64::MAX);
    let (client, last) = before_an_outage(&env, &chain);
    // The outage began 1000 slots later. These are the updates a beacon node keeps: the best of
    // each period, then the newest.
    let last = last + 1000;
    let middle = |index: u64| (START + index) * SLOTS_PER_PERIOD + 6000;
    let now = (START + 4) * SLOTS_PER_PERIOD + 300;
    let list = [
        Spec::new(middle(1), last, middle(1) + 1).with_next(),
        Spec::new(middle(2), last, middle(2) + 1).with_next(),
        Spec::new(middle(3), last, middle(3) + 1).with_next(),
        Spec::new(now, now - 64, now + 1),
    ]
    .map(|spec| chain.update(&env, spec));
    set_time(&env, Chain::time_of(now + 1) + 6);
    let latest = client.update(&updates(&env, &list));
    assert_eq!(latest.beacon_slot, now - 64);
    assert_eq!(committees(&client), [START + 4]);
}

#[test]
fn an_outage_may_begin_before_the_next_committee_is_known() {
    let env = unlimited();
    let chain = Chain::new(u64::MAX);
    let client = deploy_at(&env, &chain, start_slot());
    let before = client.latest();
    let last = START * SLOTS_PER_PERIOD - 320;
    for (attested, relies_on, known) in [
        (
            START * SLOTS_PER_PERIOD + 5000,
            start_slot(),
            [START, START + 1],
        ),
        (
            (START + 1) * SLOTS_PER_PERIOD + 7,
            START * SLOTS_PER_PERIOD + 5000,
            [START + 1, START + 2],
        ),
    ] {
        let spec = Spec::new(attested, last, attested + 1).with_next();
        let timeout = relies_on + SLOTS_PER_PERIOD;
        assert_eq!(
            submit_at(&env, &client, &chain, spec, timeout),
            Err(EthereumError::CommitteeNotFinal)
        );
        assert_eq!(
            submit_at(&env, &client, &chain, spec, timeout + 1),
            Ok(before.clone())
        );
        assert_eq!(committees(&client), known);
    }
}

#[test]
fn a_period_that_two_thirds_did_not_sign_is_never_crossed() {
    let env = unlimited();
    let chain = Chain::new(u64::MAX);
    let (client, last) = before_an_outage(&env, &chain);
    let attested = (START + 1) * SLOTS_PER_PERIOD + 6000;
    let best = Spec::new(attested, last, attested + 1)
        .with_next()
        .signers(341);
    let now = (START + 2) * SLOTS_PER_PERIOD + 3000;
    assert_eq!(
        submit_at(&env, &client, &chain, best, now),
        Err(EthereumError::NotEnoughSigners)
    );
    // Finality returns and everybody signs, but nobody can say who they are.
    assert_eq!(
        submit(&env, &client, &chain, Spec::new(now, now - 64, now + 1)),
        Err(EthereumError::UnknownCommittee)
    );
    assert_eq!(committees(&client), [START, START + 1]);
}

/// The client counts from the newest header it knows. It cannot tell an outage from a day on which
/// nobody brought it news.
#[test]
fn a_client_without_news_takes_a_committee_that_is_not_final() {
    let env = unlimited();
    let chain = Chain::new(u64::MAX);
    let (client, _) = before_an_outage(&env, &chain);
    let attested = (START + 1) * SLOTS_PER_PERIOD + 10;
    let finalized = attested - 64;
    let spec = Spec::new(attested, finalized, attested + 1).with_next();
    assert_eq!(
        submit(&env, &client, &chain, spec),
        Err(EthereumError::CommitteeNotFinal)
    );
    let later = finalized + SLOTS_PER_PERIOD + 1;
    let block = submit_at(&env, &client, &chain, spec, later).unwrap();
    assert_eq!(block.beacon_slot, finalized);
    assert_eq!(committees(&client), [START + 1, START + 2]);
}

#[test]
fn followed_committees_do_not_delay_the_expiry() {
    let env = unlimited();
    let chain = Chain::new(u64::MAX);
    let (client, last) = before_an_outage(&env, &chain);
    // The start of period 13 is more than 14 days after the last final block.
    for period in START + 1..START + 12 {
        let attested = period * SLOTS_PER_PERIOD + 6000;
        let spec = Spec::new(attested, last, attested + 1).with_next();
        let now = (period + 1) * SLOTS_PER_PERIOD + 10;
        submit_at(&env, &client, &chain, spec, now).unwrap();
        assert_eq!(committees(&client), [period, period + 1]);
    }
    set_time(&env, Chain::time_of(last) + chain.config(&env).max_age + 1);
    assert_eq!(
        refusal(client.try_update(&updates(&env, &[]))),
        EthereumError::ClientExpired
    );
}

#[test]
fn an_outage_excuses_nothing_else() {
    let env = unlimited();
    let chain = Chain::new(u64::MAX);
    let (client, last) = before_an_outage(&env, &chain);
    let attested = (START + 1) * SLOTS_PER_PERIOD + 6000;
    let spec = Spec::new(attested, last, attested + 1).with_next();
    let refused = |update: Update| refusal(client.try_update(&updates(&env, &[update])));
    set_time(&env, Chain::time_of(attested + 1) + 6);

    assert_eq!(
        refused(chain.update(&env, spec.signers(341))),
        EthereumError::NotEnoughSigners
    );
    let mut update = chain.update(&env, spec);
    let mut proof = update.next_committee.get(0).unwrap();
    proof.committee = chain.members(START).committee(&env);
    update.next_committee.set(0, proof);
    assert_eq!(refused(update), EthereumError::BadCommitteeProof);
    let mut update = chain.update(&env, spec);
    update.finalized.slot += 32;
    assert_eq!(refused(update), EthereumError::BadFinalityProof);
    // No period can be left out: such an update changes nothing.
    let attested = (START + 2) * SLOTS_PER_PERIOD + 6000;
    let spec = Spec::new(attested, last, attested + 1).with_next();
    set_time(&env, Chain::time_of(attested + 1) + 6);
    let update = chain.update(&env, spec);
    assert_eq!(client.update(&updates(&env, &[update])).beacon_slot, last);
    assert_eq!(committees(&client), [START, START + 1]);
}

#[test]
fn an_expired_client_stops_for_good() {
    let env = unlimited();
    let chain = Chain::new(u64::MAX);
    let client = deploy_at(&env, &chain, start_slot());
    let max_age = chain.config(&env).max_age;
    set_time(&env, Chain::time_of(start_slot()) + max_age);
    assert_eq!(client.update(&updates(&env, &[])), client.latest());
    set_time(&env, Chain::time_of(start_slot()) + max_age + 1);
    assert_eq!(
        refusal(client.try_update(&updates(&env, &[]))),
        EthereumError::ClientExpired
    );
    let slot = start_slot() + 300;
    let update = chain.update(&env, Spec::new(slot, slot - 64, slot + 1));
    assert_eq!(
        refusal(client.try_update(&updates(&env, &[update]))),
        EthereumError::ClientExpired
    );
}

#[test]
fn a_signature_from_the_future_is_refused() {
    let env = unlimited();
    let chain = Chain::new(u64::MAX);
    let client = deploy_at(&env, &chain, start_slot());
    let slot = start_slot() + 300;
    let update = chain.update(&env, Spec::new(slot, slot - 64, slot + 1));
    // One slot of slack for a ledger that closed seconds before the signature, not two.
    set_time(&env, Chain::time_of(slot) - 1);
    assert_eq!(
        refusal(client.try_update(&updates(&env, std::slice::from_ref(&update)))),
        EthereumError::SlotsOutOfOrder
    );
    set_time(&env, Chain::time_of(slot));
    assert_eq!(
        client.update(&updates(&env, &[update])).beacon_slot,
        slot - 64
    );
}

#[test]
fn a_finalized_header_after_the_attested_one_is_refused() {
    let env = unlimited();
    let chain = Chain::new(u64::MAX);
    let client = deploy_at(&env, &chain, start_slot());
    let slot = start_slot() + 300;
    assert_eq!(
        submit(&env, &client, &chain, Spec::new(slot, slot + 1, slot + 2)),
        Err(EthereumError::SlotsOutOfOrder)
    );
}

/// A change to the deployment arguments.
type Change = fn(&mut porthole_types::Config, &mut porthole_types::Checkpoint);

/// The contract error a constructor failed with, which the host only logs.
fn constructor_error(env: &Env, chain: &Chain, change: Change) -> String {
    let mut config = chain.config(env);
    let mut checkpoint = chain.checkpoint(env, start_slot());
    change(&mut config, &mut checkpoint);
    set_time(env, Chain::time_of(start_slot()) + 30);
    let panic = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        deploy(env, &config, &checkpoint)
    }))
    .err()
    .expect("deployed");
    let message = panic
        .downcast_ref::<String>()
        .cloned()
        .or_else(|| panic.downcast_ref::<&str>().map(|text| text.to_string()))
        .unwrap_or_default();
    let start = message.find("Error(Contract, #").expect(&message);
    message[start..].split(')').next().unwrap().to_string() + ")"
}

#[test]
fn the_constructor_names_what_is_wrong() {
    let chain = Chain::new(u64::MAX);
    let cases: [(&str, Change, EthereumError); 9] = [
        (
            "no forks",
            |config, _| config.forks = soroban_sdk::Vec::new(config.forks.env()),
            EthereumError::InvalidConfig,
        ),
        (
            "the same version twice",
            |config, _| {
                let mut second = config.forks.get(1).unwrap();
                second.version = config.forks.get(0).unwrap().version;
                config.forks.set(1, second);
            },
            EthereumError::InvalidConfig,
        ),
        (
            "an index at the root",
            |config, _| {
                let mut first = config.forks.get(0).unwrap();
                first.block_hash = 1;
                config.forks.set(0, first);
            },
            EthereumError::InvalidConfig,
        ),
        (
            "an unknown fork",
            |_, checkpoint| checkpoint.execution.fork = 2,
            EthereumError::WrongFork,
        ),
        (
            "the committee",
            |_, checkpoint| {
                checkpoint.committee.committee.keys_root =
                    soroban_sdk::BytesN::from_array(checkpoint.committee.branch.env(), &[0; 32]);
            },
            EthereumError::BadCommitteeProof,
        ),
        (
            "the execution header",
            |_, checkpoint| {
                checkpoint.execution.header.set(5, 0);
            },
            EthereumError::BadExecutionProof,
        ),
        (
            "the fork of the layout",
            |_, checkpoint| checkpoint.execution.fork = 1,
            EthereumError::BadCommitteeProof,
        ),
        (
            "a header from the future",
            |_, checkpoint| checkpoint.header.slot += 100,
            EthereumError::SlotsOutOfOrder,
        ),
        (
            "an expired header",
            |config, _| config.max_age = 10,
            EthereumError::ClientExpired,
        ),
    ];
    for (name, change, expected) in cases {
        let env = unlimited();
        assert_eq!(
            constructor_error(&env, &chain, change),
            format!("Error(Contract, #{})", expected as u32),
            "{name}"
        );
    }
}
