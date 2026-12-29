//! Lookups in a Merkle-Patricia trie of which only some nodes are known.
//! <https://ethereum.org/developers/docs/data-structures-and-encoding/patricia-merkle-trie/>

use crate::rlp::{self, Item, Items, Malformed};
use crate::Hash;

/// Root of a trie without entries.
pub const EMPTY_ROOT: Hash = [
    0x56, 0xe8, 0x1f, 0x17, 0x1b, 0xcc, 0x55, 0xa6, 0xff, 0x83, 0x45, 0xe6, 0x92, 0xc0, 0xf8, 0x6e,
    0x5b, 0x48, 0xe0, 0x1b, 0x99, 0x6c, 0xad, 0xc0, 0x01, 0x62, 0x2f, 0xb5, 0xe3, 0x63, 0xb4, 0x21,
];

/// Finds the node with a given Keccak-256.
pub trait NodeSource {
    fn node(&self, hash: &[u8]) -> Option<&[u8]>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrieError {
    /// The path leads through a node that the source does not have.
    Missing(Hash),
    Malformed,
}

impl From<Malformed> for TrieError {
    fn from(_: Malformed) -> Self {
        TrieError::Malformed
    }
}

/// Nibbles in a key. Ethereum's tries of accounts and slots only have 32-byte keys.
const KEY_NIBBLES: usize = 64;

/// Returns the value at `key`, or `None` if the nodes prove that there is none.
pub fn get<'a, S: NodeSource>(
    source: &'a S,
    root: &Hash,
    key: &Hash,
) -> Result<Option<&'a [u8]>, TrieError> {
    if *root == EMPTY_ROOT {
        return Ok(None);
    }
    let mut node = load(source, root)?;
    let mut position = 0;
    loop {
        let child = match Node::read(node)? {
            Node::Branch(children) => {
                if position == KEY_NIBBLES {
                    return Err(TrieError::Malformed);
                }
                let mut children = children;
                children.skip(nibble(key, position))?;
                position += 1;
                children.take()?
            }
            Node::Path {
                path,
                leaf,
                target,
            } => {
                let skipped = if path[0] & 0x10 == 0 { 2 } else { 1 };
                let length = path.len() * 2 - skipped;
                if position + length > KEY_NIBBLES {
                    return Err(TrieError::Malformed);
                }
                // Another path at this point means that nothing is stored at `key`.
                if (0..length).any(|i| nibble(path, skipped + i) != nibble(key, position + i)) {
                    return Ok(None);
                }
                position += length;
                if leaf {
                    return if position == KEY_NIBBLES {
                        Ok(Some(target.string()?))
                    } else {
                        Err(TrieError::Malformed)
                    };
                }
                target
            }
        };
        node = match child {
            Item::String([]) => return Ok(None),
            Item::String(hash) if hash.len() == 32 => load(source, hash)?,
            Item::String(_) => return Err(TrieError::Malformed),
            // Nodes shorter than a hash are stored inside their parent.
            Item::List(content) => content,
        };
    }
}

fn load<'a, S: NodeSource>(source: &'a S, hash: &[u8]) -> Result<&'a [u8], TrieError> {
    match source.node(hash) {
        Some(encoded) => Ok(rlp::list(encoded)?),
        None => {
            let mut missing = [0; 32];
            missing.copy_from_slice(hash);
            Err(TrieError::Missing(missing))
        }
    }
}

fn nibble(bytes: &[u8], index: usize) -> usize {
    let byte = bytes[index / 2];
    (if index % 2 == 0 { byte >> 4 } else { byte & 0x0f }) as usize
}

enum Node<'a> {
    /// Sixteen children and a value, which only tries with keys of mixed length use.
    Branch(Items<'a>),
    /// An extension, or a leaf if `leaf` is set.
    Path {
        path: &'a [u8],
        leaf: bool,
        target: Item<'a>,
    },
}

impl<'a> Node<'a> {
    fn read(content: &'a [u8]) -> Result<Self, Malformed> {
        let mut items = Items(content);
        let first = items.take()?;
        let second = items.take()?;
        if !items.is_empty() {
            return Ok(Node::Branch(Items(content)));
        }
        let path = first.string()?;
        // The upper half of the first byte is a flag: bit 0 for an odd length, bit 1 for a leaf.
        match path.first() {
            Some(flags) if *flags < 0x40 => Ok(Node::Path {
                path,
                leaf: flags & 0x20 != 0,
                target: second,
            }),
            _ => Err(Malformed),
        }
    }
}
