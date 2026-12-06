"""Run the local Quality pipeline on an explicitly supplied transparent PNG.

The source is read only. Generated personal assets stay in the ignored outputs tree.
"""

import argparse
import hashlib
import json
import struct
import urllib.error
import urllib.request
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("--name", default="quality-photo-local")
    parser.add_argument("--mask", type=Path, help="Pixel-aligned grayscale soft mask PNG")
    args = parser.parse_args()
    source = args.source.resolve(strict=True)
    with Image.open(source) as image:
        width, height = image.size
        if image.mode != "RGBA" or image.getchannel("A").getextrema() == (255, 255):
            raise ValueError("Source must contain a non-opaque alpha mask")
    if not (8 <= width <= 2048 and 8 <= height <= 2048):
        raise ValueError("Source exceeds the Quality PNG input contract")
    image_bytes = source.read_bytes()
    mask_bytes = None
    if args.mask:
        mask_path = args.mask.resolve(strict=True)
        with Image.open(mask_path) as mask_image:
            if mask_image.mode != "L" or mask_image.size != (width, height):
                raise ValueError("Supplied mask must be grayscale PNG aligned to source dimensions")
        mask_bytes = mask_path.read_bytes()
    ratio = height / width
    volume_width = 256
    volume_height = round(volume_width * ratio)
    if volume_height > 512:
        volume_width = round(512 / ratio)
        volume_height = 512
    volume_depth = 96
    half_height = ratio
    manifest = {
        "mode": "quality",
        "bounds": {"min": [-1, -half_height, -0.5], "max": [1, half_height, 0.5]},
        "resolution": [volume_width, volume_height, volume_depth],
        "views": [
            {
                "id": "front",
                "projection": {
                    "horizontal": [1, 0, 0],
                    "vertical": [0, 1, 0],
                    "outward": [0, 0, 1],
                    "horizontal_range": [-1, 1],
                    "vertical_range": [-half_height, half_height],
                },
            }
        ],
        "material": {"base_color": [1, 1, 1, 1], "roughness": 0.7, "metallic": 0.0},
    }
    boundary = "object-quality-local-photo"
    body = bytearray()
    parts = [("manifest", json.dumps(manifest).encode()), ("view:front", image_bytes)]
    if mask_bytes is not None:
        parts.append(("mask:front", mask_bytes))
    for name, value in parts:
        body.extend(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'.encode()
        )
        body.extend(value)
        body.extend(b"\r\n")
    body.extend(f"--{boundary}--\r\n".encode())
    request = urllib.request.Request(
        "http://127.0.0.1:8789/api/objects/reconstruct",
        body,
        {"Content-Type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=1200) as response:
            glb = response.read()
            headers = response.headers
    except urllib.error.HTTPError as error:
        raise RuntimeError(
            f"Quality pipeline HTTP {error.code}: {error.read().decode()}"
        ) from error
    if glb[:4] != b"glTF" or struct.unpack_from("<I", glb, 8)[0] != len(glb):
        raise ValueError("Returned GLB header or length is invalid")
    out = ROOT / "outputs" / "step-13"
    out.mkdir(parents=True, exist_ok=True)
    asset = out / f"{args.name}.glb"
    asset.write_bytes(glb)
    report = {
        "source_sha256": hashlib.sha256(image_bytes).hexdigest(),
        "mask_sha256": hashlib.sha256(mask_bytes).hexdigest() if mask_bytes is not None else None,
        "source_dimensions": [width, height],
        "source_alpha": "non-opaque",
        "volume_resolution": [volume_width, volume_height, volume_depth],
        "glb": str(asset.relative_to(ROOT)),
        "glb_bytes": len(glb),
        "faces": headers.get("x-object-faces"),
        "vertices": headers.get("x-object-vertices"),
        "projected_faces": headers.get("x-object-projected-faces"),
        "visible_texels": headers.get("x-object-visible-texels"),
        "occluded_texels": headers.get("x-object-occluded-texels"),
        "stage_metrics": json.loads(headers.get("x-object-stage-metrics", "{}")),
        "limitations": "Single front view; unseen depth and rear geometry are inferred.",
    }
    (out / f"{args.name}-report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
