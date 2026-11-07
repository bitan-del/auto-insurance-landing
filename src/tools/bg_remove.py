"""Knock the solid-white background out of the jar and mountain PNGs,
trim, downscale, and write transparent PNGs into assets/.
Flood-fills only from corners that are actually white, so the snow and
the gold lid (interior light areas) are never punched through."""
from PIL import Image, ImageDraw
import os

HOME = os.path.expanduser("~")
SRC = os.path.join(HOME, "Downloads")
DEST = r"D:\Nutriherbs_landing\assets"
SENTINEL = (255, 0, 255)
THRESH = 48            # tolerance for anti-aliased white edges
MAXDIM = 1500          # downscale target (display size is ~500px)

JOBS = [
    ("Untitled design.png", "shilajit-jar.png"),
    ("Untitled design (2).png", "mountain.png"),
]

def is_white(px):
    return px[0] >= 244 and px[1] >= 244 and px[2] >= 244

for src_name, out_name in JOBS:
    src = os.path.join(SRC, src_name)
    im = Image.open(src).convert("RGB")
    # downscale first (fast + softens edges)
    im.thumbnail((MAXDIM, MAXDIM), Image.LANCZOS)
    w, h = im.size
    work = im.copy()
    corners = [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)]
    seeded = 0
    for c in corners:
        if is_white(work.getpixel(c)):
            ImageDraw.floodfill(work, c, SENTINEL, thresh=THRESH)
            seeded += 1
    # build RGBA: sentinel -> transparent, keep original colors elsewhere
    src_px = list(im.getdata())
    work_px = list(work.getdata())
    out_px = [
        (0, 0, 0, 0) if work_px[i] == SENTINEL else (src_px[i][0], src_px[i][1], src_px[i][2], 255)
        for i in range(len(src_px))
    ]
    res = Image.new("RGBA", im.size)
    res.putdata(out_px)
    bbox = res.getbbox()
    if bbox:
        res = res.crop(bbox)
    os.makedirs(DEST, exist_ok=True)
    res.save(os.path.join(DEST, out_name))
    print(f"{out_name}: from {src_name}, seeds={seeded}, final={res.size}")
