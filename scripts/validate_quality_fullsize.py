"""Single synthetic 256x384x96 Quality Mode budget probe; no personal image data."""

import json
import struct
import urllib.error
import urllib.request
from io import BytesIO
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "outputs" / "step-13"
OUTPUT.mkdir(parents=True, exist_ok=True)
image = Image.new("RGBA", (256, 384), (0, 0, 0, 0))
pixels = image.load()
for y in range(384):
    for x in range(256):
        if ((x - 127.5) / 97) ** 2 + ((y - 191.5) / 150) ** 2 < 1:
            pixels[x, y] = (70, 160, 210, 255)
stream = BytesIO()
image.save(stream, format="PNG")
manifest = {
    "mode": "quality",
    "bounds": {"min": [-1, -1.5, -0.5], "max": [1, 1.5, 0.5]},
    "resolution": [256, 384, 96],
    "views": [
        {
            "id": "front",
            "projection": {
                "horizontal": [1, 0, 0],
                "vertical": [0, 1, 0],
                "outward": [0, 0, 1],
                "horizontal_range": [-1, 1],
                "vertical_range": [-1.5, 1.5],
            },
        }
    ],
    "material": {"base_color": [1, 1, 1, 1], "roughness": 0.6, "metallic": 0.1},
}
boundary = "quality-fullsize-synthetic"
body = bytearray()
for name, value in [("manifest", json.dumps(manifest).encode()), ("view:front", stream.getvalue())]:
    body.extend(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'.encode())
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
    with urllib.request.urlopen(request, timeout=600) as response:
        data = response.read()
        headers = response.headers
except urllib.error.HTTPError as error:
    report = {
        "fixture": "synthetic ellipse 256x384, volume 256x384x96",
        "status": error.code,
        "error": json.loads(error.read()),
    }
else:
    assert data[:4] == b"glTF" and struct.unpack_from("<I", data, 8)[0] == len(data)
    report = {
        "fixture": "synthetic ellipse 256x384, volume 256x384x96",
        "status": 200,
        "faces": int(headers["x-object-faces"]),
        "vertices": int(headers["x-object-vertices"]),
        "glb_bytes": len(data),
        "projected_faces": int(headers["x-object-projected-faces"]),
        "indexing_method": headers["x-object-indexing-method"],
        "visible_texels": int(headers["x-object-visible-texels"]),
        "stage_metrics": json.loads(headers["x-object-stage-metrics"]),
    }
    asset = OUTPUT / "quality-fullsize-synthetic.glb"
    asset.write_bytes(data)
    report["asset"] = str(asset.relative_to(ROOT))
(OUTPUT / "quality-fullsize-synthetic-report.json").write_text(
    json.dumps(report, indent=2), encoding="utf-8"
)
print(json.dumps(report, indent=2))
