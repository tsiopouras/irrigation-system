# Smart Irrigation: demo platform

A working prototype of a smart irrigation and farm-monitoring platform. It runs a fictional farm, **Green Valley Demo Farm**, with 7 irrigation zones and 50 devices. You can monitor every device, watch alerts appear, control valves and zones, inspect the farm map, run schedules and generate reports.

**All devices are simulated.** No real hardware is connected. Every simulated value is labelled as such in the interface. The simulator sits behind the same provider interface that real hardware will use later, so the rest of the platform does not change when equipment is connected.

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

The 64 tests drive the simulation clock directly. They cover the device inventory, controls and their failures, every alert test, every scenario, alert deduplication and auto-resolve, schedules, reports and exports, roles, persistence across restarts and message validation.

## Language, theme and phones

- **Greek and English.** The interface starts in Greek; the **EN / ΕΛ** button in the top bar switches language. Texts written by the server (alerts, events, recommendations, report summaries) are translated too.
- **Light and dark themes.** The sun/moon button cycles through automatic (follows the device), light and dark. Text meets WCAG AA contrast in both themes (checked with axe-core on every page).
- **Phones.** Below 1024 px the sidebar becomes a menu and a bottom bar gives quick access to the overview, alerts, zones and map. Device tables become cards, and no page scrolls sideways at 360 px.

- **Tablets.** Tested on iPad Mini (portrait), iPad Air (landscape), iPad Pro 12.9" (portrait) and Galaxy Tab S4. On touch screens, buttons, tabs, inputs and map markers grow to finger size (40-44 px), and links get larger tap areas.

Both choices are saved in the browser.

### Opening it on a tablet or phone

- **Quick look:** open the read-only preview link in the tablet's browser or the Claude app.
- **The full app on your network:** start the server on your computer with `python -m app --host 0.0.0.0`, then open `http://<your computer's IP address>:8000` on the tablet (same Wi-Fi). Allow port 8000 through the computer's firewall if it does not load. This is for a trusted network only: the demo has no passwords.

## Self-contained live build (runs entirely in the browser)

`npm run build:live` (or `bash scripts/build_live.sh`) builds a copy of the app into `frontend/dist-live/` that needs no server: the real Python backend runs in the browser with [Pyodide](https://pyodide.org) (Python 3.14 compiled to WebAssembly). Every button works: valves, zones, schedules, fault tests, scenarios, alerts and reports. Each visitor gets their own farm, generated on the first visit and kept in that browser (IndexedDB); "Start over" in the banner resets it.

- Python and the packages fastapi, pydantic and tzdata load from the official Pyodide CDN (`cdn.jsdelivr.net/pyodide/v314.0.8/full/`, about 15 MB, cached by the browser). The page itself ships only the web interface and `py/app.json` (the backend source).
- Report CSV files are offered as a download; PDF files need the server version (reportlab is not available in Pyodide).
- Real devices, satellite maps and address search need the server version: a page in the browser cannot accept connections from devices.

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

## Roles

The demo has no passwords. Pick a user from the menu. The API checks the role on every request (header `X-User-Id`).

| Role | Can |
| --- | --- |
| Viewer | See everything, generate and export reports |
| Technician | Also control valves and zones, acknowledge and resolve alerts, record maintenance, pause or resume schedules |
| Manager | Also edit zones, schedules and crop thresholds; move devices on the map |
| Administrator | Also change monitoring and notification settings, and use the testing dashboard |

## Data and persistence

Everything is stored in SQLite at `backend/data/irrigation.db`. Override the location with `IRRIGATION_DB`.

- **Configuration** (farm, zones, devices, crops, schedules, settings, users) survives restarts, simulation resets and history deletion.
- **Reset simulation** clears simulated faults, closes valves and returns the farm to normal. Configuration and history are kept.
- **Delete history** (Administration, danger zone) removes readings, usage, events, alerts and reports. Configuration is kept.
- **Start completely fresh:** stop the server and delete `backend/data/`.

Other settings, as environment variables: `IRRIGATION_BACKFILL_DAYS` (default 30), `IRRIGATION_SPEED` (default 60), `IRRIGATION_TICK_SECONDS` (default 1), `IRRIGATION_FRONTEND_DIST`.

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

- **No real hardware.** The MQTT, REST, WebSocket, Modbus, ESP32, controller and weather-station adapters are documented placeholders. `POST /api/ingest` refuses messages while the simulator is active. The message tester in Settings shows what would be accepted.
- **Schematic map.** The map is a local grid in metres, not satellite imagery. No GPS coordinates were invented. Devices and zones have empty latitude/longitude fields, ready for surveyed positions.
- **Notifications.** Only in-app notifications are delivered. Email, push and webhook channels can be configured but have no sending service.
- **Sign-in.** The demo users have no passwords. The role checks are real, but this is not production authentication.
- **One farm.** The data model has a farm record, but the interface manages a single farm.
- **Translation coverage.** Greek covers the interface and the server's messages. Technical names (protocols, model numbers, the audit log's raw entries) stay as they are, and numbers written by the server keep English thousands separators.
- **Recommendations** are rule-based (soil moisture, thresholds, forecast rain, heat). They never change schedules on their own. There is no plant-disease diagnosis.
