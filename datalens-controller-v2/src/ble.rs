//! Bluetooth LE HID (HID over GATT): the controller pairs with a PC as a
//! keyboard + mouse called "DataLens Controller".
//!
//! - GATT: HID service 0x1812 (HID Information, Report Map, HID Control Point,
//!   Protocol Mode, two Input Reports with Report Reference descriptors),
//!   Device Information 0x180A (manufacturer, PnP ID) and Battery 0x180F (the
//!   level measured by `crate::battery`, sent here as [`Command::Battery`]).
//!   The HID characteristics need an encrypted link, so a host that reads
//!   them without a bond gets "insufficient encryption" and pairs.
//! - Report map: report 1 = boot-style keyboard (modifiers, reserved, 6 keys),
//!   report 2 = mouse (3 buttons, X, Y, wheel).
//! - Security: LE Secure Connections, Just Works (no IO), bondable. The bond
//!   (keys + host identity + its notification settings) is kept in flash by
//!   [`crate::bond_store`], so the host reconnects after a reset or deep-sleep
//!   wake. One bond only: a new pairing replaces the old host.
//! - Advertising: in pairing mode, discoverable and connectable; any host may
//!   connect and bond, but a host that comes back with an existing bond (it
//!   encrypts with its old keys instead of pairing) is dropped, so a nearby
//!   bonded PC cannot take the slot from the new one. A host that removed the
//!   controller pairs afresh and is kept. Otherwise, when a bond exists,
//!   connectable but not discoverable, so the bonded host reconnects on its
//!   own; a connection from any other host is dropped at once. (trouble-host
//!   0.7 has a filter accept list, `Peripheral::set_filter_accept_list`, but
//!   it matches raw addresses; a host on a private address would only match
//!   through the controller's resolving list, so the bond is checked on
//!   connect instead, which works either way.) With no bond and no pairing,
//!   nothing is advertised.
//!
//! The button loop talks to this task through [`COMMANDS`] and reads
//! [`CONNECTED`] and [`PAIRING_ADVERTISING`] for the blue light.

use core::cell::{Cell, RefCell};
use core::sync::atomic::{AtomicBool, Ordering};

use embassy_futures::select::{Either, select};
use embassy_sync::{blocking_mutex::raw::CriticalSectionRawMutex, channel::Channel};
use embassy_time::{Duration, Timer};
use esp_hal::peripherals::{BT, FLASH};
use esp_println::println;
use esp_radio::ble::controller::BleConnector;
use trouble_host::prelude::*;

use crate::bond_store::{BondRecord, BondStore};

mod hci_controller;
use hci_controller::BleController;

/// Name in the GAP service and the scan response (22 bytes at most).
pub const DEVICE_NAME: &str = "DataLens Controller";

/// What the button loop asks of the Bluetooth task.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Command {
    /// Mode 1 event press: left mouse button down, then up.
    MouseClick,
    /// Mode 2 event press: key F13 down, then up.
    KeyF13,
    /// Pairing started: drop the current host and advertise discoverable.
    PairingStart,
    /// Pairing ended (connection, cancel or timeout).
    PairingStop,
    /// About to deep-sleep: drop the connection politely.
    Disconnect,
    /// New battery level (0-100 %) for the Battery service.
    Battery(u8),
}

/// Commands from the button loop.
pub static COMMANDS: Channel<CriticalSectionRawMutex, Command, 8> = Channel::new();
/// True while a host is connected over an encrypted (paired) link.
pub static CONNECTED: AtomicBool = AtomicBool::new(false);
/// True while the radio is advertising in discoverable pairing mode.
pub static PAIRING_ADVERTISING: AtomicBool = AtomicBool::new(false);

/// HID usage of key F13 (keyboard page 0x07).
const KEY_F13: u8 = 0x68;
const REPORT_ID_KEYBOARD: u8 = 1;
const REPORT_ID_MOUSE: u8 = 2;
/// Report Reference descriptor: report type 1 = input.
const REPORT_TYPE_INPUT: u8 = 1;

/// Composite report map: keyboard (ID 1) and mouse (ID 2).
const REPORT_MAP: &[u8] = &[
    // Keyboard, report ID 1: 8 bytes = modifiers, reserved, 6 key codes.
    0x05, 0x01, //       Usage Page (Generic Desktop)
    0x09, 0x06, //       Usage (Keyboard)
    0xA1, 0x01, //       Collection (Application)
    0x85, REPORT_ID_KEYBOARD, // Report ID (1)
    0x05, 0x07, //         Usage Page (Keyboard/Keypad)
    0x19, 0xE0, //         Usage Minimum (Left Control)
    0x29, 0xE7, //         Usage Maximum (Right GUI)
    0x15, 0x00, //         Logical Minimum (0)
    0x25, 0x01, //         Logical Maximum (1)
    0x75, 0x01, //         Report Size (1)
    0x95, 0x08, //         Report Count (8)
    0x81, 0x02, //         Input (Data, Variable, Absolute): modifiers
    0x95, 0x01, //         Report Count (1)
    0x75, 0x08, //         Report Size (8)
    0x81, 0x01, //         Input (Constant): reserved
    0x95, 0x06, //         Report Count (6)
    0x75, 0x08, //         Report Size (8)
    0x15, 0x00, //         Logical Minimum (0)
    0x25, 0x73, //         Logical Maximum (0x73 = F24; F13 is 0x68)
    0x05, 0x07, //         Usage Page (Keyboard/Keypad)
    0x19, 0x00, //         Usage Minimum (0)
    0x29, 0x73, //         Usage Maximum (0x73)
    0x81, 0x00, //         Input (Data, Array): key codes
    0xC0, //             End Collection
    // Mouse, report ID 2: 4 bytes = buttons, X, Y, wheel.
    0x05, 0x01, //       Usage Page (Generic Desktop)
    0x09, 0x02, //       Usage (Mouse)
    0xA1, 0x01, //       Collection (Application)
    0x85, REPORT_ID_MOUSE, // Report ID (2)
    0x09, 0x01, //         Usage (Pointer)
    0xA1, 0x00, //         Collection (Physical)
    0x05, 0x09, //           Usage Page (Button)
    0x19, 0x01, //           Usage Minimum (1)
    0x29, 0x03, //           Usage Maximum (3)
    0x15, 0x00, //           Logical Minimum (0)
    0x25, 0x01, //           Logical Maximum (1)
    0x95, 0x03, //           Report Count (3)
    0x75, 0x01, //           Report Size (1)
    0x81, 0x02, //           Input (Data, Variable, Absolute): buttons
    0x95, 0x01, //           Report Count (1)
    0x75, 0x05, //           Report Size (5)
    0x81, 0x03, //           Input (Constant): padding
    0x05, 0x01, //           Usage Page (Generic Desktop)
    0x09, 0x30, //           Usage (X)
    0x09, 0x31, //           Usage (Y)
    0x09, 0x38, //           Usage (Wheel)
    0x15, 0x81, //           Logical Minimum (-127)
    0x25, 0x7F, //           Logical Maximum (127)
    0x75, 0x08, //           Report Size (8)
    0x95, 0x03, //           Report Count (3)
    0x81, 0x06, //           Input (Data, Variable, Relative)
    0xC0, //               End Collection
    0xC0, //             End Collection
];

/// HID Information: bcdHID 1.11, country 0, flags = normally connectable.
const HID_INFO: [u8; 4] = [0x11, 0x01, 0x00, 0x02];
/// PnP ID: vendor ID source 2 (USB-IF), VID 0x303A (Espressif), PID 0x4C44, version 1.00.
const PNP_ID: [u8; 7] = [0x02, 0x3A, 0x30, 0x44, 0x4C, 0x00, 0x01];
/// GAP appearance 0x03C1 (HID keyboard), little-endian, for the advertisement.
const APPEARANCE_KEYBOARD_LE: [u8; 2] = [0xC1, 0x03];
/// AD type "Appearance".
const AD_TYPE_APPEARANCE: u8 = 0x19;

/// The GATT table. Device Information and Battery are only ever read by the
/// host, so the firmware never touches their fields.
mod gatt {
    #![allow(dead_code)]

    use super::*;

    #[gatt_server]
    pub(super) struct Server {
        pub(super) hid: HidService,
        pub(super) device_info: DeviceInfoService,
        pub(super) battery: BatteryService,
    }

    #[gatt_service(uuid = "1812")]
    pub(super) struct HidService {
        #[characteristic(uuid = "2a4a", read, value = HID_INFO, permissions(encrypted))]
        hid_info: [u8; 4],
        #[characteristic(uuid = "2a4b", read, value = REPORT_MAP, permissions(encrypted))]
        report_map: &'static [u8],
        #[characteristic(uuid = "2a4c", write_without_response, permissions(encrypted))]
        control_point: u8,
        /// 1 = report protocol (the only one this device speaks).
        #[characteristic(uuid = "2a4e", read, write_without_response, value = 1, permissions(encrypted))]
        protocol_mode: u8,
        #[characteristic(uuid = "2a4d", read, notify, value = [0u8; 8], permissions(encrypted))]
        #[descriptor(uuid = "2908", read, value = [REPORT_ID_KEYBOARD, REPORT_TYPE_INPUT])]
        pub(super) keyboard: [u8; 8],
        #[characteristic(uuid = "2a4d", read, notify, value = [0u8; 4], permissions(encrypted))]
        #[descriptor(uuid = "2908", read, value = [REPORT_ID_MOUSE, REPORT_TYPE_INPUT])]
        pub(super) mouse: [u8; 4],
    }

    #[gatt_service(uuid = "180a")]
    pub(super) struct DeviceInfoService {
        #[characteristic(uuid = "2a29", read, value = "Velxio")]
        manufacturer: &'static str,
        #[characteristic(uuid = "2a50", read, value = PNP_ID)]
        pnp_id: [u8; 7],
    }

    #[gatt_service(uuid = "180f")]
    pub(super) struct BatteryService {
        /// Set from [`super::Command::Battery`]; 100 until the first reading.
        #[characteristic(uuid = "2a19", read, notify, value = 100)]
        pub(super) level: u8,
    }
}
use gatt::Server;

type Ctrl = BleController;
type Pool = DefaultPacketPool;
type Conn<'s, 'v> = GattConnection<'s, 'v, Pool>;

/// The bond record shared between the connection handlers.
struct Bonds {
    store: RefCell<BondStore>,
    record: RefCell<Option<BondRecord>>,
}

/// A static random address made from the eFuse MAC, so it is the same after
/// every reset (the bonded host finds the controller by it).
fn local_address() -> Address {
    let mac = esp_hal::efuse::base_mac_address();
    let mac = mac.as_bytes(); // most significant byte first
    let mut addr = [0u8; 6]; // least significant byte first
    for (i, byte) in addr.iter_mut().enumerate() {
        *byte = mac[5 - i];
    }
    addr[5] |= 0xC0; // static random address: top two bits set
    Address::random(addr)
}

/// Runs the Bluetooth side forever (returns only if the radio fails to start).
pub async fn run(bt: BT<'static>, flash: FLASH<'static>) {
    let connector = match BleConnector::new(bt, Default::default()) {
        Ok(connector) => connector,
        Err(e) => {
            println!("BLE init failed: {:?}", e);
            return;
        }
    };
    let controller: Ctrl = BleController::new(connector);
    let mut resources: HostResources<Ctrl, Pool, 1, 1, 1, 2> = HostResources::new();
    let address = local_address();
    let stack = trouble_host::new(controller, &mut resources)
        .set_random_address(address)
        .set_io_capabilities(IoCapabilities::NoInputNoOutput)
        .build();
    println!("BLE address {}", address);

    let bonds = Bonds { store: RefCell::new(BondStore::new(flash)), record: RefCell::new(None) };
    let saved = bonds.store.borrow_mut().load();
    match &saved {
        Some(record) => match stack.add_bond_information(record.bond.clone()) {
            Ok(()) => println!("BLE bonded to {}", record.bond.identity.addr),
            Err(e) => println!("BLE bond restore failed: {:?}", e),
        },
        None => println!("BLE no bond: hold power + blue 2 s to pair"),
    }
    *bonds.record.borrow_mut() = saved;

    let server = match Server::new_with_config(GapConfig::Peripheral(PeripheralConfig {
        name: DEVICE_NAME,
        appearance: &appearance::human_interface_device::KEYBOARD,
    })) {
        Ok(server) => server,
        Err(e) => {
            println!("BLE GATT setup failed: {}", e);
            return;
        }
    };

    let mut runner = stack.runner();
    let mut peripheral = stack.peripheral();
    if let Either::First(Err(e)) = select(runner.run(), serve(&stack, &server, &mut peripheral, &bonds)).await {
        PAIRING_ADVERTISING.store(false, Ordering::Relaxed);
        CONNECTED.store(false, Ordering::Relaxed);
        println!("BLE host stopped: {:?}", e);
    }
}

/// Advertise, accept, serve one host, repeat.
async fn serve(
    stack: &Stack<'_, Ctrl, Pool>,
    server: &Server<'_>,
    peripheral: &mut Peripheral<'_, Ctrl, Pool>,
    bonds: &Bonds,
) {
    let mut pairing = false;
    loop {
        let bonded = stack.with_bond_information(|list| list.iter().any(|b| b.is_bonded));
        if !pairing && !bonded {
            // Nobody to reconnect and not pairing: stay quiet.
            pairing = next_pairing_state(server).await;
            continue;
        }
        let advertiser = match advertise(peripheral, pairing).await {
            Some(advertiser) => advertiser,
            None => {
                Timer::after(Duration::from_secs(1)).await;
                continue;
            }
        };
        PAIRING_ADVERTISING.store(pairing, Ordering::Relaxed);
        let outcome = select(advertiser.accept(), next_pairing_state(server)).await;
        PAIRING_ADVERTISING.store(false, Ordering::Relaxed);
        match outcome {
            Either::First(Ok(conn)) => match conn.with_attribute_server(&server.server) {
                Ok(conn) => pairing = connection(stack, server, &conn, pairing, bonds).await,
                Err(e) => println!("BLE GATT attach failed: {:?}", e),
            },
            Either::First(Err(e)) => println!("BLE advertising stopped: {:?}", e),
            // Dropping the advertiser stops advertising; go round with the new mode.
            Either::Second(now_pairing) => pairing = now_pairing,
        }
    }
}

/// Waits for pairing to start or stop; other commands mean nothing while no
/// host is connected.
async fn next_pairing_state(server: &Server<'_>) -> bool {
    loop {
        match COMMANDS.receive().await {
            Command::PairingStart => return true,
            Command::PairingStop => return false,
            Command::Battery(percent) => set_battery(server, percent),
            _ => {}
        }
    }
}

async fn advertise<'d>(
    peripheral: &mut Peripheral<'d, Ctrl, Pool>,
    pairing: bool,
) -> Option<Advertiser<'d, Ctrl, Pool>> {
    let flags = if pairing { LE_GENERAL_DISCOVERABLE | BR_EDR_NOT_SUPPORTED } else { BR_EDR_NOT_SUPPORTED };
    let mut adv_data = [0u8; 31];
    let adv_len = AdStructure::encode_slice(
        &[
            AdStructure::Flags(flags),
            AdStructure::CompleteServiceUuids16(&[[0x12, 0x18], [0x0F, 0x18]]),
            AdStructure::Unknown { ty: AD_TYPE_APPEARANCE, data: &APPEARANCE_KEYBOARD_LE },
        ],
        &mut adv_data,
    )
    .unwrap_or(0);
    let mut scan_data = [0u8; 31];
    let scan_len =
        AdStructure::encode_slice(&[AdStructure::CompleteLocalName(DEVICE_NAME.as_bytes())], &mut scan_data)
            .unwrap_or(0);
    // Fast while pairing so the PC finds it quickly; slower for reconnects.
    let (min_ms, max_ms) = if pairing { (30, 50) } else { (100, 150) };
    let params = AdvertisementParameters {
        interval_min: Duration::from_millis(min_ms),
        interval_max: Duration::from_millis(max_ms),
        ..Default::default()
    };
    let data = Advertisement::ConnectableScannableUndirected {
        adv_data: &adv_data[..adv_len],
        scan_data: &scan_data[..scan_len],
    };
    match peripheral.advertise(&params, data).await {
        Ok(advertiser) => {
            println!("BLE advertising ({})", if pairing { "pairing" } else { "reconnect" });
            Some(advertiser)
        }
        Err(e) => {
            println!("BLE advertising failed: {:?}", e);
            None
        }
    }
}

/// Serves one connected host until it disconnects; returns whether pairing
/// mode is on afterwards.
async fn connection(
    stack: &Stack<'_, Ctrl, Pool>,
    server: &Server<'_>,
    conn: &Conn<'_, '_>,
    pairing: bool,
    bonds: &Bonds,
) -> bool {
    let raw = conn.raw();
    let peer = raw.peer_address();
    if !pairing && !raw.is_bonded_peer() {
        println!("BLE reject {}: not paired (hold power + blue 2 s to pair)", peer);
        raw.disconnect();
        while !matches!(conn.next().await, GattConnectionEvent::Disconnected { .. }) {}
        return pairing;
    }
    println!("BLE connect {}", peer);
    if let Err(e) = raw.set_bondable(true) {
        println!("BLE set bondable: {:?}", e);
    }
    if raw.is_bonded_peer() {
        restore_cccd(server, conn, bonds);
    }
    // Ask the host to encrypt (bonded) or pair (new): HID needs it either way.
    let _ = raw.request_security();

    let encrypted = Cell::new(false);
    let pairing = Cell::new(pairing);
    select(
        events(stack, server, conn, bonds, &encrypted, &pairing),
        commands(server, conn, &encrypted, &pairing),
    )
    .await;
    CONNECTED.store(false, Ordering::Relaxed);
    pairing.get()
}

/// Connection and GATT events; returns on disconnect.
async fn events(
    stack: &Stack<'_, Ctrl, Pool>,
    server: &Server<'_>,
    conn: &Conn<'_, '_>,
    bonds: &Bonds,
    encrypted: &Cell<bool>,
    pairing: &Cell<bool>,
) {
    // Set by a pairing on this link (its `Encrypted` event comes first).
    let mut paired_now = false;
    let link_up = || {
        encrypted.set(true);
        CONNECTED.store(true, Ordering::Relaxed);
    };
    loop {
        match conn.next().await {
            GattConnectionEvent::Disconnected { reason } => {
                println!("BLE disconnect ({:?})", reason);
                return;
            }
            GattConnectionEvent::PairingComplete { security_level, bond } => {
                match bond {
                    Some(bond) => {
                        println!("BLE paired ({:?})", security_level);
                        save_bond(stack, server, conn, bond, bonds);
                    }
                    // A bonded host resuming with its stored keys also ends
                    // up here, with no new bond to save.
                    None if conn.raw().is_bonded_peer() => println!("BLE reconnected ({:?})", security_level),
                    None => println!("BLE paired without a bond: the host will not reconnect"),
                }
                paired_now = true;
                link_up();
            }
            GattConnectionEvent::PairingFailed(e) => println!("BLE pairing failed: {:?}", e),
            GattConnectionEvent::Encrypted { bond: Some(_), .. } if pairing.get() => {
                // An already-bonded host came back with its old keys (`bond`
                // is only set when a stored bond was reused; a fresh pairing
                // reports `Encrypted` with no bond, before `PairingComplete`).
                // In pairing mode the slot is for a new pairing (a host that
                // removed the controller pairs afresh and is kept), so drop it.
                println!("BLE pairing mode: dropping bonded host {}", conn.raw().peer_address());
                conn.raw().disconnect();
            }
            GattConnectionEvent::Encrypted { bond, .. } => {
                if bond.is_some() && !paired_now {
                    restore_cccd(server, conn, bonds);
                }
                link_up();
            }
            GattConnectionEvent::BondLost => println!("BLE host lost its keys: pairing again"),
            // Just Works on our side (no display): accept any numeric comparison.
            GattConnectionEvent::PassKeyConfirm(_) => {
                let _ = conn.pass_key_confirm();
            }
            GattConnectionEvent::RequestConnectionParams(request) => {
                if let Err(e) = request.accept(None, stack).await {
                    println!("BLE connection parameters: {:?}", e);
                }
            }
            GattConnectionEvent::Gatt { event } => {
                let write = matches!(event, GattEvent::Write(_));
                match event.accept() {
                    Ok(reply) => reply.send().await,
                    Err(e) => println!("BLE GATT reply failed: {:?}", e),
                }
                if write {
                    save_cccd(server, conn, bonds);
                }
            }
            _ => {}
        }
    }
}

/// Commands from the button loop while a host is connected; never returns.
async fn commands(server: &Server<'_>, conn: &Conn<'_, '_>, encrypted: &Cell<bool>, pairing: &Cell<bool>) {
    loop {
        match COMMANDS.receive().await {
            Command::MouseClick if encrypted.get() => {
                let mouse = &server.hid.mouse;
                notify(mouse, conn, &[0x01, 0, 0, 0]).await; // left button down
                Timer::after(Duration::from_millis(10)).await;
                notify(mouse, conn, &[0x00, 0, 0, 0]).await; // up
            }
            Command::KeyF13 if encrypted.get() => {
                let keyboard = &server.hid.keyboard;
                notify(keyboard, conn, &[0, 0, KEY_F13, 0, 0, 0, 0, 0]).await; // F13 down
                Timer::after(Duration::from_millis(10)).await;
                notify(keyboard, conn, &[0; 8]).await; // all keys up
            }
            Command::PairingStart => {
                pairing.set(true);
                println!("BLE disconnect: pairing mode");
                conn.raw().disconnect();
            }
            Command::PairingStop => pairing.set(false),
            Command::Disconnect => conn.raw().disconnect(),
            Command::Battery(percent) => {
                set_battery(server, percent);
                if encrypted.get()
                    && let Err(e) = server.battery.level.notify(conn, &percent, false).await
                {
                    println!("BLE battery notify failed: {:?}", e);
                }
            }
            _ => {}
        }
    }
}

/// Stores the battery level for hosts that read it.
fn set_battery(server: &Server<'_>, percent: u8) {
    if let Err(e) = server.battery.level.set(&server.server, &percent) {
        println!("BLE battery level not stored: {:?}", e);
    }
}

async fn notify<const N: usize>(characteristic: &Characteristic<[u8; N]>, conn: &Conn<'_, '_>, report: &[u8; N]) {
    if let Err(e) = characteristic.notify(conn, report, false).await {
        println!("BLE report failed: {:?}", e);
    }
}

/// A new bond: becomes the only one, in the stack and in flash.
fn save_bond(stack: &Stack<'_, Ctrl, Pool>, server: &Server<'_>, conn: &Conn<'_, '_>, bond: BondInformation, bonds: &Bonds) {
    // One bond only: forget every other host.
    let mut stale: [Option<Identity>; 2] = [None; 2];
    stack.with_bond_information(|list| {
        for (slot, old) in stale.iter_mut().zip(list.iter().filter(|b| !b.identity.match_identity(&bond.identity))) {
            *slot = Some(old.identity);
        }
    });
    for identity in stale.into_iter().flatten() {
        let _ = stack.remove_bond_information(identity);
    }

    let mut record = BondRecord::new(bond);
    if let Some(table) = server.server.get_client_att_table(conn.raw()) {
        record.set_cccd(table.raw());
    }
    match bonds.store.borrow_mut().save(&record) {
        Ok(()) => println!("BLE bond saved: {}", record.bond.identity.addr),
        Err(e) => println!("BLE bond save failed: {:?}", e),
    }
    *bonds.record.borrow_mut() = Some(record);
}

/// After the host writes an attribute: if it changed its notification
/// settings (CCCDs), keep them with the bond, since a bonded host may not
/// write them again after the controller restarts.
fn save_cccd(server: &Server<'_>, conn: &Conn<'_, '_>, bonds: &Bonds) {
    let raw = conn.raw();
    if !raw.is_bonded_peer() {
        return;
    }
    let Some(table) = server.server.get_client_att_table(raw) else {
        return;
    };
    let mut record = bonds.record.borrow_mut();
    let Some(record) = record.as_mut() else {
        return;
    };
    if !record.bond.identity.match_identity(&raw.peer_identity()) || record.cccd() == table.raw() {
        return;
    }
    if record.set_cccd(table.raw())
        && let Err(e) = bonds.store.borrow_mut().save(record)
    {
        println!("BLE notification settings save failed: {:?}", e);
    }
}

/// A bonded host is back: give it the notification settings it had.
fn restore_cccd(server: &Server<'_>, conn: &Conn<'_, '_>, bonds: &Bonds) {
    let raw = conn.raw();
    let record = bonds.record.borrow();
    let Some(record) = record.as_ref() else {
        return;
    };
    if record.cccd().is_empty() || !record.bond.identity.match_identity(&raw.peer_identity()) {
        return;
    }
    if let Ok(view) = ClientAttTableView::try_from_raw(record.cccd()) {
        server.server.set_client_att_table(raw, &view);
    }
}
