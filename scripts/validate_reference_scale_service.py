"""Exercise the local Rust HTTP reference-length contract with a synthetic PNG."""
import hashlib
import json
import struct
import urllib.error
import urllib.request
from io import BytesIO

from PIL import Image


image = Image.new("RGBA", (32, 32), (200, 80, 20, 0))
for y in range(32):
    for x in range(32):
        if (x - 16) ** 2 + (y - 16) ** 2 < 100:
            image.putpixel((x, y), (200, 80, 20, 255))
stream = BytesIO()
image.save(stream, format="PNG")
source = stream.getvalue()


def submit(length):
    manifest = {
        "mode": "quality",
        "bounds": {"min": [-1, -1, -1], "max": [1, 1, 1]},
        "resolution": [16, 16, 16],
        "views": [{
            "id": "front",
            "projection": {
                "horizontal": [1, 0, 0], "vertical": [0, 1, 0], "outward": [0, 0, 1],
                "horizontal_range": [-1, 1], "vertical_range": [-1, 1],
            },
            "reference_measurement": {
                "start_px": [8, 16], "end_px": [24, 16],
                "length_metres": length, "uncertainty_metres": 0.01,
            },
        }],
    }
    boundary = "reference-scale-synthetic"
    body = bytearray()
    for name, value in (("manifest", json.dumps(manifest).encode()), ("view:front", source)):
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
        with urllib.request.urlopen(request, timeout=120) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()


status, data = submit(0.5)
assert status == 200, (status, data[:300])
assert data[:4] == b"glTF" and struct.unpack_from("<I", data, 8)[0] == len(data)
json_size = struct.unpack_from("<I", data, 12)[0]
document = json.loads(data[20:20 + json_size])
scale = document["asset"]["extras"]["objectScale"]
assert scale["metresPerModelUnit"] == 0.5
assert scale["referenceSourceSha256"] == hashlib.sha256(source).hexdigest()
assert document["nodes"][0]["scale"] == [0.5, 0.5, 0.5]
invalid_status, invalid_body = submit(0)
assert invalid_status == 400 and b"reference measurement" in invalid_body
print(json.dumps({
    "valid_status": status, "invalid_status": invalid_status,
    "glb_bytes": len(data), "glb_sha256": hashlib.sha256(data).hexdigest(),
    "metres_per_model_unit": scale["metresPerModelUnit"],
    "source_sha256": scale["referenceSourceSha256"],
}))
