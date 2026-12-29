//! 256-bit words. `ruint` is general; the functions here replace it where contracts spend their
//! time, because every instruction costs money on Stellar.

use crate::{Address, U256};

#[inline(always)]
pub fn small(value: u64) -> U256 {
    U256::from_limbs([value, 0, 0, 0])
}

#[inline(always)]
pub fn flag(value: bool) -> U256 {
    small(value as u64)
}

/// The value if it fits, `u64::MAX` otherwise.
#[inline(always)]
pub fn saturate(word: &U256) -> u64 {
    let limbs = word.as_limbs();
    if limbs[1] | limbs[2] | limbs[3] == 0 {
        limbs[0]
    } else {
        u64::MAX
    }
}

#[inline(always)]
pub fn from_bytes(bytes: &[u8; 32]) -> U256 {
    let limb = |i: usize| {
        u64::from_be_bytes([
            bytes[i],
            bytes[i + 1],
            bytes[i + 2],
            bytes[i + 3],
            bytes[i + 4],
            bytes[i + 5],
            bytes[i + 6],
            bytes[i + 7],
        ])
    };
    U256::from_limbs([limb(24), limb(16), limb(8), limb(0)])
}

#[inline(always)]
pub fn write(word: &U256, target: &mut [u8]) {
    let limbs = word.as_limbs();
    target[..8].copy_from_slice(&limbs[3].to_be_bytes());
    target[8..16].copy_from_slice(&limbs[2].to_be_bytes());
    target[16..24].copy_from_slice(&limbs[1].to_be_bytes());
    target[24..32].copy_from_slice(&limbs[0].to_be_bytes());
}

#[inline(always)]
pub fn to_bytes(word: &U256) -> [u8; 32] {
    let mut bytes = [0; 32];
    write(word, &mut bytes);
    bytes
}

/// The 32 bytes from `offset` on, with zeros where `data` has ended.
#[inline(never)]
pub fn read(data: &[u8], offset: usize) -> U256 {
    let mut bytes = [0; 32];
    if let Some(rest) = data.get(offset..) {
        if rest.len() >= 32 {
            bytes.copy_from_slice(&rest[..32]);
        } else {
            bytes[..rest.len()].copy_from_slice(rest);
        }
    }
    from_bytes(&bytes)
}

pub fn from_address(address: &Address) -> U256 {
    let mut bytes = [0; 32];
    bytes[12..].copy_from_slice(address);
    from_bytes(&bytes)
}

pub fn to_address(word: &U256) -> Address {
    let mut address = [0; 20];
    address.copy_from_slice(&to_bytes(word)[12..]);
    address
}

#[inline(always)]
pub fn is_negative(word: &U256) -> bool {
    word.as_limbs()[3] >> 63 != 0
}

#[inline(always)]
fn magnitude(word: U256) -> U256 {
    if is_negative(&word) {
        word.wrapping_neg()
    } else {
        word
    }
}

/// Quotient and remainder, both zero for a zero divisor as in Ethereum.
#[inline(never)]
pub fn divide(a: U256, b: U256) -> (U256, U256) {
    let (x, y) = (a.as_limbs(), b.as_limbs());
    if x[1] | x[2] | x[3] | y[1] | y[2] | y[3] == 0 {
        return match x[0].checked_div(y[0]) {
            Some(quotient) => (small(quotient), small(x[0] % y[0])),
            None => (U256::ZERO, U256::ZERO),
        };
    }
    if b.is_zero() {
        return (U256::ZERO, U256::ZERO);
    }
    let mut quotient = *x;
    let remainder = divide_long(&mut quotient, b);
    (U256::from_limbs(quotient), remainder)
}

/// Leaves the quotient in `numerator` and returns the remainder. All divisions share this one,
/// because `ruint` would make a copy of its large algorithm for each.
#[inline(never)]
fn divide_long(numerator: &mut [u64], divisor: U256) -> U256 {
    let mut remainder = *divisor.as_limbs();
    ruint::algorithms::div(numerator, &mut remainder);
    U256::from_limbs(remainder)
}

/// `(a + b) % modulus` without losing the carry, or zero for a zero modulus.
pub fn add_modulo(a: U256, b: U256, modulus: U256) -> U256 {
    if modulus.is_zero() {
        return modulus;
    }
    let (sum, carry) = a.overflowing_add(b);
    let limbs = sum.as_limbs();
    divide_long(
        &mut [limbs[0], limbs[1], limbs[2], limbs[3], carry as u64],
        modulus,
    )
}

/// `(a * b) % modulus` with the full product, or zero for a zero modulus.
pub fn multiply_modulo(a: U256, b: U256, modulus: U256) -> U256 {
    if modulus.is_zero() {
        return modulus;
    }
    let mut product = [0; 8];
    ruint::algorithms::addmul(&mut product, a.as_limbs(), b.as_limbs());
    divide_long(&mut product, modulus)
}

pub fn divide_signed(a: U256, b: U256) -> U256 {
    let quotient = divide(magnitude(a), magnitude(b)).0;
    if is_negative(&a) != is_negative(&b) {
        quotient.wrapping_neg()
    } else {
        quotient
    }
}

/// The remainder has the sign of the dividend.
pub fn remainder_signed(a: U256, b: U256) -> U256 {
    let remainder = divide(magnitude(a), magnitude(b)).1;
    if is_negative(&a) {
        remainder.wrapping_neg()
    } else {
        remainder
    }
}

pub fn less_signed(a: &U256, b: &U256) -> bool {
    match (is_negative(a), is_negative(b)) {
        (true, false) => true,
        (false, true) => false,
        _ => a < b,
    }
}

/// Extends the sign of the number in the lowest `size + 1` bytes to the whole word.
pub fn extend_sign(size: &U256, word: U256) -> U256 {
    let size = saturate(size);
    if size >= 31 {
        return word;
    }
    let unused = 256 - 8 * (size as usize + 1);
    shift_right_signed(shift_left(&word, unused), &small(unused as u64))
}

/// `count` must be below 256.
#[inline(never)]
pub fn shift_left(word: &U256, count: usize) -> U256 {
    let limbs = word.as_limbs();
    let (whole, bits) = (count / 64, count % 64);
    let mut result = [0; 4];
    for i in whole..4 {
        result[i] = limbs[i - whole] << bits;
        if bits != 0 && i > whole {
            result[i] |= limbs[i - whole - 1] >> (64 - bits);
        }
    }
    U256::from_limbs(result)
}

/// `count` must be below 256.
#[inline(never)]
pub fn shift_right(word: &U256, count: usize) -> U256 {
    let limbs = word.as_limbs();
    let (whole, bits) = (count / 64, count % 64);
    let mut result = [0; 4];
    for i in 0..4 - whole {
        result[i] = limbs[i + whole] >> bits;
        if bits != 0 && i + whole < 3 {
            result[i] |= limbs[i + whole + 1] << (64 - bits);
        }
    }
    U256::from_limbs(result)
}

pub fn shift_right_signed(word: U256, count: &U256) -> U256 {
    let count = saturate(count);
    match (is_negative(&word), count < 256) {
        (false, true) => shift_right(&word, count as usize),
        (false, false) => U256::ZERO,
        // Shifting the complement brings in zeros, which become ones again.
        (true, true) => !shift_right(&!word, count as usize),
        (true, false) => U256::MAX,
    }
}
