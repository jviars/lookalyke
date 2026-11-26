"""stack.py mockup.png shot.png out.png x0 y0 x1 y1  -> mockup over build (orig px)"""
import sys
from PIL import Image
a=Image.open(sys.argv[1]).convert('RGB'); b=Image.open(sys.argv[2]).convert('RGB')
x0,y0,x1,y1=map(int,sys.argv[4:8]); box=(x0,y0,x1,y1)
A=a.crop(box); B=b.crop(box)
out=Image.new('RGB',(A.width,A.height*2+8),(255,0,255)); out.paste(A,(0,0)); out.paste(B,(0,A.height+8)); out.save(sys.argv[3])
