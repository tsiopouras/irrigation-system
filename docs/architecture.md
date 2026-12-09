# Architecture and hardware integration

## Data flow

```
 SimulationProvider ─┐                                   ┌─> REST API ──> web interface
 (later: Hardware-   │   DeviceMessage   FarmService     │
  Provider + MQTT,   ├─> normalise ──> observed state ──>├─> WebSocket /api/ws (1 snapshot per second)
  Modbus, REST ...)  │   + dedupe        │               │
                     │                   v               └─> SQLite (history, alerts, audit, config)
 WeatherProvider ────┘         monitoring rules
                                     │ Conditions
                                     v
                               AlertEngine ──> NotificationService (in-app; email/push/webhook prepared)

 user command ─> role check ─> confirmation ─> IrrigationController ─> provider.send_command
                                                       └─ result verified (ack, position feedback, flow)
```

The platform never reads the simulator's internal state, except on the admin-only "true values" panel. It sees only what the devices report. That is why a disconnected sensor shows its last value as stale, and why a valve that reports "closed" while water flows through it becomes an alert.

## Main components

| Component | File | Role |
| --- | --- | --- |
| `DataProvider` | `backend/app/providers/base.py` | Interface: `step(now, dt)` returns device messages; `send_command()` returns what actually happened |
| `SimulationProvider` | `backend/app/providers/simulation.py` | Physics of the demo farm: hydraulics, pumps, tank, soil moisture, greenhouse climate, and every injectable fault |
| `HardwareProvider` + adapters | `backend/app/providers/hardware.py` | Placeholders for MQTT, REST, WebSocket, Modbus, ESP32, irrigation controllers, weather stations |
| `WeatherProvider` | `backend/app/providers/weather.py` | Current conditions and forecast. Simulated; an external station or forecast API can replace it |
| Message format | `backend/app/providers/messages.py` | `DeviceMessage`, `DeviceCommand`, `CommandResult`, validation (`normalize_message`) and deduplication |
| Monitoring rules | `backend/app/engine/monitoring.py` | Pure function from observed state to a list of conditions, each with plain-language text and technical details |
| `AlertEngine` | `backend/app/engine/alerts.py` | One alert per condition key: raise, update, escalate, auto-resolve after a quiet period, manual acknowledge and resolve |
| `IrrigationController` | `backend/app/engine/controller.py` | Valve and zone commands, verification of results (`TIMEOUT`, `NO_ACK`, `POSITION_MISMATCH`, `GATEWAY_OFFLINE`) |
| `ScheduleRunner` | `backend/app/engine/scheduler.py` | Runs schedules on the farm clock. Skips only for a paused zone, a zone already running, or an explicit user rain rule |
| Recommendations | `backend/app/engine/recommendations.py` | Rule-based advice with the reasons behind it. It never changes anything on its own |
| `ReportingService` | `backend/app/engine/reporting.py` | Reports built from recorded data, with PDF and CSV export |

## Connecting real equipment

1. Implement an adapter (for example MQTT). It subscribes to device telemetry and turns each payload into a `DeviceMessage`:

   ```json
   {"device_id": "SM-01", "device_type": "soil_moisture_sensor", "ts": 1733740000,
    "seq": 812, "readings": {"soil_moisture": 34.2}, "battery": 81, "signal": -70, "error_codes": []}
   ```

2. Implement `HardwareProvider.step()` to drain the adapters' queues, and `send_command()` to publish commands and wait for the device's confirmed state.
3. Construct `FarmService` with the hardware provider instead of `SimulationProvider`. Monitoring, alerts, schedules, reports and the interface stay the same.
4. Give each device and zone its surveyed latitude/longitude. The map can then switch from the local grid to map tiles.

Use the message tester (Settings → Hardware integration, or `POST /api/ingest/validate`) to check payloads before wiring a device.

## Security requirements before production

- Per-device credentials (TLS client certificates, LoRaWAN keys). Never shared secrets.
- Real user authentication instead of the demo user switcher. Keep the existing role checks on every endpoint.
- HTTPS only. Rate limiting on command endpoints.
- Field-side safety: idempotent command IDs, timeouts, position feedback, valves that close on lost connectivity, and pump interlocks against closed valves.
