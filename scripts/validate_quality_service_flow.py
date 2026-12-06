"""Local synthetic Step 13-H HTTP fixtures; never uses a personal photograph."""

import json
import os
import struct
import urllib.error
import urllib.request
from io import BytesIO
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
URL = os.environ.get("OBJECT_ENGINE_URL", "http://127.0.0.1:8789") + "/api/objects/reconstruct"
OUTPUT = ROOT / "outputs" / "step-13"
OUTPUT.mkdir(parents=True, exist_ok=True)


def image_bytes(opaque=False, mask=False):
    image = Image.new("L" if mask else "RGBA", (32, 32), 0 if mask else (70, 160, 210, 0))
    pixels = image.load()
    for y in range(32):
        for x in range(32):
            inside = (x - 15.5) ** 2 + (y - 15.5) ** 2 < 12**2
            if mask:
                pixels[x, y] = 255 if inside else 0
            else:
                pixels[x, y] = (70, 160, 210, 255 if opaque or inside else 0)
    stream = BytesIO()
    image.save(stream, format="PNG")
    return stream.getvalue()


def request(case, views=1, opaque=False, supplied_mask=False, bad_camera=False):
    projections = [
        ("front", [1, 0, 0], [0, 1, 0], [0, 0, 1]),
        ("side", [0, 0, -1], [0, 1, 0], [1, 0, 0]),
    ][:views]
    manifest = {
        "mode": "quality",
        "bounds": {"min": [-1, -1, -1], "max": [1, 1, 1]},
        "resolution": [16, 16, 16],
        "views": [
            {
                "id": name,
                "projection": {
                    "horizontal": [2, 0, 0] if bad_camera else right,
                    "vertical": up,
                    "outward": outward,
                    "horizontal_range": [-1, 1],
                    "vertical_range": [-1, 1],
                },
            }
            for name, right, up, outward in projections
        ],
        "material": {"base_color": [1, 1, 1, 1], "roughness": 0.6, "metallic": 0.1},
    }
    parts = [("manifest", json.dumps(manifest).encode())]
    for name, *_ in projections:
        parts.append((f"view:{name}", image_bytes(opaque=opaque)))
        if supplied_mask:
            parts.append((f"mask:{name}", image_bytes(mask=True)))
    boundary = "quality-synthetic-boundary"
    body = bytearray()
    for name, value in parts:
        body.extend(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'.encode()
        )
        body.extend(value)
        body.extend(b"\r\n")
    body.extend(f"--{boundary}--\r\n".encode())
    req = urllib.request.Request(
        URL, body, {"Content-Type": f"multipart/form-data; boundary={boundary}"}, method="POST"
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as response:
            data = response.read()
            headers = response.headers
    except urllib.error.HTTPError as error:
        payload = json.loads(error.read())
        return {"case": case, "status": error.code, "error": payload}
    assert data[:4] == b"glTF" and struct.unpack_from("<I", data, 8)[0] == len(data)
    json_size = struct.unpack_from("<I", data, 12)[0]
    document = json.loads(data[20 : 20 + json_size])
    assert document["asset"]["version"] == "2.0"
    assert len(document["images"]) == 1
    assert headers["x-object-pipeline"] == "quality"
    image_view = document["bufferViews"][document["images"][0]["bufferView"]]
    binary_start = 20 + json_size + 8
    png_start = binary_start + image_view.get("byteOffset", 0)
    atlas = Image.open(BytesIO(data[png_start : png_start + image_view["byteLength"]])).convert(
        "RGBA"
    )
    nontransparent = sum(pixel[3] > 0 for pixel in atlas.get_flattened_data())
    output = OUTPUT / f"quality-{case}-synthetic.glb"
    output.write_bytes(data)
    return {
        "case": case,
        "status": 200,
        "faces": int(headers["x-object-faces"]),
        "glb_bytes": len(data),
        "atlas_images": len(document["images"]),
        "projected_faces": int(headers["x-object-projected-faces"]),
        "unobserved_faces": int(headers["x-object-unobserved-faces"]),
        "visible_texels": int(headers["x-object-visible-texels"]),
        "occluded_texels": int(headers["x-object-occluded-texels"]),
        "indexing_method": headers["x-object-indexing-method"],
        "atlas_size": list(atlas.size),
        "nontransparent_atlas_texels": nontransparent,
        "stage_metrics": json.loads(headers["x-object-stage-metrics"]),
        "asset": str(output.relative_to(ROOT)),
    }


results = [
    request("single"),
    request("multi", views=2),
    request("opaque-rejected", opaque=True),
    request("opaque-with-mask", opaque=True, supplied_mask=True),
    request("invalid-camera", bad_camera=True),
]
assert [item["status"] for item in results] == [200, 200, 400, 200, 400], results
assert "mask" in results[2]["error"]["error"].lower()
assert "projection" in results[4]["error"]["error"].lower()
report = {"fixture": "synthetic local 32x32 circles; no original photo", "results": results}
(OUTPUT / "quality-service-synthetic-report.json").write_text(
    json.dumps(report, indent=2), encoding="utf-8"
)
print(json.dumps(report, indent=2))
