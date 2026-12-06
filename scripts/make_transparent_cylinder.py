"""Create a compact transparent cylinder with 84 vertices and 160 triangles."""
import json
import math
import struct
from pathlib import Path

segments = 41
vertices = []
for z in (-1.0, 1.0):
    for i in range(segments):
        angle = 2 * math.pi * i / segments
        vertices.append((math.cos(angle), math.sin(angle), z))

faces = []
for i in range(segments):
    next_i = (i + 1) % segments
    faces.extend(((i, next_i, segments + next_i),
                  (i, segments + next_i, segments + i)))
for i in range(1, segments - 1):
    faces.append((0, i + 1, i))
    faces.append((segments, segments + i, segments + i + 1))

# Two indexed seam duplicates preserve the same surface while giving 84
# accessor vertices, as requested. The cylinder has 82 unique positions.
for face_index in (0, 1):
    face = list(faces[face_index])
    vertices.append(vertices[face[0]])
    face[0] = len(vertices) - 1
    faces[face_index] = tuple(face)

positions = b"".join(struct.pack("<3f", *v) for v in vertices)
indices = b"".join(struct.pack("<3H", *face) for face in faces)
payload = positions + indices
document = {
    "asset": {"version": "2.0"},
    "buffers": [{"byteLength": len(payload)}],
    "bufferViews": [
        {"buffer": 0, "byteOffset": 0, "byteLength": len(positions), "target": 34962},
        {"buffer": 0, "byteOffset": len(positions), "byteLength": len(indices), "target": 34963},
    ],
    "accessors": [
        {"bufferView": 0, "componentType": 5126, "count": len(vertices), "type": "VEC3",
         "min": [-1, -1, -1], "max": [1, 1, 1]},
        {"bufferView": 1, "componentType": 5123, "count": len(faces) * 3, "type": "SCALAR"},
    ],
    "materials": [{"name": "Transparent cyan", "pbrMetallicRoughness": {
        "baseColorFactor": [0.2, 0.8, 1.0, 0.35], "metallicFactor": 0,
        "roughnessFactor": 0.25}, "alphaMode": "BLEND", "doubleSided": True}],
    "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1,
                                "material": 0, "mode": 4}]}],
    "nodes": [{"mesh": 0}], "scenes": [{"nodes": [0]}], "scene": 0,
}
json_chunk = json.dumps(document, separators=(",", ":")).encode()
json_chunk += b" " * (-len(json_chunk) % 4)
payload += b"\0" * (-len(payload) % 4)
glb = struct.pack("<4sII", b"glTF", 2, 12 + 8 + len(json_chunk) + 8 + len(payload))
glb += struct.pack("<I4s", len(json_chunk), b"JSON") + json_chunk
glb += struct.pack("<I4s", len(payload), b"BIN\0") + payload
out = Path(__file__).resolve().parents[1] / "outputs" / "sphere-test" / "transparent-cylinder.glb"
out.parent.mkdir(parents=True, exist_ok=True)
out.write_bytes(glb)
print(f"{out}: {len(glb)} bytes, {len(vertices)} vertices, {len(faces)} triangles")
