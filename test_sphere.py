"""Generate a sphere model using the reconstruction pipeline."""
import json
import struct
import urllib.error
import urllib.request
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[0]
URL = "http://127.0.0.1:8789/api/objects/reconstruct"
OUTPUT = ROOT / "outputs" / "sphere-test"
OUTPUT.mkdir(parents=True, exist_ok=True)

# Create a synthetic sphere image
def create_sphere_image(size=256):
    """Create a transparent PNG with a white sphere in the center.
    Optimized size (256px) for faster processing on low-end devices.
    """
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    
    # Draw sphere as a circle with gradient alpha
    center = size // 2
    radius = size // 3
    
    for r in range(radius, 0, -2):
        alpha = int(255 * (1 - r / radius))
        draw.ellipse(
            [center - r, center - r, center + r, center + r],
            fill=(255, 255, 255, alpha)
        )
    
    return img

# Generate sphere image
sphere_img = create_sphere_image(256)
image_path = OUTPUT / "sphere-input.png"
sphere_img.save(image_path)
print(f"Created sphere input: {image_path}")

def request(case, resolution):
    manifest = {
        "mode": "fast",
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

    boundary = "sphere-test"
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
        with urllib.request.urlopen(req, timeout=180) as response:
            data = response.read()
            headers = response.headers
    except urllib.error.HTTPError as error:
        payload = json.loads(error.read())
        return {"case": case, "status": error.code, "error": payload}

    assert data[:4] == b"glTF" and struct.unpack_from("<I", data, 8)[0] == len(data)
    json_size = struct.unpack_from("<I", data, 12)[0]
    document = json.loads(data[20:20 + json_size])
    assert document["asset"]["version"] == "2.0"

    output = OUTPUT / f"sphere-{case}.glb"
    output.write_bytes(data)

    return {
        "case": case,
        "status": 200,
        "faces": int(headers["x-object-faces"]),
        "glb_bytes": len(data),
        "asset": str(output.relative_to(ROOT)),
    }


# Test sphere with different resolutions (2 GB memory budget)
results = [
    request("128", [128, 128, 128]),
    request("192", [192, 192, 192]),
    request("256", [256, 256, 256]),
]

report = {"fixture": "synthetic sphere", "results": results}
(OUTPUT / "sphere-test-report.json").write_text(
    json.dumps(report, indent=2), encoding="utf-8"
)
print(json.dumps(report, indent=2))
