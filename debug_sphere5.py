"""Debug sphere GLB file - correct GLB header parsing."""
import struct
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[0]
glb_path = ROOT / "outputs" / "sphere-test" / "sphere-64.glb"

data = glb_path.read_bytes()

print(f"File size: {len(data)}")

# GLB header is 12 bytes: magic (4) + version (4) + total length (4)
print(f"\nGLB Header (0-11):")
print(f"  Magic (0-3): {data[0:4]} = {data[0:4].decode('ascii')}")
print(f"  Version (4-7): {struct.unpack_from('<I', data, 4)[0]}")
print(f"  Total length (8-11): {struct.unpack_from('<I', data, 8)[0]}")

# After header, chunks start
# Each chunk: chunk length (4) + chunk type (4)
offset = 12
chunk_num = 1
while offset < len(data):
    chunk_len = struct.unpack_from("<I", data, offset)[0]
    chunk_type = data[offset+4:offset+8].decode('ascii')
    print(f"\nChunk {chunk_num}:")
    print(f"  Offset: {offset}")
    print(f"  Length: {chunk_len}")
    print(f"  Type: {chunk_type}")
    
    if chunk_type == "JSON":
        json_data = data[offset+8:offset+8+chunk_len]
        print(f"  JSON data (first 500 chars):")
        print(json_data.decode('utf-8')[:500])
        
        # Parse full JSON
        doc = json.loads(json_data.decode('utf-8'))
        print(f"\n  Parsed JSON:")
        print(f"    Meshes: {len(doc.get('meshes', []))}")
        print(f"    Materials: {len(doc.get('materials', []))}")
        if doc.get('meshes'):
            for i, mesh in enumerate(doc.get('meshes', [])):
                for j, prim in enumerate(mesh.get('primitives', [])):
                    if 'indices' in prim:
                        acc_idx = prim['indices']
                        acc = doc['accessors'][acc_idx]
                        faces = acc['count'] // 3
                        print(f"    Mesh {i} Primitive {j}: {faces} faces")
                    if 'attributes' in prim and 'POSITION' in prim['attributes']:
                        pos_idx = prim['attributes']['POSITION']
                        acc = doc['accessors'][pos_idx]
                        print(f"    Mesh {i} Primitive {j}: {acc['count']} vertices")
    
    offset += 8 + chunk_len
    chunk_num += 1
    if chunk_num > 3:  # Limit to first few chunks
        break
