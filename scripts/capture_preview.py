"""Capture GET responses from a running demo server for the read-only preview build.

Usage: python3 scripts/capture_preview.py frontend/dist-preview/preview-data.json [http://127.0.0.1:8000]
Run it after `npm run build:preview` (the build empties dist-preview/). Use a fresh server:
it generates two reports, starts South Field irrigating and pauses the clock.
"""
import json
import sys
import urllib.parse
import urllib.request

BASE = sys.argv[2] if len(sys.argv) > 2 else "http://127.0.0.1:8000"
OUT = sys.argv[1]
H = {"Content-Type": "application/json", "X-User-Id": "u-admin"}


def call(method, url, body=None):
    req = urllib.request.Request(BASE + url, method=method, headers=H,
                                 data=json.dumps(body).encode() if body is not None else None)
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())


def key(url):
    u = urllib.parse.urlsplit(url)
    q = sorted(urllib.parse.parse_qsl(u.query, keep_blank_values=True))
    return u.path + ("?" + urllib.parse.urlencode(q) if q else "")


# --- put the farm in an interesting, honest state: the seeded baseline plus one zone irrigating
call("POST", "/api/reports", {"kind": "weekly"})
call("POST", "/api/reports", {"kind": "daily"})
call("POST", "/api/control/zones/Z-SF/start", {"confirm": True, "duration_min": 35})
call("POST", "/api/admin/sim", {"action": "advance", "minutes": 6})
call("POST", "/api/admin/sim", {"action": "pause"})

data = {}
def grab(url):
    data[key(url)] = call("GET", url)

grab("/api/state")
state = data["/api/state"]
RANGES = ["1h", "24h", "7d", "30d"]
for r in RANGES:
    grab(f"/api/history/usage?range={r}")
    grab(f"/api/history/weather?range={r}")
    for m in ["soil_moisture", "temperature", "humidity"]:
        grab(f"/api/history/zones?metric={m}&range={r}")
devs = state["devices"]
by_type = lambda t: [d["id"] for d in devs if d["type"] == t]
for r in RANGES:
    grab(f"/api/history/devices?devices={','.join(by_type('pressure_sensor'))}&metric=pressure&range={r}")
    grab(f"/api/history/devices?devices={','.join(by_type('flow_meter'))}&metric=flow&range={r}")
for z in state["zones"]:
    sm = [d["id"] for d in devs if d["zone_id"] == z["id"] and d["type"] == "soil_moisture_sensor"]
    if sm:
        for r in RANGES:
            grab(f"/api/history/devices?devices={','.join(sm)}&metric=soil_moisture&range={r}")
    grab(f"/api/events?zone_id={z['id']}&limit=30")
CHART = {"soil_moisture_sensor": "soil_moisture", "temperature_sensor": "temperature", "humidity_sensor": "humidity",
         "flow_meter": "flow", "pressure_sensor": "pressure", "valve": "flow", "pump": "pressure", "tank": "level",
         "weather_station": "temperature"}
for d in devs:
    grab(f"/api/devices/{d['id']}")
    if d["type"] in CHART:
        for r in ["24h", "7d"]:
            grab(f"/api/history/devices?devices={d['id']}&metric={CHART[d['type']]}&range={r}")
grab("/api/alerts?limit=2000")
grab("/api/reports")
for rep in data["/api/reports"]:
    grab(f"/api/reports/{rep['id']}")
for u in ["/api/admin/catalog", "/api/admin/truth", "/api/settings", "/api/integrations", "/api/audit?limit=200",
          "/api/notifications"]:
    grab(u)

with open(OUT, "w") as f:
    json.dump(data, f, separators=(",", ":"))
print(len(data), "responses;", sum(len(json.dumps(v)) for v in data.values()) // 1024, "KB")
