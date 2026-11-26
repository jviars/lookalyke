"""hext.py mockup.png shot.png  x0 x1 y0 y1  [thr] -> ink x-extent (css px) in a horizontal band, both images.
Pass y ranges per image if the build is offset:  y0 y1 [dy_build]"""
import sys
from PIL import Image
import numpy as np
def ext(path,x0,x1,y0,y1,thr):
    im=np.array(Image.open(path).convert('L')).astype(int)
    s=1.5
    reg=im[int(y0*s):int(y1*s), int(x0*s):int(x1*s)]
    bg=np.median(reg)
    mask=(abs(reg-bg)>thr).any(axis=0)
    xs=np.where(mask)[0]
    if len(xs)==0: return None
    return (x0+xs.min()/s, x0+(xs.max()+1)/s)
a,b=sys.argv[1],sys.argv[2]
x0,x1,y0,y1=map(float,sys.argv[3:7])
thr=int(sys.argv[7]) if len(sys.argv)>7 else 40
dy=float(sys.argv[8]) if len(sys.argv)>8 else 0
A=ext(a,x0,x1,y0,y1,thr); B=ext(b,x0,x1,y0+dy,y1+dy,thr)
f=lambda e: f"{e[0]:7.1f} .. {e[1]:7.1f}  (w {e[1]-e[0]:6.1f})" if e else "none"
print("mockup", f(A)); print("build ", f(B))
if A and B: print(f"  d_left {B[0]-A[0]:+.1f}  d_width {(B[1]-B[0])-(A[1]-A[0]):+.1f}  ratio {((B[1]-B[0])/(A[1]-A[0])):.3f}")
