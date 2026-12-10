# MQTT and Modbus TCP

Besides the HTTPS device API and Libelium, the server version can take data from an **MQTT broker** and from **Modbus TCP** equipment (PLCs, pump controllers, inverters, I/O modules). Both are set up per farm in **Settings → Connect devices**, by an administrator.

Only devices marked as **real devices** on the map are accepted. Messages for simulated or unknown devices are refused and listed in the event log as *Message rejected*. Everything that arrives goes through the same checks, monitoring and alerts as the HTTPS device API.

The copy that runs only in the browser (GitHub Pages) cannot open network connections, so these cards only explain what they do there.

## MQTT

Enter the broker address, port, TLS on or off, and a username and password if the broker needs them, then **Connect**. The card shows whether the farm is connected, how many messages arrived and when the last one came.

Topics (the prefix defaults to `irrigation/<farm id>`, e.g. `irrigation/main`; you can set your own):

| Topic | Direction | Payload |
|---|---|---|
| `<prefix>/devices/<device id>/telemetry` | device → farm | the same JSON as the HTTPS messages: `{"readings": {"soil_moisture": 31.5}, "battery": 80}` |
| `<prefix>/devices/<device id>/commands` | farm → valve | `{"id": "c-…", "action": "open"}` or `"close"` |
| `<prefix>/devices/<device id>/ack` | valve → farm | `{"id": "c-…", "ok": true, "position": "open"}` |
| `<prefix>/libelium` | Meshlium/Waspmote → farm | Waspmote frames (text or binary) or Meshlium rows, see [LIBELIUM.md](LIBELIUM.md) |

A valve command waits for its `ack`. If none arrives within 3 minutes, the command is marked as expired and an alert is raised. Payloads that are not JSON objects are rejected.

Quick test with the Mosquitto command-line tools:

```bash
mosquitto_pub -h <broker> -t irrigation/main/devices/SM-03/telemetry -m '{"readings":{"soil_moisture":27.5},"battery":71}'
mosquitto_sub -h <broker> -t 'irrigation/main/devices/+/commands'   # then open V-04 in the app
mosquitto_pub -h <broker> -t irrigation/main/devices/V-04/ack -m '{"id":"<id from the command>","ok":true,"position":"open"}'
```

The password is stored on the server and is never sent back to the browser (it shows as dots).

## Modbus TCP

Add a Modbus device with its IP address, port (normally 502), unit id and how often to read it. Then link:

- **Registers → readings.** Pick the real device and the reading (soil moisture, temperature, flow, pressure, tank level, pump running, …), the register address, holding or input register, data type (uint16, int16, uint32, int32, float32) and, for 32-bit values, the word order. The reading is `register value × scale + offset`; a sensor that sends 315 for 31.5 % needs scale 0.1.
- **Valves → coils.** A valve opens when its coil is written 1 and closes with 0. The position is read back (from the same coil or a separate *position coil*) to confirm the command. If the position does not follow, the command fails and an alert is raised.

Addresses start at 0: if the manual lists holding register 40001, enter 0; input register 30001 is 0 as well, with *input* selected.

The server has to be on the same network as the Modbus equipment (or reach it through a VPN), because Modbus TCP has no security of its own and should never be exposed to the internet.

## Tests

`backend/tests/test_bridges.py` runs both against real protocol traffic: a local MQTT broker (amqtt) and a small Modbus TCP server (`tests/fake_modbus.py`). It covers telemetry, commands and acknowledgements, a stuck coil, an unreachable PLC, refused simulated devices and the masked password. It has not been tried with physical PLCs or a public broker yet.
