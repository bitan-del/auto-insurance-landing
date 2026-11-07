"""Convert the lab photo to assets/lab.jpg with a gentle warm/gold grade
so it matches the dark-gold site palette (the source is cool/clinical blue)."""
from PIL import Image, ImageEnhance
import os

SRC = os.path.join(os.path.expanduser("~"), "Downloads", "lab-image.webp")
DEST = r"D:\Nutriherbs_landing\assets\lab.jpg"

im = Image.open(SRC).convert("RGB")

# downscale (display is ~600px wide; 1100 covers retina)
if im.width > 1100:
    im = im.resize((1100, round(im.height * 1100 / im.width)), Image.LANCZOS)

# warm grade: lift reds a touch, pull blues down -> golden lab light
r, g, b = im.split()
r = r.point(lambda v: min(255, int(v * 1.07)))
b = b.point(lambda v: int(v * 0.90))
im = Image.merge("RGB", (r, g, b))

im = ImageEnhance.Contrast(im).enhance(1.06)
im = ImageEnhance.Color(im).enhance(1.05)

os.makedirs(os.path.dirname(DEST), exist_ok=True)
im.save(DEST, "JPEG", quality=86, optimize=True)
print(f"saved {DEST} {im.size}")
