from PIL import Image, ImageFilter, ImageEnhance
import os

src_path = r"D:\Anemone-Echo\docs\\icon-source.jpg"
brand = r"D:\Anemone-Echo\public\assets\brand"
desktop = r"D:\Anemone-Echo\app\desktop"

src = Image.open(src_path).convert("RGB")
# Master: gentle upscale first, then sharpen; keeps the painterly look while
# recovering some edge definition from the 128px JPEG.
master = src.resize((1024, 1024), Image.LANCZOS)
master = master.filter(ImageFilter.UnsharpMask(radius=1.6, percent=135, threshold=2))
master = ImageEnhance.Color(master).enhance(1.04)
master = ImageEnhance.Contrast(master).enhance(1.03)

def out(size):
    im = master.resize((size, size), Image.LANCZOS)
    if size <= 64:
        im = im.filter(ImageFilter.UnsharpMask(radius=0.8, percent=70, threshold=1))
    return im

for size, name in [(512, "app-icon.png"), (512, "icon-512.png"), (256, "icon-256.png"),
                   (128, "icon-128.png"), (64, "icon-64.png"), (32, "icon-32.png")]:
    out(size).save(os.path.join(brand, name), optimize=True)
    print("png", name, size)

ico_sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
out(256).save(os.path.join(brand, "app-icon.ico"), format="ICO", sizes=ico_sizes)
out(256).save(os.path.join(desktop, "icon.ico"), format="ICO", sizes=ico_sizes)
# A distinct path for the desktop shortcut, so Explorer does not keep the old
# icon cached under the previous file name.
out(256).save(os.path.join(brand, "anemone-echo.ico"), format="ICO", sizes=ico_sizes)
print("ico done")

