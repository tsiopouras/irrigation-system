#!/usr/bin/env bash
# Build the self-contained app (the whole platform runs in the browser) into frontend/dist-live/.
# Needs: node/npm and the backend virtualenv (backend/.venv). Python itself (Pyodide 314.0.8) and the
# packages fastapi, pydantic and tzdata load in the browser from the official Pyodide CDN.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# 1. Web interface
(cd "$ROOT/frontend" && npx tsc -b && npx vite build --mode live)
OUT="$ROOT/frontend/dist-live"
mkdir -p "$OUT/py"

# 2. Backend source code as one readable JSON file ({path: text}); the browser writes it to disk
"$ROOT/backend/.venv/bin/python" - "$ROOT/backend" "$OUT/py/app.json" <<'PY'
import json, pathlib, sys
root, out = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
files = {str(p.relative_to(root)): p.read_text() for p in sorted((root / "app").rglob("*.py"))}
out.write_text(json.dumps(files))
print(f"{out}: {len(files)} files, {out.stat().st_size // 1024} KB")
PY
du -sh "$OUT"
