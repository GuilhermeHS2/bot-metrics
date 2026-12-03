# Builds the store cover, screenshots and icon from panel shots of the demo scenarios.
# 1. Feed the panel the demo sessions of src/panel.check.ts (an html panel takes no --scenario),
#    hide Orca's window and shoot allBots-light (Spend, week), reviewBot-dark (Diagnostics, PR review bot)
#    and month-dark (Spend, month) with orca plugin shot <key> --panel bot-spend-charts --width 560
#    --out .orca/store/<name>.png
# 2. python3 store/build.py   (needs Pillow; macOS system fonts)
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parent.parent
SHOTS = ROOT / ".orca" / "store"
OUT = ROOT / "store"
FONT = "/System/Library/Fonts/SFNS.ttf"

INK = {"dark": ((14, 17, 22), (32, 38, 52), (236, 239, 244), (150, 160, 175)),
       "light": ((246, 247, 249), (226, 231, 240), (20, 24, 32), (90, 100, 115))}
ACCENT = (88, 166, 255)


def font(size, weight=400):
    f = ImageFont.truetype(FONT, size)
    # SF's axes are width, optical size, grade, weight: keep the first three at their defaults.
    f.set_variation_by_axes([100, min(96, max(17, size)), 400, weight])
    return f


def background(w, h, theme):
    top, bottom, _, _ = INK[theme]
    img = Image.new("RGB", (w, h), top)
    d = ImageDraw.Draw(img)
    for y in range(h):
        t = y / h
        d.line([(0, y), (w, y)], fill=tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3)))
    return img


def panel(name, height):
    shot = Image.open(SHOTS / f"{name}.png").convert("RGB")
    # orca plugin shot keeps Chromium's 15 px light scrollbar on the right edge
    shot = shot.crop((0, 0, shot.width - 15, shot.height))
    scale = height / shot.height
    shot = shot.resize((round(shot.width * scale), height), Image.LANCZOS)
    mask = Image.new("L", shot.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, shot.width - 1, shot.height - 1], 18, fill=255)
    return shot, mask


def paste_card(img, name, x, y, height):
    shot, mask = panel(name, height)
    shadow = Image.new("L", (shot.width + 80, shot.height + 80), 0)
    ImageDraw.Draw(shadow).rounded_rectangle([40, 50, shot.width + 40, shot.height + 40], 24, fill=110)
    shadow = shadow.filter(ImageFilter.GaussianBlur(22))
    img.paste((0, 0, 0), (x - 40, y - 40), shadow)
    img.paste(shot, (x, y), mask)
    return shot.width


def wrap(text, f, width, d):
    words, lines, cur = text.split(), [], ""
    for w in words:
        nxt = f"{cur} {w}".strip()
        if d.textlength(nxt, font=f) <= width:
            cur = nxt
        else:
            lines.append(cur)
            cur = w
    return lines + [cur]


def text_block(img, theme, x, y, title, lines, width):
    _, _, ink, muted = INK[theme]
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([x, y, x + 64, y + 8], 4, fill=ACCENT)
    y += 40
    for part in wrap(title, font(64, 700), width, d):
        d.text((x, y), part, font=font(64, 700), fill=ink)
        y += 78
    y += 24
    for line in lines:
        for i, part in enumerate(wrap(line, font(30), width - 34, d)):
            if i == 0:
                d.ellipse([x, y + 13, x + 12, y + 25], fill=ACCENT)
            d.text((x + 34, y), part, font=font(30), fill=muted)
            y += 42
        y += 14


def save(img, name, limit_kb):
    path = OUT / name
    img.save(path, optimize=True)
    size = path.stat().st_size // 1024
    assert size <= limit_kb, f"{name} is {size} KB, limit {limit_kb} KB"
    print(name, img.size, f"{size} KB")


def screenshot(name, shot, theme, title, lines):
    img = background(1600, 1000, theme)
    paste_card(img, shot, 1600 - 80 - round(560 * 900 / 1050), 50, 900)
    text_block(img, theme, 90, 150, title, lines, 700)
    save(img, name, 1536)


OUT.mkdir(exist_ok=True)
screenshot("screenshot-bot.png", "reviewBot-dark", "dark", "Why a bot costs what it does",
           ["Savings ideas ranked by what they would save", "Runs that found nothing to do", "Cost per logged decision"])
screenshot("screenshot-all.png", "allBots-light", "light", "Every bot and chat in one week",
           ["Cost per day and by token kind", "Spend by bot, chat, workspace or project", "Search a chat or ticket to see what it cost"])
screenshot("screenshot-month.png", "month-dark", "dark", "Month by month",
           ["Switch between week and month", "Exact Claude Code cost, other agents by tokens", "Any currency, English or Portuguese"])

cover = background(1600, 1000, "dark")
text_block(cover, "dark", 90, 230, "Bot Spend Tracker", ["What your Orca bots and chats cost", "Where the money goes, and how to save"], 640)
paste_card(cover, "allBots-light", 820, 90, 820)
paste_card(cover, "reviewBot-dark", 1130, 150, 820)
save(cover, "cover.png", 1024)

icon = Image.new("RGB", (256, 256), (14, 17, 22))
d = ImageDraw.Draw(icon)
d.rounded_rectangle([0, 0, 255, 255], 56, fill=(24, 30, 42))
for i, h in enumerate([70, 120, 95, 160]):
    x = 48 + i * 44
    d.rounded_rectangle([x, 208 - h, x + 30, 208], 8, fill=ACCENT if i == 3 else (120, 132, 150))
save(icon, "icon.png", 256)
