//! Accounts and storage as the running call has changed them. Nothing is written back: like
//! `eth_call`, Porthole only looks.

use crate::code::EMPTY_CODE;
use crate::table::{Entry, Table};
use crate::{Account, Address, Code, Hash, Log, U256};
use alloc::rc::Rc;
use alloc::vec::Vec;

/// An account the call has mentioned.
pub struct AccountState {
    pub address: Address,
    /// Until the host is asked, `account` is meaningless apart from being empty.
    pub(crate) loaded: bool,
    /// Paid for once, so cheaper from now on.
    pub(crate) warm: bool,
    /// Adds one to the nonce when the account is loaded. The sender of a transaction has it, and
    /// this way the sender need not be proven if nothing looks at it.
    pub(crate) sends: bool,
    /// Created by this very call, so its storage was empty before.
    pub created: bool,
    pub destroyed: bool,
    pub account: Account,
    pub(crate) code: Option<Rc<Code>>,
}

impl AccountState {
    fn new(address: Address, warm: bool) -> Self {
        AccountState {
            address,
            loaded: false,
            warm,
            sends: false,
            created: false,
            destroyed: false,
            account: Account::default(),
            code: None,
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        let account = &self.account;
        account.nonce == 0 && account.balance.is_zero() && account.code_hash == EMPTY_CODE
    }

    pub fn is_loaded(&self) -> bool {
        self.loaded
    }

    /// `None` if nothing asked for the code.
    pub fn code(&self) -> Option<&Code> {
        self.code.as_deref()
    }
}

impl Entry for AccountState {
    fn hash(&self) -> u32 {
        hash_address(&self.address)
    }
}

fn hash_address(address: &Address) -> u32 {
    u32::from_be_bytes([address[16], address[17], address[18], address[19]])
}

pub struct Slot {
    pub account: u32,
    pub key: U256,
    /// Before the call.
    pub original: U256,
    pub value: U256,
    pub(crate) loaded: bool,
    pub(crate) warm: bool,
}

impl Entry for Slot {
    fn hash(&self) -> u32 {
        hash_slot(self.account, &self.key)
    }
}

/// `TSTORE`: storage that lasts as long as the transaction.
pub struct TransientSlot {
    account: u32,
    key: U256,
    value: U256,
}

impl Entry for TransientSlot {
    fn hash(&self) -> u32 {
        hash_slot(self.account, &self.key)
    }
}

fn hash_slot(account: u32, key: &U256) -> u32 {
    let limb = key.as_limbs()[0];
    (limb as u32) ^ ((limb >> 32) as u32) ^ account.wrapping_mul(0x9e37_79b1)
}

/// How to undo one change.
enum Change {
    Warmed(usize),
    WarmedSlot(usize),
    Balance(usize, U256),
    Nonce(usize, u64),
    Code(usize, Hash, Option<Rc<Code>>),
    Created(usize),
    Destroyed(usize),
    Slot(usize, U256),
    Transient(usize, U256),
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Checkpoint {
    changes: usize,
    logs: usize,
    refund: i64,
}

pub struct State {
    pub accounts: Table<AccountState>,
    pub slots: Table<Slot>,
    transient: Table<TransientSlot>,
    changes: Vec<Change>,
    pub logs: Vec<Log>,
    pub refund: i64,
}

impl State {
    pub fn new() -> Self {
        State {
            accounts: Table::new(32),
            slots: Table::new(64),
            transient: Table::new(8),
            changes: Vec::with_capacity(64),
            logs: Vec::new(),
            refund: 0,
        }
    }

    pub fn checkpoint(&self) -> Checkpoint {
        Checkpoint {
            changes: self.changes.len(),
            logs: self.logs.len(),
            refund: self.refund,
        }
    }

    pub fn revert(&mut self, checkpoint: &Checkpoint) {
        let (accounts, slots) = (&mut self.accounts.entries, &mut self.slots.entries);
        for change in self.changes.drain(checkpoint.changes..).rev() {
            match change {
                Change::Warmed(i) => accounts[i].warm = false,
                Change::WarmedSlot(i) => slots[i].warm = false,
                Change::Balance(i, balance) => accounts[i].account.balance = balance,
                Change::Nonce(i, nonce) => accounts[i].account.nonce = nonce,
                Change::Code(i, hash, code) => {
                    accounts[i].account.code_hash = hash;
                    accounts[i].code = code;
                }
                Change::Created(i) => {
                    accounts[i].created = false;
                    forget_storage(slots, i);
                }
                Change::Destroyed(i) => accounts[i].destroyed = false,
                Change::Slot(i, value) => slots[i].value = value,
                Change::Transient(i, value) => self.transient.entries[i].value = value,
            }
        }
        self.logs.truncate(checkpoint.logs);
        self.refund = checkpoint.refund;
    }

    /// Position of the account, which may not be loaded yet.
    pub fn account(&mut self, address: &Address) -> usize {
        let found = self
            .accounts
            .find(hash_address(address), |entry| entry.address == *address);
        match found {
            Some(position) => position,
            None => {
                let warm = crate::precompiles::id(address).is_some();
                self.accounts.insert(AccountState::new(*address, warm))
            }
        }
    }

    /// Whether the account was cold until now.
    pub fn warm(&mut self, position: usize) -> bool {
        let was_warm = core::mem::replace(&mut self.accounts.entries[position].warm, true);
        if !was_warm {
            self.changes.push(Change::Warmed(position));
        }
        !was_warm
    }

    /// Position of the slot, which may not be loaded yet.
    #[inline(always)]
    pub fn slot(&mut self, account: usize, key: &U256) -> usize {
        let account = account as u32;
        let found = self.slots.find(hash_slot(account, key), |entry| {
            entry.key == *key && entry.account == account
        });
        match found {
            Some(position) => position,
            None => self.slots.insert(Slot {
                account,
                key: *key,
                original: U256::ZERO,
                value: U256::ZERO,
                loaded: false,
                warm: false,
            }),
        }
    }

    /// Whether the slot was cold until now.
    #[inline(always)]
    pub fn warm_slot(&mut self, position: usize) -> bool {
        let was_warm = core::mem::replace(&mut self.slots.entries[position].warm, true);
        if !was_warm {
            self.changes.push(Change::WarmedSlot(position));
        }
        !was_warm
    }

    pub fn set_slot(&mut self, position: usize, value: U256) {
        let previous = core::mem::replace(&mut self.slots.entries[position].value, value);
        self.changes.push(Change::Slot(position, previous));
    }

    fn find_transient(&self, account: usize, key: &U256) -> Option<usize> {
        let account = account as u32;
        self.transient.find(hash_slot(account, key), |entry| {
            entry.key == *key && entry.account == account
        })
    }

    pub fn transient(&self, account: usize, key: &U256) -> U256 {
        match self.find_transient(account, key) {
            Some(position) => self.transient.entries[position].value,
            None => U256::ZERO,
        }
    }

    pub fn set_transient(&mut self, account: usize, key: U256, value: U256) {
        let position = match self.find_transient(account, &key) {
            Some(position) => position,
            None => self.transient.insert(TransientSlot {
                account: account as u32,
                key,
                value: U256::ZERO,
            }),
        };
        let previous = core::mem::replace(&mut self.transient.entries[position].value, value);
        self.changes.push(Change::Transient(position, previous));
    }

    pub fn set_balance(&mut self, position: usize, balance: U256) {
        let account = &mut self.accounts.entries[position].account;
        let previous = core::mem::replace(&mut account.balance, balance);
        self.changes.push(Change::Balance(position, previous));
    }

    /// Moves ether that `from` is known to have.
    pub fn transfer(&mut self, from: usize, to: usize, amount: U256) {
        let balance = self.accounts.entries[from].account.balance;
        self.set_balance(from, balance.wrapping_sub(amount));
        let balance = self.accounts.entries[to].account.balance;
        self.set_balance(to, balance.wrapping_add(amount));
    }

    pub fn increment_nonce(&mut self, position: usize) {
        let account = &mut self.accounts.entries[position].account;
        self.changes.push(Change::Nonce(position, account.nonce));
        account.nonce += 1;
    }

    pub fn set_code(&mut self, position: usize, hash: Hash, code: Rc<Code>) {
        let entry = &mut self.accounts.entries[position];
        let previous_hash = core::mem::replace(&mut entry.account.code_hash, hash);
        let previous_code = entry.code.replace(code);
        self.changes
            .push(Change::Code(position, previous_hash, previous_code));
    }

    /// Starts a contract: nonce 1, and storage as if nothing had ever been there.
    pub fn create(&mut self, position: usize) {
        self.accounts.entries[position].created = true;
        self.changes.push(Change::Created(position));
        forget_storage(&mut self.slots.entries, position);
        self.increment_nonce(position);
    }

    pub fn destroy(&mut self, position: usize) {
        if !core::mem::replace(&mut self.accounts.entries[position].destroyed, true) {
            self.changes.push(Change::Destroyed(position));
        }
    }
}

/// Has the slots of an account loaded again, because it was just created or creating it failed.
/// The call has not written to them: without code, an account cannot.
fn forget_storage(slots: &mut [Slot], account: usize) {
    for slot in slots.iter_mut() {
        if slot.account as usize == account {
            slot.loaded = false;
        }
    }
}
