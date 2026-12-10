# Smart Irrigation

A smart irrigation and farm-monitoring platform. Monitor every device, get alerts, control valves and zones, run schedules and generate reports.

It starts with a fictional demo farm, **Green Valley Demo Farm** (7 zones, 50 simulated devices). From **Farm setup** you draw your own farm on a satellite map, mark its irrigation zones and place your equipment. Each device is either **simulated** (for testing, works immediately) or **real** (reports through the device API, see [Connecting real devices](#connecting-real-devices)). Every simulated value is labelled as such in the interface.

- **Try it in the browser:** <https://tsiopouras.github.io/irrigation-app/> (everything runs in your browser; real devices cannot connect there).
- **Run it for a real farm:** put the server online, see [docs/DEPLOY.md](docs/DEPLOY.md).

## What it does

| Area | What you get |
| --- | --- |
| Monitoring | Live readings, charts, a map of every device, rule-based alerts with deduplication and auto-resolve |
| Control | Valves, zones, pause/resume, schedules with rain skipping, **automatic irrigation rules** per zone (start below a moisture level, stop above, time windows, rain and budget checks) |
| Alerts that reach you | In the app, plus **Telegram, email (SMTP), SMS (Twilio) and webhooks**, per channel with a minimum severity |
| Weather | **Real forecast from Open-Meteo** for the farm's location (simulated for the demo farm) |
| Water & costs | Litres, m³ and cost per zone (water price plus pump electricity), monthly and season **budgets** with alerts |
| Crop health | **Satellite NDVI per zone from Sentinel-2**, with an NDVI map, history and an alert when a zone drops, see [docs/CROP_HEALTH.md](docs/CROP_HEALTH.md) |
| Devices | HTTPS device API, **MQTT broker**, **Modbus TCP** (PLCs, pump controllers), Libelium Waspmote/Meshlium/LoRaWAN |
| Farms & people | **Several farms** in one installation, **separate user accounts** with a role per farm |
| Safety | **Daily backups**, a **weekly report by email** (PDF + CSV), an audit log |

## Quick start

Requirements: Python 3.11 or newer (tested with 3.13) and Node.js 20.19+ or 22.12+ (tested with 22).

```bash
# 1. Backend dependencies
cd backend
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt     # Windows: .venv\Scripts\pip install -r requirements.txt

# 2. Build the web interface
cd ../frontend
npm install
npm run build

# 3. Start the platform (serves the API and the built interface)
cd ../backend
.venv/bin/python -m app                         # Windows: .venv\Scripts\python -m app
```

Open <http://127.0.0.1:8000>.

On the first start, the server generates 30 days of simulated history. This takes about 15 seconds. Later starts take about 2 seconds and continue from where the farm was left.

Options: `python -m app --host 0.0.0.0 --port 8000` (use `0.0.0.0` to open it from a phone on the same network), `--reload` for development.

### Development mode (live-reloading interface)

Run the backend as above, then in a second terminal:

```bash
cd frontend
npm run dev
```

Open <http://localhost:5173>. Vite forwards `/api` (including the WebSocket) to the backend on port 8000.

### Tests

```bash
cd backend
.venv/bin/python -m pytest -q
```

The 136 tests drive the simulation clock directly. `tests/test_setup.py` covers farm setup, map placement, real devices, queued commands, the device key and sign-in; `tests/test_libelium.py` covers Waspmote frames (checked against the examples in Libelium's guide) and the connector. They cover the device inventory, controls and their failures, every alert test, every scenario, alert deduplication and auto-resolve, schedules, reports and exports, roles, persistence across restarts and message validation.

## Setting up your own farm

**Farm setup** (administrators) walks through six steps:

1. **Farm:** name and time zone.
2. **Location:** search for a village or address (OpenStreetMap Nominatim), paste coordinates, or use your location.
3. **Boundary:** click the corners of your land on the satellite or street map.
4. **Zones:** draw each irrigation zone and pick its crop, field or greenhouse, and soil.
5. **Equipment:** pick a device type and click where it is installed; drag to adjust. Choose *simulated* or *real device* for each. **Add demo devices for testing** places a starter set: valves and sensors in every zone, plus a pump, tank, main flow meter, pressure sensor, gateway and weather station in a free spot.
6. **Review:** warnings for gaps (a zone without a valve or moisture sensor, no main flow meter), then **Create farm**.

**Already drawn in Google Earth?** In step 2 (or 3), **Import from Google Earth** reads a KML or KMZ file saved from Google Earth Pro or Google Earth on the web. Shapes become the farm boundary and zones; placemarks become equipment. Names are used to guess each one ("Boundary"/"Όρια" for the outline, the crop in a field's name, "Valve"/"Βάνα", "Pump"/"Γεώτρηση", "Tank"/"Δεξαμενή" …), and you can change every choice before importing. Lines and items outside the boundary are left out.

The new farm replaces the current one, including its history. Users, crop profiles, settings and the device key are kept. **Administration → Restore demo farm** brings the demo back. The draft is saved in the browser until the farm is created.

After setup, the **Map** page shows the farm on satellite or street tiles. **Google Earth** on the map downloads the farm (boundary, zones, equipment) as a KML file that opens in Google Earth. **Add device** places more equipment, simulated or real. **Move devices** drags them; a device's zone follows where you drop it. A device's panel switches it between simulated and real, or removes it.

Zones, schedules, alerts, the simulator, fault tests and scenarios all work on any layout. Tests that need equipment the farm does not have explain what to add. A farm with real devices runs on real time: the speed control stays at 1×.

## Connecting real devices

Any device that can send HTTPS requests can report: ESP32/Arduino, Raspberry Pi, a PLC gateway, or a LoRaWAN network server through its webhook. **Settings → Connect devices** shows the farm's device key, the address and ready-made curl, Python and ESP32 (Arduino) examples filled in with your device ids.

| Request | Purpose |
| --- | --- |
| `POST /api/device-api/messages` | Readings from one or more devices. The answer lists commands waiting for them. |
| `GET /api/device-api/commands?device_id=V-01` | Commands waiting for these devices (marks them delivered). |
| `POST /api/device-api/commands/{id}/ack` | Confirm a command: `{"ok": true, "position": "open"}`. |
| `GET /api/device-api/devices` | The real devices registered on the map. |

Every request carries the key: `X-Device-Key: dk_…` (or `Authorization: Bearer dk_…`). A message looks like `{"device_id": "SM-01", "readings": {"soil_moisture": 31.5}, "battery": 82}`. The ids are the ones shown on the map.

- Only devices marked as real are accepted; simulated and unknown ids are refused with a reason.
- Readings go through the same validation, deduplication, monitoring rules and alerts as simulated data.
- Valve commands from the app are queued for the device. Until it confirms, the valve shows "waiting for the device to confirm". A command not confirmed within 3 minutes raises a "valve not responding" alert.
- A device that stops reporting goes offline after the monitoring setting (or 2.5× its reporting interval, 5 minutes by default for real devices).
- **Settings → Connect devices → New key** replaces the key; devices with the old key are refused.

### MQTT and Modbus TCP

**Settings → Connect devices** also has an **MQTT broker** card (devices publish to `irrigation/<farm>/devices/<id>/telemetry`, valves get `…/commands` and answer on `…/ack`) and a **Modbus TCP** editor (registers become readings with scale and offset; valves are switched by coils and read back to confirm). Details and a `mosquitto_pub` test: [docs/MQTT_MODBUS.md](docs/MQTT_MODBUS.md).

## Libelium Waspmote sensors

**Settings → Libelium Waspmote** connects Libelium Waspmote and Plug & Sense! nodes:

- **Ways in:** through a Meshlium (HTTP cloud connector), a LoRaWAN network server (The Things Stack or ChirpStack webhook), or straight over 4G/WiFi.
- **Formats:** ASCII and binary Waspmote data frames are parsed, plus Meshlium rows and LoRaWAN uplinks.
- **Setup:** add a Waspmote by its Waspmote ID; its sensors become real devices on the map, with tag-to-device mapping and calibration.
- **Testing:**
  - a **virtual Waspmote** on that page sends real frames through the same parser;
  - `python -m app.connectors.emulator` sends them over the network;
  - the frame log shows what every frame did.

Details: [docs/LIBELIUM.md](docs/LIBELIUM.md).

## Language, theme and phones

- **Greek and English.** The interface starts in Greek; the **EN / ΕΛ** button in the top bar switches language. Texts written by the server (alerts, events, recommendations, report summaries) are translated too.
- **Light and dark themes.** The sun/moon button cycles through automatic (follows the device), light and dark. Text meets WCAG AA contrast in both themes (checked with axe-core on every page).
- **Phones.** Below 1024 px the sidebar becomes a menu and a bottom bar gives quick access to the overview, alerts, zones and map. Device tables become cards, and no page scrolls sideways at 360 px.

- **Tablets.** Tested on iPad Mini (portrait), iPad Air (landscape), iPad Pro 12.9" (portrait) and Galaxy Tab S4. On touch screens, buttons, tabs, inputs and map markers grow to finger size (40-44 px), and links get larger tap areas.

Both choices are saved in the browser.

### Opening it on a tablet or phone

- **Quick look:** open the read-only preview link in the tablet's browser or the Claude app.
- **The full app on your network:** start the server on your computer with `python -m app --host 0.0.0.0`, then open `http://<your computer's IP address>:8000` on the tablet (same Wi-Fi). Allow port 8000 through the computer's firewall if it does not load. Set `IRRIGATION_PASSWORD` unless the network is trusted.

## Self-contained live build (runs entirely in the browser)

`npm run build:live` (or `bash scripts/build_live.sh`) builds a copy of the app into `frontend/dist-live/` that needs no server: the real Python backend runs in the browser with [Pyodide](https://pyodide.org) (Python 3.14 compiled to WebAssembly). Every button works: valves, zones, schedules, fault tests, scenarios, alerts and reports. Each visitor gets their own farm, generated on the first visit and kept in that browser (IndexedDB); "Start over" in the banner resets it.

- Python and the packages fastapi, pydantic and tzdata load from the official Pyodide CDN (`cdn.jsdelivr.net/pyodide/v314.0.8/full/`, about 15 MB, cached by the browser). The page itself ships only the web interface and `py/app.json` (the backend source).
- Report CSV files are offered as a download; PDF files need the server version (reportlab is not available in Pyodide).
- Farm setup, satellite maps, address search, the real weather forecast and satellite crop health work here too. Real devices (HTTPS, MQTT, Modbus), sign-in accounts, sending alerts by Telegram/email/SMS and backups need the server version: a page in a browser cannot accept connections or send mail.
- The published copy is at <https://tsiopouras.github.io/irrigation-app/> (repository `tsiopouras/irrigation-app`, which holds only the built files). To update it, run the live build and copy `frontend/dist-live/` into that repository.

## A five-minute tour

1. **Overview.** Farm health, water use, the zones and what needs attention. The baseline farm has a leaking valve (critical), a dry North Field, a waterlogged South Field, a low battery, an offline sensor, an unstable link and a valve that lost communication.
2. **Irrigation Zones → North Field → Start irrigation.** Valves open after a confirmation and the flow appears in the charts. Stop or pause the zone the same way.
3. **Administration.** The testing dashboard. Load a scenario (for example *5. Main water leak*), press an alert test, change a sensor value, break a valve or change the weather. The alert comes from the normal monitoring rules, exactly as it would for real equipment.
4. **Alerts.** Acknowledge or resolve alerts. Search and filter the history. A problem that persists updates one alert; it does not create duplicates. Alerts close automatically after readings have been normal for 5 minutes.
5. **Map.** Faulty devices pulse red. Select a zone or device for details. Managers can drag devices, draw new zones and redraw boundaries.
6. **Reports.** Generate a daily, weekly, monthly or custom report. Download it as PDF or CSV.
7. **User menu (top right).** Switch between the demo users to see what each role may do.

The simulation clock runs at 60× by default (1 real second = 1 simulated minute). Change the speed, pause it or jump ahead under Administration.

## What is in the demo farm

| Equipment | Count |
| --- | --- |
| Irrigation zones (potatoes, tomatoes ×2, peppers, citrus, lettuce, grapes) | 7 |
| Valves | 20 |
| Sensors: soil moisture 9, temperature 5, humidity 4, flow 4, pressure 3 | 25 |
| Pumps (main pump and greenhouse booster) | 2 |
| Water tank (150,000 L) | 1 |
| Weather station | 1 |
| Gateway | 1 |

## Sign-in, accounts and roles

**Accounts (recommended).** In **Settings → Users & roles**, **Create administrator and switch on accounts** turns accounts on: everyone signs in with their own username and password, and each account has a role per farm (or on all farms). Passwords are stored as PBKDF2 hashes; sessions are signed, HttpOnly cookies that last 30 days (`IRRIGATION_SESSION_DAYS`) and end when the password changes. Wrong passwords are slowed down after 8 attempts.

**Shared password.** Before the first account exists, `IRRIGATION_PASSWORD` protects the server with one password, and the demo users in the user menu act as roles. Without accounts and without that variable, the server is open to anyone who can reach it.

Devices never use passwords; they use the farm's device key.

| Role | Can |
| --- | --- |
| Viewer | See everything, generate and export reports |
| Technician | Also control valves and zones, acknowledge and resolve alerts, record maintenance, pause or resume schedules |
| Manager | Also edit zones, schedules, automatic irrigation, budgets and crop thresholds; move devices on the map; save satellite results |
| Administrator | Also change monitoring, notification and connection settings, manage farms and users, and use the testing dashboard |

## Several farms

The farm name in the top bar opens the farm switcher. **Add a farm** creates an empty farm (set it up on the map) or another demo farm. Each farm has its own database file (`data/farms/`), device key, settings and history; an account sees only the farms it has access to.

## Data and persistence

Everything is stored in SQLite under `backend/data/`: the first farm in `irrigation.db`, further farms in `farms/`, accounts in `accounts.db`, daily backups in `backups/`. Override the folder with `IRRIGATION_DATA_DIR`.

- **Configuration** (farm, zones, devices, crops, schedules, settings, users) survives restarts, simulation resets and history deletion.
- **Reset simulation** clears simulated faults, closes valves and returns the farm to normal. Configuration and history are kept.
- **Delete history** (Administration, danger zone) removes readings, usage, events, alerts and reports. Configuration is kept.
- **Start completely fresh:** stop the server and delete `backend/data/`.

Other settings, as environment variables: `IRRIGATION_PASSWORD`, `IRRIGATION_SESSION_DAYS` (default 30), `IRRIGATION_DATA_DIR`, `IRRIGATION_BACKFILL_DAYS` (default 30, demo farm only), `IRRIGATION_SPEED` (default 60), `IRRIGATION_TICK_SECONDS` (default 1), `IRRIGATION_FRONTEND_DIST`.

## Architecture

```
frontend/  React 19 + TypeScript, Vite, Tailwind CSS, Recharts, Leaflet
backend/   Python, FastAPI, SQLite
  app/providers/   SimulationProvider, weather provider, hardware adapter placeholders,
                   standard device message format with validation and deduplication
  app/engine/      monitoring rules, alert engine, irrigation controller, scheduler,
                   recommendations, reports, scenarios
  app/service.py   orchestrates the loop: devices → messages → state → rules → alerts
  app/main.py      REST API + WebSocket (/api/ws) for live updates
```

Each simulation step works like this. The provider reports standard device messages. The service validates and deduplicates them and updates the observed state. The monitoring rules then evaluate that state, and the alert engine raises, updates, escalates or resolves alerts. Notifications go to the in-app channel. Commands go back through the provider and are confirmed before they count as done. A valve that does not respond is reported as a failure, not as success.

See [docs/architecture.md](docs/architecture.md) for the hardware integration path.

## Known limitations

- **Not tried with physical hardware yet.** The HTTPS device API, MQTT, Modbus TCP and Libelium paths are tested against real protocol traffic (a local MQTT broker, a Modbus TCP server, frames from Libelium's guide), but not yet with a real PLC, broker in the field or Waspmote. Pumps and tanks can report, but only valves take commands.
- **Watermark probes** report a frequency; the conversion to moisture needs your own wet/dry calibration.
- **Weather.** The forecast is real (Open-Meteo) for farms with a map location; the demo farm stays simulated. Open-Meteo's free plan is for non-commercial use.
- **Satellite crop health** depends on clear skies (often cloudy in winter) and has 10 m pixels, so it is too coarse for small greenhouses or single rows.
- **Messages out.** Telegram, email, SMS and webhooks need your own bot token, mail server or Twilio account; none is included.
- **Map.** The demo farm is a schematic grid in metres. Farms made in Farm setup use real coordinates on Esri satellite imagery or OpenStreetMap tiles (loaded from those services).
- **Translation coverage.** Greek covers the interface and the server's messages. Technical names (protocols, model numbers, the audit log's raw entries) and names you type (farms, zones) stay as they are.
- **Recommendations and automatic irrigation** are rule-based (soil moisture, thresholds, forecast rain, heat, budgets). There is no plant-disease diagnosis.
