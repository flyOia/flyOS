"""Optional Windows smoke test using synthetic text only. No emulator or profile."""
import os
from pathlib import Path
import sys

from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src/main/maa"))
import maa_recruit as recruit


def panel(text, size, x):
    image = Image.new("L", (960, 518), 0)
    font = ImageFont.truetype(str(Path(os.environ["WINDIR"]) / "Fonts/msyhbd.ttc"), size)
    ImageDraw.Draw(image).text((x, 175), text, font=font, fill=255)
    return recruit.encode_panel(image)


names = {"白雪": 4, "桃金娘": 4, "德克萨斯": 5}
cases = [(name, size) for size in (24, 36, 52) for name in (*names, "高级资深干员")]
panels = [panel(name, size, x) for name, size in cases for x in (52, 54)]
rows = recruit.read_panels(panels, names, lambda: True)
for i, (name, size) in enumerate(cases):
    actual = recruit.identify(rows[2*i:2*i+2], names)
    expected = {"name": name, "stars": names[name]} if name in names else None
    assert actual == expected, (name, size, actual)
print("Windows OCR: 9 name pairs and 3 tag-only pairs passed")
