"""
HD Rumble encoder for Joy-Con — shared module.

Joy-Con rumble data is 4 bytes per controller: 2 bytes encode frequency+amplitude
for the "high" band, 2 bytes for the "low" band. This lets you shape texture
(not just on/off buzz) by picking distinct freq/amp per band.

Usable range: frequency ~40Hz-1252Hz, amplitude 0.0-1.0.
Below ~80Hz you mostly feel it as "rumble", above ~300Hz it reads more as "buzz/click".

Import into any bridge server (tennis, baseball, whatever) that already has a
`device` (hid.device) reference and an output-report packet_counter pattern.
"""

import math

# Frequency lookup tables (Joy-Con firmware expects encoded byte values, not raw Hz).
# Standard tables from the reverse-engineered HD Rumble spec.
def _encode_freq_high(freq_hz):
    freq_hz = max(41.0, min(1252.0, freq_hz))
    encoded = round(math.log2(freq_hz / 10.0) * 32.0)
    return int(encoded - 0x60)  # high band byte offset

def _encode_freq_low(freq_hz):
    freq_hz = max(41.0, min(1252.0, freq_hz))
    encoded = round(math.log2(freq_hz / 10.0) * 32.0)
    return int(encoded - 0x40)  # low band byte offset

def _encode_amp(amplitude):
    """
    amplitude: 0.0-1.0 -> 7-bit encoded value per the spec's amplitude table.

    NOTE: this is the original, confirmed-working encoding. An earlier attempt
    to "improve" the ceiling here mangled the packing and killed rumble
    entirely — if it feels weak, raise the amplitude/lower the frequency in
    the caller rather than touching this function.
    """
    amplitude = max(0.0, min(1.0, amplitude))
    if amplitude == 0.0:
        return 0
    if amplitude < 0.117:
        return round(((math.log2(amplitude * 1000) * 32) - 0x60) / 2) + 0x40
    elif amplitude < 0.23:
        return round((math.log2(amplitude * 1000) * 32) - 0x60)
    else:
        return round((math.log2(amplitude * 1000) * 32) - 0x60)


def encode_rumble(freq_low=160.0, amp_low=0.0, freq_high=320.0, amp_high=0.6):
    """
    Returns 4 bytes ready to drop into an output report's rumble field
    (bytes 2-5 for one controller; same 4 bytes repeated at bytes 6-9 for
    stereo/both-controllers, or independent values per side if you're
    tracking L and R separately).
    """
    hf = _encode_freq_high(freq_high)
    hf_amp = _encode_amp(amp_high)
    lf = _encode_freq_low(freq_low)
    lf_amp = _encode_amp(amp_low)

    b0 = hf & 0xFF
    b1 = (hf_amp & 0xFF)
    b2 = (lf & 0xFF) | ((lf_amp >> 1) & 0x80)
    b3 = lf_amp & 0x7F

    return bytes([b0, b1, b2, b3])


def neutral_rumble_bytes():
    """No vibration — safe default to send between effects."""
    return bytes([0x00, 0x01, 0x40, 0x40])


def scaled_hit(power=0.5, cleanliness=1.0):
    """
    Build rumble params from shot quality instead of picking a fixed preset.

    power:       0.0-1.0, how hard the ball was struck (exit velo normalized)
    cleanliness: 0.0-1.0, 1.0 = flush on the sweet spot, 0.0 = shanked

    Hard + clean reads as a sharp high-frequency crack. Weak or off-center
    drops the high band and pushes energy into a lower, buzzier thud — which
    is roughly what a mishit actually feels like through a racket frame.
    """
    power = max(0.0, min(1.0, power))
    cleanliness = max(0.0, min(1.0, cleanliness))

    # Lower frequencies read as more forceful at equal amplitude — the LRA
    # moves more mass per cycle down low. Keeping both bands well under 300Hz
    # gives a punch rather than a tinny buzz.
    freq_high = 180 + (cleanliness * 140)
    freq_low = 70 + (cleanliness * 70)

    # Sit high in the amplitude range by default; the encoding compresses
    # hard below 0.23, so anything under that is barely perceptible.
    amp_high = 0.45 + 0.55 * power
    amp_low = (0.40 + 0.55 * power) * (1.1 - 0.3 * cleanliness)

    return dict(
        freq_low=freq_low,
        amp_low=min(1.0, amp_low),
        freq_high=freq_high,
        amp_high=min(1.0, amp_high),
    )


def scaled_duration_ms(power=0.5, cleanliness=1.0):
    """Harder hits ring longer; shanks buzz a bit longer still but weaker."""
    base = 90 + power * 110
    if cleanliness < 0.5:
        base += 60
    return int(base)


# --- Preset "feels" for stroke/hit feedback, tune these by ear ---
PRESETS = {
    "clean_hit":   dict(freq_low=200, amp_low=0.3, freq_high=400, amp_high=0.8),  # sharp pop
    "mishit":      dict(freq_low=90,  amp_low=0.6, freq_high=150, amp_high=0.3),  # dull thud
    "volley_pop":  dict(freq_low=300, amp_low=0.2, freq_high=600, amp_high=0.7),  # quick high click
    "serve_toss":  dict(freq_low=250, amp_low=0.15, freq_high=250, amp_high=0.15), # subtle timing cue
    "groundstroke_followthrough": dict(freq_low=140, amp_low=0.5, freq_high=280, amp_high=0.4),
}


def build_rumble_report(packet_counter, rumble_bytes_l, rumble_bytes_r=None):
    """
    Full output report (report id 0x10 is the dedicated rumble-only report,
    faster/lighter than piggybacking on 0x01 subcommand reports).
    If rumble_bytes_r is None, mirrors L bytes to R.
    """
    if rumble_bytes_r is None:
        rumble_bytes_r = rumble_bytes_l
    buf = bytearray(10)
    buf[0] = 0x10
    buf[1] = packet_counter & 0x0F
    buf[2:6] = rumble_bytes_l
    buf[6:10] = rumble_bytes_r
    return bytes(buf)