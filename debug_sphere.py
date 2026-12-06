"""Debug sphere GLB file structure."""
import struct
from pathlib import Path

ROOT = Path(__file__).resolve().parents[0]
glb_path = ROOT / "outputs" / "sphere-test" / "sphere-64.glb"

data = glb_path.read_bytes()

print(f"File size: {len(data)}")
print(f"First 100 bytes (hex): {data[:100].hex()}")
print(f"\nHeader analysis:")
print(f"  Magic (0-3): {data[0:4]}")
print(f"  Version (4-7): {struct.unpack_from('<I', data, 4)[0]}")
print(f"  Total length (8-11): {struct.unpack_from('<I', data, 8)[0]}")
print(f"  JSON chunk type (12-15): {data[12:16]}")
print(f"  JSON chunk length (16-19): {struct.unpack_from('<I', data, 16)[0]}")

# Check if it's actually a JSON error response
if data[12:16] != b"JSON":
    print(f"\n⚠️ Invalid JSON chunk type")
    print(f"  Expected: b'JSON'")
    print(f"  Got: {data[12:16]}")
    
    # Try to read as text
    try:
        text = data.decode('utf-8', errors='ignore')
        print(f"\n  Text content (first 500 chars):")
        print(f"  {text[:500]}")
    except:
        pass
