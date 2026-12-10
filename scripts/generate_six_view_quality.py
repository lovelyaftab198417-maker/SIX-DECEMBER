"""Generate a Quality/Enhanced GLB from the six saved orthographic view PNGs."""

import argparse
import json
import os
import struct
import urllib.error
import urllib.request
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
VIEW_FOLDER = ROOT / "outputs" / "reference-lab" / "man-suit-fast-views"
OUT = ROOT / "outputs" / "step-13"

VIEWS = [
    ("positive_z", "front.png", [1, 0, 0], [0, 1, 0], [0, 0, 1]),
    ("negative_z", "back.png", [-1, 0, 0], [0, 1, 0], [0, 0, -1]),
    ("positive_x", "right.png", [0, 0, -1], [0, 1, 0], [1, 0, 0]),
    ("negative_x", "left.png", [0, 0, 1], [0, 1, 0], [-1, 0, 0]),
    ("positive_y", "top.png", [1, 0, 0], [0, 0, -1], [0, 1, 0]),
    ("negative_y", "bottom.png", [1, 0, 0], [0, 0, 1], [0, -1, 0]),
]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--source-folder', type=Path, default=VIEW_FOLDER)
    parser.add_argument('--name', default='man-suit-six-view-enhanced')
    parser.add_argument('--resolution', type=int, default=256)
    parser.add_argument('--material', default='0.72,0.76,0.82,1',
                        help='Unobserved-surface base color as r,g,b,a in 0..1 (neutral gray-blue default)')
    args = parser.parse_args()
    view_folder = args.source_folder.resolve(strict=True)
    sizes = {}
    for view_id, filename, *_ in VIEWS:
        path = view_folder / filename
        if not path.is_file():
            raise FileNotFoundError(path)
        with Image.open(path) as image:
            if image.mode != "RGBA":
                raise ValueError(f"{filename}: image must be RGBA")
            sizes[view_id] = image.size
    if len(set(sizes.values())) != 1:
        raise ValueError(f"All six views must use the same dimensions: {sizes}")

    width, height = next(iter(sizes.values()))
    if not (8 <= width <= 2048 and 8 <= height <= 2048):
        raise ValueError("View dimensions exceed the Quality PNG input contract")

    ratio = height / width
    volume_width = args.resolution
    if not 16 <= volume_width <= 256:
        raise ValueError('Resolution must be 16..256 for this bounded six-view run')
    volume_height = round(volume_width * ratio)
    if volume_height > 512:
        volume_width = round(512 / ratio)
        volume_height = 512
    half_height = ratio

    manifest_views = []
    for view_id, filename, horizontal, vertical, outward in VIEWS:
        horizontal_range = [-1, 1]
        vertical_range = [-1, 1] if view_id in ("positive_y", "negative_y") else [-half_height, half_height]
        manifest_views.append({
            "id": view_id,
            "projection": {
                "horizontal": horizontal,
                "vertical": vertical,
                "outward": outward,
                "horizontal_range": horizontal_range,
                "vertical_range": vertical_range,
            },
        })

    manifest = {
        "mode": "enhanced",
        "bounds": {"min": [-1, -half_height, -1], "max": [1, half_height, 1]},
        "resolution": [volume_width, volume_height, 96],
        "views": manifest_views,
        "material": {"base_color": [float(v) for v in args.material.split(',')], "roughness": 0.7, "metallic": 0.0},
        "observations": [],
    }

    boundary = "object-six-view-enhanced"
    body = bytearray()
    fields = [("manifest", json.dumps(manifest).encode())]
    for view_id, filename, *_ in VIEWS:
        fields.append((f"view:{view_id}", (view_folder / filename).read_bytes()))

    for name, value in fields:
        body.extend(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n".encode())
        body.extend(value)
        body.extend(b"\r\n")
    body.extend(f"--{boundary}--\r\n".encode())

    request = urllib.request.Request(
        os.environ.get('OBJECT_ENGINE_URL', 'http://127.0.0.1:8789/api/objects/reconstruct'),
        body,
        {"Content-Type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=1200) as response:
            glb = response.read()
            headers = response.headers
    except urllib.error.HTTPError as error:
        detail = error.read().decode()
        raise RuntimeError(f"Enhanced pipeline HTTP {error.code}: {detail}") from error

    if glb[:4] != b"GLTF" and glb[:4] != b"glTF":
        raise ValueError("Returned invalid GLB header")
    if struct.unpack_from("<I", glb, 8)[0] != len(glb):
        raise ValueError("Returned invalid GLB length")

    OUT.mkdir(parents=True, exist_ok=True)
    asset = OUT / f"{args.name}.glb"
    asset.write_bytes(glb)
    report = {
        "mode": "enhanced",
        "source_folder": str(view_folder),
        "source_dimensions": [width, height],
        "volume_resolution": [volume_width, volume_height, 96],
        "view_ids": [view_id for view_id, *_ in VIEWS],
        "glb": str(asset.relative_to(ROOT)),
        "glb_bytes": len(glb),
        "faces": headers.get("x-object-faces"),
        "vertices": headers.get("x-object-vertices"),
        "projected_faces": headers.get("x-object-projected-faces"),
        "visible_texels": headers.get("x-object-visible-texels"),
        "occluded_texels": headers.get("x-object-occluded-texels"),
        "visibility_missing_depth_texels": headers.get("x-object-visibility-missing-depth-texels"),
        "visibility_behind_surface_texels": headers.get("x-object-visibility-behind-surface-texels"),
        "visibility_outside_image_texels": headers.get("x-object-visibility-outside-image-texels"),
        "stage_metrics": json.loads(headers.get("x-object-stage-metrics", "[]")),
    }
    (OUT / f"{args.name}-report.json").write_text(
        json.dumps(report, indent=2), encoding="utf-8"
    )
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
