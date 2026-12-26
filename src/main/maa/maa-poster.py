"""Render a private, aggregate-only daily report. No screenshots or raw log text."""
import sys, json, math, random, os
from functools import lru_cache
from PIL import Image, ImageDraw, ImageFont
from pathlib import Path
data=json.load(sys.stdin)
scale=2
W=960
steps=[s for s in data["steps"] if s.get("end")][:12]
loot=data.get('loot') or {}
items=loot.get('items',[])
columns=2
rows=max(1,(len(items[:36])+columns-1)//columns)
gains=(loot.get("depot") or {}).get("items",[])
delta_rows=(min(len(gains),16)+1)//2
extra=150+rows*103+(143+delta_rows*50 if gains else 0)
# The host supplies the same sanitized lines used by the desktop and Bark.
recruit=(data.get("recruitment") or {}).get("lines") or []
recruit_lines=[]
for line_text in recruit:
    segment=""
    units=0
    for letter in line_text:
        width=1 if ord(letter)<128 else 2
        if units+width>67:
            recruit_lines.append(segment)
            segment="    "
            units=4
        segment+=letter
        units+=width
    if segment:
        recruit_lines.append(segment)
recruit_height=96+len(recruit_lines)*40 if recruit_lines else 0
H=840+len(steps)*54+extra+recruit_height
img=Image.new("RGB",(W*scale,H*scale),"#faf9f3")
draw=ImageDraw.Draw(img)
ink="#173e35"
green="#34664f"
muted="#637e70"
def box(coords,c,r=0):
    draw.rounded_rectangle(tuple(int(i*scale) for i in coords),radius=r*scale,fill=c)
@lru_cache(None)
def font(size,bold):
    return ImageFont.truetype(str(Path(os.environ["WINDIR"])/"Fonts"/("msyhbd.ttc" if bold else "msyh.ttc")),size*scale)
def txt(x,y,text,size=24,c=ink,b=False,align="lm"):
    draw.text((x*scale,y*scale),str(text),font=font(size,b),fill=c,anchor=align)
def poly(points,c):
    draw.polygon([(round(x*scale),round(y*scale)) for x,y in points],fill=c)
def line(points,c,width=2):
    draw.line([(round(x*scale),round(y*scale)) for x,y in points],fill=c,width=width*scale)
def duration(n):
    return f"{n//60} 分 {n%60:02d} 秒" if n>=60 else f"{n} 秒"
def ridge(x,i):
    return 380-120*(x/W)**1.15+38*i+22*math.sin(x/96+i*1.9)+12*math.sin(x/53-i)+4*math.cos(x/11+i)
for y in range(460):
    f=y/460
    box((0,y,W,y+1),tuple(round(a*(1-f)+b*f) for a,b in zip((223,236,223),(255,245,211))))
draw.ellipse(tuple(i*scale for i in (634,87,824,277)),fill="#fffbd9")
rng=random.Random(724)
for i,c in enumerate(("#bccfb5","#97b9a1","#709883","#477665","#234f45")):
    poly([(0,530)]+[(x,ridge(x,i)+rng.uniform(-2,2)) for x in range(0,961,3)]+[(960,530)],c)
    for x in range(0,960,5):
        y=ridge(x,i)+3
        h=rng.uniform(4,16)*(i+1)*.65
        if i>=2:
            for z in (0,.28,.5):
                w=h*(.11+z*.22)
                poly([(x-w,y-h*(.54-z)),(x,y-h*(1-z)),(x+w,y-h*(.54-z))],c)
for x,y,w in [(533,120,34),(592,98,26),(563,149,19)]:
    line([(x,y),(x+w*.28,y+1),(x+w*.5,y+6),(x+w*.75,y),(x+w,y-1)],green,2)
txt(56,57,"flyOS    /    明日方舟",27,green,True)
txt(901,57,data["date"].replace("-","  /  "),22,green,True,"rm")
txt(53,169,"日常"+data["state"],64,ink,True)
txt(58,244,data["start"]+"    —    "+data["end"],28,green)
box((0,446,960,H),"#faf9f3")
box((38,410,922,578),"#ffffff",26)
def combat_value(field):
    value = loot.get(field)
    if loot.get("unconfirmed") or loot.get("reportStatus") == "absent" or value is None:
        return "—"
    return str(value)


for i,(title,val) in enumerate([("运行时长",duration(data["seconds"])),("作战场次",combat_value("count")),("消耗理智",combat_value("sanity"))]):
    x=[73,406,672][i]
    if i:box((x-32,451,x-30,538),"#e2e9df")
    txt(x,460,title,23,muted)
    txt(x,521,val,35,ink,True)
txt(58,636,"本轮作战掉落",31,ink,True)
txt(900,636,str(loot.get("date",data["date"])).replace("-", ".")+"   /   "+str(len(items))+" 种",22,muted,False,"rm")
import base64,io
for i,item in enumerate(items[:36]):
    x=48+(i%columns)*440
    y=684+(i//columns)*103
    box((x,y,x+423,y+89),"#e9efe5",17)
    if item.get('icon'):
        try:
            icon=Image.open(io.BytesIO(base64.b64decode(item['icon']))).convert('RGBA')
            mask=Image.new("L",icon.size,0)
            ImageDraw.Draw(mask).ellipse((3,3,icon.width-4,icon.height-4),fill=255)
            icon.putalpha(mask)
            icon=icon.resize((132,132),Image.Resampling.LANCZOS)
            img.paste(icon,((x+14)*scale,(y+12)*scale),icon)
        except Exception:pass
    text=item['name']
    txt(x+94,y+44,text if len(text)<=10 else text[:9]+"…",24 if len(text)<8 else 19,ink,True)
    txt(x+402,y+44,"× "+format(item['qty'],","),26,green,True,"rm")
if not items:txt(58,720,"本轮数据未确认，无法核对作战次数、消耗和掉落" if loot.get("unconfirmed") else "本轮暂无已确认的作战掉落",23,muted)
txt(58,710+rows*103,"仅统计 MAA 识别的关卡掉落"+("，更多物品见看板" if len(items)>36 else ""),20,muted)
if gains:
    y=785+rows*103
    txt(58,y,"仓库净增",30,ink,True)
    txt(900,y,"与上个游戏日的仓库识别结果比较",21,muted,False,"rm")
    for i,item in enumerate(gains[:16]):
        x=59+(i%2)*438
        t=y+61+i//2*50
        txt(x,t,item["name"][:11],21,ink)
        txt(x+399,t,"+"+format(item["qty"],","),23,green,True,"rm")
    txt(58,y+delta_rows*50+75,"已包含作战掉落与期间消耗，请勿相加"+("，更多物品见看板" if len(gains)>16 else ""),20,muted)
if recruit_lines:
    y=636+extra
    txt(58,y,"公开招募",30,ink,True)
    for i,label in enumerate(recruit_lines):
        heading=label.startswith(("已招募","待手动确认"))
        txt(59,y+55+i*40,label,23 if heading else 21,green if heading else ink,heading)
    extra+=recruit_height
txt(58,636+extra,"本次任务用时",28,ink,True)
txt(900,636+extra," / ".join(t["name"]+" ×"+str(t["count"]) for t in loot.get("stages",[])[:3])[:32],22,green,True,"rm")
longest=max([s["seconds"] for s in steps]+[1])
for i,s in enumerate(steps):
    y=701+extra+i*54
    name=s["name"].replace("更新数据 (干员识别)","干员识别").replace("更新数据 (仓库识别)","仓库识别")
    txt(60,y,name[:10],22,ink)
    box((318,y-7,734,y+7),"#e4eae0",7)
    box((318,y-7,318+max(14,416*s["seconds"]/longest),y+7),"#40765e" if s["seconds"]==longest else "#88a991",7)
    txt(902,y,duration(s["seconds"]),21,muted,False,"rm")
if not steps:txt(60,695+extra,"本次没有记录到完整的任务用时",22,muted)
box((56,H-105,904,H-103),"#dce4d9")
txt(58,H-54,data.get("closingNote") or ("模拟器已关闭" if data.get("closed") else "模拟器关闭状态未确认"),21,muted)
txt(900,H-54,"跳过 "+str(data["skips"])+" 项" if data["skips"] else "日常战报",21,green,True,"rm")
img.resize((W,H),Image.Resampling.LANCZOS).save(sys.stdout.buffer,format="PNG")

