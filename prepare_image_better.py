"""Better background removal with color thresholding."""
from PIL import Image
from pathlib import Path

input_path = Path("outputs/test-man-suit.png")
output_path = Path("outputs/test-man-suit-transparent.png")

# Load image
img = Image.open(input_path).convert("RGBA")

# Better background removal with color threshold
data = list(img.getdata())
new_data = []
for item in data:
    r, g, b, a = item
    # If pixel is very light (white or near-white), make it transparent
    # Using stricter threshold and checking RGB values
    if r > 240 and g > 240 and b > 240:
        new_data.append((255, 255, 255, 0))  # Fully transparent
    elif r > 220 and g > 220 and b > 220:
        # Partial transparency for near-white areas
        new_data.append((r, g, b, 50))
    else:
        new_data.append(item)

img.putdata(new_data)
img.save(output_path, "PNG")

print(f"Saved transparent image to: {output_path}")
print(f"Original: {input_path} ({img.size})")
print(f"Output: {output_path} (with better background removal)")
