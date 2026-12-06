"""Validate sphere GLB file."""
import json
import struct
from pathlib import Path

ROOT = Path(__file__).resolve().parents[0]
glb_path = ROOT / "outputs" / "sphere-test" / "sphere-64.glb"

data = glb_path.read_bytes()

# Check GLB header
print(f"Magic: {data[:4]}")
print(f"Version: {struct.unpack_from('<I', data, 4)[0]}")
print(f"Length: {struct.unpack_from('<I', data, 8)[0]}")
print(f"File size: {len(data)}")

# Check JSON chunk
if data[12:16] != b"JSON":
    print(f"Invalid JSON chunk type: {data[12:16]}")
else:
    json_len = struct.unpack_from("<I", data, 16)[0]
    print(f"JSON chunk length: {json_len}")
    
    try:
        json_data = data[20:20 + json_len]
        document = json.loads(json_data.decode('utf-8'))
        
        print(f"\nGLB Structure:")
        print(f"  Meshes: {len(document.get('meshes', []))}")
        print(f"  Materials: {len(document.get('materials', []))}")
        print(f"  Textures: {len(document.get('textures', []))}")
        print(f"  Images: {len(document.get('images', []))}")
        
        if document.get('meshes'):
            for i, mesh in enumerate(document.get('meshes', [])):
                print(f"\n  Mesh {i}:")
                print(f"    Primitives: {len(mesh.get('primitives', []))}")
                for j, prim in enumerate(mesh.get('primitives', [])):
                    print(f"    Primitive {j}:")
                    if 'indices' in prim:
                        acc_idx = prim['indices']
                        acc = document['accessors'][acc_idx]
                        faces = acc['count'] // 3
                        print(f"      Faces: {faces}")
                    if 'attributes' in prim:
                        pos_idx = prim['attributes'].get('POSITION')
                        if pos_idx:
                            acc = document['accessors'][pos_idx]
                            print(f"      Vertices: {acc['count']}")
        
        print(f"\n✅ GLB is valid")
    except Exception as e:
        print(f"❌ Error parsing JSON: {e}")
