"""Side-by-side and difference image between a mockup and a screenshot.
usage: diff.py mockup.png shot.png out.png [x0 y0 x1 y1]  (crop in mockup orig px)"""
import sys
from PIL import Image, ImageChops
a = Image.open(sys.argv[1]).convert("RGB")
b = Image.open(sys.argv[2]).convert("RGB")
if len(sys.argv) > 4:
    x0, y0, x1, y1 = map(int, sys.argv[4:8])
    a = a.crop((x0, y0, x1, y1)); b = b.crop((x0, y0, x1, y1))
w = min(a.width, b.width); h = min(a.height, b.height)
a = a.crop((0, 0, w, h)); b = b.crop((0, 0, w, h))
d = ImageChops.difference(a, b).point(lambda v: min(255, v * 4))
out = Image.new("RGB", (w * 3 + 20, h), (255, 0, 255))
out.paste(a, (0, 0)); out.paste(b, (w + 10, 0)); out.paste(d, (2 * w + 20, 0))
out.save(sys.argv[3])
print(out.size)
