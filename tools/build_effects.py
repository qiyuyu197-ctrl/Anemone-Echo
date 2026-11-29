import os, json, glob
from PIL import Image
import numpy as np
import colorsys

RAW = r"D:\MM_FULL_2026\08_Raw_Unpack\Textures\AddressableConvertAssets\Characters"
ART = r"D:\Anemone-Echo\public\assets\memento\art"
OUT = r"D:\Anemone-Echo\public\assets\memento\effects"
os.makedirs(OUT, exist_ok=True)

ids = sorted(d for d in os.listdir(ART) if d.startswith("CHR_") and d.endswith(".png"))
index = {}
missing_effect = []

def boost(hexc, sat_mul=1.5, light_add=0.02):
    r, g, b = int(hexc[1:3], 16) / 255, int(hexc[3:5], 16) / 255, int(hexc[5:7], 16) / 255
    h, l, s = colorsys.rgb_to_hls(r, g, b)
    s = min(1.0, s * sat_mul + 0.06)
    l = max(0.12, min(0.86, l + light_add))
    r, g, b = colorsys.hls_to_rgb(h, l, s)
    return "#{:02x}{:02x}{:02x}".format(int(r * 255), int(g * 255), int(b * 255))

def palette_from_art(path, k=5):
    im = Image.open(path).convert("RGBA")
    im.thumbnail((256, 256))
    a = np.asarray(im, dtype=np.float32)
    rgb = a[:, :, :3]
    alpha = a[:, :, 3]
    mask = alpha > 180
    px = rgb[mask]
    if len(px) < 80:
        return ["#b79a64", "#d9c19a", "#74212f", "#3f4e63", "#e8dcc8"]
    mx = px.max(axis=1)
    mn = px.min(axis=1)
    sat = (mx - mn) / np.maximum(mx, 1)
    val = mx / 255.0
    keep = (sat > 0.10) & (val > 0.10) & (val < 0.97)
    colorful = px[keep]
    if len(colorful) < 60:
        colorful = px
    q = (colorful // 20).astype(np.int32)
    keys, counts = np.unique(q, axis=0, return_counts=True)
    scored = []
    for i, key in enumerate(keys):
        c = (key * 20 + 10).clip(0, 255).astype(int)
        r, g, b = c[0] / 255, c[1] / 255, c[2] / 255
        h, l, s = colorsys.rgb_to_hls(r, g, b)
        score = counts[i] * (0.12 + s ** 2.1) * (0.55 + 0.45 * min(1, l * 1.6))
        scored.append((score, c))
    scored.sort(key=lambda t: -t[0])
    colors = []
    for _, c in scored:
        hexc = "#{:02x}{:02x}{:02x}".format(*c)
        def dist(h):
            r, g, b = int(h[1:3], 16), int(h[3:5], 16), int(h[5:7], 16)
            return ((r - c[0]) ** 2 + (g - c[1]) ** 2 + (b - c[2]) ** 2) ** 0.5
        if all(dist(h) > 48 for h in colors):
            colors.append(boost(hexc))
        if len(colors) >= k:
            break
    return colors or ["#b79a64", "#d9c19a", "#74212f", "#3f4e63", "#e8dcc8"]

for f in ids:
    cid = f[:-4]
    src = os.path.join(RAW, cid, "effect", "texture")
    effect = ""
    if os.path.isdir(src):
        pngs = sorted(glob.glob(os.path.join(src, "*.png")), key=lambda p: os.path.getsize(p), reverse=True)
        if pngs:
            im = Image.open(pngs[0]).convert("RGBA")
            im.thumbnail((384, 384))
            im.save(os.path.join(OUT, cid + ".png"), optimize=True)
            effect = "/assets/memento/effects/" + cid + ".png"
    else:
        missing_effect.append(cid)
    index[cid] = {"effect": effect, "colors": palette_from_art(os.path.join(ART, f))}

with open(os.path.join(OUT, "index.json"), "w", encoding="utf-8") as fh:
    json.dump(index, fh, ensure_ascii=False, separators=(",", ":"))

total = sum(os.path.getsize(os.path.join(OUT, n)) for n in os.listdir(OUT) if n.endswith(".png"))
print("characters", len(index), "with effect", sum(1 for v in index.values() if v["effect"]), "missing", len(missing_effect))
print("effect png MB", round(total / 1024 / 1024, 2))
for cid in ["CHR_000001", "CHR_000002", "CHR_000003", "CHR_000004", "CHR_000154"]:
    print(cid, index[cid])
