#!/usr/bin/env python3
"""Generate PWA icons with no external dependencies.

The mark is a minimal "H": two mint pillars joined by an amber bridge
(Herdr + herdr-bridge), using the terminal's teal/amber palette.
Artwork is defined in a 512x512 design space and rasterized with analytic
anti-aliasing from signed distance fields.
"""
import math
import struct
import sys
import zlib
from pathlib import Path

DESIGN = 512.0

# Palette
BG_INNER = (23, 45, 66)
BG_OUTER = (9, 19, 31)
MINT_TOP = (127, 240, 223)
MINT_BOTTOM = (33, 191, 171)
AMBER_TOP = (252, 211, 77)
AMBER_BOTTOM = (245, 158, 11)

# Geometry in the 512x512 design space
STEM_LEFT = (140.0, 126.0, 58.0, 260.0, 29.0)
STEM_RIGHT = (314.0, 126.0, 58.0, 260.0, 29.0)
BRIDGE = (168.0, 229.0, 176.0, 54.0, 27.0)

FAVICON_SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <radialGradient id="bg" cx="50%" cy="40%" r="75%">
      <stop offset="0" stop-color="#172d42"/>
      <stop offset="1" stop-color="#09131f"/>
    </radialGradient>
    <linearGradient id="mint" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#7ff0df"/>
      <stop offset="1" stop-color="#21bfab"/>
    </linearGradient>
    <linearGradient id="amber" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#fcd34d"/>
      <stop offset="1" stop-color="#f59e0b"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="112" fill="url(#bg)"/>
  <rect x="140" y="126" width="58" height="260" rx="29" fill="url(#mint)"/>
  <rect x="314" y="126" width="58" height="260" rx="29" fill="url(#mint)"/>
  <rect x="168" y="229" width="176" height="54" rx="27" fill="url(#amber)"/>
</svg>
"""


def png_bytes(width, height, rows):
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = b"".join(b"\x00" + bytes(row) for row in rows)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )


def clamp01(v):
    return 0.0 if v < 0.0 else 1.0 if v > 1.0 else v


def mix(a, b, t):
    t = clamp01(t)
    return tuple(a[i] + (b[i] - a[i]) * t for i in range(3))


def over(dst, src, alpha):
    return tuple(dst[i] + (src[i] - dst[i]) * alpha for i in range(3))


def rounded_rect_sdf(px, py, rect):
    x, y, w, h, r = rect
    qx = abs(px - (x + w / 2)) - (w / 2 - r)
    qy = abs(py - (y + h / 2)) - (h / 2 - r)
    outside = math.hypot(max(qx, 0.0), max(qy, 0.0))
    inside = min(max(qx, qy), 0.0)
    return outside + inside - r


def coverage(sdf, aa):
    return clamp01(0.5 - sdf / aa)


def background(px, py):
    # radial gradient: center 50%/40%, radius 75% of the canvas
    d = math.hypot(px - 256.0, py - 204.8) / 384.0
    return mix(BG_INNER, BG_OUTER, d)


def design_pixel(px, py, aa):
    color = background(px, py)
    mint = mix(MINT_TOP, MINT_BOTTOM, (py - 126.0) / 260.0)
    stem_alpha = max(coverage(rounded_rect_sdf(px, py, STEM_LEFT), aa),
                     coverage(rounded_rect_sdf(px, py, STEM_RIGHT), aa))
    color = over(color, mint, stem_alpha)
    amber = mix(AMBER_TOP, AMBER_BOTTOM, (py - 229.0) / 54.0)
    color = over(color, amber, coverage(rounded_rect_sdf(px, py, BRIDGE), aa))
    return color


def make_icon(size):
    rows = []
    scale = DESIGN / size
    aa = max(1.0, scale)
    for y in range(size):
        row = bytearray()
        py = (y + 0.5) * scale
        for x in range(size):
            px = (x + 0.5) * scale
            r, g, b = design_pixel(px, py, aa)
            row.extend((int(r + 0.5), int(g + 0.5), int(b + 0.5), 255))
        rows.append(row)
    return png_bytes(size, size, rows)


def make_monochrome_badge(size):
    """Generate a white-on-transparent monochrome alpha mask for Android notification badges."""
    # Scale the H into a 68px tall box centered on a 96px canvas.
    s = 68.0 / 260.0
    off = 48.0 - 256.0 * s
    stems = [
        (STEM_LEFT[0] * s + off, STEM_LEFT[1] * s + off, STEM_LEFT[2] * s, STEM_LEFT[3] * s, STEM_LEFT[4] * s),
        (STEM_RIGHT[0] * s + off, STEM_RIGHT[1] * s + off, STEM_RIGHT[2] * s, STEM_RIGHT[3] * s, STEM_RIGHT[4] * s),
    ]
    bridge = (BRIDGE[0] * s + off, BRIDGE[1] * s + off, BRIDGE[2] * s, BRIDGE[3] * s, BRIDGE[4] * s)
    scale = 96.0 / size
    aa = max(1.0, scale)
    rows = []
    for y in range(size):
        row = bytearray()
        py = (y + 0.5) * scale
        for x in range(size):
            px = (x + 0.5) * scale
            alpha = max(
                coverage(rounded_rect_sdf(px, py, stems[0]), aa),
                coverage(rounded_rect_sdf(px, py, stems[1]), aa),
                coverage(rounded_rect_sdf(px, py, bridge), aa),
            )
            row.extend((255, 255, 255, int(round(alpha * 255))))
        rows.append(row)
    return png_bytes(size, size, rows)


def main():
    out = Path(sys.argv[1] if len(sys.argv) > 1 else "web/public")
    out.mkdir(parents=True, exist_ok=True)
    for name, size in [
        ("pwa-192x192.png", 192),
        ("pwa-512x512.png", 512),
        ("apple-touch-icon.png", 180),
        ("favicon-32.png", 32),
    ]:
        (out / name).write_bytes(make_icon(size))
        print("wrote", out / name)
    badge_path = out / "badge-monochrome.png"
    badge_path.write_bytes(make_monochrome_badge(96))
    print("wrote", badge_path)
    favicon_path = out / "favicon.svg"
    favicon_path.write_text(FAVICON_SVG)
    print("wrote", favicon_path)


if __name__ == "__main__":
    main()
