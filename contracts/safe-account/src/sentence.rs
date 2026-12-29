//! Turns a call into a sentence that the owners of a Safe can read.
//!
//! Every part of a sentence is either written here or comes from the call itself. Text from a
//! call is quoted and escaped, so an argument cannot pretend to be another sentence, or another
//! kind of argument: "text", 'symbol', 0xbytes, and numbers in decimal whatever their size.

use crate::message::text;
use crate::{AccountError, Asset};
use alloc::string::{String, ToString};
use core::fmt::Write;
use soroban_sdk::address_payload::AddressPayload;
use soroban_sdk::auth::ContractContext;
use soroban_sdk::{
    Address, Bytes, Duration, Env, Map, MuxedAddress, Symbol, SymbolStr, Timepoint, TryFromVal,
    Val, Vec, I256, U256,
};

/// Every asset of a classic issuer counts in ten-millionths.
const DECIMALS: u32 = 7;

/// How deeply arguments may be nested.
const MAX_DEPTH: u32 = 4;

pub fn describe(
    env: &Env,
    account: &Address,
    call: &ContractContext,
    assets: &Vec<Asset>,
) -> Result<soroban_sdk::String, AccountError> {
    let sentence = match transfer(env, account, call, assets) {
        Some(sentence) => sentence,
        None => any_call(env, account, call)?,
    };
    Ok(soroban_sdk::String::from_str(env, &sentence))
}

/// "Send 25 XLM to G...". Only for assets whose name is certain.
fn transfer(
    env: &Env,
    account: &Address,
    call: &ContractContext,
    assets: &Vec<Asset>,
) -> Option<String> {
    if call.fn_name != Symbol::new(env, "transfer") || call.args.len() != 3 {
        return None;
    }
    let asset = asset_name(env, &call.contract, assets)?;
    let from = Address::try_from_val(env, &call.args.get(0)?).ok()?;
    let to = recipient(env, &call.args.get(1)?)?;
    let amount = i128::try_from_val(env, &call.args.get(2)?).ok()?;
    if from != *account || amount < 0 {
        return None;
    }
    let unit = 10u128.pow(DECIMALS);
    let amount = amount as u128;
    let mut number = (amount / unit).to_string();
    let fraction = amount % unit;
    if fraction != 0 {
        let digits = (unit + fraction).to_string();
        number.push('.');
        number.push_str(digits[1..].trim_end_matches('0'));
    }
    let mut sentence = String::new();
    write!(sentence, "Send {number} {asset} to {to}").ok()?;
    Some(sentence)
}

/// The asset a token contract stands for. The address of such a contract is a hash of the asset,
/// so there is no need to believe anybody.
fn asset_name(env: &Env, token: &Address, assets: &Vec<Asset>) -> Option<String> {
    let address_of = |asset: &Bytes| {
        let deployer = env.deployer().with_stellar_asset(asset.clone());
        deployer.deployed_address()
    };
    if address_of(&Bytes::from_array(env, &[0; 4])) == *token {
        return Some("XLM".into());
    }
    for asset in assets {
        let code = text(&asset.code);
        let is_plain = code.iter().all(u8::is_ascii_alphanumeric);
        if code.is_empty() || code.len() > 12 || !is_plain {
            continue;
        }
        let Some(AddressPayload::AccountIdPublicKeyEd25519(key)) = asset.issuer.to_payload() else {
            continue;
        };
        // The asset as XDR: its kind, the padded code, the kind of key, and the issuer's key.
        let (kind, length) = if code.len() <= 4 { (1, 4) } else { (2, 12) };
        let mut padded = [0; 12];
        padded[..code.len()].copy_from_slice(&code);
        let mut xdr = Bytes::from_array(env, &[0, 0, 0, kind]);
        xdr.extend_from_slice(&padded[..length]);
        xdr.extend_from_array(&[0; 4]);
        xdr.extend_from_array(&key.to_array());
        if address_of(&xdr) == *token {
            let mut name = String::from_utf8(code).ok()?;
            write!(name, " (issued by {})", address(&asset.issuer)).ok()?;
            return Some(name);
        }
    }
    None
}

/// "Call swap on C... with (1, "text", G...)".
fn any_call(env: &Env, account: &Address, call: &ContractContext) -> Result<String, AccountError> {
    let unreadable = |_| AccountError::UnreadableAction;
    let mut sentence = String::from("Call ");
    // Symbols consist of letters, digits and underscores.
    sentence.push_str(symbol(env, &call.fn_name)?.as_ref());
    if call.contract == *account {
        sentence.push_str(" on this account");
    } else {
        write!(sentence, " on {}", address(&call.contract)).map_err(unreadable)?;
    }
    sentence.push_str(" with (");
    list(env, &mut sentence, &call.args, 0)?;
    sentence.push(')');
    Ok(sentence)
}

fn list(env: &Env, out: &mut String, values: &Vec<Val>, depth: u32) -> Result<(), AccountError> {
    for (position, item) in values.iter().enumerate() {
        if position != 0 {
            out.push_str(", ");
        }
        value(env, out, &item, depth)?;
    }
    Ok(())
}

fn value(env: &Env, out: &mut String, value: &Val, depth: u32) -> Result<(), AccountError> {
    if depth > MAX_DEPTH {
        return Err(AccountError::UnreadableAction);
    }
    macro_rules! number {
        ($($kind:ty),*) => {
            $(if let Ok(number) = <$kind>::try_from_val(env, value) {
                out.push_str(&number.to_string());
                return Ok(());
            })*
        };
    }
    if value.is_void() {
        out.push_str("nothing");
    } else if let Ok(flag) = bool::try_from_val(env, value) {
        out.push_str(if flag { "true" } else { "false" });
    } else if let Some(address) = recipient(env, value) {
        out.push_str(&address);
    } else if let Ok(name) = Symbol::try_from_val(env, value) {
        write!(out, "'{}'", AsRef::<str>::as_ref(&symbol(env, &name)?))
            .map_err(|_| AccountError::UnreadableAction)?;
    } else if let Ok(string) = soroban_sdk::String::try_from_val(env, value) {
        quoted(out, &text(&string));
    } else if let Ok(bytes) = Bytes::try_from_val(env, value) {
        hexadecimal(out, bytes.iter());
    } else if let Ok(number) = U256::try_from_val(env, value) {
        decimal(out, &to_array(&number.to_be_bytes()));
    } else if let Ok(number) = I256::try_from_val(env, value) {
        let mut bytes = to_array(&number.to_be_bytes());
        if bytes[0] >= 0x80 {
            out.push('-');
            negate(&mut bytes);
        }
        decimal(out, &bytes);
    } else if let Ok(time) = Timepoint::try_from_val(env, value) {
        out.push_str(&time.to_unix().to_string());
    } else if let Ok(duration) = Duration::try_from_val(env, value) {
        out.push_str(&duration.to_seconds().to_string());
    } else if let Ok(values) = Vec::<Val>::try_from_val(env, value) {
        out.push('[');
        list(env, out, &values, depth + 1)?;
        out.push(']');
    } else if let Ok(entries) = Map::<Val, Val>::try_from_val(env, value) {
        out.push('{');
        for (position, (key, item)) in entries.iter().enumerate() {
            if position != 0 {
                out.push_str(", ");
            }
            self::value(env, out, &key, depth + 1)?;
            out.push_str(": ");
            self::value(env, out, &item, depth + 1)?;
        }
        out.push('}');
    } else {
        number!(u32, i32, u64, i64, u128, i128);
        return Err(AccountError::UnreadableAction);
    }
    Ok(())
}

/// An address, with the number that some of them carry to tell the customers of an exchange apart.
fn recipient(env: &Env, value: &Val) -> Option<String> {
    let muxed = MuxedAddress::try_from_val(env, value).ok()?;
    let mut out = address(&muxed.address());
    if let Some(id) = muxed.id() {
        write!(out, " (number {id})").ok()?;
    }
    Some(out)
}

fn symbol(env: &Env, symbol: &Symbol) -> Result<SymbolStr, AccountError> {
    SymbolStr::try_from_val(env, &symbol.to_symbol_val())
        .map_err(|_| AccountError::UnreadableAction)
}

fn address(address: &Address) -> String {
    text(&address.to_string())
        .into_iter()
        .map(char::from)
        .collect()
}

fn quoted(out: &mut String, bytes: &[u8]) {
    out.push('"');
    for byte in bytes {
        match byte {
            b' '..=b'~' if !matches!(byte, b'"' | b'\\') => out.push(char::from(*byte)),
            _ => {
                out.push_str("\\x");
                digits(out, *byte);
            }
        }
    }
    out.push('"');
}

fn to_array(bytes: &Bytes) -> [u8; 32] {
    let mut array = [0; 32];
    bytes.copy_into_slice(&mut array);
    array
}

/// The two's complement of a big-endian number.
fn negate(number: &mut [u8; 32]) {
    let mut carry = true;
    for byte in number.iter_mut().rev() {
        (*byte, carry) = (!*byte).overflowing_add(carry as u8);
    }
}

fn decimal(out: &mut String, number: &[u8; 32]) {
    // 2^256 has 78 digits. The last one comes first here.
    let mut digits = [0u8; 78];
    for byte in number {
        let mut carry = *byte as u32;
        for digit in &mut digits {
            carry += *digit as u32 * 256;
            *digit = (carry % 10) as u8;
            carry /= 10;
        }
    }
    let first = digits.iter().rposition(|digit| *digit != 0).unwrap_or(0);
    for digit in digits[..=first].iter().rev() {
        out.push(char::from(b'0' + digit));
    }
}

fn hexadecimal(out: &mut String, bytes: impl Iterator<Item = u8>) {
    out.push_str("0x");
    bytes.for_each(|byte| digits(out, byte));
}

fn digits(out: &mut String, byte: u8) {
    for digit in [byte >> 4, byte & 15] {
        out.push(char::from(b"0123456789abcdef"[digit as usize]));
    }
}
