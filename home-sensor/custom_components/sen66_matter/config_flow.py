"""Select the SEN66 after sharing it with Home Assistant Matter."""

import voluptuous as vol

from homeassistant.config_entries import ConfigFlow

from . import CLUSTER_ID, DOMAIN, matter_client


class Sen66Flow(ConfigFlow, domain=DOMAIN):
    async def async_step_user(self, user_input=None):
        options = {}
        for entry in self.hass.config_entries.async_entries("matter"):
            client = matter_client(self.hass, entry.entry_id)
            if client is None:
                continue
            for node in client.get_nodes():
                for endpoint in node.endpoints:
                    servers = node.node_data.attributes.get(f"{endpoint}/29/1") or []
                    if CLUSTER_ID not in servers:
                        continue
                    key = f"{entry.entry_id}:{node.node_id}:{endpoint}"
                    options[key] = f"Node {node.node_id}, endpoint {endpoint}"

        if not options:
            return self.async_abort(reason="not_found")
        if user_input and (key := user_input["device"]) in options:
            await self.async_set_unique_id(key)
            self._abort_if_unique_id_configured()
            entry_id, node_id, endpoint = key.split(":")
            return self.async_create_entry(
                title=f"SEN66 ({options[key]})",
                data={
                    "matter_entry_id": entry_id,
                    "node_id": int(node_id),
                    "endpoint": int(endpoint),
                },
            )
        return self.async_show_form(
            step_id="user",
            data_schema=vol.Schema({vol.Required("device"): vol.In(options)}),
        )
