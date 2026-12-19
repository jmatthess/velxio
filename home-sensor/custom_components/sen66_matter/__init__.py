"""Additional SEN66 measurements over the Home Assistant Matter fabric."""

import asyncio
from datetime import timedelta
import logging
import math

from homeassistant.components.matter.helpers import get_device_id
from homeassistant.config_entries import ConfigEntry, ConfigEntryState
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed
from matter_server.common.errors import MatterError

DOMAIN = "sen66_matter"
CLUSTER_ID = 0xFFF1FC66
CHANNELS = (("PM4", "µg/m³"), ("VOC index", None), ("NOx index", None))
SETTINGS = (("sample_s", "Sampling interval", 300), ("samples", "Averaging length", 900))
PLATFORMS = [Platform.SENSOR, Platform.NUMBER]


def matter_client(hass: HomeAssistant, entry_id: str):
    entry = hass.config_entries.async_get_entry(entry_id)
    if entry and entry.domain == "matter" and entry.state == ConfigEntryState.LOADED:
        return entry.runtime_data.adapter.matter_client
    return None


class Sen66Coordinator(DataUpdateCoordinator):
    def __init__(self, hass: HomeAssistant, entry: ConfigEntry):
        super().__init__(
            hass, logging.getLogger(__name__), name=DOMAIN, config_entry=entry,
            update_interval=timedelta(minutes=1),
        )
        self.matter_entry_id = entry.data["matter_entry_id"]
        self.node_id = entry.data["node_id"]
        self.endpoint = entry.data["endpoint"]
        self.paths = [
            f"{self.endpoint}/{CLUSTER_ID}/{i}"
            for i in range(len(CHANNELS) + len(SETTINGS))
        ]
        self.label_path = f"{self.endpoint}/65/0"
        self._write_lock = asyncio.Lock()

    async def async_set_setting(self, index: int, value: float):
        key, _, maximum = SETTINGS[index]
        if not 1 <= value <= maximum or int(value) != value:
            raise ServiceValidationError(f"{key} requires an integer from 1 to {maximum}")
        async with self._write_lock:
            client = matter_client(self.hass, self.matter_entry_id)
            if client is None:
                raise HomeAssistantError("Matter server unavailable")
            try:
                async with asyncio.timeout(30):
                    response = await client.read_attribute(self.node_id, self.label_path)
                    labels = response.get(self.label_path) if isinstance(response, dict) else None
                    if not isinstance(labels, list) or not all(
                        isinstance(item, dict)
                        and isinstance(item.get("0"), str)
                        and isinstance(item.get("1"), str)
                        for item in labels
                    ):
                        raise HomeAssistantError("Cannot safely update the Matter label list")
                    updated = [item for item in labels if item["0"] != key]
                    updated.append({"0": key, "1": str(int(value))})
                    status = await client.write_attribute(self.node_id, self.label_path, updated)
                    if isinstance(status, list) and any(item.get("status") != 0 for item in status):
                        raise HomeAssistantError(f"Matter rejected the {key} update")
            except (MatterError, OSError, TimeoutError) as err:
                raise HomeAssistantError(f"Could not write {key}: {err}") from err
            for delay in (0.6, 1, 2):
                await asyncio.sleep(delay)
                await self.async_refresh()
                if self.last_update_success and self.data[len(CHANNELS) + index] == value:
                    return
            raise HomeAssistantError(f"Device did not confirm {key}")

    async def _async_update_data(self):
        client = matter_client(self.hass, self.matter_entry_id)
        if client is None or not client.server_info:
            raise UpdateFailed("Matter server unavailable")
        try:
            node = client.get_node(self.node_id)
            if not node.available or self.endpoint not in node.endpoints:
                raise UpdateFailed("SEN66 endpoint unavailable")
            self.device_id = get_device_id(client.server_info, node.endpoints[self.endpoint])
            async with asyncio.timeout(30):
                values = await client.read_attribute(self.node_id, self.paths)
        except (MatterError, OSError, TimeoutError) as err:
            raise UpdateFailed(f"SEN66 read failed: {err}") from err
        if not isinstance(values, dict) or not values.keys() & set(self.paths):
            raise UpdateFailed("No SEN66 attributes returned")
        result = []
        for path in self.paths:
            value = values.get(path)
            if value is not None and (
                type(value) not in (int, float) or not math.isfinite(value)
            ):
                raise UpdateFailed(f"Invalid reading at {path}")
            result.append(value)
        seconds, samples = result[len(CHANNELS):]
        for setting, (key, _, maximum) in zip((seconds, samples), SETTINGS, strict=True):
            if type(setting) is not int or not 1 <= setting <= maximum:
                raise UpdateFailed(f"Invalid device setting {key}")
        self.update_interval = timedelta(seconds=min(60, seconds * samples))
        return tuple(result)


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    coordinator = Sen66Coordinator(hass, entry)
    await coordinator.async_config_entry_first_refresh()
    entry.runtime_data = coordinator
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
