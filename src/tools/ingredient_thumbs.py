"""Center-crop the 4 ingredient photos to square 400x400 thumbnails for the circles."""
from PIL import Image
import os

SRC = os.path.join(os.path.expanduser("~"), "Downloads")
DEST = r"D:\Nutriherbs_landing\assets"
SIZE = 400

JOBS = [
    ("Shilajit.png", "ing-shilajit.jpg"),
    ("Ashwagandha.png", "ing-ashwagandha.jpg"),
    ("Swarna_bhasma.png", "ing-swarna-bhasma.jpg"),
    ("SwarnaVanga.png", "ing-swarna-vanga.jpg"),
]

for src_name, out_name in JOBS:
    im = Image.open(os.path.join(SRC, src_name)).convert("RGB")
    w, h = im.size
    s = min(w, h)
    # center crop to square (slightly higher for tall bottle so subject stays in frame)
    top = max(0, (h - s) // 2)
    im = im.crop(((w - s) // 2, top, (w - s) // 2 + s, top + s))
    im = im.resize((SIZE, SIZE), Image.LANCZOS)
    im.save(os.path.join(DEST, out_name), "JPEG", quality=88, optimize=True)
    print(f"{out_name}: {im.size}")
