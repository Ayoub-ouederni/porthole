//! What the programs in `bin/` share. They check `porthole-evm` and the contracts around it:
//!
//! - `official`: Ethereum's own state tests.
//! - `random`: random programs, compared with revm.
//! - `recorded`: recorded calls to real contracts, on the compiled Stellar contracts.

pub mod host;
pub mod json;
pub mod recording;
