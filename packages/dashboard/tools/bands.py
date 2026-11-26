"""Print vertical bands (text lines / elements) found in a column strip, for a mockup and a screenshot, side by side.
usage: bands.py mockup.png shot.png x0 x1 [y0 y1] [thr]   (coordinates in CSS px; images are 1.5x)"""
import sys
from PIL import Image
def bands(path, x0, x1, y0, y1, thr):
    im = Image.open(path).convert("L")
    s = 1.5
    X0, X1, Y0, Y1 = int(x0*s), int(x1*s), int(y0*s), int(y1*s)
    Y1 = min(Y1, im.height); X1 = min(X1, im.width)
    # background = median of strip
    px = im.load()
    out = []; inb = False; start = 0
    for y in range(Y0, Y1):
        # find if any pixel differs from the row's left-most pixel strongly
        base = px[X0, y]
        hit = any(abs(px[x, y] - base) > thr for x in range(X0, X1))
        if hit and not inb: inb = True; start = y
        if not hit and inb:
            inb = False; out.append((start/s, (y-1)/s))
    if inb: out.append((start/s, (Y1-1)/s))
    return out
a, b = sys.argv[1], sys.argv[2]
x0, x1 = float(sys.argv[3]), float(sys.argv[4])
y0 = float(sys.argv[5]) if len(sys.argv) > 5 else 0
y1 = float(sys.argv[6]) if len(sys.argv) > 6 else 2000
thr = int(sys.argv[7]) if len(sys.argv) > 7 else 40
A = bands(a, x0, x1, y0, y1, thr); B = bands(b, x0, x1, y0, y1, thr)
n = max(len(A), len(B))
print(f"{'mockup top-bot (h)':>26}   {'build top-bot (h)':>26}    dTop  dBot")
for i in range(n):
    ta = f"{A[i][0]:7.1f}-{A[i][1]:7.1f} ({A[i][1]-A[i][0]+1:4.1f})" if i < len(A) else " " * 26
    tb = f"{B[i][0]:7.1f}-{B[i][1]:7.1f} ({B[i][1]-B[i][0]+1:4.1f})" if i < len(B) else " " * 26
    d = f"{B[i][0]-A[i][0]:+5.1f} {B[i][1]-A[i][1]:+5.1f}" if i < len(A) and i < len(B) else ""
    print(f"{ta:>26}   {tb:>26}   {d}")
