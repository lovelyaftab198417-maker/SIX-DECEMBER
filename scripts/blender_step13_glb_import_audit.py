"""Preinstalled Blender glTF importer audit; headless, not interactive viewer QA."""

import json
import time
from pathlib import Path

import bpy

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "outputs/step-13"
NAMES = [
    "fractional-surface-v1-aligned-experimental.glb",
    "fractional-surface-synthetic-texture-experimental.glb",
    "fractional-surface-material-experimental.glb",
    "fractional-surface-rig-fixture-experimental.glb",
    "fractional-surface-weighted-bind-experimental.glb",
    "fractional-surface-weighted-pose-experimental.glb",
]
result = {
    "validation": "headless_blender_import_only",
    "blender_version": bpy.app.version_string,
    "assets": [],
    "limitations": [
        "No interactive viewport inspection or GPU memory measurement.",
        "Imported texture and skin structure are not proof of final visual quality or animated deformation playback.",
    ],
}
for name in NAMES:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    start = time.perf_counter()
    bpy.ops.import_scene.gltf(filepath=str(OUT / name))
    meshes = [obj for obj in bpy.data.objects if obj.type == "MESH"]
    armatures = [obj for obj in bpy.data.objects if obj.type == "ARMATURE"]
    triangles = sum(len(obj.data.polygons) for obj in meshes)
    expected_triangles = 754260 if ("rig-fixture" in name or "weighted" in name) else 754180
    assert triangles == expected_triangles, (name, triangles)
    item = {
        "path": name,
        "import_ms": (time.perf_counter() - start) * 1000,
        "mesh_objects": len(meshes),
        "triangles": triangles,
        "materials": len(bpy.data.materials),
        "images": len(bpy.data.images),
        "armatures": len(armatures),
        "armature_modifiers": sum(
            mod.type == "ARMATURE" for obj in meshes for mod in obj.modifiers
        ),
    }
    if name.endswith("synthetic-texture-experimental.glb"):
        assert item["images"] >= 1
    if "rig" in name or "weighted" in name:
        assert item["armatures"] >= 1
    result["assets"].append(item)
    print(json.dumps(item), flush=True)
path = OUT / "fractional-surface-blender-import-audit.json"
path.write_text(json.dumps(result, indent=2), encoding="utf-8")
print(json.dumps({"report": str(path), "assets": len(result["assets"])}), flush=True)
