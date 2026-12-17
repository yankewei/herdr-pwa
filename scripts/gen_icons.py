#!/usr/bin/env python3
"""Generate simple PWA icons with no external dependencies."""
import math
import struct
import sys
import zlib
from pathlib import Path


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


def mix(a, b, t):
    t = max(0.0, min(1.0, t))
    return tuple(int(a[i] * (1 - t) + b[i] * t) for i in range(3))


def over(dst, src, alpha):
    return tuple(int(dst[i] * (1 - alpha) + src[i] * alpha) for i in range(3))


def dist_to_segment(px, py, ax, ay, bx, by):
    vx, vy = bx - ax, by - ay
    wx, wy = px - ax, py - ay
    length2 = vx * vx + vy * vy
    t = 0.0 if length2 == 0 else max(0.0, min(1.0, (wx * vx + wy * vy) / length2))
    cx, cy = ax + t * vx, ay + t * vy
    return math.hypot(px - cx, py - cy)


def make_icon(size):
    rows = []
    cx = cy = size / 2
    for y in range(size):
        row = bytearray()
        for x in range(size):
            ny, nx = y / size, x / size
            top = (13, 23, 36)
            bottom = (7, 11, 18)
            color = mix(top, bottom, ny)
            # soft vignette + glow behind the prompt
            glow = max(0.0, 1.0 - math.hypot((nx - 0.5) * 1.15, (ny - 0.48) * 1.15) / 0.55)
            color = over(color, (18, 78, 92), glow * 0.22)
            # rounded card edge
            margin = size * 0.12
            radius = size * 0.19
            qx = max(margin + radius - x, 0, x - (size - margin - radius))
            qy = max(margin + radius - y, 0, y - (size - margin - radius))
            d = math.hypot(qx, qy)
            edge = abs(d - radius) if (qx > 0 and qy > 0) else 0
            border = max(0.0, 1.0 - abs(edge - 1.2) / (max(1.0, size * 0.012)))
            # simpler: draw rounded frame using distance to card boundary
            inside_card = True
            if x < margin or x >= size - margin or y < margin or y >= size - margin:
                inside_card = False
            if inside_card:
                # card fill slightly lifted
                color = over(color, (17, 31, 46), 0.55)
                # inner border
                bd = min(x - margin, y - margin, size - margin - 1 - x, size - margin - 1 - y)
                if bd < size * 0.014:
                    color = over(color, (45, 212, 191), 0.30)
            # prompt chevron >
            stroke = size * 0.045
            p = [(size * 0.27, size * 0.36), (size * 0.43, size * 0.50), (size * 0.27, size * 0.64)]
            d1 = dist_to_segment(x, y, p[0][0], p[0][1], p[1][0], p[1][1])
            d2 = dist_to_segment(x, y, p[1][0], p[1][1], p[2][0], p[2][1])
            if min(d1, d2) < stroke:
                color = over(color, (94, 234, 212), 0.96)
            # underscore cursor
            ux0, ux1 = size * 0.50, size * 0.73
            uy = size * 0.64
            if ux0 <= x <= ux1 and abs(y - uy) < stroke * 0.55:
                color = over(color, (251, 191, 36), 0.96)
            row.extend((*color, 255))
            _ = (cx, cy, border)
        rows.append(row)
    return png_bytes(size, size, rows)


def make_monochrome_badge(size):
    """Generate a white-on-transparent monochrome alpha mask for Android notification badges."""
    rows = []
    chevron = [(size * 0.17, size * 0.27), (size * 0.47, size * 0.50), (size * 0.17, size * 0.73)]
    chevron_stroke = size * 0.085
    bar_start = (size * 0.52, size * 0.73)
    bar_end = (size * 0.84, size * 0.73)
    bar_stroke = size * 0.078
    aa = 1.2
    for y in range(size):
        row = bytearray()
        for x in range(size):
            d1 = dist_to_segment(x, y, chevron[0][0], chevron[0][1], chevron[1][0], chevron[1][1])
            d2 = dist_to_segment(x, y, chevron[1][0], chevron[1][1], chevron[2][0], chevron[2][1])
            d_chev = min(d1, d2)
            d_bar = dist_to_segment(x, y, bar_start[0], bar_start[1], bar_end[0], bar_end[1])
            a_chev = max(0.0, min(1.0, (chevron_stroke + aa * 0.5 - d_chev) / aa))
            a_bar = max(0.0, min(1.0, (bar_stroke + aa * 0.5 - d_bar) / aa))
            alpha = int(round(max(a_chev, a_bar) * 255))
            row.extend((255, 255, 255, alpha))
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


if __name__ == "__main__":
    main()
