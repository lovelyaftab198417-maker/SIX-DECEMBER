"""Validate generated GLB files."""
import json
import struct
from pathlib import Path

ROOT = Path(__file__).resolve().parents[0]

def validate_glb(path: Path) -> dict:
    """Validate GLB file structure."""
    data = path.read_bytes()

    # Check GLB header
    if data[:4] != b"glTF":
        return {"valid": False, "error": "Invalid magic bytes"}

    # Check version
    version = struct.unpack_from("<I", data, 4)[0]
    if version != 2:
        return {"valid": False, "error": f"Invalid version: {version}"}

    # Check length
    total_length = struct.unpack_from("<I", data, 8)[0]
    if total_length != len(data):
        return {"valid": False, "error": f"Length mismatch: header={total_length}, actual={len(data)}"}

    # Parse JSON chunk
    if data[12:16] != b"JSON":
        return {"valid": False, "error": "Invalid JSON chunk type"}

    json_length = struct.unpack_from("<I", data, 16)[0]
    json_data = data[20:20 + json_length]

    try:
        document = json.loads(json_data)
    except json.JSONDecodeError as e:
        return {"valid": False, "error": f"JSON parse error: {e}"}

    # Check asset version
    if document.get("asset", {}).get("version") != "2.0":
        return {"valid": False, "error": "Invalid glTF version"}

    # Count meshes, materials, textures
    meshes = len(document.get("meshes", []))
    materials = len(document.get("materials", []))
    textures = len(document.get("textures", []))
    images = len(document.get("images", []))

    return {
        "valid": True,
        "version": version,
        "total_bytes": len(data),
        "json_bytes": json_length,
        "meshes": meshes,
        "materials": materials,
        "textures": textures,
        "images": images,
    }


# Test all generated GLBs
test_files = [
    ROOT / "outputs" / "man-suit-fast" / "man-suit-fast-32.glb",
    ROOT / "outputs" / "man-suit-fast" / "man-suit-fast-48.glb",
    ROOT / "outputs" / "quality-test" / "quality-quality-48.glb",
    ROOT / "outputs" / "enhanced-test" / "enhanced-enhanced-48.glb",
]

results = {}
for glb_path in test_files:
    if glb_path.exists():
        result = validate_glb(glb_path)
        results[str(glb_path.relative_to(ROOT))] = result
        status = "[VALID]" if result["valid"] else "[INVALID]"
        print(f"{status}: {glb_path.name}")
        if result["valid"]:
            print(f"  Size: {result['total_bytes'] / (1024*1024):.2f} MB")
            print(f"  Meshes: {result['meshes']}, Materials: {result['materials']}, Textures: {result['textures']}")
        else:
            print(f"  Error: {result['error']}")
    else:
        print(f"[NOT FOUND]: {glb_path.name}")
        results[str(glb_path.relative_to(ROOT))] = {"valid": False, "error": "File not found"}

output_path = ROOT / "outputs" / "glb-validation-report.json"
output_path.write_text(json.dumps(results, indent=2), encoding="utf-8")
print(f"\nValidation report saved to: {output_path}")
