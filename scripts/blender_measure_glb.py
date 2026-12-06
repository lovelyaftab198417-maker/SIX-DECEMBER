"""Import a reconstruction GLB into Blender, measure it, and save a review scene.

Run with Blender: blender -b --python scripts/blender_measure_glb.py -- INPUT.glb OUTPUT.blend REPORT.json [RENDER_DIR]
"""
import json
import struct
import sys
from pathlib import Path

import bmesh
import bpy
from mathutils import Matrix, Vector


def render_turntable(scene, center, dimensions, output_dir):
    output_dir.mkdir(parents=True, exist_ok=True)
    scale = max(float(value) for value in dimensions)
    if not scale > 0:
        raise ValueError("Cannot render a mesh with zero-sized bounds")

    camera_data = bpy.data.cameras.new("Review camera")
    camera = bpy.data.objects.new("Review camera", camera_data)
    scene.collection.objects.link(camera)
    camera_data.type = "ORTHO"
    camera_data.ortho_scale = scale * 1.25
    scene.camera = camera

    for name, offset, energy in (
        ("Key", (1.5, -2.0, 2.5), 1200),
        ("Fill", (-2.0, -1.0, 0.8), 500),
        ("Rim", (0.5, 2.0, 1.8), 900),
    ):
        light_data = bpy.data.lights.new(f"{name} light", type="AREA")
        light_data.energy = energy
        light_data.shape = "DISK"
        light_data.size = scale * 1.5
        light = bpy.data.objects.new(f"{name} light", light_data)
        scene.collection.objects.link(light)
        light.location = center + Vector(offset) * scale
        light.rotation_euler = (center - light.location).to_track_quat("-Z", "Y").to_euler()

    scene.render.engine = "BLENDER_EEVEE"
    scene.render.resolution_x = 640
    scene.render.resolution_y = 640
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.render.film_transparent = True

    views = (
        ("front", (0, -1, 0)),
        ("back", (0, 1, 0)),
        ("right", (1, 0, 0)),
        ("left", (-1, 0, 0)),
        ("top", (0, 0, 1)),
        ("bottom", (0, 0, -1)),
    )
    results = []
    for name, outward in views:
        direction = Vector(outward).normalized()
        camera.location = center + direction * scale * 2.5
        look = (center - camera.location).normalized()
        world_up = Vector((0, 0, 1)) if abs(direction.z) < 0.9 else Vector((0, 1, 0))
        right = look.cross(world_up).normalized()
        up = right.cross(look).normalized()
        camera.rotation_euler = Matrix((right, up, -look)).transposed().to_quaternion().to_euler()

        path = output_dir / f"{name}.png"
        scene.render.filepath = str(path)
        bpy.ops.render.render(write_still=True)
        results.append({"view": name, "path": str(path), "width": 640, "height": 640})
    return results


def main() -> None:
    args = sys.argv[sys.argv.index("--") + 1 :]
    if len(args) not in (3, 4):
        raise SystemExit("Expected INPUT.glb OUTPUT.blend REPORT.json [RENDER_DIR]")
    source, scene_path, report_path = map(Path, args[:3])
    render_dir = Path(args[3]).resolve() if len(args) == 4 else None
    source = source.resolve(strict=True)
    scene_path = scene_path.resolve()
    report_path = report_path.resolve()
    with source.open("rb") as stream:
        header = stream.read(20)
        if header[:4] != b"glTF":
            raise ValueError("Not a GLB")
        document = json.loads(stream.read(struct.unpack_from("<I", header, 12)[0]))
    scale_info = document.get("asset", {}).get("extras", {}).get("objectScale", {})
    metric = scale_info.get("scaleMethod") == "known_reference_length" and isinstance(scale_info.get("metresPerModelUnit"), (int, float))
    unit = "metres" if metric else "normalized model units"
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.context.scene.unit_settings.system = "METRIC" if metric else "NONE"
    if metric:
        bpy.context.scene.unit_settings.length_unit = "METERS"
    bpy.ops.import_scene.gltf(filepath=str(source))
    meshes = [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]
    if not meshes:
        raise ValueError("GLB imported without a mesh")
    low = Vector((float("inf"),) * 3)
    high = Vector((float("-inf"),) * 3)
    items = []
    for obj in meshes:
        for corner in obj.bound_box:
            world = obj.matrix_world @ Vector(corner)
            for axis in range(3):
                low[axis] = min(low[axis], world[axis])
                high[axis] = max(high[axis], world[axis])
        bm = bmesh.new()
        bm.from_mesh(obj.data)
        boundary = sum(edge.is_boundary for edge in bm.edges)
        non_manifold = sum(not edge.is_manifold for edge in bm.edges)
        bm.free()
        items.append({
            "name": obj.name,
            "triangles": len(obj.data.polygons),
            "vertices": len(obj.data.vertices),
            "boundary_edges": boundary,
            "non_manifold_edges": non_manifold,
            "world_dimensions": [round(value, 6) for value in obj.dimensions],
        })
    dimensions = high - low
    view_renders = render_turntable(bpy.context.scene, (low + high) / 2, dimensions, render_dir) if render_dir else []
    report = {
        "input_glb": str(source),
        "blender_version": bpy.app.version_string,
        "scene_units": unit,
        "scale_method": scale_info.get("scaleMethod", "unspecified"),
        "world_bounds_min": list(low),
        "world_bounds_max": list(high),
        "world_dimensions": list(dimensions),
        "mesh_objects": items,
        "view_renders": view_renders,
        "limits": "Imported GLB dimensions only. Split UV corners can make Blender boundary-edge counts differ from the unsplit reconstruction mesh. Physical accuracy requires a known source measurement and visual comparison. Turntable renders are derived from the GLB and are not independent source-image evidence.",
    }
    scene_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(scene_path))
    report_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({"blend": str(scene_path), "report": str(report_path), "dimensions": list(dimensions)}))


if __name__ == "__main__":
    main()
