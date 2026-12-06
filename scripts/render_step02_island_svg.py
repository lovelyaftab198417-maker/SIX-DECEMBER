"""Draw an exact alpha-grid comparison around the two-pixel mask correction."""

from html import escape
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
SOURCE = Path(r"C:\Users\aftab\OneDrive\Desktop\Confident Man in Green Suit-1.png")
MASK = ROOT / "outputs/step-02/confident-man-green-suit-corrected-soft-mask.png"
OUTPUT = ROOT / "outputs/step-02/confident-man-green-suit-2pixel-before-after.svg"
PNG_OUTPUT = OUTPUT.with_suffix('.png')

before = Image.open(SOURCE).getchannel("A")
after = Image.open(MASK)
x0, y0, width, height, cell = 573, 30, 11, 9, 34
parts = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="870" height="480" viewBox="0 0 870 480">',
    '<rect width="870" height="480" fill="#10202a"/>',
    '<style>text{font-family:Arial,sans-serif;fill:#eef7fa} .sub{font-size:14px;fill:#bad2da} .v{font-size:11px;font-weight:bold}</style>',
    '<text x="35" y="39" font-size="23" font-weight="bold">Step 02 · two-pixel alpha cleanup</text>',
    '<text class="sub" x="35" y="63">Exact source coordinates: (577,34) and (578,34). Brighter squares have higher alpha.</text>',
]
for panel, image, title in [(0, before, "Before · source alpha"), (1, after, "After · corrected soft mask")]:
    left = 45 + panel * 420
    top = 102
    parts.append(f'<text x="{left}" y="90" font-size="18">{escape(title)}</text>')
    for row in range(height):
        for col in range(width):
            x, y = x0 + col, y0 + row
            alpha = image.getpixel((x, y))
            shade = 38 + round(alpha * 0.75)
            highlight = (x, y) in {(577, 34), (578, 34)}
            px, py = left + col * cell, top + row * cell
            stroke = '#ff6b59' if highlight else '#536977'
            parts.append(f'<rect x="{px}" y="{py}" width="{cell}" height="{cell}" fill="rgb({shade},{shade},{shade})" stroke="{stroke}" stroke-width="{3 if highlight else 1}"/>')
            color = '#10202a' if alpha > 170 else '#f7fbff'
            parts.append(f'<text class="v" x="{px + cell / 2}" y="{py + 21}" fill="{color}" text-anchor="middle">{alpha}</text>')
    parts.append(f'<text class="sub" x="{left}" y="440">x={x0}…{x0 + width - 1}, y={y0}…{y0 + height - 1}; red outlines mark changed pixels.</text>')
parts.append('</svg>')
OUTPUT.write_text('\n'.join(parts), encoding='utf-8')
preview = Image.new('RGB', (870, 480), '#10202a')
draw = ImageDraw.Draw(preview)
draw.text((35, 20), 'Step 02: two-pixel alpha cleanup', fill='#eef7fa')
draw.text((35, 50), 'Red boxes: (577,34) and (578,34); values are alpha 0-255.', fill='#bad2da')
for panel, image, title in [(0, before, 'Before: source alpha'), (1, after, 'After: corrected soft mask')]:
    left, top = 45 + panel * 420, 102
    draw.text((left, 82), title, fill='#eef7fa')
    for row in range(height):
        for col in range(width):
            x, y = x0 + col, y0 + row
            alpha = image.getpixel((x, y))
            shade = 38 + round(alpha * 0.75)
            highlighted = (x, y) in {(577, 34), (578, 34)}
            px, py = left + col * cell, top + row * cell
            draw.rectangle((px, py, px + cell, py + cell), fill=(shade, shade, shade), outline='#ff6b59' if highlighted else '#536977', width=3 if highlighted else 1)
            draw.text((px + 7, py + 10), str(alpha), fill='#10202a' if alpha > 170 else '#f7fbff')
preview.save(PNG_OUTPUT)
print(OUTPUT)
print(PNG_OUTPUT)
