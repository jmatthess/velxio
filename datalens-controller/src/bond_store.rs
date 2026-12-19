//! The one Bluetooth bond (host identity, keys and the host's notification
//! settings) kept in flash, so the paired PC still works after a reset or a
//! deep-sleep wake (which is a reset).
//!
//! It lives in the last 4 KB sector of the `nvs` partition of the default
//! ESP-IDF / espflash partition table (nvs 0x9000..0xF000, phy_init 0xF000,
//! factory app 0x10000). Nothing else in this firmware uses NVS, and espflash
//! does not erase it when flashing, so a bond also survives reflashing.
//!
//! Record (little-endian), `RECORD_LEN` bytes at [`BOND_OFFSET`]:
//!
//! | Offset | Size | Field                                           |
//! |--------|------|-------------------------------------------------|
//! | 0      | 4    | magic `DLB1`                                    |
//! | 4      | 1    | version (1)                                     |
//! | 5      | 1    | peer identity address kind                      |
//! | 6      | 6    | peer identity address                           |
//! | 12     | 1    | 1 if the peer sent an IRK                       |
//! | 13     | 16   | peer IRK                                        |
//! | 29     | 16   | LTK                                             |
//! | 45     | 1    | security level (0 none, 1 encrypted, 2 auth.)   |
//! | 46     | 1    | CCCD table length                               |
//! | 47     | 64   | CCCD table (trouble-host `ClientAttTable::raw`) |
//! | 111    | 4    | CRC-32 of bytes 0..111                          |

use esp_hal::peripherals::FLASH;
use esp_storage::{FlashStorage, FlashStorageError};
use trouble_host::prelude::*;

/// Flash address of the bond record: the last sector of the nvs partition.
pub const BOND_OFFSET: u32 = 0xE000;
/// Room for the host's CCCD table (trouble-host's default client ATT table is 64 bytes).
pub const CCCD_MAX: usize = 64;

const MAGIC: [u8; 4] = *b"DLB1";
const VERSION: u8 = 1;
const CRC_AT: usize = 47 + CCCD_MAX;
const RECORD_LEN: usize = CRC_AT + 4 + 1; // padded to a multiple of 4

/// A bond plus the host's CCCD (notification) settings.
#[derive(Clone)]
pub struct BondRecord {
    pub bond: BondInformation,
    cccd_len: usize,
    cccd: [u8; CCCD_MAX],
}

impl BondRecord {
    pub fn new(bond: BondInformation) -> Self {
        Self { bond, cccd_len: 0, cccd: [0; CCCD_MAX] }
    }

    /// The saved CCCD table, empty if none.
    pub fn cccd(&self) -> &[u8] {
        &self.cccd[..self.cccd_len]
    }

    /// Replaces the CCCD table; false (and unchanged) if it does not fit.
    pub fn set_cccd(&mut self, raw: &[u8]) -> bool {
        if raw.len() > CCCD_MAX {
            return false;
        }
        self.cccd = [0; CCCD_MAX];
        self.cccd[..raw.len()].copy_from_slice(raw);
        self.cccd_len = raw.len();
        true
    }

    fn encode(&self) -> [u8; RECORD_LEN] {
        let mut b = [0u8; RECORD_LEN];
        let id = &self.bond.identity;
        b[0..4].copy_from_slice(&MAGIC);
        b[4] = VERSION;
        b[5] = id.addr.kind.as_raw();
        b[6..12].copy_from_slice(id.addr.addr.raw());
        if let Some(irk) = id.irk {
            b[12] = 1;
            b[13..29].copy_from_slice(&irk.to_le_bytes());
        }
        b[29..45].copy_from_slice(&self.bond.ltk.to_le_bytes());
        b[45] = match self.bond.security_level {
            SecurityLevel::NoEncryption => 0,
            SecurityLevel::Encrypted => 1,
            SecurityLevel::EncryptedAuthenticated => 2,
        };
        b[46] = self.cccd_len as u8;
        b[47..47 + CCCD_MAX].copy_from_slice(&self.cccd);
        let crc = crc32(&b[..CRC_AT]);
        b[CRC_AT..CRC_AT + 4].copy_from_slice(&crc.to_le_bytes());
        b
    }

    fn decode(b: &[u8; RECORD_LEN]) -> Option<Self> {
        if b[0..4] != MAGIC || b[4] != VERSION {
            return None;
        }
        let crc = u32::from_le_bytes([b[CRC_AT], b[CRC_AT + 1], b[CRC_AT + 2], b[CRC_AT + 3]]);
        if crc != crc32(&b[..CRC_AT]) {
            return None;
        }
        let mut addr = [0u8; 6];
        addr.copy_from_slice(&b[6..12]);
        let mut key = [0u8; 16];
        let irk = if b[12] == 1 {
            key.copy_from_slice(&b[13..29]);
            IdentityResolvingKey::from_le_bytes(key)
        } else {
            None
        };
        key.copy_from_slice(&b[29..45]);
        let ltk = LongTermKey::from_le_bytes(key);
        let security_level = match b[45] {
            1 => SecurityLevel::Encrypted,
            2 => SecurityLevel::EncryptedAuthenticated,
            _ => return None,
        };
        let identity = Identity { addr: Address::new(AddrKind::new(b[5]), BdAddr::new(addr)), irk };
        let mut record = Self::new(BondInformation::new(identity, ltk, security_level, true));
        let cccd_len = b[46] as usize;
        if cccd_len > CCCD_MAX {
            return None;
        }
        record.set_cccd(&b[47..47 + cccd_len]);
        Some(record)
    }
}

/// Reads and writes the bond record.
pub struct BondStore {
    flash: FlashStorage<'static>,
}

impl BondStore {
    pub fn new(flash: FLASH<'static>) -> Self {
        Self { flash: FlashStorage::new(flash) }
    }

    /// The stored bond, if there is a valid one.
    pub fn load(&mut self) -> Option<BondRecord> {
        let mut b = [0u8; RECORD_LEN];
        self.flash.read(BOND_OFFSET, &mut b).ok()?;
        BondRecord::decode(&b)
    }

    /// Stores `record` in place of the old one. Does nothing when the flash
    /// already holds exactly this record (no needless sector erase).
    pub fn save(&mut self, record: &BondRecord) -> Result<(), FlashStorageError> {
        let new = record.encode();
        let mut old = [0u8; RECORD_LEN];
        if self.flash.read(BOND_OFFSET, &mut old).is_ok() && old == new {
            return Ok(());
        }
        self.flash.write(BOND_OFFSET, &new)
    }
}

/// CRC-32 (IEEE, reflected), bit by bit: the record is tiny.
fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}
