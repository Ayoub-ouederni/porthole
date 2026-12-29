//! The sync committee's BLS signature, and the checks that keep malformed points away from the
//! host, which traps on them instead of returning an error.

use crate::ssz::{self, Root};
use porthole_types::{AbsentKey, Committee, EthereumError as Error};
use soroban_sdk::crypto::bls12_381::{Bls12381G1Affine, Bls12381G2Affine};
use soroban_sdk::{vec, Bytes, BytesN, Env, Vec};

pub const COMMITTEE_SIZE: u32 = 512;
/// Two thirds of the committee, rounded up.
pub const MIN_SIGNERS: u32 = (COMMITTEE_SIZE * 2).div_ceil(3);

const DST: &[u8] = b"BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_";
const FLAGS: u8 = 0b1110_0000;
const COMPRESSED: u8 = 0b1000_0000;
const INFINITY: u8 = 0b0100_0000;
const LARGER_Y: u8 = 0b0010_0000;

/// The field modulus `p` of BLS12-381.
const P: [u8; 48] = [
    0x1a, 0x01, 0x11, 0xea, 0x39, 0x7f, 0xe6, 0x9a, 0x4b, 0x1b, 0xa7, 0xb6, 0x43, 0x4b, 0xac, 0xd7,
    0x64, 0x77, 0x4b, 0x84, 0xf3, 0x85, 0x12, 0xbf, 0x67, 0x30, 0xd2, 0xa0, 0xf6, 0xb0, 0xf6, 0x24,
    0x1e, 0xab, 0xff, 0xfe, 0xb1, 0x53, 0xff, 0xff, 0xb9, 0xfe, 0xff, 0xff, 0xff, 0xff, 0xaa, 0xab,
];
/// `(p - 1) / 2`: a `y` above it is the larger of the two roots.
const HALF_P: [u8; 48] = [
    0x0d, 0x00, 0x88, 0xf5, 0x1c, 0xbf, 0xf3, 0x4d, 0x25, 0x8d, 0xd3, 0xdb, 0x21, 0xa5, 0xd6, 0x6b,
    0xb2, 0x3b, 0xa5, 0xc2, 0x79, 0xc2, 0x89, 0x5f, 0xb3, 0x98, 0x69, 0x50, 0x7b, 0x58, 0x7b, 0x12,
    0x0f, 0x55, 0xff, 0xff, 0x58, 0xa9, 0xff, 0xff, 0xdc, 0xff, 0x7f, 0xff, 0xff, 0xff, 0xd5, 0x55,
];
/// The negated generator of G1, uncompressed.
pub const NEG_G1: [u8; 96] = [
    0x17, 0xf1, 0xd3, 0xa7, 0x31, 0x97, 0xd7, 0x94, 0x26, 0x95, 0x63, 0x8c, 0x4f, 0xa9, 0xac, 0x0f,
    0xc3, 0x68, 0x8c, 0x4f, 0x97, 0x74, 0xb9, 0x05, 0xa1, 0x4e, 0x3a, 0x3f, 0x17, 0x1b, 0xac, 0x58,
    0x6c, 0x55, 0xe8, 0x3f, 0xf9, 0x7a, 0x1a, 0xef, 0xfb, 0x3a, 0xf0, 0x0a, 0xdb, 0x22, 0xc6, 0xbb,
    0x11, 0x4d, 0x1d, 0x68, 0x55, 0xd5, 0x45, 0xa8, 0xaa, 0x7d, 0x76, 0xc8, 0xcf, 0x2e, 0x21, 0xf2,
    0x67, 0x81, 0x6a, 0xef, 0x1d, 0xb5, 0x07, 0xc9, 0x66, 0x55, 0xb9, 0xd5, 0xca, 0xac, 0x42, 0x36,
    0x4e, 0x6f, 0x38, 0xba, 0x0e, 0xcb, 0x75, 0x1b, 0xad, 0x54, 0xdc, 0xd6, 0xb9, 0x39, 0xc2, 0xca,
];

/// Whether the host takes the point without trapping: no flags, so not the point at infinity,
/// and every coordinate below `p`.
fn well_formed(point: &[u8]) -> bool {
    point[0] & FLAGS == 0
        && point
            .as_chunks::<48>()
            .0
            .iter()
            .all(|coordinate| coordinate < &P)
}

/// Ethereum's compressed form of a G1 point: `x` with the compression flag, and a flag if `y`
/// is the larger of its two possible values.
pub fn compress(point: &[u8; 96]) -> [u8; 48] {
    let mut compressed = [0; 48];
    compressed.copy_from_slice(&point[..48]);
    compressed[0] |= if point[48..] > HALF_P[..] {
        COMPRESSED | LARGER_Y
    } else {
        COMPRESSED
    };
    compressed
}

/// A G1 point on the curve, with its compressed form. `x` and the sign of `y` leave one point,
/// so a key whose compressed form Ethereum committed to is that exact key.
pub fn checked_key(env: &Env, key: &BytesN<96>) -> Option<(Bls12381G1Affine, [u8; 48])> {
    let bytes = key.to_array();
    if !well_formed(&bytes) {
        return None;
    }
    let point = Bls12381G1Affine::from_bytes(key.clone());
    env.crypto()
        .bls12_381()
        .g1_is_on_curve(&point)
        .then(|| (point, compress(&bytes)))
}

/// The root a committee has in `BeaconState`, if its aggregate key is a point the host can use.
pub fn committee_root(env: &Env, committee: &Committee) -> Option<Root> {
    let (_, aggregate) = checked_key(env, &committee.aggregate)?;
    Some(ssz::committee_root(
        env,
        &committee.keys_root.to_array(),
        &aggregate,
    ))
}

fn checked_signature(env: &Env, signature: &BytesN<192>) -> Option<Bls12381G2Affine> {
    if !well_formed(&signature.to_array()) {
        return None;
    }
    let point = Bls12381G2Affine::from_bytes(signature.clone());
    let bls = env.crypto().bls12_381();
    // The subgroup check would trap on a point off the curve.
    (bls.g2_is_on_curve(&point) && bls.g2_is_in_subgroup(&point)).then_some(point)
}

/// Checks that the members whose bit is set signed `signing_root`, and returns how many they are.
pub fn verify(
    env: &Env,
    committee: &Committee,
    participation: &BytesN<64>,
    absent: &Vec<AbsentKey>,
    signing_root: &Root,
    signature: &BytesN<192>,
) -> Result<u32, Error> {
    let bits = participation.to_array();
    let signers: u32 = bits.iter().map(|byte| byte.count_ones()).sum();
    if signers < MIN_SIGNERS {
        return Err(Error::NotEnoughSigners);
    }
    if absent.len() != COMMITTEE_SIZE - signers {
        return Err(Error::BadAbsentKey);
    }
    let signature = checked_signature(env, signature).ok_or(Error::BadSignature)?;
    let key = signers_key(env, committee, &bits, absent)?;
    let bls = env.crypto().bls12_381();
    let message = bls.hash_to_g2(
        &Bytes::from_array(env, signing_root),
        &Bytes::from_slice(env, DST),
    );
    let generator = Bls12381G1Affine::from_array(env, &NEG_G1);
    if bls.pairing_check(vec![env, key, generator], vec![env, message, signature]) {
        Ok(signers)
    } else {
        Err(Error::BadSignature)
    }
}

/// The committee's aggregate key minus the keys of the members that did not sign.
fn signers_key(
    env: &Env,
    committee: &Committee,
    bits: &[u8; 64],
    absent: &Vec<AbsentKey>,
) -> Result<Bls12381G1Affine, Error> {
    let bls = env.crypto().bls12_381();
    let keys_root = committee.keys_root.to_array();
    let mut sum: Option<Bls12381G1Affine> = None;
    let mut next = 0;
    for position in 0..COMMITTEE_SIZE {
        if (bits[(position / 8) as usize] >> (position % 8)) & 1 == 1 {
            continue;
        }
        let member = absent
            .try_get(next)
            .ok()
            .flatten()
            .ok_or(Error::BadAbsentKey)?;
        next += 1;
        let key = absent_key(env, &member, position, &keys_root).ok_or(Error::BadAbsentKey)?;
        sum = Some(match sum {
            Some(sum) => bls.g1_add(&sum, &key),
            None => key,
        });
    }
    let aggregate = Bls12381G1Affine::from_bytes(committee.aggregate.clone());
    let key = match sum {
        Some(sum) => subtract(env, &aggregate, &sum),
        None => aggregate,
    };
    // An aggregate of real keys is never the point at infinity, and signing with it is trivial.
    if key.to_array()[0] & INFINITY != 0 {
        return Err(Error::BadSignature);
    }
    Ok(key)
}

fn absent_key(
    env: &Env,
    member: &AbsentKey,
    position: u32,
    keys_root: &Root,
) -> Option<Bls12381G1Affine> {
    let (point, compressed) = checked_key(env, &member.key)?;
    let leaf = ssz::key_root(env, &compressed);
    let root = ssz::walk(
        env,
        leaf,
        &member.branch.to_array(),
        COMMITTEE_SIZE + position,
    );
    (root == *keys_root).then_some(point)
}

fn subtract(env: &Env, from: &Bls12381G1Affine, point: &Bls12381G1Affine) -> Bls12381G1Affine {
    let bytes = point.to_array();
    if bytes[0] & INFINITY != 0 {
        return from.clone();
    }
    let negated = Bls12381G1Affine::from_array(env, &negate(&bytes));
    env.crypto().bls12_381().g1_add(from, &negated)
}

/// `(x, p - y)` for a point other than the point at infinity. G1 has no point with `y = 0`.
fn negate(point: &[u8; 96]) -> [u8; 96] {
    let mut negated = *point;
    let mut borrow = false;
    for index in (0..48).rev() {
        let (difference, under) = P[index].overflowing_sub(point[48 + index]);
        let (difference, under_again) = difference.overflowing_sub(borrow as u8);
        negated[48 + index] = difference;
        borrow = under || under_again;
    }
    negated
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The well-known generator of G1.
    const G1_Y: [u8; 48] = [
        0x08, 0xb3, 0xf4, 0x81, 0xe3, 0xaa, 0xa0, 0xf1, 0xa0, 0x9e, 0x30, 0xed, 0x74, 0x1d, 0x8a,
        0xe4, 0xfc, 0xf5, 0xe0, 0x95, 0xd5, 0xd0, 0x0a, 0xf6, 0x00, 0xdb, 0x18, 0xcb, 0x2c, 0x04,
        0xb3, 0xed, 0xd0, 0x3c, 0xc7, 0x44, 0xa2, 0x88, 0x8a, 0xe4, 0x0c, 0xaa, 0x23, 0x29, 0x46,
        0xc5, 0xe7, 0xe1,
    ];

    #[test]
    fn negating_twice_gives_the_point_back() {
        let mut generator = NEG_G1;
        generator[48..].copy_from_slice(&G1_Y);
        assert_eq!(negate(&generator), NEG_G1);
        assert_eq!(negate(&NEG_G1), generator);
    }

    #[test]
    fn the_generator_compresses_as_in_ethereum() {
        // The compressed generator starts 0x97f1d3a7: compression flag, smaller y.
        assert_eq!(compress(&NEG_G1)[..4], [0xb7, 0xf1, 0xd3, 0xa7]);
        let mut generator = NEG_G1;
        generator[48..].copy_from_slice(&G1_Y);
        assert_eq!(compress(&generator)[..4], [0x97, 0xf1, 0xd3, 0xa7]);
    }

    #[test]
    fn malformed_points_never_reach_the_host() {
        let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        assert!(well_formed(&NEG_G1));
        let mut flagged = NEG_G1;
        flagged[0] |= COMPRESSED;
        assert!(!well_formed(&flagged));
        let mut too_large = NEG_G1;
        too_large[48..].copy_from_slice(&P);
        assert!(!well_formed(&too_large));
        let mut off_curve = NEG_G1;
        off_curve[95] ^= 1;
        assert!(checked_key(&env, &BytesN::from_array(&env, &off_curve)).is_none());
        assert!(checked_key(&env, &BytesN::from_array(&env, &NEG_G1)).is_some());
    }
}
