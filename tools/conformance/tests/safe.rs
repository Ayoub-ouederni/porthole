//! The Stellar account of a real Safe, with everything compiled as it is deployed.
//!
//! The Safe is on Sepolia and two of its three owners must sign. Its state and code were recorded
//! together with their proof. Two owners have the keys that the development tool Hardhat
//! publishes, so the tests can sign for them.

use alloy_primitives::keccak256;
use conformance::json::fixed;
use conformance::recording::{Recording, Wasm, AGE, MAX_AGE};
use k256::ecdsa::SigningKey;
use porthole_safe_account::{AccountError, Approval, Asset, Recovery, SafeAccountClient};
use porthole_safe_registry::SafeRegistryClient;
use porthole_types::{PortholeError, Proof};
use sha2::{Digest, Sha256};
use soroban_sdk::auth::{Context, ContractContext};
use soroban_sdk::testutils::{Address as _, Ledger};
use soroban_sdk::token::TokenClient;
use soroban_sdk::xdr::{
    HashIdPreimage, HashIdPreimageSorobanAuthorization, InvokeContractArgs, Limits, ScVal,
    SorobanAddressCredentials, SorobanAuthorizationEntry, SorobanAuthorizedFunction,
    SorobanAuthorizedInvocation, SorobanCredentials, VecM, WriteXdr,
};
use soroban_sdk::{
    contracttype, vec, Address, Bytes, BytesN, Env, Error, IntoVal, Map, Symbol, TryIntoVal, Val,
    Vec as List, I256, U256,
};
use std::path::Path;

/// Hardhat's accounts 0, 1 and 2. The Safe belongs to 1, 2 and somebody else.
const STRANGER: &str = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const OWNER_1: &str = "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const OWNER_2: &str = "5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";
const SAFE: &str = "eip1271_12af_deux";
/// Has the same two owners.
const OTHER_SAFE: &str = "eip1271_4857_deux";
const SEPOLIA: u64 = 11_155_111;
const XLM: i128 = 10_000_000;

struct Bank<'a> {
    env: Env,
    safe: [u8; 20],
    registry: SafeRegistryClient<'a>,
    account: SafeAccountClient<'a>,
    xlm: TokenClient<'a>,
    proof: Proof,
}

/// A call that needs the account's approval.
#[derive(Clone)]
struct Action {
    contract: Address,
    function: Symbol,
    arguments: List<Val>,
}

#[contracttype]
enum TokenKey {
    Balance(Address),
}

#[contracttype]
struct TokenBalance {
    amount: i128,
    authorized: bool,
    clawback: bool,
}

impl Bank<'_> {
    /// Opens the account of a Safe and puts 100 XLM on it.
    fn open(name: &str) -> Self {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let text = std::fs::read_to_string(root.join("vectors/calls.json")).unwrap();
        let file = serde_json::from_str(&text).unwrap();
        let recording = Recording::all(&file)
            .find(|recording| recording.name() == name)
            .unwrap();
        let stellar = recording.stellar(&Wasm::read(&root.join("wasm")));
        let env = stellar.env;
        let network = Sha256::digest("Test SDF Network ; September 2015");
        env.ledger().set_network_id(network.into());

        let read = |name: &str| std::fs::read(root.join("wasm").join(name)).unwrap();
        let code = env
            .deployer()
            .upload_contract_wasm(&read("porthole_safe_account.wasm")[..]);
        let registry = env.register(
            &read("porthole_safe_registry.wasm")[..],
            (stellar.porthole.address.clone(), code),
        );
        let registry = SafeRegistryClient::new(&env, &registry);
        let safe = fixed(&recording.call["to"]);
        let account = registry.open(&BytesN::from_array(&env, &safe));

        let xlm = env
            .deployer()
            .with_stellar_asset(Bytes::from_array(&env, &[0; 4]))
            .deploy();
        env.as_contract(&xlm, || {
            let balance = TokenBalance {
                amount: 100 * XLM,
                authorized: true,
                clawback: false,
            };
            let key = TokenKey::Balance(account.clone());
            env.storage().persistent().set(&key, &balance);
        });
        let proof = recording.items().proof(&env);
        Bank {
            safe,
            registry,
            account: SafeAccountClient::new(&env, &account),
            xlm: TokenClient::new(&env, &xlm),
            proof,
            env,
        }
    }

    fn payment(&self, to: &Address, amount: i128) -> Action {
        let account = self.account.address.clone();
        Action {
            contract: self.xlm.address.clone(),
            function: Symbol::new(&self.env, "transfer"),
            arguments: (account, to, amount).into_val(&self.env),
        }
    }

    fn contexts(&self, action: &Action) -> List<Context> {
        let context = ContractContext {
            contract: action.contract.clone(),
            fn_name: action.function.clone(),
            args: action.arguments.clone(),
        };
        vec![&self.env, Context::Contract(context)]
    }

    fn sentence(&self, action: &Action, assets: &[Asset]) -> String {
        let payload = BytesN::from_array(&self.env, &[0; 32]);
        let assets = List::from_slice(&self.env, assets);
        let request = self
            .account
            .request(&payload, &self.contexts(action), &assets);
        assert_eq!(request.actions.len(), 1);
        request.actions.get(0).unwrap().to_string()
    }

    /// Signs like the owners' wallets do when the Safe asks them to sign a message.
    fn approve(&self, action: &Action, payload: [u8; 32], keys: &[&str]) -> Approval {
        let env = &self.env;
        let payload = BytesN::from_array(env, &payload);
        let request = self
            .account
            .request(&payload, &self.contexts(action), &vec![env]);
        let hash = safe_message(&self.safe, &request.hash.to_array());
        let mut signatures: Vec<_> = keys.iter().map(|key| sign(key, &hash)).collect();
        // The Safe wants them in the order of the owners' addresses.
        signatures.sort();
        let signatures: Vec<u8> = signatures
            .into_iter()
            .flat_map(|(_, bytes)| bytes)
            .collect();
        Approval {
            updates: vec![env],
            block: 0,
            proof: self.proof.clone(),
            signatures: Bytes::from_slice(env, &signatures),
            assets: vec![env],
        }
    }

    /// Asks the account like Stellar does and returns why it refuses.
    fn check(&self, action: &Action, payload: [u8; 32], approval: &Approval) -> Result<(), Error> {
        let result = self.env.try_invoke_contract_check_auth::<Error>(
            &self.account.address,
            &BytesN::from_array(&self.env, &payload),
            approval.into_val(&self.env),
            &self.contexts(action),
        );
        result.map_err(|error| error.expect("an error with a code"))
    }

    /// The authorization entry that goes into a transaction. `sign` gets the payload.
    fn authorize(
        &self,
        action: &Action,
        nonce: i64,
        sign: impl Fn([u8; 32]) -> Approval,
    ) -> SorobanAuthorizationEntry {
        let arguments: Vec<ScVal> = action
            .arguments
            .iter()
            .map(|value| value.try_into_val(&self.env).unwrap())
            .collect();
        let root_invocation = SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
                contract_address: (&action.contract).into(),
                function_name: action.function.to_string().try_into().unwrap(),
                args: arguments.try_into().unwrap(),
            }),
            sub_invocations: VecM::default(),
        };
        let signature_expiration_ledger = self.env.ledger().sequence() + 100;
        let preimage = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
            network_id: self.env.ledger().network_id().to_array().into(),
            nonce,
            signature_expiration_ledger,
            invocation: root_invocation.clone(),
        });
        let payload = Sha256::digest(preimage.to_xdr(Limits::none()).unwrap());
        SorobanAuthorizationEntry {
            credentials: SorobanCredentials::Address(SorobanAddressCredentials {
                address: (&self.account.address).into(),
                nonce,
                signature_expiration_ledger,
                signature: ScVal::try_from(&sign(payload.into())).unwrap(),
            }),
            root_invocation,
        }
    }

    fn try_pay(&self, entry: SorobanAuthorizationEntry, to: &Address, amount: i128) -> bool {
        self.env.set_auths(&[entry]);
        self.xlm
            .try_transfer(&self.account.address, to, &amount)
            .is_ok()
    }
}

/// The hash a Safe makes of a message (`SafeMessage` in its fallback handler).
fn safe_message(safe: &[u8; 20], message: &[u8; 32]) -> [u8; 32] {
    let mut domain = [0; 96];
    domain[..32]
        .copy_from_slice(&keccak256("EIP712Domain(uint256 chainId,address verifyingContract)")[..]);
    domain[56..64].copy_from_slice(&SEPOLIA.to_be_bytes());
    domain[76..].copy_from_slice(safe);
    let content = [keccak256("SafeMessage(bytes message)"), keccak256(message)].concat();
    let parts = [
        &[0x19, 0x01],
        &keccak256(domain)[..],
        &keccak256(content)[..],
    ];
    *keccak256(parts.concat())
}

/// The signer's address and signature.
fn sign(key: &str, hash: &[u8; 32]) -> ([u8; 20], Vec<u8>) {
    let key = SigningKey::from_slice(&alloy_primitives::hex::decode(key).unwrap()).unwrap();
    let public = key.verifying_key().to_encoded_point(false);
    let address = keccak256(&public.as_bytes()[1..])[12..].try_into().unwrap();
    let (signature, parity) = key.sign_prehash_recoverable(hash).unwrap();
    let mut bytes = signature.to_bytes().to_vec();
    bytes.push(27 + parity.to_byte());
    (address, bytes)
}

/// A signature for something else looks like one of an unknown person. The Safe then looks that
/// person up, and either the recorded proof shows that there is no such owner or it says nothing
/// about them. Neither is an approval.
fn assert_unknown_signer(result: Result<(), Error>) {
    let refused = account_error(AccountError::NotApproved);
    let not_proven = porthole_error(PortholeError::StorageNotProven);
    assert!(result == refused || result == not_proven, "{result:?}");
}

fn account_error(error: AccountError) -> Result<(), Error> {
    Err(Error::from_contract_error(error as u32))
}

fn porthole_error(error: PortholeError) -> Result<(), Error> {
    Err(Error::from_contract_error(error as u32))
}

const PAYLOAD: [u8; 32] = [7; 32];

#[test]
fn two_owners_pay_and_only_once() {
    let bank = Bank::open(SAFE);
    let to = Address::generate(&bank.env);
    let action = bank.payment(&to, 25 * XLM);
    let sign = |payload| bank.approve(&action, payload, &[OWNER_1, OWNER_2]);
    let entry = bank.authorize(&action, 1, sign);

    assert!(bank.try_pay(entry.clone(), &to, 25 * XLM));
    assert_eq!(bank.xlm.balance(&to), 25 * XLM);
    assert_eq!(bank.xlm.balance(&bank.account.address), 75 * XLM);

    assert!(
        !bank.try_pay(entry, &to, 25 * XLM),
        "the approval was used twice"
    );
    assert_eq!(bank.xlm.balance(&to), 25 * XLM);

    // The same payment again is fine if the owners approve it again.
    let entry = bank.authorize(&action, 2, sign);
    assert!(bank.try_pay(entry, &to, 25 * XLM));
    assert_eq!(bank.xlm.balance(&to), 50 * XLM);
}

#[test]
fn an_approval_is_for_one_action() {
    let bank = Bank::open(SAFE);
    let to = Address::generate(&bank.env);
    let action = bank.payment(&to, 25 * XLM);
    let entry = bank.authorize(&action, 1, |payload| {
        bank.approve(&action, payload, &[OWNER_1, OWNER_2])
    });
    let thief = Address::generate(&bank.env);
    assert!(!bank.try_pay(entry.clone(), &to, 26 * XLM));
    assert!(!bank.try_pay(entry, &thief, 25 * XLM));

    let approval = bank.approve(&action, PAYLOAD, &[OWNER_1, OWNER_2]);
    assert_eq!(bank.check(&action, PAYLOAD, &approval), Ok(()));
    for other in [bank.payment(&to, 26 * XLM), bank.payment(&thief, 25 * XLM)] {
        assert_unknown_signer(bank.check(&other, PAYLOAD, &approval));
    }
    assert_unknown_signer(bank.check(&action, [8; 32], &approval));
}

#[test]
fn the_safe_decides_whose_signatures_count() {
    let bank = Bank::open(SAFE);
    let action = bank.payment(&Address::generate(&bank.env), 25 * XLM);
    let refused = account_error(AccountError::NotApproved);
    let too_few: [&[&str]; 3] = [&[], &[OWNER_1], &[OWNER_1, OWNER_1]];
    for keys in too_few {
        let approval = bank.approve(&action, PAYLOAD, keys);
        assert_eq!(bank.check(&action, PAYLOAD, &approval), refused, "{keys:?}");
    }
    let approval = bank.approve(&action, PAYLOAD, &[STRANGER, OWNER_1]);
    assert_unknown_signer(bank.check(&action, PAYLOAD, &approval));
}

#[test]
fn an_approval_is_for_one_account() {
    let (bank, other) = (Bank::open(SAFE), Bank::open(OTHER_SAFE));
    let to = Address::generate(&bank.env);
    let action = bank.payment(&to, 25 * XLM);
    let approval = bank.approve(&action, PAYLOAD, &[OWNER_1, OWNER_2]);

    let there = Address::from_str(&other.env, &to.to_string().to_string());
    let action = other.payment(&there, 25 * XLM);
    let approved = other.approve(&action, PAYLOAD, &[OWNER_1, OWNER_2]);
    assert_eq!(other.check(&action, PAYLOAD, &approved), Ok(()));
    let moved = Approval {
        signatures: Bytes::from_slice(&other.env, &approval.signatures.to_alloc_vec()),
        ..approved
    };
    assert_unknown_signer(other.check(&action, PAYLOAD, &moved));
}

#[test]
fn the_state_must_be_recent_and_proven() {
    let bank = Bank::open(SAFE);
    let action = bank.payment(&Address::generate(&bank.env), 25 * XLM);
    let approval = bank.approve(&action, PAYLOAD, &[OWNER_1, OWNER_2]);

    let mut incomplete = approval.clone();
    incomplete.proof.codes.pop_back();
    let not_proven = porthole_error(PortholeError::CodeNotProven);
    assert_eq!(bank.check(&action, PAYLOAD, &incomplete), not_proven);

    let now = bank.env.ledger().timestamp();
    bank.env.ledger().set_timestamp(now - AGE + MAX_AGE);
    assert_eq!(bank.check(&action, PAYLOAD, &approval), Ok(()));
    bank.env.ledger().set_timestamp(now - AGE + MAX_AGE + 1);
    let too_old = porthole_error(PortholeError::StateTooOld);
    assert_eq!(bank.check(&action, PAYLOAD, &approval), too_old);
}

#[test]
fn owners_read_what_will_happen() {
    let bank = Bank::open(SAFE);
    let env = &bank.env;
    let to = Address::generate(env);
    let name = |address: &Address| address.to_string().to_string();
    let send = |amount| bank.sentence(&bank.payment(&to, amount), &[]);
    assert_eq!(send(25 * XLM), format!("Send 25 XLM to {}", name(&to)));
    assert_eq!(send(1), format!("Send 0.0000001 XLM to {}", name(&to)));
    assert_eq!(
        send(12_345_678_900),
        format!("Send 1234.56789 XLM to {}", name(&to))
    );

    // Another asset has a name only if somebody says which one it is, and is right.
    let token = env.register_stellar_asset_contract_v2(Address::generate(env));
    let issuer = token.issuer().address();
    let action = Action {
        contract: token.address(),
        ..bank.payment(&to, 5 * XLM)
    };
    let plain = format!(
        "Call transfer on {} with ({}, {}, 50000000)",
        name(&token.address()),
        name(&bank.account.address),
        name(&to)
    );
    let asset = |code: &str| Asset {
        code: soroban_sdk::String::from_str(env, code),
        issuer: issuer.clone(),
    };
    assert_eq!(bank.sentence(&action, &[]), plain);
    assert_eq!(bank.sentence(&action, &[asset("USDC")]), plain);
    let real = asset("aaa");
    assert_eq!(
        bank.sentence(&action, &[asset("USDC"), real]),
        format!("Send 5 aaa (issued by {}) to {}", name(&issuer), name(&to))
    );

    let mut entries = Map::<Val, Val>::new(env);
    entries.set(
        Symbol::new(env, "price").into_val(env),
        (-3i128).into_val(env),
    );
    let mut lowest = [0; 32];
    lowest[0] = 0x80;
    let arguments: List<Val> = vec![
        env,
        1u32.into_val(env),
        true.into_val(env),
        ().into_val(env),
        soroban_sdk::String::from_str(env, "a\") and \"b\n").into_val(env),
        Bytes::from_slice(env, &[0xab, 1]).into_val(env),
        vec![env, 1u64, 2].into_val(env),
        entries.into_val(env),
        Symbol::new(env, "nothing").into_val(env),
        Symbol::new(env, "25").into_val(env),
        U256::from_u32(env, 25).into_val(env),
        U256::from_u32(env, 0).into_val(env),
        U256::from_be_bytes(env, &Bytes::from_array(env, &[0xff; 32])).into_val(env),
        I256::from_i32(env, -300).into_val(env),
        I256::from_be_bytes(env, &Bytes::from_array(env, &lowest)).into_val(env),
    ];
    let action = Action {
        contract: bank.account.address.clone(),
        function: Symbol::new(env, "anything"),
        arguments,
    };
    assert_eq!(
        bank.sentence(&action, &[]),
        [
            r#"Call anything on this account with (1, true, nothing, "a\x22) and \x22b\x0a", "#,
            "0xab01, [1, 2], {'price': -3}, 'nothing', '25', 25, 0, ",
            "115792089237316195423570985008687907853269984665640564039457584007913129639935, -300, ",
            "-57896044618658097711785492504343953926634992332820282019728792003956564819968)",
        ]
        .concat()
    );
}

#[test]
fn everybody_can_find_and_open_an_account() {
    let bank = Bank::open(SAFE);
    let safe = BytesN::from_array(&bank.env, &bank.safe);
    assert_eq!(bank.registry.address(&safe), bank.account.address);
    assert_eq!(bank.registry.open(&safe), bank.account.address);
    assert_eq!(bank.account.safe(), safe);
    let other = BytesN::from_array(&bank.env, &[1; 20]);
    let address = bank.registry.address(&other);
    assert_ne!(address, bank.account.address);
    assert!(!address.exists());
    assert_eq!(bank.registry.open(&other), address);
    assert!(address.exists());
}

#[test]
fn the_safe_can_prepare_a_way_out() {
    let bank = Bank::open(SAFE);
    let env = &bank.env;
    let friend = Address::generate(env);
    let porthole = bank.account.porthole();
    let recovery = |silence| {
        Some(Recovery {
            address: friend.clone(),
            silence,
        })
    };
    // Nobody can change anything without an approval.
    assert!(bank.account.try_set_recovery(&recovery(1 << 30)).is_err());
    assert!(bank.account.try_set_porthole(&porthole).is_err());
    assert!(bank.account.try_recover(&porthole).is_err());

    let month = 30 * 24 * 60 * 60;
    let action = Action {
        contract: bank.account.address.clone(),
        function: Symbol::new(env, "set_recovery"),
        arguments: (recovery(month),).into_val(env),
    };
    let entry = bank.authorize(&action, 1, |payload| {
        bank.approve(&action, payload, &[OWNER_1, OWNER_2])
    });
    env.set_auths(&[entry]);
    bank.account.set_recovery(&recovery(month));
    assert_eq!(bank.account.recovery(), recovery(month));

    env.mock_all_auths();
    let too_short = Err(Ok(AccountError::SilenceTooShort));
    assert_eq!(
        bank.account.try_set_recovery(&recovery(month - 1)),
        too_short
    );
    let too_early = Err(Ok(AccountError::NoRecovery));
    assert_eq!(bank.account.try_recover(&porthole), too_early);
    env.ledger().set_timestamp(env.ledger().timestamp() + month);
    // Something that is not a Porthole would lock the account.
    assert!(bank.account.try_recover(&bank.xlm.address).is_err());
    bank.account.recover(&porthole);
    assert_eq!(env.auths()[0].0, friend);
}
