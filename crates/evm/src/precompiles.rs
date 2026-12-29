//! Ethereum's built-in contracts: their addresses and prices. The [`Host`](crate::Host) runs
//! them.

use crate::words::{read, saturate};
use crate::{Address, U256};

pub const ECRECOVER: u16 = 0x01;
pub const SHA256: u16 = 0x02;
pub const RIPEMD160: u16 = 0x03;
pub const IDENTITY: u16 = 0x04;
pub const MODEXP: u16 = 0x05;
pub const BN254_ADD: u16 = 0x06;
pub const BN254_MUL: u16 = 0x07;
pub const BN254_PAIRING: u16 = 0x08;
pub const BLAKE2F: u16 = 0x09;
pub const POINT_EVALUATION: u16 = 0x0a;
pub const BLS12_G1_ADD: u16 = 0x0b;
pub const BLS12_G1_MSM: u16 = 0x0c;
pub const BLS12_G2_ADD: u16 = 0x0d;
pub const BLS12_G2_MSM: u16 = 0x0e;
pub const BLS12_PAIRING: u16 = 0x0f;
pub const BLS12_MAP_FP_TO_G1: u16 = 0x10;
pub const BLS12_MAP_FP2_TO_G2: u16 = 0x11;
pub const P256_VERIFY: u16 = 0x100;

/// Longest number that `MODEXP` takes (EIP-7823).
pub const MAX_MODEXP_LENGTH: u64 = 1024;

pub fn id(address: &Address) -> Option<u16> {
    let (zeros, id) = address.split_at(18);
    if zeros.iter().any(|byte| *byte != 0) {
        return None;
    }
    match u16::from_be_bytes([id[0], id[1]]) {
        id @ (ECRECOVER..=BLS12_MAP_FP2_TO_G2 | P256_VERIFY) => Some(id),
        _ => None,
    }
}

/// Price of a run, or `None` for input that fails whatever it costs.
pub fn gas(id: u16, input: &[u8]) -> Option<u64> {
    let length = input.len() as u64;
    let words = length.div_ceil(32);
    // How many items of this size the input holds, if it holds only whole ones and at least one.
    let items = |size: u64| (length != 0 && length.is_multiple_of(size)).then_some(length / size);
    let exactly = |size: u64, price: u64| (length == size).then_some(price);
    match id {
        ECRECOVER => Some(3_000),
        SHA256 => Some(60 + 12 * words),
        RIPEMD160 => Some(600 + 120 * words),
        IDENTITY => Some(15 + 3 * words),
        MODEXP => modexp_gas(input),
        BN254_ADD => Some(150),
        BN254_MUL => Some(6_000),
        BN254_PAIRING => (length % 192 == 0).then_some(45_000 + 34_000 * (length / 192)),
        BLAKE2F => {
            let rounds = u32::from_be_bytes(input.get(..4)?.try_into().ok()?);
            exactly(213, rounds as u64)
        }
        POINT_EVALUATION => exactly(192, 50_000),
        BLS12_G1_ADD => exactly(256, 375),
        BLS12_G1_MSM => items(160).map(|count| msm_gas(count, 12_000, &G1_DISCOUNT)),
        BLS12_G2_ADD => exactly(512, 600),
        BLS12_G2_MSM => items(288).map(|count| msm_gas(count, 22_500, &G2_DISCOUNT)),
        BLS12_PAIRING => items(384).map(|count| 37_700 + 32_600 * count),
        BLS12_MAP_FP_TO_G1 => exactly(64, 5_500),
        BLS12_MAP_FP2_TO_G2 => exactly(128, 23_800),
        P256_VERIFY => Some(6_900),
        _ => None,
    }
}

/// EIP-7883.
fn modexp_gas(input: &[u8]) -> Option<u64> {
    let length = |i: usize| match saturate(&read(input, 32 * i)) {
        length @ 0..=MAX_MODEXP_LENGTH => Some(length),
        _ => None,
    };
    let (base, exponent, modulus) = (length(0)?, length(1)?, length(2)?);

    let longest = base.max(modulus);
    let complexity = match longest {
        0..=32 => 16,
        _ => 2 * longest.div_ceil(8).pow(2),
    };
    // The first 32 bytes of the exponent count bit by bit, the others as a whole.
    let mut head = read(input, 96 + base as usize);
    if exponent < 32 {
        head = match exponent {
            0 => U256::ZERO,
            _ => crate::words::shift_right(&head, 256 - 8 * exponent as usize),
        };
    }
    let iterations = 16 * exponent.saturating_sub(32) + (head.bit_len() as u64).saturating_sub(1);
    Some((complexity * iterations.max(1)).max(500))
}

/// EIP-2537: many multiplications at once cost less, in thousandths of the single price.
fn msm_gas(count: u64, price: u64, discount: &[u16; 128]) -> u64 {
    let discount = discount[(count as usize).min(128) - 1] as u64;
    count * price * discount / 1000
}

#[rustfmt::skip]
const G1_DISCOUNT: [u16; 128] = [
    1000, 949, 848, 797, 764, 750, 738, 728, 719, 712, 705, 698, 692, 687, 682, 677,
    673, 669, 665, 661, 658, 654, 651, 648, 645, 642, 640, 637, 635, 632, 630, 627,
    625, 623, 621, 619, 617, 615, 613, 611, 609, 608, 606, 604, 603, 601, 599, 598,
    596, 595, 593, 592, 591, 589, 588, 586, 585, 584, 582, 581, 580, 579, 577, 576,
    575, 574, 573, 572, 570, 569, 568, 567, 566, 565, 564, 563, 562, 561, 560, 559,
    558, 557, 556, 555, 554, 553, 552, 551, 550, 549, 548, 547, 547, 546, 545, 544,
    543, 542, 541, 540, 540, 539, 538, 537, 536, 536, 535, 534, 533, 532, 532, 531,
    530, 529, 528, 528, 527, 526, 525, 525, 524, 523, 522, 522, 521, 520, 520, 519,
];

#[rustfmt::skip]
const G2_DISCOUNT: [u16; 128] = [
    1000, 1000, 923, 884, 855, 832, 812, 796, 782, 770, 759, 749, 740, 732, 724, 717,
    711, 704, 699, 693, 688, 683, 679, 674, 670, 666, 663, 659, 655, 652, 649, 646,
    643, 640, 637, 634, 632, 629, 627, 624, 622, 620, 618, 615, 613, 611, 609, 607,
    606, 604, 602, 600, 598, 597, 595, 593, 592, 590, 589, 587, 586, 584, 583, 582,
    580, 579, 578, 576, 575, 574, 573, 571, 570, 569, 568, 567, 566, 565, 563, 562,
    561, 560, 559, 558, 557, 556, 555, 554, 553, 552, 552, 551, 550, 549, 548, 547,
    546, 545, 545, 544, 543, 542, 541, 541, 540, 539, 538, 537, 537, 536, 535, 535,
    534, 533, 532, 532, 531, 530, 530, 529, 528, 528, 527, 526, 526, 525, 524, 524,
];
