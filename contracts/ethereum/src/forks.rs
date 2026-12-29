//! Which fork each part of an update belongs to, without knowing when forks happen.
//!
//! The fork of a header decides the generalized indices of its proofs, and Gloas moved them
//! (EIP-7688). Glamsterdam's date on mainnet may change after this contract is deployed, so
//! `Config` holds no dates. An update names three forks instead: `signature_fork`,
//! `attested_fork` and `execution.fork` (that of the finalized header).
//!
//! **What a signature proves.** Validators sign the head block under the fork version of the
//! slot they sign at, which is not before the head's slot. A valid signature under fork `i`, by
//! the committee of period `p`, over a header of epoch `e` therefore proves that fork `i + 1` had
//! not started at epoch `e`, and that fork `i` had started by the end of period `p`, and by now
//! (one slot later, as the ledger's clock may lag).
//! `signature_slot` is not signed, so it only picks the committee.
//!
//! For each boundary between forks `i` and `i + 1` the client keeps two epochs, learned from
//! verified signatures and first from the checkpoint, whose fork the deployer vouches for:
//! - `before`: every epoch below it is before the boundary;
//! - `after`: every epoch from it on is after the boundary.
//!
//! A header below `before` must be claimed as fork `i` or older, a header from `after` on as
//! fork `i + 1` or newer, or the update fails with `WrongFork`. Forks may not increase from the
//! signature to the attested header to the finalized one, and may differ by one at most.
//!
//! **Between the two epochs**, a short window around a fork or a longer one if nobody updated the
//! client for a while, the claimed fork is accepted. A proof made with the indices of the other
//! fork cannot succeed without a SHA-256 or Keccak-256 preimage, because each index of one fork,
//! followed through the containers of the other (EIP-7495, EIP-7916), ends where no proof can:
//! - Fulu `BeaconState`, Gloas indices: 735 goes below the length chunk of
//!   `historical_summaries`, 2945 and 2946 below `deposit_requests_start_index`.
//! - Gloas `BeaconState`, Fulu indices: 169 ends on the chunk of `fork.current_version`, which is
//!   no header root. 87 ends on `hash(hash(body_root, 0), hash(0, 0))` of `latest_block_header`,
//!   which only a committee with an aggregate key of 48 zero bytes could match, and a compressed
//!   key has its top bit set. 86 is only read for the checkpoint, which is trusted anyway.
//! - Fulu `BeaconBlockBody`, 2856: below `deposits[10]`, an empty chunk since EIP-6110 or a
//!   SHA-256 node of a deposit proof, never 32 chosen bytes that could be a Keccak-256 hash.
//! - Gloas `BeaconBlockBody`, 812: below the `active_fields` chunk.
//!
//! `tests/forks.rs` walks these paths through the container definitions.

use porthole_types::{Config, EthereumError as Error};
use soroban_sdk::{contracttype, Vec};

/// More forks than any network has between two redeployments.
pub const MAX_FORKS: usize = 8;
/// No epoch is known to be after the boundary yet.
const UNKNOWN: u64 = u64::MAX;

#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Boundary {
    /// Every epoch below this one is before the boundary.
    pub before: u64,
    /// Every epoch from this one on is after the boundary.
    pub after: u64,
}

#[derive(Clone, Copy)]
pub struct Layout {
    pub version: [u8; 4],
    pub finalized_root: u32,
    pub current_committee: u32,
    pub next_committee: u32,
    pub block_hash: u32,
}

/// The forks named by one update, as positions in `Config::forks`.
pub struct Claim {
    pub signature: u32,
    pub attested: u32,
    pub finalized: u32,
}

/// What a verified signature tells about the forks.
pub struct Signed {
    pub fork: u32,
    pub header_epoch: u64,
    /// The latest epoch the signers can have signed at.
    pub by_epoch: u64,
}

#[derive(Clone)]
pub struct Forks {
    count: u32,
    layouts: [Layout; MAX_FORKS],
    bounds: [Boundary; MAX_FORKS - 1],
}

impl Forks {
    /// Reads the layouts of `config`, which must name between one and `MAX_FORKS` forks with
    /// distinct versions and indices below the root.
    pub fn new(config: &Config) -> Result<Self, Error> {
        let count = config.forks.len();
        if count == 0 || count as usize > MAX_FORKS {
            return Err(Error::InvalidConfig);
        }
        let empty = Layout {
            version: [0; 4],
            finalized_root: 0,
            current_committee: 0,
            next_committee: 0,
            block_hash: 0,
        };
        let mut layouts = [empty; MAX_FORKS];
        for (index, fork) in config.forks.iter().enumerate() {
            let layout = Layout {
                version: fork.version.to_array(),
                finalized_root: fork.finalized_root,
                current_committee: fork.current_committee,
                next_committee: fork.next_committee,
                block_hash: fork.block_hash,
            };
            let indices = [
                layout.finalized_root,
                layout.current_committee,
                layout.next_committee,
                layout.block_hash,
            ];
            if indices.iter().any(|&gindex| gindex < 2)
                || layouts[..index]
                    .iter()
                    .any(|other| other.version == layout.version)
            {
                return Err(Error::InvalidConfig);
            }
            layouts[index] = layout;
        }
        let bounds = [Boundary {
            before: 0,
            after: UNKNOWN,
        }; MAX_FORKS - 1];
        Ok(Forks {
            count,
            layouts,
            bounds,
        })
    }

    pub fn with_bounds(mut self, bounds: &Vec<Boundary>) -> Self {
        for (index, bound) in bounds.iter().enumerate() {
            self.bounds[index] = bound;
        }
        self
    }

    pub fn bounds(&self) -> &[Boundary] {
        &self.bounds[..self.count as usize - 1]
    }

    pub fn layout(&self, fork: u32) -> Result<Layout, Error> {
        if fork < self.count {
            Ok(self.layouts[fork as usize])
        } else {
            Err(Error::WrongFork)
        }
    }

    /// The deployer vouches that the checkpoint of `epoch` belongs to `fork`.
    pub fn start(&mut self, fork: u32, epoch: u64) -> Result<(), Error> {
        self.layout(fork)?;
        for (boundary, bound) in self.bounds[..self.count as usize - 1]
            .iter_mut()
            .enumerate()
        {
            if fork as usize > boundary {
                bound.after = epoch;
            } else {
                bound.before = epoch + 1;
            }
        }
        Ok(())
    }

    /// The forks once `signed` is verified, if the claimed forks agree with them.
    pub fn admit(
        &self,
        claim: &Claim,
        signed: &Signed,
        attested_epoch: u64,
        finalized_epoch: u64,
    ) -> Result<Forks, Error> {
        let Claim {
            signature,
            attested,
            finalized,
        } = *claim;
        if signature >= self.count
            || attested > signature
            || finalized > attested
            || signature - finalized > 1
        {
            return Err(Error::WrongFork);
        }
        let mut forks = self.clone();
        forks.learn(signed)?;
        forks.allows(attested, attested_epoch)?;
        forks.allows(finalized, finalized_epoch)?;
        Ok(forks)
    }

    fn learn(&mut self, signed: &Signed) -> Result<(), Error> {
        for (boundary, bound) in self.bounds[..self.count as usize - 1]
            .iter_mut()
            .enumerate()
        {
            if signed.fork as usize > boundary {
                bound.after = bound.after.min(signed.by_epoch);
            } else {
                bound.before = bound.before.max(signed.header_epoch + 1);
            }
            // An honest committee never signs both sides of a boundary in the wrong order.
            if bound.before > bound.after {
                return Err(Error::WrongFork);
            }
        }
        Ok(())
    }

    fn allows(&self, fork: u32, epoch: u64) -> Result<(), Error> {
        for (boundary, bound) in self.bounds().iter().enumerate() {
            let newer = fork as usize > boundary;
            if (epoch < bound.before && newer) || (epoch >= bound.after && !newer) {
                return Err(Error::WrongFork);
            }
        }
        Ok(())
    }

    /// Boundaries whose `after` epoch was unknown in `self` and is known in `other`: forks seen
    /// for the first time.
    pub fn first_seen<'a>(&'a self, other: &'a Forks) -> impl Iterator<Item = (u32, u64)> + 'a {
        self.bounds()
            .iter()
            .zip(other.bounds())
            .enumerate()
            .filter_map(|(boundary, (old, new))| {
                (old.after == UNKNOWN && new.after != UNKNOWN)
                    .then_some((boundary as u32 + 1, new.after))
            })
    }
}

#[cfg(test)]
mod tests {
    extern crate std;

    use super::*;
    use porthole_types::Fork;
    use soroban_sdk::testutils::EnvTestConfig;
    use soroban_sdk::{BytesN, Env};

    fn forks(count: u8) -> Forks {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        let mut list = Vec::new(&env);
        for version in 0..count {
            list.push_back(Fork {
                version: BytesN::from_array(&env, &[version, 0, 0, 0]),
                finalized_root: 2,
                current_committee: 2,
                next_committee: 3,
                block_hash: 2,
            });
        }
        let root = BytesN::from_array(&env, &[0; 32]);
        Forks::new(&Config {
            chain_id: 1,
            genesis_time: 0,
            genesis_validators_root: root,
            forks: list,
            max_age: 1,
        })
        .unwrap()
    }

    fn claim(signature: u32, attested: u32, finalized: u32) -> Claim {
        Claim {
            signature,
            attested,
            finalized,
        }
    }

    fn signed(fork: u32, header_epoch: u64, by_epoch: u64) -> Signed {
        Signed {
            fork,
            header_epoch,
            by_epoch,
        }
    }

    #[test]
    fn forks_do_not_grow_towards_the_finalized_header_and_differ_by_one_at_most() {
        let mut forks = forks(3);
        forks.start(0, 10).unwrap();
        for wrong in [
            claim(3, 3, 3),
            claim(0, 1, 0),
            claim(1, 1, 2),
            claim(2, 2, 0),
            claim(2, 1, 0),
        ] {
            assert_eq!(
                forks
                    .admit(&wrong, &signed(wrong.signature, 20, 20), 20, 19)
                    .err(),
                Some(Error::WrongFork)
            );
        }
        assert!(forks
            .admit(&claim(1, 0, 0), &signed(1, 20, 21), 20, 19)
            .is_ok());
        assert!(forks
            .admit(&claim(2, 2, 1), &signed(2, 20, 21), 20, 19)
            .is_ok());
    }

    #[test]
    fn signatures_close_in_on_a_boundary() {
        let mut forks = forks(2);
        forks.start(0, 10).unwrap();
        assert_eq!(
            forks.bounds(),
            [Boundary {
                before: 11,
                after: UNKNOWN
            }]
        );
        let forks = forks
            .admit(&claim(0, 0, 0), &signed(0, 20, 20), 20, 19)
            .unwrap();
        let forks = forks
            .admit(&claim(1, 1, 1), &signed(1, 30, 31), 30, 29)
            .unwrap();
        assert_eq!(
            forks.bounds(),
            [Boundary {
                before: 21,
                after: 31
            }]
        );
        assert_eq!(forks.first_seen(&forks).count(), 0);

        // Outside the window the fork is known; inside it, either claim stands.
        let any = signed(1, 0, 40);
        assert_eq!(
            forks.admit(&claim(1, 0, 0), &any, 31, 31).err(),
            Some(Error::WrongFork)
        );
        assert_eq!(
            forks.admit(&claim(1, 1, 1), &any, 25, 20).err(),
            Some(Error::WrongFork)
        );
        assert!(forks.admit(&claim(1, 0, 0), &any, 25, 25).is_ok());
        assert!(forks.admit(&claim(1, 1, 1), &any, 25, 25).is_ok());

        // An old fork signed after the new one was seen contradicts what was proven.
        assert_eq!(
            forks
                .admit(&claim(0, 0, 0), &signed(0, 40, 40), 40, 40)
                .err(),
            Some(Error::WrongFork)
        );
    }

    #[test]
    fn the_checkpoint_bounds_every_boundary() {
        let mut forks = forks(3);
        forks.start(1, 50).unwrap();
        assert_eq!(
            forks.bounds(),
            [
                Boundary {
                    before: 0,
                    after: 50
                },
                Boundary {
                    before: 51,
                    after: UNKNOWN
                }
            ]
        );
        let started = forks.clone();
        let later = forks
            .admit(&claim(2, 2, 2), &signed(2, 70, 71), 70, 70)
            .unwrap();
        assert_eq!(
            started.first_seen(&later).collect::<std::vec::Vec<_>>(),
            [(2, 71)]
        );
    }
}
