"""Test human body reconstruction with 1GB memory budget and higher resolution."""
import json
import struct
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[0]
URL = "http://127.0.0.1:8789/api/objects/reconstruct"
OUTPUT = ROOT / "outputs" / "human-body-1gb"
OUTPUT.mkdir(parents=True, exist_ok=True)

# Use the prepared transparent image
image_path = ROOT / "outputs" / "test-man-suit-transparent.png"

def request(case, mode, resolution):
    manifest = {
        "mode": mode,
        "bounds": {"min": [-1, -1, -1], "max": [1, 1, 1]},
        "resolution": resolution,
        "views": [
            {
                "id": "front",
                "projection": {
                    "horizontal": [1, 0, 0],
                    "vertical": [0, 1, 0],
                    "outward": [0, 0, 1],
                    "horizontal_range": [-1, 1],
                    "vertical_range": [-1, 1],
                },
            }
        ],
        "material": {"base_color": [1, 1, 1, 1], "roughness": 0.6, "metallic": 0.1},
    }

    parts = [("manifest", json.dumps(manifest).encode())]
    parts.append(("view:front", image_path.read_bytes()))

    boundary = "human-body-1gb-test"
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
        with urllib.request.urlopen(req, timeout=300) as response:
            data = response.read()
            headers = response.headers
    except urllib.error.HTTPError as error:
        payload = json.loads(error.read())
        return {"case": case, "status": error.code, "error": payload}

    assert data[:4] == b"glTF" and struct.unpack_from("<I", data, 8)[0] == len(data)
    json_size = struct.unpack_from("<I", data, 12)[0]
    document = json.loads(data[20:20 + json_size])
    assert document["asset"]["version"] == "2.0"

    output = OUTPUT / f"human-body-{case}.glb"
    output.write_bytes(data)

    return {
        "case": case,
        "mode": mode,
        "resolution": resolution,
        "status": 200,
        "faces": int(headers["x-object-faces"]),
        "vertices": int(headers["x-object-vertices"]),
        "glb_bytes": len(data),
        "asset": str(output.relative_to(ROOT)),
    }


# Test with 1GB budget - progressive resolutions
results = [
    request("quality-96", "quality", [96, 96, 96]),
    request("quality-128", "quality", [128, 128, 128]),
    request("enhanced-96", "enhanced", [96, 96, 96]),
]

report = {"fixture": "human body with 1GB memory budget", "results": results}
(OUTPUT / "human-body-1gb-report.json").write_text(
    json.dumps(report, indent=2), encoding="utf-8"
)
print(json.dumps(report, indent=2))
