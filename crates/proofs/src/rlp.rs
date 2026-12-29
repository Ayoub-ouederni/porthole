//! Reading Recursive Length Prefix data.
//! <https://ethereum.org/developers/docs/data-structures-and-encoding/rlp/>

/// The bytes are not the canonical encoding of what was expected.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Malformed;

/// One encoded value, borrowed from the bytes it was read from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Item<'a> {
    String(&'a [u8]),
    /// The concatenated encodings of the elements.
    List(&'a [u8]),
}

/// Reads the first item of `bytes` and returns it with the bytes that follow it.
#[inline]
pub fn next(bytes: &[u8]) -> Result<(Item<'_>, &[u8]), Malformed> {
    let (&prefix, rest) = bytes.split_first().ok_or(Malformed)?;
    match prefix {
        0..=0x7f => Ok((Item::String(&bytes[..1]), rest)),
        0x80..=0xb7 => {
            let (content, rest) = split(rest, (prefix - 0x80) as usize)?;
            // A single byte below 0x80 stands for itself.
            if content.len() == 1 && content[0] < 0x80 {
                return Err(Malformed);
            }
            Ok((Item::String(content), rest))
        }
        0xb8..=0xbf => {
            let (content, rest) = split_long(rest, (prefix - 0xb7) as usize)?;
            Ok((Item::String(content), rest))
        }
        0xc0..=0xf7 => {
            let (content, rest) = split(rest, (prefix - 0xc0) as usize)?;
            Ok((Item::List(content), rest))
        }
        0xf8..=0xff => {
            let (content, rest) = split_long(rest, (prefix - 0xf7) as usize)?;
            Ok((Item::List(content), rest))
        }
    }
}

/// Reads `bytes` as exactly one item.
pub fn single(bytes: &[u8]) -> Result<Item<'_>, Malformed> {
    match next(bytes)? {
        (item, []) => Ok(item),
        _ => Err(Malformed),
    }
}

/// Reads `bytes` as exactly one list and returns its content.
pub fn list(bytes: &[u8]) -> Result<&[u8], Malformed> {
    single(bytes)?.list()
}

impl<'a> Item<'a> {
    pub fn list(self) -> Result<&'a [u8], Malformed> {
        match self {
            Item::List(content) => Ok(content),
            Item::String(_) => Err(Malformed),
        }
    }

    pub fn string(self) -> Result<&'a [u8], Malformed> {
        match self {
            Item::String(content) => Ok(content),
            Item::List(_) => Err(Malformed),
        }
    }

    /// A string of exactly `N` bytes.
    pub fn fixed<const N: usize>(self) -> Result<[u8; N], Malformed> {
        self.string()?.try_into().map_err(|_| Malformed)
    }

    /// An unsigned integer of up to `N` bytes, padded to `N` big-endian bytes.
    pub fn integer<const N: usize>(self) -> Result<[u8; N], Malformed> {
        let digits = self.string()?;
        if digits.len() > N || digits.first() == Some(&0) {
            return Err(Malformed);
        }
        let mut out = [0; N];
        out[N - digits.len()..].copy_from_slice(digits);
        Ok(out)
    }

    pub fn u64(self) -> Result<u64, Malformed> {
        self.integer().map(u64::from_be_bytes)
    }
}

/// Reads the items of a list one after the other.
#[derive(Clone, Copy)]
pub struct Items<'a>(pub &'a [u8]);

impl<'a> Items<'a> {
    pub fn take(&mut self) -> Result<Item<'a>, Malformed> {
        let (item, rest) = next(self.0)?;
        self.0 = rest;
        Ok(item)
    }

    pub fn skip(&mut self, count: usize) -> Result<(), Malformed> {
        for _ in 0..count {
            self.take()?;
        }
        Ok(())
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

fn split(bytes: &[u8], length: usize) -> Result<(&[u8], &[u8]), Malformed> {
    if length > bytes.len() {
        return Err(Malformed);
    }
    Ok(bytes.split_at(length))
}

fn split_long(bytes: &[u8], length_of_length: usize) -> Result<(&[u8], &[u8]), Malformed> {
    let (digits, rest) = split(bytes, length_of_length)?;
    // Four digits would be 16 MB, far beyond any transaction.
    if digits.len() > 3 || digits[0] == 0 {
        return Err(Malformed);
    }
    let length = digits
        .iter()
        .fold(0, |sum, digit| sum << 8 | *digit as usize);
    if length < 56 {
        return Err(Malformed);
    }
    split(rest, length)
}
