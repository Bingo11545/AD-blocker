#!/usr/bin/env python3
"""Render the FUTURE XY AdBlocker PNG icons.

    python scripts/make-icons.py

Icons are drawn from primitives (no external assets) so the artwork stays crisp at
16 px and can be regenerated at any size.
"""
from __future__ import annotations

import os

from PIL import Image, ImageDraw

BG_TOP = (7, 12, 24)
BG_BOTTOM = (4, 20, 33)
GREEN = (46, 242, 155)
GREEN_DIM = (22, 160, 104)
DARK = (5, 12, 18)


def shield(points_scale: float, size: int) -> list[tuple[float, float]]:
    s = size
    cx = s / 2
    top = s * 0.14
    width = s * 0.56 * points_scale
    bottom = s * 0.88
    return [
        (cx, top),
        (cx + width / 2, top + s * 0.10),
        (cx + width / 2, top + s * 0.38),
        (cx, bottom),
        (cx - width / 2, top + s * 0.38),
        (cx - width / 2, top + s * 0.10),
    ]


def draw_icon(size: int) -> Image.Image:
    scale = 4  # supersample, then downscale for smooth edges
    big = size * scale
    img = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    # Rounded dark background with a vertical gradient.
    radius = int(big * 0.22)
    gradient = Image.new("RGBA", (big, big))
    gdraw = ImageDraw.Draw(gradient)
    for y in range(big):
        t = y / max(1, big - 1)
        color = tuple(round(BG_TOP[i] + (BG_BOTTOM[i] - BG_TOP[i]) * t) for i in range(3))
        gdraw.line([(0, y), (big, y)], fill=color + (255,))
    mask = Image.new("L", (big, big), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, big - 1, big - 1], radius=radius, fill=255)
    img.paste(gradient, (0, 0), mask)

    outline = shield(1.0, big)
    draw.polygon(outline, fill=GREEN_DIM)
    inner = shield(0.74, big)
    draw.polygon(inner, fill=DARK)
    core = shield(0.40, big)
    draw.polygon(core, fill=GREEN)

    # A thin green rim sells the "shield" read even at 16 px.
    draw.line([*outline, outline[0]], fill=GREEN, width=max(2, int(big * 0.035)), joint="curve")

    return img.resize((size, size), Image.LANCZOS)


def main() -> None:
    here = os.path.dirname(os.path.abspath(__file__))
    out_dir = os.path.join(here, "..", "assets", "icons")
    os.makedirs(out_dir, exist_ok=True)
    for size in (16, 32, 48, 128):
        path = os.path.join(out_dir, f"icon{size}.png")
        draw_icon(size).save(path, "PNG", optimize=True)
        print(f"wrote {os.path.relpath(path, os.path.join(here, '..'))} ({size}x{size})")


if __name__ == "__main__":
    main()
