"""UV unwrap a clean sphere candidate and export it without touching the source."""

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
    bpy.context.view_layer.objects.active = obj
    obj.select_set(True)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    if obj.data.uv_layers:
        obj.data.uv_layers.active.name = "SphereUV"
    else:
        bpy.ops.uv.smart_project(island_margin=0.03)
        obj.data.uv_layers.active.name = "SphereUV"
    bpy.ops.object.mode_set(mode="OBJECT")
    bpy.ops.wm.save_as_mainfile(filepath=str(output.with_suffix(".blend")))
    bpy.ops.export_scene.gltf(filepath=str(output), export_format="GLB", export_apply=True)
    print({"source": str(source), "output": str(output), "uv_layers": len(obj.data.uv_layers), "dimensions": list(obj.dimensions)})


if __name__ == "__main__":
    main()
