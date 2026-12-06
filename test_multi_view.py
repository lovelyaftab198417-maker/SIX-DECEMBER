"""Multi-view reconstruction: Front + Back + Side views for accurate 3D models"""
import json
import struct
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[0]
URL = "http://127.0.0.1:8789/api/objects/reconstruct"
OUTPUT = ROOT / "outputs" / "multi-view-human"
OUTPUT.mkdir(parents=True, exist_ok=True)

# Image paths for each view - UPDATE THESE PATHS
images = {
    "front": ROOT / "outputs" / "test-man-suit-transparent.png",  # Your front view
    "back": None,  # Add your back view path here
    "side_left": None,  # Add your side left view path here
}

def request_multi_view(resolution, view_ids):
    """Reconstruct with specified views"""
    
    # Build view configurations
    view_configs = []
    
    if "front" in view_ids:
        view_configs.append({
            "id": "front",
            "projection": {
                "horizontal": [1, 0, 0],
                "vertical": [0, 1, 0],
                "outward": [0, 0, 1],
                "horizontal_range": [-1, 1],
                "vertical_range": [-1, 1],
            },
        })
    
    if "back" in view_ids:
        view_configs.append({
            "id": "back",
            "projection": {
                "horizontal": [-1, 0, 0],
                "vertical": [0, 1, 0],
                "outward": [0, 0, -1],
                "horizontal_range": [-1, 1],
                "vertical_range": [-1, 1],
            },
        })
    
    if "side_left" in view_ids:
        view_configs.append({
            "id": "side_left",
            "projection": {
                "horizontal": [0, 0, -1],
                "vertical": [0, 1, 0],
                "outward": [1, 0, 0],
                "horizontal_range": [-1, 1],
                "vertical_range": [-1, 1],
            },
        })
    
    if "side_right" in view_ids:
        view_configs.append({
            "id": "side_right",
            "projection": {
                "horizontal": [0, 0, 1],
                "vertical": [0, 1, 0],
                "outward": [-1, 0, 0],
                "horizontal_range": [-1, 1],
                "vertical_range": [-1, 1],
            },
        })
    
    manifest = {
        "mode": "quality",
        "bounds": {"min": [-1, -1, -1], "max": [1, 1, 1]},
        "resolution": resolution,
        "views": view_configs,
        "material": {"base_color": [1, 1, 1, 1], "roughness": 0.6, "metallic": 0.1},
    }

    parts = [("manifest", json.dumps(manifest).encode())]
    
    # Add available images
    for view_id in view_ids:
        image_path = images.get(view_id)
        if image_path and image_path.exists():
            parts.append((f"view:{view_id}", image_path.read_bytes()))
            print(f"Added view: {view_id}")
        else:
            print(f"Warning: {view_id} image not found, skipping")

    if len(parts) == 1:
        return {"error": "No valid images provided"}

    boundary = "multi-view-test"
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

        output = OUTPUT / f"multi-view-{'-'.join(view_ids)}-{resolution[0]}.glb"
        output.write_bytes(data)

        return {
            "views": view_ids,
            "resolution": resolution,
            "faces": int(headers["x-object-faces"]),
            "vertices": int(headers["x-object-vertices"]),
            "glb_bytes": len(data),
            "asset": str(output.relative_to(ROOT)),
        }
    except urllib.error.HTTPError as error:
        payload = json.loads(error.read())
        return {"error": payload, "views": view_ids}

# Test configurations
print("=" * 60)
print("Multi-View Reconstruction Test")
print("=" * 60)

results = []

# Test 1: Front only (baseline)
print("\n1. Testing Front View Only...")
result = request_multi_view([96, 96, 96], ["front"])
results.append(result)
print(f"Result: {result}")

# Test 2: Front + Back (if back image available)
if images.get("back") and images["back"].exists():
    print("\n2. Testing Front + Back Views...")
    result = request_multi_view([96, 96, 96], ["front", "back"])
    results.append(result)
    print(f"Result: {result}")

# Test 3: Front + Side (if side image available)
if images.get("side_left") and images["side_left"].exists():
    print("\n3. Testing Front + Side Views...")
    result = request_multi_view([96, 96, 96], ["front", "side_left"])
    results.append(result)
    print(f"Result: {result}")

# Test 4: All views (if all images available)
all_available = all(images.get(k) and images[k].exists() for k in ["front", "back", "side_left"])
if all_available:
    print("\n4. Testing All Views (Front + Back + Side)...")
    result = request_multi_view([96, 96, 96], ["front", "back", "side_left"])
    results.append(result)
    print(f"Result: {result}")

# Test 5: Higher resolution with all views
if all_available:
    print("\n5. Testing All Views at 128 Resolution...")
    result = request_multi_view([128, 128, 128], ["front", "back", "side_left"])
    results.append(result)
    print(f"Result: {result}")

report = {"fixture": "multi-view human body reconstruction", "results": results}
(OUTPUT / "multi-view-report.json").write_text(json.dumps(report, indent=2))

print("\n" + "=" * 60)
print("Test Complete!")
print("=" * 60)
print(f"Report saved to: {OUTPUT / 'multi-view-report.json'}")
print("\nResults:")
print(json.dumps(report, indent=2))
