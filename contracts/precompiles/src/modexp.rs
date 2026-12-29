//! `MODEXP`: powers of numbers of up to 1024 bytes, modulo any number.

use crate::read;
use alloc::vec;
use alloc::vec::Vec;
use ruint::algorithms::{addmul, div};
use ruint::aliases::U256;

pub fn run(input: &[u8]) -> Option<Vec<u8>> {
    let length = |i: usize| -> Option<usize> {
        let length: usize = U256::from_be_bytes(read::<32>(input, 32 * i))
            .try_into()
            .ok()?;
        (length <= 1024).then_some(length)
    };
    let (base, exponent, modulus) = (length(0)?, length(1)?, length(2)?);
    let slice = |start: usize, length: usize| {
        let mut bytes = vec![0; length];
        let rest = input.get(start..).unwrap_or_default();
        let available = rest.len().min(length);
        bytes[..available].copy_from_slice(&rest[..available]);
        bytes
    };
    Some(power(
        &slice(96, base),
        &slice(96 + base, exponent),
        &slice(96 + base + exponent, modulus),
    ))
}

/// `base ^ exponent mod modulus` in big endian, as long as `modulus`.
pub fn power(base: &[u8], exponent: &[u8], modulus: &[u8]) -> Vec<u8> {
    let length = modulus.len();
    let modulus = limbs(modulus);
    if modulus.is_empty() {
        return vec![0; length];
    }
    let mut result = vec![1];
    reduce(&mut result, &modulus);
    let mut base = limbs(base);
    reduce(&mut base, &modulus);

    let digits = &exponent[exponent.iter().take_while(|byte| **byte == 0).count()..];
    // Four bits at a time: fifteen products first, then one instead of up to four per digit.
    let window = if digits.len() > 4 { 4 } else { 1 };
    let mut powers = Vec::with_capacity(1 << window);
    powers.push(result.clone());
    for i in 1..1 << window {
        powers.push(multiply(&powers[i - 1], &base, &modulus));
    }
    let mut started = false;
    for byte in digits {
        for shift in (0..8 / window).rev() {
            let digit = (byte >> (shift * window)) as usize & ((1 << window) - 1);
            if started {
                for _ in 0..window {
                    result = multiply(&result, &result, &modulus);
                }
            }
            if digit != 0 {
                result = multiply(&result, &powers[digit], &modulus);
                started = true;
            }
        }
    }

    let mut output = vec![0; length];
    for (chunk, limb) in output.rchunks_mut(8).zip(&result) {
        let bytes = limb.to_be_bytes();
        chunk.copy_from_slice(&bytes[8 - chunk.len()..]);
    }
    output
}

/// Limbs from the lowest up, without zeros at the top.
fn limbs(bytes: &[u8]) -> Vec<u64> {
    let mut limbs: Vec<u64> = bytes
        .rchunks(8)
        .map(|chunk| chunk.iter().fold(0, |limb, byte| limb << 8 | *byte as u64))
        .collect();
    while limbs.last() == Some(&0) {
        limbs.pop();
    }
    limbs
}

fn multiply(a: &[u64], b: &[u64], modulus: &[u64]) -> Vec<u64> {
    let mut product = vec![0; a.len() + b.len()];
    addmul(&mut product, a, b);
    reduce(&mut product, modulus);
    product
}

/// Leaves the remainder in `number`, without zeros at the top.
fn reduce(number: &mut Vec<u64>, modulus: &[u64]) {
    if number.len() >= modulus.len() {
        // The division leaves the remainder in place of the divisor.
        let mut remainder = modulus.to_vec();
        div(number, &mut remainder);
        *number = remainder;
    }
    while number.last() == Some(&0) {
        number.pop();
    }
}

#[cfg(test)]
mod tests {
    use super::power;

    #[test]
    fn powers() {
        assert_eq!(power(&[3], &[5], &[100]), [43]);
        assert_eq!(
            power(&[2], &[1, 0], &[0, 0, 0, 0, 0, 0, 0, 0, 13]),
            [0, 0, 0, 0, 0, 0, 0, 0, 3]
        );
        assert_eq!(power(&[], &[], &[7]), [1]);
        assert_eq!(power(&[5], &[], &[1]), [0]);
        assert_eq!(power(&[5], &[1], &[0, 0]), [0, 0]);
    }
}
