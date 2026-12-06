"""Prepare image for object reconstruction by removing white background."""
from PIL import Image
from pathlib import Path

input_path = Path("outputs/test-man-suit.png")
output_path = Path("outputs/test-man-suit-transparent.png")

# Load image
img = Image.open(input_path).convert("RGBA")

# Remove white background (make it transparent)
data = img.getdata()
new_data = []
for item in data:
    # If pixel is white (or very light), make it transparent
    if item[0] > 230 and item[1] > 230 and item[2] > 230:
        new_data.append((255, 255, 255, 0))  # Transparent
    else:
        new_data.append(item)

img.putdata(new_data)
img.save(output_path, "PNG")

print(f"Saved transparent image to: {output_path}")
print(f"Original: {input_path} ({img.size})")
print(f"Output: {output_path} (with transparent background)")
