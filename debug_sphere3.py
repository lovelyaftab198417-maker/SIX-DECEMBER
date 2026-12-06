"""Debug sphere GLB file - check if it's actually an error response."""
import struct
from pathlib import Path

ROOT = Path(__file__).resolve().parents[0]
glb_path = ROOT / "outputs" / "sphere-test" / "sphere-64.glb"

data = glb_path.read_bytes()

print(f"File size: {len(data)}")

# Check if it's actually a JSON error response
try:
    text = data.decode('utf-8')
    print(f"\nFile is UTF-8 text:")
    print(text[:1000])
except:
    print("\nFile is not UTF-8 text")

# Try to find JSON in the data
import json
for offset in range(0, min(100, len(data))):
    if data[offset:offset+1] == b'{':
        try:
            json_str = data[offset:].decode('utf-8')
            obj = json.loads(json_str)
            print(f"\nFound JSON at offset {offset}:")
            print(json.dumps(obj, indent=2)[:500])
            break
        except:
            pass
