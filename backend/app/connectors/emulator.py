"""Virtual Waspmote: sends realistic Libelium frames to a running server, like real hardware would.

    python -m app.connectors.emulator --url https://farm.example.com --key dk_... --waspmote AGR_01

Formats (--format):
  ascii      raw ASCII frame, POST /api/connectors/libelium/data           (Waspmote over HTTP)
  binary     raw binary frame (v12 layout), same address
  meshlium   Meshlium cloud-connector rows (JSON), same address              (Meshlium HTTP connector)
  lorawan    The Things Stack v3 uplink with a binary frame, same address    (LoRaWAN webhook)
  meshlium-get  GET /getpost_frame_parser.php?frame=<hex>                     (Waspmote 4G/WiFi -> "Meshlium")

Values drift slowly like a real field: soil dries out between waterings, temperature follows the day.
Only the standard library is used, so it also runs on a Raspberry Pi acting as a gateway.
"""

from __future__ import annotations

import argparse
import base64
import json
import math
import random
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib
from datetime import datetime, timezone

from .libelium import TAG_TO_BINARY, build_ascii, build_binary, meshlium_rows

DEFAULT_TAGS = ["SOIL", "SOILT", "TCB", "HUMB", "BAT"]


class Field:
    """Slowly varying, plausible readings."""

    def __init__(self, seed: int):
        self.rng = random.Random(seed)
        self.soil_hz = 3200.0
        self.battery = 92.0

    def values(self, t: float, tags: list[str]) -> list[tuple[str, float]]:
        day = math.sin((t % 86400) / 86400 * 2 * math.pi - math.pi / 2)  # -1 at midnight, 1 at noon
        self.soil_hz = max(250.0, self.soil_hz - self.rng.uniform(2, 12))  # drying soil: frequency falls
        if self.rng.random() < 0.002:
            self.soil_hz = 6000.0  # an irrigation
        self.battery = max(5.0, self.battery - 0.01)
        table = {
            "SOIL": round(self.soil_hz + self.rng.gauss(0, 15), 2),
            "SOILT": round(17 + 3 * day + self.rng.gauss(0, 0.1), 2),
            "TCB": round(20 + 8 * day + self.rng.gauss(0, 0.2), 2),
            "HUMB": round(min(99, max(15, 60 - 20 * day + self.rng.gauss(0, 1))), 1),
            "ANE": round(max(0.0, 8 + self.rng.gauss(0, 3)), 2),
            "PLV": 0.0,
            "PAR": round(max(0.0, 1800 * day), 1),
            "WF": 0.0,
            "BAT": int(self.battery),
        }
        return [(tag, table.get(tag, 0.0)) for tag in tags]


def send(url: str, key: str, fmt: str, waspmote: str, fields: list[tuple[str, float]], seq: int,
         timeout: float = 15) -> tuple[int, str]:
    base = url.rstrip("/")
    headers = {"X-Device-Key": key}
    if fmt == "meshlium-get":
        frame = build_ascii(waspmote, fields, seq).hex().upper()
        req = urllib.request.Request(f"{base}/getpost_frame_parser.php?" + urllib.parse.urlencode({"frame": frame, "key": key}))
    else:
        if fmt == "ascii":
            body, ctype = build_ascii(waspmote, fields, seq), "application/octet-stream"
        elif fmt == "binary":
            body, ctype = build_binary(waspmote, [f for f in fields if f[0] in TAG_TO_BINARY], seq), "application/octet-stream"
        elif fmt == "meshlium":
            stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
            body, ctype = json.dumps(meshlium_rows(waspmote, fields, seq, stamp)).encode(), "application/json"
        elif fmt == "lorawan":
            frame = build_binary(waspmote, [f for f in fields if f[0] in TAG_TO_BINARY], seq)
            body = json.dumps({"end_device_ids": {"device_id": waspmote.lower()},
                               "uplink_message": {"f_port": 3, "frm_payload": base64.b64encode(frame).decode()}}).encode()
            ctype = "application/json"
        else:
            raise SystemExit(f"Unknown format {fmt}")
        req = urllib.request.Request(f"{base}/api/connectors/libelium/data", data=body, method="POST",
                                     headers={**headers, "Content-Type": ctype})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Virtual Libelium Waspmote")
    p.add_argument("--url", required=True, help="server address, e.g. http://127.0.0.1:8000")
    p.add_argument("--key", required=True, help="the farm's device key (Settings > Connect devices)")
    p.add_argument("--waspmote", default="AGR_01", help="Waspmote ID, as registered in the app")
    p.add_argument("--format", default="ascii", choices=["ascii", "binary", "meshlium", "lorawan", "meshlium-get"])
    p.add_argument("--tags", default=",".join(DEFAULT_TAGS), help="sensor tags to send, comma separated")
    p.add_argument("--interval", type=float, default=60.0, help="seconds between frames")
    p.add_argument("--count", type=int, default=0, help="frames to send (0 = until stopped)")
    args = p.parse_args(argv)
    tags = [t.strip() for t in args.tags.split(",") if t.strip()]
    field = Field(zlib.crc32(args.waspmote.encode()) ^ int(time.time()))
    seq, sent = random.randrange(256), 0  # like a Waspmote that has been running for a while
    print(f"Virtual Waspmote {args.waspmote}: {args.format} frames to {args.url} every {args.interval:g} s (Ctrl+C stops)")
    try:
        while True:
            fields = field.values(time.time(), tags)
            status, text = send(args.url, args.key, args.format, args.waspmote, fields, seq)
            summary = ", ".join(f"{t}={v}" for t, v in fields)
            try:
                res = json.loads(text)
                info = f"updated {res.get('devices_updated', 0)} device(s)" if status == 200 else res.get("detail", text)
                if status == 200 and res.get("results"):
                    probs = res["results"][0].get("problems") or []
                    if probs:
                        info += " · " + "; ".join(probs)
            except ValueError:
                info = text[:200]
            print(f"[{datetime.now():%H:%M:%S}] #{seq:3d} {summary} -> HTTP {status}: {info}", flush=True)
            seq = (seq + 1) % 256
            sent += 1
            if args.count and sent >= args.count:
                return 0
            time.sleep(args.interval)
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    sys.exit(main())
