# Connecting Libelium Waspmotes

The platform takes data from Libelium **Waspmote** and **Plug & Sense!** sensor nodes: soil moisture (Watermark), soil and air temperature, humidity, weather-station values and water flow. Each sensor of a Waspmote feeds a real device on the farm map. From there its readings go through the same validation, monitoring rules and alerts as any other device.

Valves are not driven through Libelium. Waspmotes measure; valves use the device API (see the README).

## How it works

```
Waspmote ──radio──> Meshlium ──HTTP connector──┐
Waspmote ──LoRaWAN──> TTN / ChirpStack ──webhook──┼──> /api/connectors/libelium/data ──> parser ──> mapping ──> devices
Waspmote ──4G / WiFi──────────────────────────────┘        (or /getpost_frame_parser.php)
```

1. **Parser.** It reads Waspmote data frames as defined in Libelium's *Waspmote Data Frame Programming Guide*. A frame starts with `<=>`, then the frame-type byte, the number of fields, the serial ID, the Waspmote ID, the sequence number and the sensor fields:

   ```
   <=> 0x80 0x03 #35690284#AGR_01#214#SOIL:3150.00#SOILT:17.50#BAT:77#
   ```

   - ASCII frames carry each sensor as a text tag, so **any tag works**: the v12 tags (`SOIL`, `SOILT`, `TCB`, `HUMB`, `ANE`, `PLV`, `PAR`, `WF`, `BAT` …), the renamed tags of newer v15/v30 boards, or your own.
   - Binary frames carry numeric sensor IDs. Only the v12 table from the guide is decoded. A binary frame with an unknown ID is refused with that reason; it is never guessed. Send ASCII frames from newer boards.
   - Frames can arrive raw, hex-encoded (`3C3D3E…`) or base64-encoded. Several frames in one request are fine.
2. **Envelopes.** The same parser accepts:
   - Meshlium cloud-connector rows: `id_wasp`, `id_secret`, `sensor`, `value`, `timestamp`;
   - The Things Stack v3 uplinks (`uplink_message.frm_payload`);
   - ChirpStack v4 uplinks (`data`).
3. **Mapping.** A registered Waspmote is recognised by its **Waspmote ID**, the ID set with `frame.setID()`, which Meshlium calls `id_wasp`. Each of its tags is mapped to a device on the map, with an optional conversion. The battery tag `BAT` goes to every device of that Waspmote.
4. **Safety.**
   - Data is only accepted with the farm's device key.
   - The same frame delivered twice (common with LoRaWAN and Meshlium retries) is used once.
   - Frames from Waspmotes that are not registered are logged, not applied.

## Setting up in the app

**Settings → Libelium Waspmote:**

1. **Add a Waspmote.** Enter its Waspmote ID, pick its type and the zone it stands in. The app creates one real device per sensor on the map, already mapped:

   | Type | Tags → devices |
   | --- | --- |
   | Plug & Sense! Smart Agriculture | `SOIL` → soil moisture, `SOILT` → soil temperature, `TCB` → air temperature, `HUMB` → humidity |
   | … with weather station | `TCB`, `HUMB`, `ANE` (km/h), `PLV` (mm/min × 60 → mm/h), `PAR` (µmol·m⁻²·s⁻¹ × 0.5 ≈ W/m²) → one weather station |
   | Waspmote with water flow meter | `WF` → flow meter |

2. **Check the mapping.** Change a tag, the device, or the conversion:
   - *Use as sent*;
   - *Multiply and add*, for unit changes;
   - *Two-point calibration*: the raw reading at two known points.
3. **Calibrate Watermark probes.** A Watermark probe reports a **frequency in Hz** that falls as the soil dries, not a moisture percentage. The template comes with an *example* calibration, marked in orange. Replace it: note the reading in freshly watered soil and in soil at your "needs water" point, and enter both with the moisture % they stand for. Until then, the moisture values are only indicative.
4. **Test without hardware.** Each Waspmote has a **virtual Waspmote**:
   - Enter values, pick a format (ASCII, binary, hex, Meshlium rows, LoRaWAN uplink) and press **Send frame**.
   - It builds a real frame and sends it through the same parser hardware uses. The devices update and alerts follow.
   - **Send every 10 s** keeps it running, with drifting values.

The **frame log** lists the last frames: what each updated, which tags were not mapped, and why anything was refused. A frame from an unknown Waspmote shows **Add this Waspmote**, which fills in its ID.

## Connecting real hardware

All addresses need the device key from **Settings → Connect devices**: in the `X-Device-Key` header, as `Authorization: Bearer …`, or as `?key=` in the URL for gateways that cannot set headers. The server must be reachable from the gateway; see [DEPLOY.md](DEPLOY.md).

### Meshlium (recommended)

In Meshlium Manager open **Cloud Connectors**, add an **HTTP(S)** connector and set:

- **Method:** POST
- **URL:** `https://<your server>/api/connectors/libelium/data?key=<device key>`
- **Body (JSON):** `{"id_wasp": "#ID_WASP#", "id_secret": "#ID_SECRET#", "sensor": "#SENSOR#", "value": "#VALUE#", "timestamp": "#TIMESTAMP#"}`

The `#…#` wildcards are Meshlium's own. The exact screens differ between Meshlium firmware versions; the guide for your version describes the HTTP connector.

### LoRaWAN (The Things Stack, ChirpStack)

Add an HTTP webhook for uplink messages:

- **The Things Stack:** Integrations → Webhooks → Custom webhook, base URL `https://<your server>/api/connectors/libelium/data?key=<device key>`, *Uplink message* enabled.
- **ChirpStack v4:** Integrations → HTTP, event endpoint the same URL, JSON encoding.

The Waspmote must send the Libelium frame as the LoRaWAN payload. Use ASCII frames if your board's binary sensor IDs differ from the v12 table.

### Waspmote 4G / WiFi PRO, straight to the server

- POST the frame (`frame.buffer`, `frame.length`) to `https://<your server>/api/connectors/libelium/data?key=<device key>`, or
- use the Meshlium frame-parser address that Libelium's libraries send frames to: `/getpost_frame_parser.php?frame=<frame in hex>`.

For the frame-parser address, add `&key=<device key>`. If your library cannot add it, an administrator can tick *Accept frames on that address without the key*. Then anyone who knows a registered Waspmote ID could send data for it, so only do this on a private network or behind a VPN.

## Testing over the network

`app/connectors/emulator.py` is a virtual Waspmote that sends realistic frames over HTTP, exactly as hardware or a gateway would. It uses only the Python standard library, so it also runs on a Raspberry Pi.

```bash
cd backend
python -m app.connectors.emulator --url https://<your server> --key <device key> --waspmote AGR_01 --format ascii
```

- `--format`: `ascii`, `binary`, `meshlium`, `lorawan`, or `meshlium-get` (hex frame to the frame-parser address).
- `--tags`: which tags to send, comma separated. The default is `SOIL,SOILT,TCB,HUMB,BAT`.
- `--interval`: seconds between frames.
- `--count`: frames to send, then stop.

Each line shows the frame values and the server's answer, for example `updated 4 device(s)`.

## Limits

- Binary frames are decoded with the v12 sensor table only. Newer boards: send ASCII frames, or Meshlium rows, which carry text tags.
- The Watermark conversion is a two-point linear calibration that you supply. Watermark readings are not linear across the whole range, so calibrate around the range you irrigate in.
- Only measurements come in through Libelium. Waspmote outputs (relays) are not driven from the app.
