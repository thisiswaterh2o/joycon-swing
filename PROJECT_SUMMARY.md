# joycon-swing: project summary

Motion-controlled sports games played with Nintendo Joy-Cons. A local Python server reads the controllers over Bluetooth and streams to a browser page over WebSocket. The browser page runs the game and draws it in 3D with Three.js.

There are three playable games: **Home Run Derby**, **Tennis** and **Table Tennis**. The physics works. The remaining goal is to modernize the UI/UX and graphics, covered in the second half of this document.

## How it fits together

```
Joy-Con ──Bluetooth HID──> *_bridge_server.py ──ws://localhost:8765──> *_ui.html
   ^                                                                       │
   └──────────── rumble (tennis and table tennis only) ────────────────────┘
```

| Game | Server | Page | Controllers |
|---|---|---|---|
| Home Run Derby | `derby_bridge_server.py` | `derby_ui.html` | Both |
| Tennis | `tennis_bridge_server.py` | `tennis_court_ui.html` | One (either side) |
| Table Tennis | `pingpong_bridge_server.py` | `pingpong_table_ui.html` | One (either side) |

All three servers use port 8765, so only one can run at a time.

The split of work differs by game:

- **Derby:** the server detects the swing and sends a result (peak gyro and timing offset). The page scores it and simulates the flight.
- **Tennis and table tennis:** the server streams raw motion samples and button presses. Swing detection, stroke type and scoring all happen in the page.

### Running a game

```powershell
.venv\Scripts\python.exe tennis_bridge_server.py
```

Then open the matching HTML file in a browser. An internet connection is required, because Three.js, MediaPipe and the fonts load from CDNs.

### WebSocket messages

| Direction | Type | Game | Contents |
|---|---|---|---|
| to page | `pitch_start` | Derby | ZR was tapped |
| to page | `motion` | Derby | Live gyro and accel, drives the on-screen bat |
| to page | `result` | Derby | `peak_gyro`, `peak_accel`, `offset_ms` (`999999` means no swing) |
| to page | `imu_sample` | Tennis, TT | `accel[3]`, `gyro[3]`, `t`, `side` |
| to page | `button_press`, `button_release` | Tennis, TT | `button`, `side`, `t` |
| to server | `set_difficulty` | Derby | `speed_mph` |
| to server | `rumble` | Tennis, TT | `power` + `cleanliness`, or a `preset` name |

## Files

### Active

| File | Purpose |
|---|---|
| `derby_bridge_server.py` | Derby server: ZR arms a pitch, finds the swing peak |
| `tennis_bridge_server.py` | Streams motion and buttons, plays rumble |
| `pingpong_bridge_server.py` | Same code as the tennis server; only the header comment differs |
| `joycon_rumble.py` | HD Rumble encoder, scales the buzz to shot power and cleanliness |
| `derby_ui.html` | Derby game, 1,821 lines |
| `tennis_court_ui.html` | Tennis game, 2,933 lines, the most advanced visually |
| `pingpong_table_ui.html` | Table tennis game, 1,512 lines |

### Prototypes and tools

| File | Purpose |
|---|---|
| `tennis_ui.html` | Earlier tennis page, superseded by `tennis_court_ui.html` |
| `pose_prototype.html` | Webcam test page; its forehand/backhand logic is now in tennis and table tennis |
| `joycon_capture.py` | Records both controllers to CSV |
| `joycon_dual_swings.csv` | About 9,500 captured samples |
| `derby_scoring.py` | Standalone scoring simulator; the page has its own copy of this logic |

### Original console version

`main.py`, `joycon_reader.py`, `swing_detector.py`, `config.py`, `api_client.py`, `game_loop.py` and `games/`. This is a text-only baseball loop that the browser games don't use. `game_loop.py` and `games/baseball/game_loop.py` are near-identical copies, and the tennis and ping pong loops under `games/` are placeholders.

## What each game does

**Home Run Derby.** Tap ZR to call a pitch into one of nine strike-zone cells, then swing. Corner pitches have a tighter timing window. Contact produces a simulated flight with drag, lift, bounces, roll and wall caroms, followed by a chase camera. The bat mirrors the controller live.

**Tennis.** Ball machine or rally mode against an opponent. Detects forehand, backhand, serve and volley. Has four lighting presets, bloom, film grain and camera shake. The optional webcam corrects forehand/backhand and can drive court position once calibrated.

**Table tennis.** Ball machine or rally mode. Paddle angle sets topspin, flat or backspin. The optional webcam corrects the shot side.

### Joy-Con buttons (tennis and table tennis)

| Right / Left | Action |
|---|---|
| A / Down | Feed ball or start point |
| B / Right | Toggle auto-feed |
| X / Up | Cycle difficulty |
| Y / Left | Turn sound on |
| ZR / ZL | Tennis: webcam calibration. Table tennis: recenter |
| R / L | Toggle webcam preview |
| Stick click | Switch machine / rally |
| Plus / Minus | Switch handedness |

## UI and graphics: current state

Checked by opening all three pages at 1440×900 with no controller connected, and by reading the code.

### Shared by all three

- **The game gets about half the screen.** In tennis, the 3D view is 508 px of a 900 px window. The title, button row and a large, mostly empty scoreboard take the rest.
- **Settings and actions are one flat row of identical buttons.** Eight to thirteen of them, with "Feed ball" given the same weight as "Quality".
- **Text is too small for the use case.** Labels are 9–13 px, but players stand across the room.
- **Feedback sits away from the action.** Results appear in a box below the view instead of over it.
- **No onboarding.** No start screen, connection guide, button legend or game picker. Connection state is one line of 12 px grey text.
- **Styling is copied into each file** with a different palette, so the games don't read as one product.

### Per game

| Game | Issue | Where |
|---|---|---|
| Tennis | Button row overflows (1,551 px in 1,392 px); Quality is cut off and Fullscreen is off-screen | `tennis_court_ui.html:55` |
| Tennis | Ambient occlusion never turns on. The check looks for `SimplexNoise`, but the library defines `THREE.SimplexNoise` | `tennis_court_ui.html:1810` |
| Tennis | The sun blows out much of the sky, and the court texture looks like rippling water | `tennis_court_ui.html:582`, `:764` |
| Tennis | Blocky trees and blank buildings clash with the realistic lighting | `tennis_court_ui.html:1035`, `:1081` |
| Table tennis | Table is overexposed: set to deep blue `#0F4C81`, renders pale cyan | `pingpong_table_ui.html:468` |
| Table tennis | Room is an empty dark void, and the opponent is a grey cylinder that never swings | `pingpong_table_ui.html:441`, `:591` |
| Table tennis | Mini-map is upside down: the player's half is drawn at the top | `pingpong_table_ui.html:653` |
| Table tennis | Timing bar disagrees with scoring: its green zone is half the width of the real contact window | `pingpong_table_ui.html:676` |
| Table tennis | Netted shots don't play out; the ball freezes or vanishes at contact | `pingpong_table_ui.html:1143` |
| Table tennis | Disconnect message names the tennis server | `pingpong_table_ui.html:1495` |
| Derby | The 2,700-person crowd is hidden inside the solid seating, so the stadium looks empty | `derby_ui.html:762` |
| Derby | Stands are plain overlapping boxes; distance markers are partly buried in the wall | `derby_ui.html:706`, `:667` |
| Derby | No pitcher, so the ball appears from nowhere | none exists |
| Derby | Never reconnects if the server starts after the page; the other two retry every 2 s | `derby_ui.html:1755` |

## Modernization plan

1. **Shared design system.** One stylesheet with common type, spacing and components, plus an accent color per game.
2. **Full-screen layout.** The 3D view fills the window with the HUD on top. Keep one main action visible and move everything else into a settings drawer.
3. **Readable feedback.** Large result callouts over the play area, a proper scoreboard in rally mode, and text sized for 6–10 ft.
4. **Start flow.** Game picker, connection status, button legend and a clear "server not running" screen.
5. **Graphics.** Fix the issues above first, then bring derby and table tennis up to tennis's lighting and post-processing.

### Leave alone

These sections hold the working physics and swing tuning:

| File | Lines |
|---|---|
| `derby_ui.html` | 187–352 flight, 1419–1437 scoring, 1439–1536 pitch, 1550–1598 launch |
| `tennis_court_ui.html` | 224–414 flight, 1902–2061 swing detection, 2066–2323 contact, 2376–2435 opponent |
| `pingpong_table_ui.html` | 203–387 flight, 919–1077 swing detection, 1084–1164 contact, 1169–1218 opponent |
| `*_bridge_server.py`, `joycon_rumble.py` | all |

Two cautions when editing around them:

- **Keep element IDs and button handlers.** Contact code writes straight to elements such as `#outcome-label`, and Joy-Con buttons work by calling `.click()` on the on-screen ones.
- **Stay on Three.js r128 at first.** Newer versions change color and light handling, which would shift every scene. Upgrade separately if needed.

## Housekeeping

- `README.md` is out of date: it calls tennis and ping pong "not built" and doesn't mention the browser games.
- `requirements.txt` is missing `websockets`, which every bridge server needs, and `numpy`, used by `derby_scoring.py`.
- The current `.venv` doesn't have `joycon-python`, so `main.py` won't connect from it. The bridge servers don't need it.
- There are no automated tests; `tests/` is empty.
- `api_client.py` posts to a Flask endpoint that doesn't exist yet, and derby has a TODO for the same backend.
