"""Create a proportion-balanced sphere candidate without replacing the source GLB."""

import sys
from pathlib import Path

import bpy


def main() -> None:
    args = sys.argv[sys.argv.index("--") + 1 :]
    if len(args) != 2:
        raise SystemExit("Expected INPUT.glb OUTPUT.glb")
    source, output = map(lambda value: Path(value).resolve(), args)
    source = source.resolve(strict=True)
    output.parent.mkdir(parents=True, exist_ok=True)

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(source))
    meshes = [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]
    if len(meshes) != 1:
        raise ValueError(f"Expected one mesh, found {len(meshes)}")
    obj = meshes[0]
    dimensions = obj.dimensions.copy()
    target = (dimensions.x + dimensions.z) / 2.0
    if dimensions.y <= 0 or target <= 0:
        raise ValueError("Invalid sphere dimensions")
    ratio = target / dimensions.y
    obj.scale.y *= ratio
    bpy.context.view_layer.objects.active = obj
    obj.select_set(True)
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(output.with_suffix(".blend")))
    bpy.ops.export_scene.gltf(filepath=str(output), export_format="GLB", export_apply=True)
    print({"source": str(source), "output": str(output), "scale_y": ratio, "original_dimensions": list(dimensions)})


if __name__ == "__main__":
    main()
