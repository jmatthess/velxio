use core::{
    cell::{Cell, RefCell},
    future::poll_fn,
    task::Poll,
};

use bt_hci::{
    ControllerToHostPacket, FixedSizeValue,
    cmd::{
        self, Cmd,
        le::{LeSetAddrResolutionEnable, LeSetAdvEnable},
    },
    controller::{Controller, ControllerCmdAsync, ControllerCmdSync, ExternalController},
    data::{AclPacket, IsoPacket, SyncPacket},
};
use embassy_sync::waitqueue::WakerRegistration;
use esp_radio::ble::controller::{BleConnector, BleConnectorError};

// TrouBLE 0.7 can start a new advertisement while its background task is
// updating the resolving list. ESP32-C6 rejects changes to address resolution
// while advertising, so wait for the update before taking an HCI command slot.
pub(super) struct BleController {
    controller: ExternalController<BleConnector<'static>, 20>,
    updating_resolving_list: Cell<bool>,
    advertising_waiter: RefCell<WakerRegistration>,
}

impl BleController {
    pub(super) fn new(connector: BleConnector<'static>) -> Self {
        Self {
            controller: ExternalController::new(connector),
            updating_resolving_list: Cell::new(false),
            advertising_waiter: RefCell::new(WakerRegistration::new()),
        }
    }
}

impl embedded_io::ErrorType for BleController {
    type Error = BleConnectorError;
}

impl Controller for BleController {
    async fn write_acl_data(&self, packet: &AclPacket<'_>) -> Result<(), Self::Error> {
        self.controller.write_acl_data(packet).await
    }

    async fn write_sync_data(&self, packet: &SyncPacket<'_>) -> Result<(), Self::Error> {
        self.controller.write_sync_data(packet).await
    }

    async fn write_iso_data(&self, packet: &IsoPacket<'_>) -> Result<(), Self::Error> {
        self.controller.write_iso_data(packet).await
    }

    async fn read<'a>(&self, buf: &'a mut [u8]) -> Result<ControllerToHostPacket<'a>, Self::Error> {
        self.controller.read(buf).await
    }
}

impl<C: cmd::SyncCmd> ControllerCmdSync<C> for BleController
where
    C::Return: FixedSizeValue,
{
    async fn exec(&self, command: &C) -> Result<C::Return, cmd::Error<Self::Error>> {
        if C::OPCODE == LeSetAddrResolutionEnable::OPCODE || C::OPCODE == LeSetAdvEnable::OPCODE {
            // These commands have a three-byte HCI header and one enable byte.
            let mut bytes = [0; 4];
            command
                .write_hci(&mut bytes[..])
                .expect("HCI enable command is four bytes");
            let enable = bytes[3] != 0;

            if C::OPCODE == LeSetAddrResolutionEnable::OPCODE {
                self.updating_resolving_list.set(true);
                let result = ControllerCmdSync::exec(&self.controller, command).await;
                if enable || result.is_err() {
                    self.updating_resolving_list.set(false);
                    self.advertising_waiter.borrow_mut().wake();
                }
                return result;
            }

            if enable {
                poll_fn(|cx| {
                    if self.updating_resolving_list.get() {
                        self.advertising_waiter.borrow_mut().register(cx.waker());
                        Poll::Pending
                    } else {
                        Poll::Ready(())
                    }
                })
                .await;
            }
        }

        ControllerCmdSync::exec(&self.controller, command).await
    }
}

impl<C: cmd::AsyncCmd> ControllerCmdAsync<C> for BleController {
    async fn exec(&self, command: &C) -> Result<(), cmd::Error<Self::Error>> {
        ControllerCmdAsync::exec(&self.controller, command).await
    }
}
