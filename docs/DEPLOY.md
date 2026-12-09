# Putting the platform online

Real devices need a server they can reach over the internet. This guide puts the whole platform (web interface, API, simulator and database) on one small server.

Every option below uses the `Dockerfile` in the repository root. The image builds the web interface, installs the Python backend and starts it on port 8000 (or `$PORT`). Data lives in `/data`; mount a persistent disk there, otherwise the farm is lost when the container restarts.

**Always set `IRRIGATION_PASSWORD`.** Without it, anyone who finds the address can open valves.

## What you need

- A hosting account (one of the options below). A small instance is enough: 0.5 vCPU and 512 MB RAM run a farm of a few hundred devices.
- A persistent disk of 1 GB.
- The service must run all the time: schedules and alerts run on the server, so do not use a plan that sleeps when idle.

## Option A: Render

1. Push this repository to GitHub (it can stay private).
2. In Render choose **New → Blueprint** and pick the repository. `render.yaml` creates a web service with a 1 GB disk at `/data`.
3. Enter a password for `IRRIGATION_PASSWORD` when Render asks.
4. When the deploy finishes, open the `https://….onrender.com` address and sign in.

A persistent disk needs a paid instance (Starter).

## Option B: Fly.io

```bash
fly launch --copy-config --no-deploy        # pick a unique app name when asked
fly volumes create farm_data --size 1
fly secrets set IRRIGATION_PASSWORD='choose-a-long-password'
fly deploy
```

`fly.toml` keeps one machine running at all times and forces HTTPS.

## Option C: your own server (VPS, Raspberry Pi, a PC at the farm)

With Docker:

```bash
docker build -t irrigation .
docker run -d --name irrigation --restart unless-stopped \
  -p 8000:8000 -v irrigation-data:/data \
  -e IRRIGATION_PASSWORD='choose-a-long-password' irrigation
```

Without Docker, follow the Quick start in the README, then start it with:

```bash
cd backend
IRRIGATION_PASSWORD='choose-a-long-password' IRRIGATION_DATA_DIR=/var/lib/irrigation \
  .venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000 --proxy-headers
```

Put HTTPS in front of it. The simplest way is [Caddy](https://caddyserver.com), which gets a certificate automatically:

```
farm.example.com {
    reverse_proxy 127.0.0.1:8000
}
```

Devices then send to `https://farm.example.com/api/device-api/messages`. A server at the farm with no public address can still be reached by devices on the same network at `http://<server-ip>:8000`; keep it off the internet in that case, or use a tunnel (Cloudflare Tunnel, Tailscale Funnel) for HTTPS.

## After the first start

1. Sign in with the password.
2. The demo farm appears first. Open **Farm setup** and draw your farm, or keep the demo to explore.
3. Place your devices and mark the real ones as **Real device**.
4. Open **Settings → Connect devices**: copy the device key and an example into your device's firmware. Each device should appear as *online* within a minute of its first message.
5. Open a real valve from the app and check that the device confirms it.

## Backups

The server backs up every farm once a day into `/data/backups/<farm>/` and keeps the newest 14; the accounts go to `/data/backups/_accounts/`. **Settings → Farm → Backups** shows them, makes one on demand and downloads them. Copy that folder off the server now and then (another disk, cloud storage), so a broken disk does not take the backups with it.

Where the data lives:

- the first farm: `/data/irrigation.db`; further farms: `/data/farms/<farm id>.db` (the list is in `/data/farms.json`);
- accounts: `/data/accounts.db`.

To restore a farm, stop the server, put the backup file in place of the farm's database (same file name) and start it again.

## Updating

Pull the new code and deploy again (Render and Fly.io redeploy on push or with `fly deploy`; with Docker, rebuild and recreate the container). The database on `/data` is kept.

## Security checklist

- `IRRIGATION_PASSWORD` set to a long password, shared only with the people who operate the farm.
- HTTPS in front of the server (Render and Fly.io do this for you).
- The device key copied only into device firmware. Replace it (**Settings → Connect devices → New key**) if a device is lost or the key leaked; then update the remaining devices.
- Backups of `/data/irrigation.db`.
- Roles (viewer, technician, manager, administrator) share the one password. They prevent mistakes, not misuse: give the password only to people you trust with the valves.
