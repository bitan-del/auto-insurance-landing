"""Convert the 3 'How to take it' step photos to optimized assets.
Source PNGs (AI-generated) live in Downloads; map them to step order:
  1 = scoop resin from jar, 2 = stir into glass, 3 = drink in the morning.
Square sources -> 760px JPEG, gentle warm grade to match the dark-gold palette.
"""
from PIL import Image, ImageEnhance
import os

DL = os.path.join(os.path.expanduser("~"), "Downloads")
DEST_DIR = r"D:\Nutriherbs_landing\assets"
SIZE = 760

JOBS = [
    ("klint-image-11baeb65-574d-457d-b000-31748f03db1d.png", "howto-1.jpg"),  # scoop
    ("klint-image-942b0b8a-96ca-4fa9-8405-30ff000a66e8.png", "howto-2.jpg"),  # dissolve/stir
    ("klint-image-d1c08257-76cf-4731-8edc-badaff1f00c0.png", "howto-3.jpg"),  # drink
]

for src_name, dest_name in JOBS:
    src = os.path.join(DL, src_name)
    im = Image.open(src).convert("RGB")
    # center-crop to square, then downscale
    w, h = im.size
    s = min(w, h)
    im = im.crop(((w - s) // 2, (h - s) // 2, (w - s) // 2 + s, (h - s) // 2 + s))
    if im.width > SIZE:
        im = im.resize((SIZE, SIZE), Image.LANCZOS)
    # subtle warm grade + a touch of contrast/saturation
    r, g, b = im.split()
    r = r.point(lambda v: min(255, int(v * 1.03)))
    b = b.point(lambda v: int(v * 0.96))
    im = Image.merge("RGB", (r, g, b))
    im = ImageEnhance.Contrast(im).enhance(1.03)
    im = ImageEnhance.Color(im).enhance(1.04)
    dest = os.path.join(DEST_DIR, dest_name)
    im.save(dest, "JPEG", quality=84, optimize=True)
    print(f"saved {dest} {im.size} {os.path.getsize(dest)//1024}KB")
