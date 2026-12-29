//! A Stellar account that belongs to a Safe on Ethereum.
//!
//! To every Stellar application this is an ordinary contract account: it holds tokens and signs
//! calls. Its signature is the approval of the Safe's owners, checked by the Safe's own code: the
//! account asks `isValidSignature`, and Porthole runs that on Ethereum's proven state. Owners who
//! join or leave the Safe on Ethereum therefore do so here too, without a transaction on Stellar.
//!
//! The owners do not sign a mere hash. They sign typed data (EIP-712) with a sentence for every
//! call, such as "Send 25 XLM to G...". This contract writes the sentences itself, from the calls
//! that are really about to happen, so nobody can show the owners one thing and do another. An
//! application that asks the Safe for the message can display them. A wallet that signs the
//! Safe's own message, `SafeMessage(bytes message)`, displays only the hash of all this.
#![no_std]

extern crate alloc;

mod message;
mod sentence;

use porthole_types::{Call, Outcome, PortholeClient, Proof, Update};
use soroban_sdk::auth::{Context, CustomAccountInterface};
use soroban_sdk::crypto::Hash;
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address,
    Bytes, BytesN, Env, Error, InvokeError, String, Vec,
};

/// How old Ethereum's state may be. Blocks become final after 13 to 20 minutes, so this cannot be
/// much less. An owner who was removed from the Safe can still sign for this long.
pub const MAX_AGE: u64 = 30 * 60;

/// Enough for a Safe with dozens of owners, and what Ethereum nodes allow a transaction.
const GAS: u64 = 1 << 24;

/// The account's signature, as Stellar calls it.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Approval {
    /// News for the light client. Empty if it is up to date.
    pub updates: Vec<Update>,
    /// The Ethereum block that the proof is about, or 0 for the newest.
    pub block: u64,
    /// What the Safe's code reads on Ethereum.
    pub proof: Proof,
    /// The owners' signatures, in the form the Safe wants them.
    pub signatures: Bytes,
    /// Assets the calls transfer, so that the sentences can name them.
    pub assets: Vec<Asset>,
}

/// An asset of a classic Stellar issuer. The address of its token contract follows from these two,
/// so a wrong name is noticed.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Asset {
    pub code: String,
    pub issuer: Address,
}

/// A way out if the Safe can no longer be asked, for example because Ethereum changed so much that
/// this version of Porthole does not understand it. Off unless the Safe itself turns it on.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Recovery {
    pub address: Address,
    /// Seconds without any approval after which `address` may act.
    pub silence: u64,
}

/// What the owners are asked to sign.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Request {
    pub network: String,
    /// One sentence for every call.
    pub actions: Vec<String>,
    /// EIP-712 hash of the message, which is what the Safe is asked about.
    pub hash: BytesN<32>,
}

#[contracttype]
enum Setting {
    Safe,
    Porthole,
    Recovery,
    LastApproval,
}

#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum AccountError {
    /// The Safe does not accept the signatures for these actions. The event `Refused` has its
    /// answer.
    NotApproved = 201,
    /// This account only calls contracts; it does not deploy any.
    UnsupportedAction = 202,
    /// An argument cannot be shown to the owners.
    UnreadableAction = 203,
    /// There is no recovery address, or the last approval is not long enough ago.
    NoRecovery = 204,
    /// The recovery would be possible right away.
    SilenceTooShort = 205,
}

/// The Safe's answer when it does not approve. Shows up in simulations.
#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refused {
    pub outcome: Outcome,
    pub data: Bytes,
}

#[contract]
pub struct SafeAccount;

#[contractimpl]
impl CustomAccountInterface for SafeAccount {
    type Signature = Approval;
    type Error = AccountError;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signature: Approval,
        auth_contexts: Vec<Context>,
    ) -> Result<(), AccountError> {
        let request = Self::request(
            env.clone(),
            signature_payload.to_bytes(),
            auth_contexts,
            signature.assets,
        )?;
        let call = Call {
            from: BytesN::from_array(&env, &[0; 20]),
            to: Self::safe(env.clone()),
            data: message::is_valid_signature(&env, &request.hash, &signature.signatures),
            gas: GAS,
        };
        let answer = PortholeClient::new(&env, &Self::porthole(env.clone())).try_update_and_call(
            &signature.updates,
            &signature.block,
            &call,
            &signature.proof,
            &MAX_AGE,
        );
        let answer = match answer {
            Ok(Ok(answer)) => answer,
            // Whatever is wrong with the proof or the update has a name. Keep it.
            Err(Ok(error)) => panic_with_error!(&env, error),
            Err(Err(InvokeError::Contract(code))) => {
                panic_with_error!(&env, Error::from_contract_error(code))
            }
            _ => panic!("Porthole failed"),
        };
        if answer.outcome != Outcome::Returned || !message::is_approval(&answer.data) {
            Refused {
                outcome: answer.outcome,
                data: answer.data,
            }
            .publish(&env);
            return Err(AccountError::NotApproved);
        }
        let now = env.ledger().timestamp();
        env.storage().instance().set(&Setting::LastApproval, &now);
        // Only what this account stores. Its code belongs to all accounts, and rent for that would
        // be a surprise to whoever sends this payment.
        env.deployer().extend_ttl_for_contract_instance(
            env.current_contract_address(),
            env.storage().max_ttl() / 2,
            env.storage().max_ttl(),
        );
        Ok(())
    }
}

#[contractimpl]
impl SafeAccount {
    pub fn __constructor(env: Env, safe: BytesN<20>, porthole: Address) {
        let settings = env.storage().instance();
        settings.set(&Setting::Safe, &safe);
        settings.set(&Setting::Porthole, &porthole);
        settings.set(&Setting::LastApproval, &env.ledger().timestamp());
    }

    /// What the owners must sign to approve `calls`. `payload` is the hash Stellar wants signed;
    /// it covers a number that is used only once, an expiry and every detail of the calls.
    pub fn request(
        env: Env,
        payload: BytesN<32>,
        calls: Vec<Context>,
        assets: Vec<Asset>,
    ) -> Result<Request, AccountError> {
        let account = env.current_contract_address();
        let network = message::network_name(&env);
        let mut actions = Vec::new(&env);
        for call in calls {
            let Context::Contract(call) = call else {
                return Err(AccountError::UnsupportedAction);
            };
            actions.push_back(sentence::describe(&env, &account, &call, &assets)?);
        }
        let chain_id = PortholeClient::new(&env, &Self::porthole(env.clone())).chain_id();
        let hash = message::hash(&env, chain_id, &network, &account, &actions, &payload);
        Ok(Request {
            network,
            actions,
            hash,
        })
    }

    /// Address of the Safe on Ethereum. It never changes.
    pub fn safe(env: Env) -> BytesN<20> {
        setting(&env, &Setting::Safe)
    }

    /// The contract that answers for Ethereum.
    pub fn porthole(env: Env) -> Address {
        setting(&env, &Setting::Porthole)
    }

    pub fn recovery(env: Env) -> Option<Recovery> {
        env.storage().instance().get(&Setting::Recovery)
    }

    /// Moves to another version of Porthole, for example before a change of Ethereum that this
    /// one does not know. Needs the Safe's approval.
    pub fn set_porthole(env: Env, porthole: Address) {
        env.current_contract_address().require_auth();
        replace_porthole(&env, &porthole);
    }

    /// Chooses who may act after a long silence, or nobody. Needs the Safe's approval.
    pub fn set_recovery(env: Env, recovery: Option<Recovery>) -> Result<(), AccountError> {
        env.current_contract_address().require_auth();
        match recovery {
            Some(recovery) if recovery.silence < MIN_SILENCE => {
                return Err(AccountError::SilenceTooShort)
            }
            Some(recovery) => env.storage().instance().set(&Setting::Recovery, &recovery),
            None => env.storage().instance().remove(&Setting::Recovery),
        }
        Ok(())
    }

    /// Lets the recovery address choose another Porthole after the silence. That gives it full
    /// control of the account, so it should be as trustworthy as the Safe.
    pub fn recover(env: Env, porthole: Address) -> Result<(), AccountError> {
        let recovery = Self::recovery(env.clone()).ok_or(AccountError::NoRecovery)?;
        recovery.address.require_auth();
        let last_approval: u64 = setting(&env, &Setting::LastApproval);
        let silence = env.ledger().timestamp().saturating_sub(last_approval);
        if silence < recovery.silence {
            return Err(AccountError::NoRecovery);
        }
        replace_porthole(&env, &porthole);
        Ok(())
    }
}

/// Thirty days.
pub const MIN_SILENCE: u64 = 30 * 24 * 60 * 60;

/// Checks that there is a working Porthole at the address, because a mistake here would lock the
/// account.
fn replace_porthole(env: &Env, porthole: &Address) {
    PortholeClient::new(env, porthole).latest();
    env.storage().instance().set(&Setting::Porthole, porthole);
}

fn setting<T: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(env: &Env, key: &Setting) -> T {
    match env.storage().instance().get(key) {
        Some(value) => value,
        None => panic!("the constructor sets everything"),
    }
}
