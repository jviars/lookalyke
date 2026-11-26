"""measure.py mockup.png shot.png  < spec   (spec lines: name x0 x1 y0 y1 [dy])
Prints ink extents in css px for both images and the size ratio. Use to spot font-size drift."""
import sys
from PIL import Image
import numpy as np
def load(p): return np.array(Image.open(p).convert('L')).astype(int)
A=load(sys.argv[1]); B=load(sys.argv[2]); s=1.5
def ext(im,x0,x1,y0,y1,thr=30):
    reg=im[int(y0*s):int(y1*s), int(x0*s):int(x1*s)]
    if reg.size==0: return None
    bg=np.median(reg); xs=np.where((abs(reg-bg)>thr).any(axis=0))[0]
    return None if len(xs)==0 else (x0+xs.min()/s, x0+(xs.max()+1)/s)
print(f"{'name':26s} {'mockup L..R (w)':>26s}  {'build L..R (w)':>26s}   dL   ratio")
for line in sys.stdin:
    p=line.split()
    if not p: continue
    n=p[0]; x0,x1,y0,y1=map(float,p[1:5]); dy=float(p[5]) if len(p)>5 else 0
    a=ext(A,x0,x1,y0,y1); b=ext(B,x0,x1,y0+dy,y1+dy)
    f=lambda e: f"{e[0]:7.1f}..{e[1]:7.1f} ({e[1]-e[0]:6.1f})" if e else "none".rjust(26)
    r=f"{(b[1]-b[0])/(a[1]-a[0]):.3f} dL {b[0]-a[0]:+.1f}" if a and b else ""
    print(f"{n:26s} {f(a):>26s}  {f(b):>26s}   {r}")
