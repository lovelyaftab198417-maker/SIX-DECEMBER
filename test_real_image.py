"""Test with real PNG images from outputs/ directory."""
import json
import struct
import urllib.error
import urllib.request
from io import BytesIO
from pathlib import Path

ROOT = Path(__file__).resolve().parents[0]
URL = "http://127.0.0.1:8789/api/objects/reconstruct"
OUTPUT = ROOT / "outputs" / "real-test"
OUTPUT.mkdir(parents=True, exist_ok=True)

# Use real images from outputs/
front_image = ROOT / "outputs" / "camera_z.png"
side_image = ROOT / "outputs" / "camera_x.png"

def request(case, use_front=True, use_side=False):
    projections = []
    if use_front:
        projections.append(("front", [1, 0, 0], [0, 1, 0], [0, 0, 1]))
    if use_side:
        projections.append(("side", [0, 0, -1], [0, 1, 0], [1, 0, 0]))

    manifest = {
        "mode": "quality",
        "bounds": {"min": [-1, -1, -1], "max": [1, 1, 1]},
        "resolution": [32, 32, 32],
        "views": [
            {
                "id": name,
                "projection": {
                    "horizontal": right,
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
        if name == "front":
            parts.append((f"view:{name}", front_image.read_bytes()))
        elif name == "side":
            parts.append((f"view:{name}", side_image.read_bytes()))

    boundary = "real-image-test"
    body = bytearray()
    for name, value in parts:
        body.extend(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'.encode())
        body.extend(value)
        body.extend(b"\r\n")
    body.extend(f'--{boundary}--\r\n'.encode())

    req = urllib.request.Request(
        URL,
        body,
        {"Content-Type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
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
    document = json.loads(data[20:20 + json_size])
    assert document["asset"]["version"] == "2.0"
    assert headers["x-object-pipeline"] == "quality"

    output = OUTPUT / f"real-{case}.glb"
    output.write_bytes(data)

    return {
        "case": case,
        "status": 200,
        "faces": int(headers["x-object-faces"]),
        "glb_bytes": len(data),
        "projected_faces": int(headers["x-object-projected-faces"]),
        "unobserved_faces": int(headers["x-object-unobserved-faces"]),
        "visible_texels": int(headers["x-object-visible-texels"]),
        "occluded_texels": int(headers["x-object-occluded-texels"]),
        "indexing_method": headers["x-object-indexing-method"],
        "stage_metrics": json.loads(headers["x-object-stage-metrics"]),
        "asset": str(output.relative_to(ROOT)),
    }


results = [request("single-view"), request("two-views", use_side=True)]
report = {"fixture": "real PNG images from outputs/", "results": results}
(OUTPUT / "real-image-test-report.json").write_text(
    json.dumps(report, indent=2), encoding="utf-8"
)
print(json.dumps(report, indent=2))
