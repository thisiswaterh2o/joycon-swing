"""
Ping Pong Swing WebSocket bridge — run LOCALLY on your PC.
Mirrors derby_bridge_server.py's structure. Requires: pip install hidapi websockets

Unlike derby (ZR-tap arms a pitch-clock window), tennis has no natural "step
into the box" beat — so this version just streams raw dual-Joy-Con IMU
samples continuously over WebSocket. Stroke detection/classification
(rest -> motion onset -> fore/back/serve/volley) lives client-side, same
philosophy as derby: server stays dumb, client owns game/classification logic.

Run this first, then open your pingpong_table_ui.html and connect to
ws://localhost:8765
"""

import asyncio
import json
import threading
import time
from collections import deque

import hid
import websockets

from joycon_rumble import (
    encode_rumble,
    neutral_rumble_bytes,
    build_rumble_report,
    scaled_hit,
    scaled_duration_ms,
    PRESETS,
)

# --- Joy-Con HID identifiers (same as derby) ---
VENDOR_ID = 0x057E
JOYCON_L_PRODUCT_ID = 0x2006
JOYCON_R_PRODUCT_ID = 0x2007

# Rolling buffers, one per controller, timestamped raw samples.
# Kept short — this is a live stream, not a capture log like derby's CSV mode.
BUFFER_SECONDS = 2.0
SAMPLE_HZ = 200  # BMI160 nominal, same as derby findings
BUFFER_LEN = int(BUFFER_SECONDS * SAMPLE_HZ)

buffers = {
    "L": deque(maxlen=BUFFER_LEN),
    "R": deque(maxlen=BUFFER_LEN),
}
buffer_lock = threading.Lock()

connected_clients = set()
main_loop = None  # set in main(), used to schedule broadcasts from reader threads

devices = {}  # side -> hid.device, kept around so rumble commands can reach it
device_write_locks = {"L": threading.Lock(), "R": threading.Lock()}
rumble_packet_counters = {"L": 0, "R": 0}


def find_joycon_path(product_id):
    devices = hid.enumerate(VENDOR_ID, product_id)
    if not devices:
        return None
    return devices[0]["path"]


def parse_imu_sample(report, offset):
    """
    Parse one 0x30 IMU sample (accel + gyro, 3 axes each, int16 LE) at the
    given byte offset within the input report. Same format derby validated.
    """
    def s16(lo, hi):
        val = lo | (hi << 8)
        return val - 65536 if val > 32767 else val

    ax = s16(report[offset + 0], report[offset + 1])
    ay = s16(report[offset + 2], report[offset + 3])
    az = s16(report[offset + 4], report[offset + 5])
    gx = s16(report[offset + 6], report[offset + 7])
    gy = s16(report[offset + 8], report[offset + 9])
    gz = s16(report[offset + 10], report[offset + 11])

    # Raw units -> physical units (same scale factors derby used)
    ACCEL_SCALE = 0.000244  # -> g
    GYRO_SCALE = 0.070      # -> deg/s

    return {
        "accel": [ax * ACCEL_SCALE, ay * ACCEL_SCALE, az * ACCEL_SCALE],
        "gyro": [gx * GYRO_SCALE, gy * GYRO_SCALE, gz * GYRO_SCALE],
    }


def parse_buttons(report, side):
    """
    Button state lives in report bytes 3-5 of a 0x30 input report.
    Byte 3 = right-side buttons, byte 4 = shared, byte 5 = left-side.
    """
    pressed = set()

    if side == "R":
        b = report[3]
        if b & 0x01: pressed.add("Y")
        if b & 0x02: pressed.add("X")
        if b & 0x04: pressed.add("B")
        if b & 0x08: pressed.add("A")
        if b & 0x10: pressed.add("SR")
        if b & 0x20: pressed.add("SL")
        if b & 0x40: pressed.add("R")
        if b & 0x80: pressed.add("ZR")
    else:
        b = report[5]
        if b & 0x01: pressed.add("DOWN")
        if b & 0x02: pressed.add("UP")
        if b & 0x04: pressed.add("RIGHT")
        if b & 0x08: pressed.add("LEFT")
        if b & 0x10: pressed.add("SR")
        if b & 0x20: pressed.add("SL")
        if b & 0x40: pressed.add("L")
        if b & 0x80: pressed.add("ZL")

    shared = report[4]
    if side == "R":
        if shared & 0x02: pressed.add("PLUS")
        if shared & 0x04: pressed.add("RSTICK")
        if shared & 0x10: pressed.add("HOME")
    else:
        if shared & 0x01: pressed.add("MINUS")
        if shared & 0x08: pressed.add("LSTICK")
        if shared & 0x20: pressed.add("CAPTURE")

    return pressed


def reader_thread(path, side):
    """Continuously read one Joy-Con, push samples into its buffer, broadcast live."""
    device = hid.device()
    device.open_path(path)
    device.set_nonblocking(True)

    packet_counter = 0
    NEUTRAL_RUMBLE = bytes([0x00, 0x01, 0x40, 0x40, 0x00, 0x01, 0x40, 0x40])

    def send_subcommand(sub_id, data=b""):
        # Output report 0x01: [report_id][counter][8 bytes rumble][subcommand][data]
        nonlocal packet_counter
        buf = bytearray(11 + len(data))
        buf[0] = 0x01
        buf[1] = packet_counter & 0x0F
        buf[2:10] = NEUTRAL_RUMBLE
        buf[10] = sub_id
        if data:
            buf[11:11 + len(data)] = data
        device.write(bytes(buf))
        packet_counter += 1

    send_subcommand(0x03, b"\x30")  # input report mode 0x30 (standard + IMU)
    time.sleep(0.05)
    send_subcommand(0x40, b"\x01")  # enable IMU
    time.sleep(0.05)
    send_subcommand(0x48, b"\x01")  # enable vibration (off by default!)
    time.sleep(0.05)

    print(f"[{side}] connected, streaming...")
    devices[side] = device

    prev_buttons = set()

    while True:
        report = device.read(49, timeout_ms=50)
        if report and report[0] == 0x30:
            # Button edges — only send on change, not every frame.
            try:
                buttons = parse_buttons(report, side)
                for btn in buttons - prev_buttons:
                    broadcast({"type": "button_press", "button": btn, "side": side,
                               "t": time.time()})
                for btn in prev_buttons - buttons:
                    broadcast({"type": "button_release", "button": btn, "side": side,
                               "t": time.time()})
                prev_buttons = buttons
            except IndexError:
                pass

            # 0x30 reports carry 3 IMU samples per packet (~5ms apart)
            for i in range(3):
                sample = parse_imu_sample(report, offset=13 + i * 12)
                sample["t"] = time.time()
                sample["side"] = side
                sample["type"] = "imu_sample"
                with buffer_lock:
                    buffers[side].append(sample)
                broadcast(sample)
        # no keep-alive spam on timeout — once in 0x30 mode the Joy-Con streams on its own


def broadcast(payload):
    """Schedule a broadcast on the main asyncio loop from a reader thread."""
    if main_loop is None or not connected_clients:
        return
    if "type" not in payload:
        payload = {"type": "imu_sample", **payload}
    msg = json.dumps(payload)
    asyncio.run_coroutine_threadsafe(_send_to_all(msg), main_loop)


async def _send_to_all(msg):
    dead = set()
    for ws in connected_clients:
        try:
            await ws.send(msg)
        except websockets.exceptions.ConnectionClosed:
            dead.add(ws)
    connected_clients.difference_update(dead)


def fire_rumble(side, preset_name=None, custom=None, duration_ms=120):
    """Send a rumble burst to the given side, then return to neutral after duration_ms."""
    device = devices.get(side)
    if device is None:
        return

    params = custom if custom else PRESETS.get(preset_name, PRESETS["clean_hit"])
    rumble_bytes = encode_rumble(**params)

    def _send():
        with device_write_locks[side]:
            counter = rumble_packet_counters[side]
            device.write(build_rumble_report(counter, rumble_bytes))
            rumble_packet_counters[side] = counter + 1

        time.sleep(duration_ms / 1000.0)

        with device_write_locks[side]:
            counter = rumble_packet_counters[side]
            device.write(build_rumble_report(counter, neutral_rumble_bytes()))
            rumble_packet_counters[side] = counter + 1

    threading.Thread(target=_send, daemon=True).start()


async def ws_handler(websocket):
    connected_clients.add(websocket)
    print("Client connected.")
    try:
        async for raw_msg in websocket:
            try:
                msg = json.loads(raw_msg)
            except json.JSONDecodeError:
                continue

            if msg.get("type") == "rumble":
                side = msg.get("side", "R")
                custom = msg.get("custom")
                duration = msg.get("duration_ms", 120)

                # Shot-scaled path: client sends power/cleanliness, we derive
                # the freq/amp curve rather than using a fixed preset.
                if "power" in msg or "cleanliness" in msg:
                    power = float(msg.get("power", 0.5))
                    cleanliness = float(msg.get("cleanliness", 1.0))
                    custom = scaled_hit(power=power, cleanliness=cleanliness)
                    duration = msg.get("duration_ms") or scaled_duration_ms(power, cleanliness)

                fire_rumble(
                    side,
                    preset_name=msg.get("preset"),
                    custom=custom,
                    duration_ms=duration,
                )
    finally:
        connected_clients.discard(websocket)
        print("Client disconnected.")


async def main():
    global main_loop
    main_loop = asyncio.get_running_loop()

    path_l = find_joycon_path(JOYCON_L_PRODUCT_ID)
    path_r = find_joycon_path(JOYCON_R_PRODUCT_ID)

    # Tennis is one-handed (racket grip), unlike derby's stacked two-hand bat grip.
    # Run with whichever single Joy-Con is connected — prefer R if both are present.
    started = False
    if path_r:
        threading.Thread(target=reader_thread, args=(path_r, "R"), daemon=True).start()
        started = True
        print("Right Joy-Con connected, streaming.")
    if path_l:
        threading.Thread(target=reader_thread, args=(path_l, "L"), daemon=True).start()
        started = True
        print("Left Joy-Con connected, streaming.")

    if not started:
        print("Could not find a Joy-Con. Make sure it's paired and connected.")
        return

    print("WebSocket server running on ws://localhost:8765")
    print("Streaming raw IMU continuously — stroke classification happens client-side.")

    async with websockets.serve(ws_handler, "localhost", 8765):
        await asyncio.Future()


if __name__ == "__main__":
    asyncio.run(main())