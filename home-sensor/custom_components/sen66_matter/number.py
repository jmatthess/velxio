"""Sampling settings stored on the SEN66 Matter node."""

from homeassistant.components.matter.const import ID_TYPE_DEVICE_ID
from homeassistant.components.number import NumberEntity, NumberMode
from homeassistant.const import EntityCategory, UnitOfTime
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from . import CHANNELS, SETTINGS, Sen66Coordinator


async def async_setup_entry(hass, entry, async_add_entities):
    async_add_entities(
        Sen66Number(entry.runtime_data, index) for index in range(len(SETTINGS))
    )


class Sen66Number(CoordinatorEntity[Sen66Coordinator], NumberEntity):
    _attr_has_entity_name = True
    _attr_entity_category = EntityCategory.CONFIG
    _attr_native_min_value = 1
    _attr_native_step = 1
    _attr_mode = NumberMode.BOX

    def __init__(self, coordinator, index):
        super().__init__(coordinator)
        self.index = index
        key, self._attr_name, self._attr_native_max_value = SETTINGS[index]
        self._attr_native_unit_of_measurement = (
            UnitOfTime.SECONDS if key == "sample_s" else "samples"
        )
        self._attr_unique_id = f"{coordinator.device_id}_{coordinator.paths[len(CHANNELS) + index]}"
        self._attr_device_info = DeviceInfo(
            identifiers={("matter", f"{ID_TYPE_DEVICE_ID}_{coordinator.device_id}")}
        )

    @property
    def native_value(self):
        return self.coordinator.data[len(CHANNELS) + self.index]

    async def async_set_native_value(self, value):
        await self.coordinator.async_set_setting(self.index, value)
