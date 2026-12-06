"""Synthetic, local two-view PNG-to-GLB API smoke test for the existing service."""

import json
import struct
import sys
import urllib.request
import urllib.error
from io import BytesIO
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
single_view = "--single" in sys.argv
opaque = "--opaque" in sys.argv
atlas = Image.new("RGBA", (32, 32), (80, 140, 210, 0))
pixels = atlas.load()
for y in range(32):
    for x in range(32):
        if (x - 15.5) ** 2 + (y - 15.5) ** 2 < 12**2:
            pixels[x, y] = (80, 140, 210, 255)
buffer = BytesIO()
atlas.save(buffer, format="PNG")
png = buffer.getvalue()
if opaque:
    atlas.putalpha(255)
    buffer = BytesIO()
    atlas.save(buffer, format="PNG")
    png = buffer.getvalue()
manifest = {
    "bounds": {"min": [-1, -1, -1], "max": [1, 1, 1]},
    "resolution": [20, 20, 20],
    "views": [
        {
            "id": "camera_z",
            "projection": {
                "horizontal": [1, 0, 0],
                "vertical": [0, 1, 0],
                "outward": [0, 0, 1],
                "horizontal_range": [-1, 1],
                "vertical_range": [-1, 1],
            },
        },
        {
            "id": "camera_x",
            "projection": {
                "horizontal": [0, 0, -1],
                "vertical": [0, 1, 0],
                "outward": [1, 0, 0],
                "horizontal_range": [-1, 1],
                "vertical_range": [-1, 1],
            },
        },
    ],
    "material": {"base_color": [1, 1, 1, 1], "roughness": 0.6, "metallic": 0.1},
}
boundary = "object-engine-step13-fixture"
if single_view:
    manifest["views"] = manifest["views"][:1]
body = bytearray()
parts = [
    ("manifest", json.dumps(manifest).encode(), "manifest.json"),
    ("view:camera_z", png, "camera_z.png"),
    ("view:camera_x", png, "camera_x.png"),
]
if single_view:
    parts = parts[:2]
for name, value, filename in parts:
    body.extend(
        f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"; filename="{filename}"\r\n'.encode()
    )
    body.extend(
        b"Content-Type: application/json\r\n\r\n"
        if name == "manifest"
        else b"Content-Type: image/png\r\n\r\n"
    )
    body.extend(value)
    body.extend(b"\r\n")
body.extend(f"--{boundary}--\r\n".encode())
request = urllib.request.Request(
    "http://127.0.0.1:8789/api/objects/reconstruct",
    bytes(body),
    {"Content-Type": f"multipart/form-data; boundary={boundary}"},
    method="POST",
)
if opaque:
    try:
        urllib.request.urlopen(request, timeout=60)
    except urllib.error.HTTPError as error:
        message = json.loads(error.read())["error"]
        assert error.code == 400 and "segmentation" in message
        print(json.dumps({"status": "PASS", "http_status": error.code, "error": message}))
        raise SystemExit(0)
    raise AssertionError("Opaque image was incorrectly accepted as a complete object")
with urllib.request.urlopen(request, timeout=60) as response:
    glb = response.read()
    headers = {key.lower(): value for key, value in response.headers.items()}
assert glb[:4] == b"glTF" and struct.unpack_from("<I", glb, 8)[0] == len(glb)
length = struct.unpack_from("<I", glb, 12)[0]
document = json.loads(glb[20 : 20 + length])
faces = int(headers["x-object-faces"])
assert (
    faces > 0
    and sum(p["extras"]["faceCount"] for p in document["meshes"][0]["primitives"]) == faces
)
assert (
    len(document["images"]) == (1 if single_view else 2) and document["asset"]["version"] == "2.0"
)
if single_view:
    assert int(headers["x-object-observed-faces"]) == 0
output = ROOT / (
    "outputs/step-13/synthetic-single-view-service-object.glb"
    if single_view
    else "outputs/step-13/synthetic-service-object.glb"
)
output.parent.mkdir(parents=True, exist_ok=True)
output.write_bytes(glb)
report = {
    "status": "PASS",
    "fixture": f"synthetic circular RGBA PNG, {1 if single_view else 2} orthographic view(s)",
    "endpoint": "/api/objects/reconstruct",
    "faces": faces,
    "glb_bytes": len(glb),
    "image_count": len(document["images"]),
    "observed_faces": int(headers["x-object-observed-faces"]),
    "inferred_faces": int(headers["x-object-inferred-faces"]),
    "limitation": "Legacy service path; does not prove all Step 02-12 workbenches are chained.",
}
(
    ROOT
    / (
        "outputs/step-13/synthetic-single-view-service-flow.json"
        if single_view
        else "outputs/step-13/synthetic-service-flow.json"
    )
).write_text(json.dumps(report, indent=2), encoding="utf-8")
print(json.dumps(report, indent=2))
