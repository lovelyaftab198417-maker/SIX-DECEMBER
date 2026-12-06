"""Generate Step 05 sample outputs from the existing transparent local image."""

from pathlib import Path
import json

import numpy as np
from PIL import Image

from object_depth_reference import generate_object_depth, export_depth

root = Path(__file__).resolve().parents[1]
source = root / "outputs" / "camera_z.png"
rgba = np.asarray(Image.open(source).convert("RGBA"), dtype=np.uint8)
result = generate_object_depth(rgba[:, :, 3], width=1024, height=1536, depth_scale=0.5, gamma=0.8)
export_depth(result, root / "outputs" / "step-05")
print(
    json.dumps(
        {
            "source": str(source),
            "width": result["metadata"]["width"],
            "height": result["metadata"]["height"],
            "valid_pixels": int(np.count_nonzero(result["validity"])),
            "maximum_normalized": float(result["normalized"].max()),
        }
    )
)
