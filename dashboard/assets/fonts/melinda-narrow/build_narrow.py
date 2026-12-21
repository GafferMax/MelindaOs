"""Derive a narrow sans (82% width) from Liberation Sans, renamed per the SIL OFL reserved-name rule."""
import sys
from fontTools.ttLib import TTFont
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.pens.transformPen import TransformPen
S = 0.82
src, dst, style = sys.argv[1:4]
f = TTFont(src)
gs = f.getGlyphSet(); glyf = f["glyf"]
new = {}
for g in f.getGlyphOrder():
    pen = TTGlyphPen(gs); gs[g].draw(TransformPen(pen, (S, 0, 0, 1, 0, 0))); new[g] = pen.glyph()
for g, v in new.items(): glyf[g] = v
hm = f["hmtx"]
for g, (a, l) in list(hm.metrics.items()): hm.metrics[g] = (round(a * S), round(l * S))
for k in ("fpgm", "prep", "cvt ", "hdmx", "LTSH", "VDMX", "kern", "GPOS"):
    if k in f: del f[k]
family = "Melinda Narrow"
full = family if style == "Regular" else f"{family} {style}"
ps = f"MelindaNarrow-{style}"
name = f["name"]
name.names = [r for r in name.names if r.nameID not in (1, 2, 3, 4, 6, 16, 17)]
for nid, val in ((1, family), (2, style), (3, f"{ps};2026"), (4, full), (6, ps)):
    name.setName(val, nid, 3, 1, 0x409); name.setName(val, nid, 1, 0, 0)
f["OS/2"].xAvgCharWidth = round(f["OS/2"].xAvgCharWidth * S)
f["OS/2"].usWidthClass = 3
f.save(dst)
