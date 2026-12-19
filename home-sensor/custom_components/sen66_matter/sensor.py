"""Expose PM4 and gas indices alongside the six standard Matter sensors."""

from homeassistant.components.matter.const import ID_TYPE_DEVICE_ID
from homeassistant.components.sensor import SensorEntity, SensorStateClass
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from . import CHANNELS, Sen66Coordinator


async def async_setup_entry(hass, entry, async_add_entities):
    async_add_entities(
        Sen66Sensor(entry.runtime_data, index) for index in range(len(CHANNELS))
    )


class Sen66Sensor(CoordinatorEntity[Sen66Coordinator], SensorEntity):
    _attr_has_entity_name = True
    _attr_state_class = SensorStateClass.MEASUREMENT
    _attr_suggested_display_precision = 1

    def __init__(self, coordinator, index):
        super().__init__(coordinator)
        self.index = index
        self._attr_name, self._attr_native_unit_of_measurement = CHANNELS[index]
        self._attr_unique_id = f"{coordinator.device_id}_{coordinator.paths[index]}"
        self._attr_device_info = DeviceInfo(
            identifiers={("matter", f"{ID_TYPE_DEVICE_ID}_{coordinator.device_id}")}
        )

    @property
    def native_value(self):
        return self.coordinator.data[self.index]
