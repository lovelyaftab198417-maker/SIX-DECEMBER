"""Read-only inventory for the real-object Step 1 acceptance inputs.

Manifest schema: {"objects": [{"class": "mug", "views": [{"camera": "front",
"image": "C:/.../front.png", "mask": "C:/.../front-mask.png"}]}]}.
The manifest declares provenance; this script verifies file properties, not authenticity.
"""
import argparse
import hashlib
import json
from pathlib import Path

from PIL import Image


def inspect_image(path: Path) -> dict:
    raw = path.read_bytes()
    with Image.open(path) as image:
        image.load()
        alpha = image.getchannel("A") if "A" in image.getbands() else None
        return {
            "sha256": hashlib.sha256(raw).hexdigest(),
            "bytes": len(raw),
            "width": image.width,
            "height": image.height,
            "format": image.format,
            "mode": image.mode,
            "alpha_extrema": list(alpha.getextrema()) if alpha else None,
        }


def audit(manifest: dict) -> dict:
    objects = manifest.get("objects")
    if not isinstance(objects, list):
        raise ValueError("Manifest needs an objects list")
    result = []
    classes = set()
    for index, obj in enumerate(objects):
        object_class = obj.get("class")
        views = obj.get("views")
        if not isinstance(object_class, str) or not object_class.strip():
            raise ValueError(f"Object {index} needs a class name")
        if object_class in classes:
            raise ValueError(f"Duplicate object class: {object_class}")
        classes.add(object_class)
        if not isinstance(views, list) or not views:
            raise ValueError(f"Object {object_class} needs at least one view")
        checked_views = []
        cameras = set()
        for view in views:
            camera = view.get("camera")
            if not isinstance(camera, str) or not camera.strip() or camera in cameras:
                raise ValueError(f"Object {object_class} has a missing/duplicate camera label")
            cameras.add(camera)
            source_path = Path(view["image"])
            source = inspect_image(source_path)
            if source["format"] not in ("PNG", "JPEG"):
                raise ValueError(f"{object_class}/{camera}: source must be PNG or JPEG")
            mask = inspect_image(Path(view["mask"])) if view.get("mask") else None
            if mask and (mask["width"], mask["height"]) != (source["width"], source["height"]):
                raise ValueError(f"{object_class}/{camera}: mask dimensions do not match source")
            has_transparency = source["alpha_extrema"] is not None and source["alpha_extrema"][0] < 255
            checked_views.append({
                "camera": camera, "source": source, "mask": mask,
                "quality_input_ready": bool(has_transparency or mask),
            })
        result.append({"class": object_class, "views": checked_views})
    return {
        "objects": result,
        "distinct_classes": len(classes),
        "has_multi_view_object": any(len(item["views"]) > 1 for item in result),
        "three_class_gate_inputs_present": len(classes) >= 3,
        "all_quality_inputs_ready": all(view["quality_input_ready"] for item in result for view in item["views"]),
        "limit": "Hashes and image properties do not prove real-photo origin, camera calibration, or 3D accuracy.",
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    report = audit(json.loads(args.manifest.read_text(encoding="utf-8")))
    encoded = json.dumps(report, indent=2)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(encoded + "\n", encoding="utf-8")
    print(encoded)


if __name__ == "__main__":
    main()
