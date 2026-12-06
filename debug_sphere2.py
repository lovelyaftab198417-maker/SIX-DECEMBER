"""Debug sphere GLB file structure."""
import struct
from pathlib import Path

ROOT = Path(__file__).resolve().parents[0]
glb_path = ROOT / "outputs" / "sphere-test" / "sphere-64.glb"

data = glb_path.read_bytes()

print(f"File size: {len(data)}")
print(f"\nHeader analysis:")
print(f"  Magic (0-3): {data[0:4]}")
print(f"  Version (4-7): {struct.unpack_from('<I', data, 4)[0]}")
print(f"  Total length (8-11): {struct.unpack_from('<I', data, 8)[0]}")
print(f"  Chunk type (12-15): {data[12:16]}")
print(f"  Chunk length (16-19): {struct.unpack_from('<I', data, 16)[0]}")

# Read JSON chunk
json_len = struct.unpack_from("<I", data, 16)[0]
print(f"\nJSON chunk length: {json_len}")

json_data = data[20:20 + json_len]
print(f"JSON data (first 200 chars): {json_data.decode('utf-8')[:200]}")
