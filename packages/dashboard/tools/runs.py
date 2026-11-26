"""runs.py image.png x0 x1 y0 y1 [gap] -> horizontal ink runs (css px), gaps merged if < gap px"""
import sys
from PIL import Image
import numpy as np
im=np.array(Image.open(sys.argv[1]).convert('L')).astype(int); s=1.5
x0,x1,y0,y1=map(float,sys.argv[2:6]); gap=float(sys.argv[6]) if len(sys.argv)>6 else 3
reg=im[int(y0*s):int(y1*s), int(x0*s):int(x1*s)]
bg=np.median(reg); m=(abs(reg-bg)>30).any(axis=0)
runs=[]; start=None; last=None
for i,v in enumerate(m):
    if v:
        if start is None: start=i
        last=i
    elif start is not None and (i-last)/s>gap:
        runs.append((x0+start/s,x0+(last+1)/s)); start=None
if start is not None: runs.append((x0+start/s,x0+(last+1)/s))
print(' | '.join(f'{a:.1f}-{b:.1f} (w{b-a:.1f})' for a,b in runs))
