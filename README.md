# joycon-swing

Python prototype for swing detection using a Nintendo Switch Joy-Con.
Standalone repo — reads raw IMU data over Bluetooth, detects swings,
runs a simple pitch/hit loop, and (later) POSTs results to the main
Scoutin/Whatcha Doin Flask app.

This is the prototyping ground. Once swing detection is tuned here,
the logic gets ported to JS/WebHID so friends can use it straight from
the browser with no install.

## Setup

```bash
pip install joycon-python hidapi
```

On Windows, `hidapi` sometimes needs `hid` instead if `cython-hidapi`
can't find the Joy-Con:

```bash
pip install hid
```

### Pairing

1. Put dongle in a USB port (extension cable recommended — see project notes).
2. Windows Settings > Bluetooth & devices > Add device.
3. Hold the small sync button on the Joy-Con (between SL/SR rails) until
   the LEDs animate.
4. Pair like any BT device.

### Run

```bash
python main.py
```

## Mixed-reality derby (Meta Quest)

`derby_mr.html` throws life-size pitches through your real room. The bat is a
Quest controller, tracked in space, so contact depends on where the bat was.

Serve the folder:

```powershell
.venv\Scripts\python.exe -m http.server 8090 --bind 127.0.0.1
```

**Without a headset:** open http://localhost:8090/derby_mr.html and click to
pitch, click again to swing. "Simulate a headset" (or `?emulate=1`) runs the
real mixed-reality code in Meta's emulator: P pitches, S swings.

**On a Quest:** turn on developer mode for the headset, install Android
platform-tools (for `adb`), plug in over USB and accept the prompt in the
headset. Then:

```powershell
adb reverse tcp:8090 tcp:8090
```

Open http://localhost:8090/derby_mr.html in the headset's browser. It has to be
`localhost`: browsers refuse WebXR on a plain http LAN address.

| Control | Does |
|---|---|
| Trigger | Throw a pitch; that hand holds the bat |
| A / X | Set home plate beside you, pitcher where you are looking |
| B / Y | Switch batting sides |
| Stick left / right | Change pitch speed |

**Joy-Cons instead:** run `derby_bridge_server.py`, also run
`adb reverse tcp:8765 tcp:8765`, and connect from the start panel. This scores
timing and power only. If good swings read late, enter that many milliseconds
as display lag.

Physics and scoring are in `derby_mr_core.js`. Difficulty, contact forgiveness
and bat power are the `PRESETS` at the top. Tests:
`node --test tests/derby_mr_core.test.js`

## Structure

Core engine — sport-agnostic, shared by every sport:
- `joycon_reader.py` — wraps pyjoycon, handles connection + polling loop
- `swing_detector.py` — threshold/orientation-fusion logic, emits generic `SwingEvent`
- `api_client.py` — POSTs session results to the Flask backend (stub for now)
- `config.py` — thresholds, constants, API URL
- `main.py` — entry point, picks a sport via `--sport`, wires everything together

Per-sport game loops (own scoring/timing rules, same engine underneath):
- `games/baseball/game_loop.py` — pitch timing, contact quality, scoring (built)
- `games/ping_pong/game_loop.py` — rally timing + spin (placeholder, not built)
- `games/tennis/game_loop.py` — forehand/backhand/serve classification (placeholder, not built)

Run a sport with `python main.py --game --sport baseball`. New sports just need
a `GameLoop` class dropped into `games/<sport>/game_loop.py` and a line added
to `SPORTS` in `main.py` — the detection/connection layer never changes.

## Status

- [ ] Confirm Joy-Con pairs and `get_status()` returns live data
- [ ] Log raw accel/gyro to console, eyeball sample rate
- [ ] Establish resting/noise baseline (Joy-Con sitting still)
- [ ] First-pass swing threshold (peak accel magnitude)
- [ ] Orientation fusion (complementary filter) for swing angle
- [ ] Wire into basic pitch/hit loop
- [ ] api_client stub -> real endpoint once Flask side exists
