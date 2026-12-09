"""Runtime configuration (paths and tunables), overridable with environment variables."""

from __future__ import annotations

import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("IRRIGATION_DATA_DIR", BASE_DIR / "data"))
DB_PATH = Path(os.environ.get("IRRIGATION_DB", DATA_DIR / "irrigation.db"))
FRONTEND_DIST = Path(os.environ.get("IRRIGATION_FRONTEND_DIST", BASE_DIR.parent / "frontend" / "dist"))

# How many days of simulated history to generate on first launch.
BACKFILL_DAYS = int(os.environ.get("IRRIGATION_BACKFILL_DAYS", "30"))

# Real seconds between simulation ticks / state broadcasts.
TICK_SECONDS = float(os.environ.get("IRRIGATION_TICK_SECONDS", "1.0"))

# Physics resolution: one simulation step covers this many simulated seconds.
SIM_STEP_SECONDS = 60

# Readings are written to the history table at this simulated interval.
STORE_INTERVAL_SECONDS = 300

# Default simulation speed (simulated seconds per real second). 60 = 1 s is 1 min.
DEFAULT_SPEED = float(os.environ.get("IRRIGATION_SPEED", "60"))

# Disable the background tick loop (used by tests, which step manually).
AUTOSTART = os.environ.get("IRRIGATION_AUTOSTART", "1") == "1"

# Sign-in for a server that is reachable by others. When set, the web interface and API ask for
# this password (devices use the separate device key). Leave empty only on a private network.
PASSWORD = os.environ.get("IRRIGATION_PASSWORD", "")
# How long a sign-in lasts.
SESSION_DAYS = int(os.environ.get("IRRIGATION_SESSION_DAYS", "30"))

# Set by the browser build (everything runs in one person's browser: no accounts there).
BROWSER = os.environ.get("IRRIGATION_BROWSER", "0") == "1"
