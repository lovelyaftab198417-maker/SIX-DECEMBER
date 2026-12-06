"""Create reproducible Step 04 outputs from the existing local sample PNG."""

from pathlib import Path
import json
import cv2
import numpy as np
from PIL import Image

from object_boundary_reference import extract_boundaries, to_svg, preview_png, export_json

source = Path(__file__).resolve().parents[1] / "outputs" / "camera_z.png"
out = source.parent
rgba = np.asarray(Image.open(source).convert("RGBA"), dtype=np.uint8)
soft = np.ascontiguousarray(rgba[:, :, 3])
binary = np.ascontiguousarray((soft >= 128).astype(np.uint8) * 255)
_, ids = cv2.connectedComponents(binary, connectivity=4)
result = extract_boundaries(rgba, binary, soft, ids.astype(np.uint32), epsilon=1.0)
export_json(result, out / "object-boundaries.json")
(out / "object-boundaries.svg").write_text(to_svg(result), encoding="utf-8")
preview_png(result, out / "object-boundaries-preview.png")
print(
    json.dumps(
        {
            "source": str(source),
            "boundaries": len(result["boundaries"]),
            "iou": result["object_iou"],
            "reference_original_iou": result["reference_original_iou"],
            "elapsed_ms": result["elapsed_ms"],
        }
    )
)
