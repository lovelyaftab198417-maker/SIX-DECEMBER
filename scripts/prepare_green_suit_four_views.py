"""Create aligned transparent four-view inputs from the saved green-suit photos and masks."""
from pathlib import Path
from PIL import Image, ImageChops

ROOT = Path(__file__).resolve().parents[1]
PHOTOS = ROOT / 'images' / 'green-suit-four-views'
MASKS = ROOT / 'outputs' / 'step-02'
OUTPUT = ROOT / 'outputs' / 'step-13' / 'green-suit-camera-input'
# Photo names describe the direction the person faces in the image. With +Z
# facing forward, the +X (right) camera sees the nose point toward image left.
CAMERA_SOURCES = {
    'front': ('front', 'green-suit-768-soft-mask.png'),
    'back': ('back', 'green-suit-ai-back-768-mask.png'),
    'right': ('left', 'green-suit-ai-left-768-mask.png'),
    'left': ('right', 'green-suit-ai-right-768-mask.png'),
}

def main() -> None:
    OUTPUT.mkdir(parents=True, exist_ok=True)
    for name, (photo_name, mask_name) in CAMERA_SOURCES.items():
        with Image.open(PHOTOS / f'{photo_name}.png') as photo, Image.open(MASKS / mask_name) as mask:
            rgba = photo.convert('RGBA').resize((512, 768), Image.Resampling.LANCZOS)
            if mask.size != rgba.size or mask.mode != 'L':
                raise ValueError(f'{name}: expected a 512x768 grayscale aligned mask')
            alpha = ImageChops.darker(rgba.getchannel('A'), mask)
            if not alpha.getbbox():
                raise ValueError(f'{name}: empty alpha mask')
            rgba.putalpha(alpha)
            rgba.save(OUTPUT / f'{name}.png')
            print(f'{name}: alpha bounds {alpha.getbbox()}')

if __name__ == '__main__':
    main()
