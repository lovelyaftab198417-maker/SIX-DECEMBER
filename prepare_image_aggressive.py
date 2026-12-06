"""Aggressive background removal - remove all white/light areas."""
from PIL import Image, ImageFilter
from pathlib import Path

input_path = Path("outputs/test-man-suit.png")
output_path = Path("outputs/test-man-suit-transparent.png")

# Load image
img = Image.open(input_path).convert("RGBA")

# Very aggressive threshold - remove anything lighter than this
data = list(img.getdata())
new_data = []
for item in data:
    r, g, b, a = item
    # Very strict threshold - remove white and very light colors
    if r > 200 and g > 200 and b > 200:
        new_data.append((255, 255, 255, 0))  # Fully transparent
    else:
        new_data.append(item)

img.putdata(new_data)

# Apply blur to smooth edges
img = img.filter(ImageFilter.SMOOTH_MORE)

img.save(output_path, "PNG")

print(f"Saved aggressive transparent image to: {output_path}")
print(f"Original: {input_path} ({img.size})")
print(f"Output: {output_path} (aggressive background removal)")
