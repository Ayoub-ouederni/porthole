//! Lists whose entries are found by key. Rust's hash map needs an operating system and its B-tree
//! costs many instructions; accounts and slots already carry good hashes in their keys.

use alloc::vec;
use alloc::vec::Vec;

pub trait Entry {
    /// Any function of the key.
    fn hash(&self) -> u32;
}

/// Entries keep their position, so positions can be stored in frames and in the journal.
pub struct Table<T> {
    pub entries: Vec<T>,
    /// Open addressing: position of an entry plus one, or zero for a free place. The length is a
    /// power of two and at least twice the number of entries.
    places: Vec<u32>,
}

impl<T: Entry> Table<T> {
    pub fn new(places: usize) -> Self {
        Table {
            entries: Vec::with_capacity(places / 2),
            places: vec![0; places],
        }
    }

    /// Position of the entry with this key, or `None` if there is none yet.
    #[inline(always)]
    pub fn find(&self, hash: u32, has_key: impl Fn(&T) -> bool) -> Option<usize> {
        let mask = self.places.len() - 1;
        let mut place = hash as usize & mask;
        loop {
            let position = (self.places[place] as usize).checked_sub(1)?;
            if has_key(&self.entries[position]) {
                return Some(position);
            }
            place = (place + 1) & mask;
        }
    }

    /// Adds an entry whose key is not in the table.
    pub fn insert(&mut self, entry: T) -> usize {
        if (self.entries.len() + 1) * 2 > self.places.len() {
            self.places = vec![0; self.places.len() * 2];
            for position in 0..self.entries.len() {
                self.occupy(self.entries[position].hash(), position);
            }
        }
        let position = self.entries.len();
        self.occupy(entry.hash(), position);
        self.entries.push(entry);
        position
    }

    fn occupy(&mut self, hash: u32, position: usize) {
        let mask = self.places.len() - 1;
        let mut place = hash as usize & mask;
        while self.places[place] != 0 {
            place = (place + 1) & mask;
        }
        self.places[place] = position as u32 + 1;
    }
}
