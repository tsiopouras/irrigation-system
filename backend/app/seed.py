"""Fictional demo farm: "Green Valley Demo Farm".

Layout is in local schematic metres (1000 m x 700 m). The farm is fictional and has no
real-world coordinates; `lat`/`lng` stay empty until real equipment is surveyed.

Inventory: 7 irrigation zones, 20 valves, 25 sensors, 2 pumps, 1 tank, 1 weather station,
1 gateway (50 devices).
"""

from __future__ import annotations

from .models import (
    CropProfile,
    Device,
    Farm,
    MaintenanceRecord,
    Pipe,
    Position,
    Schedule,
    ScheduleRepeat,
    User,
    Zone,
)

DAY = 86400.0


def polygon_area_ha(poly: list[list[float]]) -> float:
    area = 0.0
    for i in range(len(poly)):
        x1, y1 = poly[i]
        x2, y2 = poly[(i + 1) % len(poly)]
        area += x1 * y2 - x2 * y1
    return round(abs(area) / 2 / 10_000, 2)


def make_farm() -> Farm:
    return Farm(
        id="farm-demo",
        name="Green Valley Demo Farm",
        description="Fictional demonstration farm. All equipment and readings are simulated.",
        timezone="UTC",
        width_m=1000,
        height_m=700,
        boundary=[[20, 20], [980, 20], [985, 680], [520, 692], [20, 680]],
    )


def make_crops() -> list[CropProfile]:
    return [
        CropProfile(id="tomatoes", name="Tomatoes", moisture_critical_low=20, moisture_low=30,
                    moisture_high=65, moisture_target=45, crop_coefficient=1.05,
                    daily_water_target_l_per_ha=2000),
        CropProfile(id="potatoes", name="Potatoes", moisture_critical_low=20, moisture_low=30,
                    moisture_high=65, moisture_target=45, crop_coefficient=1.1,
                    daily_water_target_l_per_ha=2100),
        CropProfile(id="grapes", name="Grapes", moisture_critical_low=18, moisture_low=26,
                    moisture_high=58, moisture_target=38, crop_coefficient=0.7,
                    daily_water_target_l_per_ha=1100),
        CropProfile(id="citrus", name="Citrus", moisture_critical_low=20, moisture_low=28,
                    moisture_high=62, moisture_target=42, crop_coefficient=0.75,
                    daily_water_target_l_per_ha=1800),
        CropProfile(id="olives", name="Olives", moisture_critical_low=15, moisture_low=22,
                    moisture_high=55, moisture_target=32, crop_coefficient=0.6,
                    daily_water_target_l_per_ha=900),
        CropProfile(id="lettuce", name="Lettuce", moisture_critical_low=22, moisture_low=32,
                    moisture_high=68, moisture_target=48, crop_coefficient=1.0,
                    daily_water_target_l_per_ha=2300),
        CropProfile(id="peppers", name="Peppers", moisture_critical_low=20, moisture_low=30,
                    moisture_high=65, moisture_target=45, crop_coefficient=1.05,
                    daily_water_target_l_per_ha=3000),
        CropProfile(id="other", name="Other / mixed", notes="Uses the demo default thresholds."),
    ]


def _zone(zid, name, crop, poly, **kw) -> Zone:
    return Zone(id=zid, name=name, crop_id=crop, polygon=poly, area_ha=polygon_area_ha(poly), **kw)


def make_zones() -> list[Zone]:
    return [
        _zone("Z-NF", "North Field", "potatoes", [[60, 420], [420, 420], [420, 660], [60, 660]],
              soil_type="Sandy loam", daily_water_target_l=16000),
        _zone("Z-SF", "South Field", "tomatoes", [[60, 60], [420, 60], [420, 300], [60, 300]],
              soil_type="Clay loam (slow drainage)", daily_water_target_l=34000),
        _zone("Z-GHA", "Greenhouse A", "tomatoes", [[740, 110], [830, 110], [830, 200], [740, 200]],
              environment="greenhouse", soil_type="Substrate beds", daily_water_target_l=5000,
              pressure_min_bar=1.5, pressure_max_bar=3.5),
        _zone("Z-GHB", "Greenhouse B", "peppers", [[860, 110], [950, 110], [950, 200], [860, 200]],
              environment="greenhouse", soil_type="Substrate beds", daily_water_target_l=2500,
              pressure_min_bar=1.5, pressure_max_bar=3.5),
        _zone("Z-OR", "Orchard", "citrus", [[460, 420], [700, 420], [700, 660], [460, 660]],
              soil_type="Loam", daily_water_target_l=15000),
        _zone("Z-VG", "Vegetable Field", "lettuce", [[460, 60], [680, 60], [680, 300], [460, 300]],
              soil_type="Silt loam", daily_water_target_l=26000),
        _zone("Z-VY", "Vineyard", "grapes",
              [[740, 300], [960, 300], [960, 640], [860, 662], [740, 662]],
              soil_type="Stony loam", daily_water_target_l=9000),
    ]


# Simulation-only physics parameters per zone (not part of configuration).
ZONE_SIM_PARAMS: dict[str, dict[str, float]] = {
    # et: evaporation multiplier, fc: field capacity (%), drain: drainage speed above fc,
    # gain: moisture points added per 1000 litres applied.
    "Z-NF": {"et": 1.45, "fc": 50, "drain": 1.2, "gain": 0.13, "start": 40},
    "Z-SF": {"et": 0.8, "fc": 62, "drain": 0.1, "gain": 0.07, "start": 62},
    "Z-GHA": {"et": 1.3, "fc": 58, "drain": 0.5, "gain": 1.2, "start": 60},
    "Z-GHB": {"et": 1.3, "fc": 55, "drain": 0.8, "gain": 1.2, "start": 47},
    "Z-OR": {"et": 1.0, "fc": 52, "drain": 0.8, "gain": 0.10, "start": 44},
    "Z-VG": {"et": 1.1, "fc": 55, "drain": 0.9, "gain": 0.08, "start": 50},
    "Z-VY": {"et": 0.9, "fc": 45, "drain": 1.0, "gain": 0.13, "start": 36},
}
DEFAULT_ZONE_SIM_PARAMS = {"et": 1.0, "fc": 52, "drain": 0.8, "gain": 0.4, "start": 42}

# Where the generated history should end up for the mixed "baseline" demo state.
BASELINE_MOISTURE = {"Z-NF": 26, "Z-SF": 69, "Z-GHA": 61, "Z-GHB": 47, "Z-OR": 44, "Z-VG": 52, "Z-VY": 37}


def _pos(x: float, y: float) -> Position:
    return Position(x=x, y=y)


def make_devices(now: float) -> list[Device]:
    d: list[Device] = []

    def add(**kw):
        kw.setdefault("installed_at", now - 420 * DAY)
        kw.setdefault("last_maintenance_at", now - 60 * DAY)
        d.append(Device(**kw))

    # ---- valves (20) ---------------------------------------------------------------------
    valves = [
        ("V-01", "Z-NF", "North Field", "west block", 110, 420, 360),
        ("V-02", "Z-NF", "North Field", "centre-west block", 200, 420, 340),
        ("V-03", "Z-NF", "North Field", "centre-east block", 290, 420, 340),
        ("V-04", "Z-NF", "North Field", "east block", 380, 420, 360),
        ("V-05", "Z-SF", "South Field", "west block", 120, 300, 320),
        ("V-06", "Z-SF", "South Field", "centre block", 240, 300, 320),
        ("V-07", "Z-SF", "South Field", "east block", 360, 300, 320),
        ("V-08", "Z-OR", "Orchard", "rows 1-12", 520, 420, 260),
        ("V-09", "Z-OR", "Orchard", "rows 13-24", 600, 420, 260),
        ("V-10", "Z-OR", "Orchard", "rows 25-36", 680, 420, 240),
        ("V-11", "Z-VG", "Vegetable Field", "beds 1-10", 500, 300, 280),
        ("V-12", "Z-VG", "Vegetable Field", "beds 11-20", 570, 300, 280),
        ("V-13", "Z-VG", "Vegetable Field", "beds 21-30", 640, 300, 280),
        ("V-14", "Z-VY", "Vineyard", "north rows", 740, 600, 220),
        ("V-15", "Z-VY", "Vineyard", "middle rows", 740, 480, 220),
        ("V-16", "Z-VY", "Vineyard", "south rows", 740, 360, 220),
        ("V-17", "Z-GHA", "Greenhouse A", "bench line 1", 765, 200, 70),
        ("V-18", "Z-GHA", "Greenhouse A", "bench line 2", 805, 200, 70),
        ("V-19", "Z-GHB", "Greenhouse B", "bench line 1", 885, 200, 70),
        ("V-20", "Z-GHB", "Greenhouse B", "bench line 2", 925, 200, 70),
    ]
    for vid, zid, zname, where, x, y, flow in valves:
        gh = zid in ("Z-GHA", "Z-GHB")
        add(id=vid, name=f"Valve {vid[2:]} — {zname}", type="valve", zone_id=zid,
            position=_pos(x, y), install_location=f"{zname}, {where} (manifold head)",
            battery_powered=not gh, comm="RS-485 wired" if gh else "LoRaWAN",
            model="SV-200 latching solenoid" if not gh else "SV-100 24VAC solenoid",
            firmware="2.4.1", nominal_flow_lpm=flow, circuit="P-02" if gh else "P-01",
            unit="L/min", maintenance_interval_days=365)

    # ---- sensors (25) --------------------------------------------------------------------
    def sensor(sid, stype, meas, unit, zid, x, y, where, lo, hi, battery=True, comm="LoRaWAN",
               model="", critical=False):
        add(id=sid, name="", type=stype, measurement=meas, unit=unit, zone_id=zid,
            position=_pos(x, y), install_location=where, normal_min=lo, normal_max=hi,
            battery_powered=battery, comm=comm, model=model, firmware="1.8.3",
            critical_device=critical, maintenance_interval_days=180)

    sm = [
        ("SM-01", "Z-NF", 150, 560, "North Field, west, 30 cm depth"),
        ("SM-02", "Z-NF", 330, 520, "North Field, east, 30 cm depth"),
        ("SM-03", "Z-SF", 240, 180, "South Field, centre, 30 cm depth"),
        ("SM-04", "Z-OR", 580, 560, "Orchard, row 18, 40 cm depth"),
        ("SM-05", "Z-VG", 570, 180, "Vegetable Field, bed 15, 20 cm depth"),
        ("SM-06", "Z-VY", 850, 560, "Vineyard, north rows, 40 cm depth"),
        ("SM-07", "Z-VY", 850, 380, "Vineyard, south rows, 40 cm depth"),
        ("SM-08", "Z-GHA", 785, 150, "Greenhouse A, bench 3"),
        ("SM-09", "Z-GHB", 905, 150, "Greenhouse B, bench 3"),
    ]
    for sid, zid, x, y, where in sm:
        sensor(sid, "soil_moisture_sensor", "soil_moisture", "%", zid, x, y, where, 30, 65,
               model="SMT-50 capacitive probe")
    temps = [
        ("TS-01", "Z-NF", 240, 600, "North Field, soil 10 cm", "soil_temperature", 5, 32),
        ("TS-02", "Z-SF", 300, 140, "South Field, soil 10 cm", "soil_temperature", 5, 32),
        ("TS-03", "Z-VY", 900, 470, "Vineyard, soil 10 cm", "soil_temperature", 5, 32),
        ("TS-04", "Z-GHA", 765, 175, "Greenhouse A, canopy height", "air_temperature", 12, 34),
        ("TS-05", "Z-GHB", 885, 175, "Greenhouse B, canopy height", "air_temperature", 12, 34),
    ]
    for sid, zid, x, y, where, meas, lo, hi in temps:
        sensor(sid, "temperature_sensor", meas, "°C", zid, x, y, where, lo, hi,
               model="TMP-10 probe")
    hums = [
        ("HS-01", "Z-GHA", 810, 130, "Greenhouse A, canopy height", 45, 85),
        ("HS-02", "Z-GHB", 930, 130, "Greenhouse B, canopy height", 45, 85),
        ("HS-03", "Z-OR", 640, 600, "Orchard, canopy mast", 30, 85),
        ("HS-04", "Z-VG", 620, 120, "Vegetable Field, 1.5 m mast", 30, 85),
    ]
    for sid, zid, x, y, where, lo, hi in hums:
        sensor(sid, "humidity_sensor", "humidity", "%", zid, x, y, where, lo, hi,
               model="RH-20 hygrometer")
    flows = [
        ("FM-01", None, 560, 360, "Pump house, main line outlet (Pump P-01)", "P-01", True),
        ("FM-02", None, 815, 240, "Greenhouse supply line outlet (Pump P-02)", "P-02", True),
        ("FM-03", "Z-NF", 240, 385, "North Field submain", "P-01", False),
        ("FM-04", "Z-VY", 720, 420, "Vineyard submain", "P-01", False),
    ]
    for sid, zid, x, y, where, circuit, crit in flows:
        sensor(sid, "flow_meter", "flow", "L/min", zid, x, y, where, 0, 1600, battery=False,
               comm="Modbus RTU via gateway", model="FMX-80 electromagnetic", critical=crit)
        d[-1].circuit = circuit
    pres = [
        ("PS-01", None, 580, 360, "Pump house, main line", "P-01", 2.0, 4.0, True),
        ("PS-02", "Z-GHA", 850, 240, "Greenhouse supply manifold", "P-02", 1.5, 3.5, False),
        ("PS-03", "Z-VY", 720, 600, "Vineyard, end of line", "P-01", 1.8, 4.0, False),
    ]
    for sid, zid, x, y, where, circuit, lo, hi, crit in pres:
        sensor(sid, "pressure_sensor", "pressure", "bar", zid, x, y, where, lo, hi,
               battery=False, comm="Modbus RTU via gateway", model="PT-16 transducer",
               critical=crit)
        d[-1].circuit = circuit

    # ---- pumps, tank, weather station, gateway --------------------------------------------
    add(id="P-01", name="Main irrigation pump", type="pump", position=_pos(540, 360),
        install_location="Pump house", comm="Modbus RTU via gateway", model="CP-15 kW centrifugal",
        firmware="VFD 3.2", circuit="P-01", critical_device=True, unit="bar",
        normal_min=2.0, normal_max=4.0, maintenance_interval_days=90,
        last_maintenance_at=now - 86 * DAY)
    add(id="P-02", name="Greenhouse booster pump", type="pump", position=_pos(790, 240),
        install_location="Greenhouse service corridor", comm="Modbus RTU via gateway",
        model="BP-3 kW multistage", firmware="VFD 3.2", circuit="P-02", critical_device=True,
        unit="bar", normal_min=1.5, normal_max=3.5, maintenance_interval_days=90,
        last_maintenance_at=now - 40 * DAY)
    add(id="T-01", name="Main water tank", type="tank", position=_pos(500, 360),
        install_location="Pump house yard", comm="Modbus RTU via gateway",
        model="150 m³ steel tank with level transducer", capacity_l=150_000, unit="%",
        normal_min=20, normal_max=100, critical_device=True, maintenance_interval_days=365)
    add(id="WS-01", name="Farm weather station", type="weather_station", position=_pos(715, 385),
        install_location="Open ground between Orchard and Vineyard", battery_powered=True,
        comm="LoRaWAN", model="WX-7 compact station", firmware="4.0.2",
        maintenance_interval_days=180)
    add(id="GW-01", name="Central LoRaWAN / Modbus gateway", type="gateway", position=_pos(545, 388),
        install_location="Pump house, control cabinet", comm="4G / Ethernet backhaul",
        model="GW-8 industrial gateway", firmware="5.1.0", critical_device=True,
        maintenance_interval_days=365)

    names = {
        "soil_moisture_sensor": "Soil moisture",
        "temperature_sensor": "Temperature",
        "humidity_sensor": "Humidity",
        "flow_meter": "Flow meter",
        "pressure_sensor": "Pressure",
    }
    zone_names = {z.id: z.name for z in make_zones()}
    for dev in d:
        if not dev.name:
            place = zone_names.get(dev.zone_id or "", "")
            if dev.type in ("flow_meter", "pressure_sensor") and not place:
                place = "Main line" if dev.circuit == "P-01" else "Greenhouse line"
            if dev.id == "FM-02":
                place = "Greenhouse line"
            if dev.id == "PS-02":
                place = "Greenhouse manifold"
            dev.name = f"{names[dev.type]} {dev.id[3:]} — {place}"
    # Staggered install / maintenance dates so the maintenance view is believable.
    for i, dev in enumerate(d):
        if dev.type not in ("pump",):
            dev.installed_at = now - (300 + (i * 37) % 400) * DAY
            dev.last_maintenance_at = now - ((i * 23) % 150 + 10) * DAY
    return d


def make_pipes() -> list[Pipe]:
    return [
        Pipe(id="PIPE-MAIN-W", name="Main line (west)", kind="main", circuit="P-01",
             path=[[540, 360], [60, 360]]),
        Pipe(id="PIPE-MAIN-E", name="Main line (east)", kind="main", circuit="P-01",
             path=[[540, 360], [720, 360], [720, 610]]),
        Pipe(id="PIPE-NF", name="North Field submain", kind="submain", circuit="P-01",
             path=[[240, 360], [240, 400], [110, 400], [110, 420]]),
        Pipe(id="PIPE-NF-2", name="North Field submain (east)", kind="submain", circuit="P-01",
             path=[[240, 400], [380, 400], [380, 420]]),
        Pipe(id="PIPE-SF", name="South Field submain", kind="submain", circuit="P-01",
             path=[[120, 360], [120, 300]]),
        Pipe(id="PIPE-SF-2", name="South Field taps", kind="submain", circuit="P-01",
             path=[[240, 360], [240, 300]]),
        Pipe(id="PIPE-SF-3", name="South Field taps (east)", kind="submain", circuit="P-01",
             path=[[360, 360], [360, 300]]),
        Pipe(id="PIPE-OR", name="Orchard submain", kind="submain", circuit="P-01",
             path=[[600, 360], [600, 395], [520, 395], [520, 420]]),
        Pipe(id="PIPE-OR-2", name="Orchard submain (east)", kind="submain", circuit="P-01",
             path=[[600, 395], [680, 395], [680, 420]]),
        Pipe(id="PIPE-VG", name="Vegetable Field submain", kind="submain", circuit="P-01",
             path=[[570, 360], [570, 325], [500, 325], [500, 300]]),
        Pipe(id="PIPE-VG-2", name="Vegetable Field submain (east)", kind="submain",
             circuit="P-01", path=[[570, 325], [640, 325], [640, 300]]),
        Pipe(id="PIPE-VY", name="Vineyard taps", kind="submain", circuit="P-01",
             path=[[720, 360], [740, 360]]),
        Pipe(id="PIPE-VY-2", name="Vineyard taps (middle)", kind="submain", circuit="P-01",
             path=[[720, 480], [740, 480]]),
        Pipe(id="PIPE-VY-3", name="Vineyard taps (north)", kind="submain", circuit="P-01",
             path=[[720, 600], [740, 600]]),
        Pipe(id="PIPE-GH", name="Greenhouse supply line", kind="greenhouse", circuit="P-02",
             path=[[520, 360], [520, 345], [700, 345], [700, 240], [925, 240]]),
        Pipe(id="PIPE-GH-A", name="Greenhouse A drops", kind="greenhouse", circuit="P-02",
             path=[[765, 240], [765, 200]]),
        Pipe(id="PIPE-GH-A2", name="Greenhouse A drops (2)", kind="greenhouse", circuit="P-02",
             path=[[805, 240], [805, 200]]),
        Pipe(id="PIPE-GH-B", name="Greenhouse B drops", kind="greenhouse", circuit="P-02",
             path=[[885, 240], [885, 200]]),
        Pipe(id="PIPE-GH-B2", name="Greenhouse B drops (2)", kind="greenhouse", circuit="P-02",
             path=[[925, 240], [925, 200]]),
    ]


def make_schedules(now: float) -> list[Schedule]:
    def sched(sid, name, zone, start, dur, days=None, every=None, skip=False):
        rep = (
            ScheduleRepeat(type="interval", every_days=every)
            if every
            else ScheduleRepeat(type="weekly", days=days if days is not None else list(range(7)))
        )
        return Schedule(id=sid, name=name, zone_id=zone, start_time=start, duration_min=dur,
                        repeat=rep, skip_if_rain=skip, created_at=now - 90 * DAY)

    return [
        sched("S-01", "North Field — Mon/Wed/Fri", "Z-NF", "06:00", 25, days=[0, 2, 4]),
        sched("S-02", "South Field — daily", "Z-SF", "05:30", 35),
        sched("S-03", "Greenhouse A — morning", "Z-GHA", "06:00", 20),
        sched("S-04", "Greenhouse A — afternoon", "Z-GHA", "14:00", 20),
        sched("S-05", "Greenhouse B — daily", "Z-GHB", "07:00", 15),
        sched("S-06", "Orchard — every 2 days", "Z-OR", "05:00", 40, every=2),
        sched("S-07", "Vegetable Field — daily", "Z-VG", "06:30", 30),
        sched("S-08", "Vineyard — Tue/Sat", "Z-VY", "04:30", 45, days=[1, 5], skip=True),
    ]


def make_users() -> list[User]:
    return [
        User(id="u-admin", name="Demo Administrator", role="admin", title="System administrator"),
        User(id="u-manager", name="Demo Farm Manager", role="manager", title="Farm manager"),
        User(id="u-tech", name="Demo Technician", role="technician", title="Irrigation technician"),
        User(id="u-viewer", name="Demo Viewer", role="viewer", title="Read-only access"),
    ]


def make_maintenance(devices: list[Device], now: float) -> list[MaintenanceRecord]:
    recs: list[MaintenanceRecord] = []
    n = 0
    for dev in devices:
        n += 1
        recs.append(MaintenanceRecord(id=f"M-{n:04d}", device_id=dev.id, ts=dev.installed_at,
                                      kind="Installed", note="Commissioned (demo record)",
                                      performed_by="Demo Technician"))
        if dev.last_maintenance_at and dev.last_maintenance_at > dev.installed_at:
            n += 1
            kind = {
                "pump": "Service: seals and bearings checked",
                "valve": "Solenoid and filter cleaned",
                "tank": "Level transducer calibrated",
                "gateway": "Firmware updated",
                "weather_station": "Rain gauge cleaned",
            }.get(dev.type, "Battery replaced and probe calibrated" if dev.battery_powered
                  else "Calibration check")
            recs.append(MaintenanceRecord(id=f"M-{n:04d}", device_id=dev.id,
                                          ts=dev.last_maintenance_at, kind=kind,
                                          note="Routine maintenance (demo record)",
                                          performed_by="Demo Technician"))
    return recs
