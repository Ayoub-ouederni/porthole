//! The curve of EIP-2537, and the proof check of blobs (EIP-4844) that builds on it.
//!
//! Ethereum and Stellar write points differently. Ethereum pads every coordinate to 64 bytes,
//! writes the point at infinity as zeros and the real part of a coordinate in G2 first. Stellar
//! uses 48 bytes, marks infinity with a flag and puts the imaginary part first.

use crate::{boolean, modexp, read};
use alloc::vec::Vec;
use ruint::{aliases::U256 as Word, uint};
use soroban_sdk::crypto::bls12_381::{
    Bls12381Fp, Bls12381Fp2, Bls12381Fr, Bls12381G1Affine, Bls12381G2Affine,
};
use soroban_sdk::{Bytes, BytesN, Env, U256};

/// Bytes of a coordinate, without and with Ethereum's padding.
const FP: usize = 48;
const PADDED: usize = 64;

/// Marks the point at infinity in Stellar's encoding.
const INFINITY: u8 = 0x40;

const MODULUS: [u8; FP] = [
    0x1a, 0x01, 0x11, 0xea, 0x39, 0x7f, 0xe6, 0x9a, 0x4b, 0x1b, 0xa7, 0xb6, 0x43, 0x4b, 0xac, 0xd7,
    0x64, 0x77, 0x4b, 0x84, 0xf3, 0x85, 0x12, 0xbf, 0x67, 0x30, 0xd2, 0xa0, 0xf6, 0xb0, 0xf6, 0x24,
    0x1e, 0xab, 0xff, 0xfe, 0xb1, 0x53, 0xff, 0xff, 0xb9, 0xfe, 0xff, 0xff, 0xff, 0xff, 0xaa, 0xab,
];

/// Reads `N / 48` coordinates in the given order. `None` if one is not below the modulus, which
/// also keeps input from setting Stellar's flags.
fn coordinates<const N: usize>(input: &[u8], order: &[usize]) -> Option<[u8; N]> {
    let mut output = [0; N];
    for (target, source) in output.chunks_mut(FP).zip(order) {
        let field: [u8; PADDED] = read(input, source * PADDED);
        let (padding, value) = field.split_at(PADDED - FP);
        if padding.iter().any(|byte| *byte != 0) || *value >= MODULUS[..] {
            return None;
        }
        target.copy_from_slice(value);
    }
    Some(output)
}

/// The inverse of [`coordinates`].
fn padded(point: &[u8], order: &[usize]) -> Vec<u8> {
    let mut output = alloc::vec![0; order.len() * PADDED];
    for (field, source) in output.chunks_mut(PADDED).zip(order) {
        field[PADDED - FP..].copy_from_slice(&point[source * FP..(source + 1) * FP]);
    }
    if point[0] & INFINITY != 0 {
        output.fill(0);
    }
    output
}

fn with_infinity<const N: usize>(mut point: [u8; N]) -> [u8; N] {
    if point.iter().all(|byte| *byte == 0) {
        point[0] = INFINITY;
    }
    point
}

const G1: [usize; 2] = [0, 1];
const G2: [usize; 4] = [1, 0, 3, 2];
const G1_LENGTH: usize = 2 * PADDED;
const G2_LENGTH: usize = 4 * PADDED;

fn g1(env: &Env, input: &[u8], offset: usize) -> Option<Bls12381G1Affine> {
    let point = with_infinity(coordinates::<96>(&input[offset..], &G1)?);
    Some(Bls12381G1Affine::from_bytes(BytesN::from_array(
        env, &point,
    )))
}

fn g2(env: &Env, input: &[u8], offset: usize) -> Option<Bls12381G2Affine> {
    let point = with_infinity(coordinates::<192>(&input[offset..], &G2)?);
    Some(Bls12381G2Affine::from_bytes(BytesN::from_array(
        env, &point,
    )))
}

/// Stellar reduces it modulo the order of the group.
fn scalar(env: &Env, bytes: &[u8; 32]) -> Bls12381Fr {
    Bls12381Fr::from_u256(U256::from_be_bytes(env, &Bytes::from_array(env, bytes)))
}

/// Whether the input is at least one and only whole items of this size.
fn has_items(input: &[u8], size: usize) -> Option<()> {
    (!input.is_empty() && input.len().is_multiple_of(size)).then_some(())
}

fn has_length(input: &[u8], length: usize) -> Option<()> {
    (input.len() == length).then_some(())
}

pub fn g1_add(env: &Env, input: &[u8]) -> Option<Vec<u8>> {
    has_length(input, 2 * G1_LENGTH)?;
    let (a, b) = (g1(env, input, 0)?, g1(env, input, G1_LENGTH)?);
    let sum = env.crypto().bls12_381().g1_add(&a, &b);
    Some(padded(&sum.to_array(), &G1))
}

pub fn g2_add(env: &Env, input: &[u8]) -> Option<Vec<u8>> {
    has_length(input, 2 * G2_LENGTH)?;
    let (a, b) = (g2(env, input, 0)?, g2(env, input, G2_LENGTH)?);
    let sum = env.crypto().bls12_381().g2_add(&a, &b);
    Some(padded(&sum.to_array(), &G2))
}

pub fn g1_msm(env: &Env, input: &[u8]) -> Option<Vec<u8>> {
    has_items(input, G1_LENGTH + 32)?;
    let mut points = soroban_sdk::Vec::new(env);
    let mut scalars = soroban_sdk::Vec::new(env);
    for item in input.chunks(G1_LENGTH + 32) {
        points.push_back(g1(env, item, 0)?);
        scalars.push_back(scalar(env, &read(item, G1_LENGTH)));
    }
    let sum = env.crypto().bls12_381().g1_msm(points, scalars);
    Some(padded(&sum.to_array(), &G1))
}

pub fn g2_msm(env: &Env, input: &[u8]) -> Option<Vec<u8>> {
    has_items(input, G2_LENGTH + 32)?;
    let mut points = soroban_sdk::Vec::new(env);
    let mut scalars = soroban_sdk::Vec::new(env);
    for item in input.chunks(G2_LENGTH + 32) {
        points.push_back(g2(env, item, 0)?);
        scalars.push_back(scalar(env, &read(item, G2_LENGTH)));
    }
    let sum = env.crypto().bls12_381().g2_msm(points, scalars);
    Some(padded(&sum.to_array(), &G2))
}

pub fn pairing(env: &Env, input: &[u8]) -> Option<Vec<u8>> {
    has_items(input, G1_LENGTH + G2_LENGTH)?;
    let mut left = soroban_sdk::Vec::new(env);
    let mut right = soroban_sdk::Vec::new(env);
    for pair in input.chunks(G1_LENGTH + G2_LENGTH) {
        left.push_back(g1(env, pair, 0)?);
        right.push_back(g2(env, pair, G1_LENGTH)?);
    }
    Some(boolean(env.crypto().bls12_381().pairing_check(left, right)))
}

/// A few elements map to infinity. For those Stellar divides by zero and returns the coordinates
/// (0, 0), which are not on the curve.
pub fn map_to_g1(env: &Env, input: &[u8]) -> Option<Vec<u8>> {
    has_length(input, PADDED)?;
    let element = BytesN::from_array(env, &coordinates::<48>(input, &[0])?);
    let curve = env.crypto().bls12_381();
    let point = curve.map_fp_to_g1(&Bls12381Fp::from_bytes(element));
    if point.to_array() == [0; 96] {
        return Some(alloc::vec![0; 2 * PADDED]);
    }
    let point = clear_cofactor(point, &G1_COFACTOR, |a, b| curve.g1_add(a, b));
    Some(padded(&point.to_array(), &G1))
}

pub fn map_to_g2(env: &Env, input: &[u8]) -> Option<Vec<u8>> {
    has_length(input, 2 * PADDED)?;
    let element = BytesN::from_array(env, &coordinates::<96>(input, &[1, 0])?);
    let curve = env.crypto().bls12_381();
    let point = curve.map_fp2_to_g2(&Bls12381Fp2::from_bytes(element));
    if point.to_array() == [0; 192] {
        return Some(alloc::vec![0; 4 * PADDED]);
    }
    let point = clear_cofactor(point, &G2_COFACTOR, |a, b| curve.g2_add(a, b));
    Some(padded(&point.to_array(), &G2))
}

/// Moves a point into the subgroup, the last step of RFC 9380, which Stellar leaves out. Its
/// multiplication refuses points outside the subgroup, so this adds instead.
fn clear_cofactor<P: Clone>(point: P, cofactor: &[u8], add: impl Fn(&P, &P) -> P) -> P {
    let bits = cofactor
        .iter()
        .flat_map(|byte| (0..8).rev().map(move |bit| byte >> bit & 1));
    let mut sum = point.clone();
    // The first bit is the point itself.
    for bit in bits.skip_while(|bit| *bit == 0).skip(1) {
        sum = add(&sum, &sum);
        if bit == 1 {
            sum = add(&sum, &point);
        }
    }
    sum
}

/// `h_eff` in RFC 9380, 8.8.1 and 8.8.2.
const G1_COFACTOR: [u8; 8] = [0xd2, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01];
const G2_COFACTOR: [u8; 80] = [
    0x0b, 0xc6, 0x9f, 0x08, 0xf2, 0xee, 0x75, 0xb3, 0x58, 0x4c, 0x6a, 0x0e, 0xa9, 0x1b, 0x35, 0x28,
    0x88, 0xe2, 0xa8, 0xe9, 0x14, 0x5a, 0xd7, 0x68, 0x99, 0x86, 0xff, 0x03, 0x15, 0x08, 0xff, 0xe1,
    0x32, 0x9c, 0x2f, 0x17, 0x87, 0x31, 0xdb, 0x95, 0x6d, 0x82, 0xbf, 0x01, 0x5d, 0x12, 0x12, 0xb0,
    0x2e, 0xc0, 0xec, 0x69, 0xd7, 0x47, 0x7c, 0x1a, 0xe9, 0x54, 0xcb, 0xc0, 0x66, 0x89, 0xf6, 0xa3,
    0x59, 0x89, 0x4c, 0x0a, 0xde, 0xbb, 0xf6, 0xb4, 0xe8, 0x02, 0x00, 0x05, 0xaa, 0xa9, 0x55, 0x51,
];

uint! {
    /// Order of both groups.
    const ORDER: Word = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001_U256;
}

/// The generator of G1.
const GENERATOR: [u8; 96] = [
    0x17, 0xf1, 0xd3, 0xa7, 0x31, 0x97, 0xd7, 0x94, 0x26, 0x95, 0x63, 0x8c, 0x4f, 0xa9, 0xac, 0x0f,
    0xc3, 0x68, 0x8c, 0x4f, 0x97, 0x74, 0xb9, 0x05, 0xa1, 0x4e, 0x3a, 0x3f, 0x17, 0x1b, 0xac, 0x58,
    0x6c, 0x55, 0xe8, 0x3f, 0xf9, 0x7a, 0x1a, 0xef, 0xfb, 0x3a, 0xf0, 0x0a, 0xdb, 0x22, 0xc6, 0xbb,
    0x08, 0xb3, 0xf4, 0x81, 0xe3, 0xaa, 0xa0, 0xf1, 0xa0, 0x9e, 0x30, 0xed, 0x74, 0x1d, 0x8a, 0xe4,
    0xfc, 0xf5, 0xe0, 0x95, 0xd5, 0xd0, 0x0a, 0xf6, 0x00, 0xdb, 0x18, 0xcb, 0x2c, 0x04, 0xb3, 0xed,
    0xd0, 0x3c, 0xc7, 0x44, 0xa2, 0x88, 0x8a, 0xe4, 0x0c, 0xaa, 0x23, 0x29, 0x46, 0xc5, 0xe7, 0xe1,
];

/// The negated generator of G2.
const MINUS_GENERATOR_2: [u8; 192] = [
    0x13, 0xe0, 0x2b, 0x60, 0x52, 0x71, 0x9f, 0x60, 0x7d, 0xac, 0xd3, 0xa0, 0x88, 0x27, 0x4f, 0x65,
    0x59, 0x6b, 0xd0, 0xd0, 0x99, 0x20, 0xb6, 0x1a, 0xb5, 0xda, 0x61, 0xbb, 0xdc, 0x7f, 0x50, 0x49,
    0x33, 0x4c, 0xf1, 0x12, 0x13, 0x94, 0x5d, 0x57, 0xe5, 0xac, 0x7d, 0x05, 0x5d, 0x04, 0x2b, 0x7e,
    0x02, 0x4a, 0xa2, 0xb2, 0xf0, 0x8f, 0x0a, 0x91, 0x26, 0x08, 0x05, 0x27, 0x2d, 0xc5, 0x10, 0x51,
    0xc6, 0xe4, 0x7a, 0xd4, 0xfa, 0x40, 0x3b, 0x02, 0xb4, 0x51, 0x0b, 0x64, 0x7a, 0xe3, 0xd1, 0x77,
    0x0b, 0xac, 0x03, 0x26, 0xa8, 0x05, 0xbb, 0xef, 0xd4, 0x80, 0x56, 0xc8, 0xc1, 0x21, 0xbd, 0xb8,
    0x13, 0xfa, 0x4d, 0x4a, 0x0a, 0xd8, 0xb1, 0xce, 0x18, 0x6e, 0xd5, 0x06, 0x17, 0x89, 0x21, 0x3d,
    0x99, 0x39, 0x23, 0x06, 0x6d, 0xdd, 0xaf, 0x10, 0x40, 0xbc, 0x3f, 0xf5, 0x9f, 0x82, 0x5c, 0x78,
    0xdf, 0x74, 0xf2, 0xd7, 0x54, 0x67, 0xe2, 0x5e, 0x0f, 0x55, 0xf8, 0xa0, 0x0f, 0xa0, 0x30, 0xed,
    0x0d, 0x1b, 0x3c, 0xc2, 0xc7, 0x02, 0x78, 0x88, 0xbe, 0x51, 0xd9, 0xef, 0x69, 0x1d, 0x77, 0xbc,
    0xb6, 0x79, 0xaf, 0xda, 0x66, 0xc7, 0x3f, 0x17, 0xf9, 0xee, 0x38, 0x37, 0xa5, 0x50, 0x24, 0xf7,
    0x8c, 0x71, 0x36, 0x32, 0x75, 0xa7, 0x5d, 0x75, 0xd8, 0x6b, 0xab, 0x79, 0xf7, 0x47, 0x82, 0xaa,
];

/// The secret point of Ethereum's trusted setup times the generator of G2, from
/// <https://github.com/ethereum/consensus-specs/tree/master/presets/mainnet/trusted_setups>.
const TAU: [u8; 192] = [
    0x15, 0xbf, 0xd7, 0xdd, 0x8c, 0xde, 0xb1, 0x28, 0x84, 0x3b, 0xc2, 0x87, 0x23, 0x0a, 0xf3, 0x89,
    0x26, 0x18, 0x70, 0x75, 0xcb, 0xfb, 0xef, 0xa8, 0x10, 0x09, 0xa2, 0xce, 0x61, 0x5a, 0xc5, 0x3d,
    0x29, 0x14, 0xe5, 0x87, 0x0c, 0xb4, 0x52, 0xd2, 0xaf, 0xaa, 0xab, 0x24, 0xf3, 0x49, 0x9f, 0x72,
    0x18, 0x5c, 0xbf, 0xee, 0x53, 0x49, 0x27, 0x14, 0x73, 0x44, 0x29, 0xb7, 0xb3, 0x86, 0x08, 0xe2,
    0x39, 0x26, 0xc9, 0x11, 0xcc, 0xec, 0xea, 0xc9, 0xa3, 0x68, 0x51, 0x47, 0x7b, 0xa4, 0xc6, 0x0b,
    0x08, 0x70, 0x41, 0xde, 0x62, 0x10, 0x00, 0xed, 0xc9, 0x8e, 0xda, 0xda, 0x20, 0xc1, 0xde, 0xf2,
    0x16, 0x66, 0xc5, 0x4b, 0x0a, 0x32, 0x52, 0x95, 0x03, 0x43, 0x2f, 0xca, 0xe0, 0x18, 0x1b, 0x4b,
    0xef, 0x79, 0xde, 0x09, 0xfc, 0x63, 0x67, 0x1f, 0xda, 0x5e, 0xd1, 0xba, 0x9b, 0xfa, 0x07, 0x89,
    0x94, 0x95, 0x34, 0x6f, 0x3d, 0x7a, 0xc9, 0xcd, 0x23, 0x04, 0x8e, 0xf3, 0x0d, 0x0a, 0x15, 0x4f,
    0x01, 0x43, 0x53, 0xbd, 0xb9, 0x6b, 0x62, 0x6d, 0xd7, 0xd5, 0xee, 0x85, 0x99, 0xd1, 0xfc, 0xa2,
    0x13, 0x15, 0x69, 0x49, 0x0e, 0x28, 0xde, 0x18, 0xe8, 0x24, 0x51, 0xa4, 0x96, 0xa9, 0xc9, 0x79,
    0x4c, 0xe2, 0x6d, 0x10, 0x59, 0x41, 0xf3, 0x83, 0xee, 0x68, 0x9b, 0xfb, 0xbb, 0x83, 0x2a, 0x99,
];

/// `(MODULUS + 1) / 4`
const ROOT_EXPONENT: [u8; FP] = [
    0x06, 0x80, 0x44, 0x7a, 0x8e, 0x5f, 0xf9, 0xa6, 0x92, 0xc6, 0xe9, 0xed, 0x90, 0xd2, 0xeb, 0x35,
    0xd9, 0x1d, 0xd2, 0xe1, 0x3c, 0xe1, 0x44, 0xaf, 0xd9, 0xcc, 0x34, 0xa8, 0x3d, 0xac, 0x3d, 0x89,
    0x07, 0xaa, 0xff, 0xff, 0xac, 0x54, 0xff, 0xff, 0xee, 0x7f, 0xbf, 0xff, 0xff, 0xff, 0xea, 0xab,
];

/// `(MODULUS - 1) / 2`
const HALF_MODULUS: [u8; FP] = [
    0x0d, 0x00, 0x88, 0xf5, 0x1c, 0xbf, 0xf3, 0x4d, 0x25, 0x8d, 0xd3, 0xdb, 0x21, 0xa5, 0xd6, 0x6b,
    0xb2, 0x3b, 0xa5, 0xc2, 0x79, 0xc2, 0x89, 0x5f, 0xb3, 0x98, 0x69, 0x50, 0x7b, 0x58, 0x7b, 0x12,
    0x0f, 0x55, 0xff, 0xff, 0x58, 0xa9, 0xff, 0xff, 0xdc, 0xff, 0x7f, 0xff, 0xff, 0xff, 0xd5, 0x55,
];

/// `POINT_EVALUATION`: checks that the polynomial behind a blob has the value `y` at `z`.
pub fn point_evaluation(env: &Env, input: &[u8]) -> Option<Vec<u8>> {
    has_length(input, 192)?;
    let commitment = &input[96..144];
    let mut hash = env
        .crypto()
        .sha256(&Bytes::from_slice(env, commitment))
        .to_array();
    hash[0] = 0x01;
    if hash != input[..32] {
        return None;
    }
    let z = Word::from_be_bytes(read::<32>(input, 32));
    let y = Word::from_be_bytes(read::<32>(input, 64));
    if z >= ORDER || y >= ORDER {
        return None;
    }
    let commitment = decompress(env, commitment)?;
    let proof = decompress(env, &input[144..])?;

    // e(proof, [tau - z]) = e(commitment - [y], 1), rearranged so that nothing is computed in G2:
    // e(proof, [tau]) * e(commitment - [y] + z * proof, -1) = 1.
    let bls = env.crypto().bls12_381();
    let points = soroban_sdk::vec![
        env,
        commitment,
        Bls12381G1Affine::from_bytes(BytesN::from_array(env, &GENERATOR)),
        proof.clone(),
    ];
    let minus_y = if y.is_zero() { y } else { ORDER - y };
    let scalars = [Word::from(1), minus_y, z].map(|word| scalar(env, &word.to_be_bytes::<32>()));
    let sum = bls.g1_msm(points, soroban_sdk::Vec::from_array(env, scalars));
    let g2 = |bytes: &[u8; 192]| Bls12381G2Affine::from_bytes(BytesN::from_array(env, bytes));
    let holds = bls.pairing_check(
        soroban_sdk::vec![env, proof, sum],
        soroban_sdk::vec![env, g2(&TAU), g2(&MINUS_GENERATOR_2)],
    );
    // Two constants: how many numbers a blob holds, and the modulus they are taken to.
    let mut output = Word::from(4096).to_be_bytes::<32>().to_vec();
    output.extend_from_slice(&ORDER.to_be_bytes::<32>());
    holds.then_some(output)
}

/// Finds `y` for a point in G1 of which only `x` and the sign of `y` are given.
fn decompress(env: &Env, bytes: &[u8]) -> Option<Bls12381G1Affine> {
    let mut x: [u8; FP] = read(bytes, 0);
    let flags = x[0] >> 5;
    x[0] &= 0x1f;
    let mut point = [0; 2 * FP];
    match flags {
        0b110 if x == [0; FP] => point[0] = INFINITY,
        0b100 | 0b101 if x < MODULUS => {
            // y^2 = x^3 + 4. The modulus is 3 modulo 4, so a root is a power of the square. If
            // there is none, the result is not on the curve, and Stellar rejects it.
            let square = add_four(&modexp::power(&x, &[3], &MODULUS));
            let mut y = modexp::power(&square, &ROOT_EXPONENT, &MODULUS);
            let is_larger = y[..] > HALF_MODULUS[..];
            if is_larger != (flags == 0b101) {
                y = subtract(&MODULUS, &y);
            }
            point[..FP].copy_from_slice(&x);
            point[FP..].copy_from_slice(&y);
        }
        _ => return None,
    }
    Some(Bls12381G1Affine::from_bytes(BytesN::from_array(
        env, &point,
    )))
}

/// Not reduced, which the following power takes care of.
fn add_four(number: &[u8]) -> Vec<u8> {
    let mut sum = number.to_vec();
    let mut carry = 4;
    for byte in sum.iter_mut().rev() {
        let digit = *byte as u16 + carry;
        *byte = digit as u8;
        carry = digit >> 8;
    }
    sum
}

fn subtract(a: &[u8], b: &[u8]) -> Vec<u8> {
    let mut difference = a.to_vec();
    let mut borrow = 0;
    for (digit, other) in difference.iter_mut().zip(b).rev() {
        let value = 256 + *digit as u16 - *other as u16 - borrow;
        *digit = value as u8;
        borrow = 1 - (value >> 8);
    }
    difference
}
