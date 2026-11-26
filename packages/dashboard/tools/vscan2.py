"""vscan2.py mockup.png shot.png x y0 y1 [tol] -> flat runs (css px) down a column, listing only thin lines (<=1.5px) and big fills"""
import sys
from PIL import Image
def runs(path,x,y0,y1,tol):
    im=Image.open(path).convert('RGB'); s=1.5; X=int(x*s); out=[]; prev=None; start=int(y0*s)
    for y in range(int(y0*s),int(y1*s)):
        p=im.getpixel((X,y))
        if prev is not None and max(abs(a-b) for a,b in zip(p,prev))>tol:
            out.append((start/s,y/s,'#%02x%02x%02x'%prev)); start=y
        prev=p
    out.append((start/s,int(y1*s)/s,'#%02x%02x%02x'%prev)); return out
a,b=sys.argv[1],sys.argv[2]; x=float(sys.argv[3]); y0=float(sys.argv[4]); y1=float(sys.argv[5]); tol=int(sys.argv[6]) if len(sys.argv)>6 else 2
A=runs(a,x,y0,y1,tol); B=runs(b,x,y0,y1,tol)
f=lambda r: f"{r[0]:7.1f}..{r[1]:7.1f} h{r[1]-r[0]:5.1f} {r[2]}" if r else ""
print(f"{'mockup':40s}   build")
for i in range(max(len(A),len(B))): print(f"{f(A[i] if i<len(A) else None):40s}   {f(B[i] if i<len(B) else None)}")
