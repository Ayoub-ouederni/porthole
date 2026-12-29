//! The contract behind Ethereum's built-in cryptographic functions.

use soroban_sdk::{contractclient, Bytes, Env};

#[contractclient(name = "PrecompilesClient")]
pub trait Precompiles {
    /// Runs the precompile at address `id`. Returns its output, or `None` if it fails for a
    /// reason found without cryptography. Fails itself if a Stellar function rejects the input;
    /// [`rejection`] tells what that means.
    fn run(env: Env, id: u32, input: Bytes) -> Option<Bytes>;
}

/// What it means when Stellar's functions reject the input of a precompile.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rejection {
    /// The precompile succeeds and returns nothing.
    Empty,
    /// The precompile fails.
    Failure,
    /// Cannot happen: this precompile uses none of Stellar's functions. Whatever went wrong is
    /// not Ethereum's answer.
    Impossible,
}

pub fn rejection(id: u16) -> Rejection {
    match id {
        0x01 | 0x100 => Rejection::Empty,
        0x03 | 0x05 | 0x09 => Rejection::Impossible,
        _ => Rejection::Failure,
    }
}
