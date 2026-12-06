"""Debug sphere GLB file - correct byte reading."""
import struct
from pathlib import Path

ROOT = Path(__file__).resolve().parents[0]
glb_path = ROOT / "outputs" / "sphere-test" / "sphere-64.glb"

data = glb_path.read_bytes()

print(f"File size: {len(data)}")
print(f"\nHeader bytes (0-19):")
for i in range(20):
    print(f"  {i:2d}: {data[i]:02x} ({chr(data[i]) if 32 <= data[i] < 127 else '.'})")

print(f"\nParsed header:")
print(f"  Magic (0-3): {data[0:4]} = {data[0:4].decode('ascii')}")
print(f"  Version (4-7): {struct.unpack_from('<I', data, 4)[0]}")
print(f"  Total length (8-11): {struct.unpack_from('<I', data, 8)[0]}")
print(f"  Chunk type (12-15): {data[12:16]} = {data[12:16].decode('ascii')}")
print(f"  Chunk length (16-19): {struct.unpack_from('<I', data, 16)[0]}")

# Read JSON chunk
chunk_len = struct.unpack_from("<I", data, 16)[0]
print(f"\nJSON chunk length: {chunk_len}")

json_start = 20
json_end = 20 + chunk_len
json_data = data[json_start:json_end]

print(f"\nJSON data (first 500 chars):")
print(json_data.decode('utf-8')[:500])
