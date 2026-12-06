"""Weld duplicated GLB mesh vertices in Blender and export a separate asset.

Run: blender -b --python scripts/blender_weld_glb.py -- INPUT.glb OUTPUT.glb OUTPUT.blend REPORT.json [MERGE_TOLERANCE]
"""
import json
import math
import sys
from pathlib import Path

import bmesh
import bpy
from mathutils import Vector


def topology_stats(bm):
    return {
        "vertices": len(bm.verts),
        "faces": len(bm.faces),
        "boundary_edges": sum(edge.is_boundary for edge in bm.edges),
        "non_manifold_edges": sum(not edge.is_manifold for edge in bm.edges),
    }


def mesh_stats(obj):
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    stats = topology_stats(bm)
    stats["uv_layers"] = len(obj.data.uv_layers)
    bm.free()
    return stats


def weld_vertices(obj, bm, tolerance):
    world_matrix = obj.matrix_world.copy()
    try:
        local_matrix = world_matrix.inverted()
    except ValueError as exc:
        raise ValueError(f"Cannot weld mesh with a singular transform: {obj.name}") from exc
    bmesh.ops.transform(bm, matrix=world_matrix, verts=bm.verts)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=tolerance)
    if bm.faces:
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bmesh.ops.transform(bm, matrix=local_matrix, verts=bm.verts)
    bm.normal_update()


def world_bounds(meshes):
    points = [obj.matrix_world @ vertex.co for obj in meshes for vertex in obj.data.vertices]
    if not points:
        raise ValueError("GLB contains no mesh vertices")
    low = Vector(tuple(min(point[axis] for point in points) for axis in range(3)))
    high = Vector(tuple(max(point[axis] for point in points) for axis in range(3)))
    return low, high


def main():
    args = sys.argv[sys.argv.index("--") + 1 :]
    if len(args) not in (4, 5):
        raise SystemExit("Expected INPUT.glb OUTPUT.glb OUTPUT.blend REPORT.json [MERGE_TOLERANCE]")
    source, output_glb, scene_path, report_path = map(Path, args[:4])
    source = source.resolve(strict=True)
    output_glb = output_glb.resolve()
    scene_path = scene_path.resolve()
    report_path = report_path.resolve()

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(source))
    meshes = [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]
    if not meshes:
        raise ValueError("GLB imported without a mesh")

    low_before, high_before = world_bounds(meshes)
    extent = max(high_before - low_before)
    if not math.isfinite(extent) or extent <= 0:
        raise ValueError("Cannot weld a mesh with zero-sized bounds")
    tolerance = float(args[4]) if len(args) == 5 else extent * 1e-6
    if not math.isfinite(tolerance) or tolerance <= 0:
        raise ValueError("Merge tolerance must be a positive finite number")

    results = []
    for obj in meshes:
        before = mesh_stats(obj)
        bm = bmesh.new()
        bm.from_mesh(obj.data)
        weld_vertices(obj, bm, tolerance)
        bm.to_mesh(obj.data)
        bm.free()
        obj.data.update()
        after = mesh_stats(obj)
        if before["faces"] != after["faces"] or before["uv_layers"] != after["uv_layers"]:
            raise ValueError(f"Weld changed face or UV layer count for {obj.name}")
        results.append({"name": obj.name, "before": before, "after": after})

    expected_face_count = sum(item["after"]["faces"] for item in results)
    low_after, high_after = world_bounds(meshes)
    max_bound_delta = max(
        abs((low_after - low_before)[axis]) for axis in range(3)
    )
    max_bound_delta = max(
        max_bound_delta,
        max(abs((high_after - high_before)[axis]) for axis in range(3)),
    )
    if max_bound_delta > tolerance:
        raise ValueError("Welding moved the mesh bounds beyond the merge tolerance")

    output_glb.parent.mkdir(parents=True, exist_ok=True)
    scene_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(scene_path))
    bpy.ops.export_scene.gltf(filepath=str(output_glb), export_format="GLB")

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(output_glb))
    exported_meshes = [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]
    if not exported_meshes:
        raise ValueError("Exported GLB reimported without a mesh")
    exported_stats = [{"name": obj.name, **mesh_stats(obj)} for obj in exported_meshes]
    exported_face_count = sum(item["faces"] for item in exported_stats)
    if exported_face_count != expected_face_count:
        raise ValueError("Exported GLB face count does not match the welded scene")
    roundtrip_low, roundtrip_high = world_bounds(exported_meshes)
    roundtrip_bound_delta = max(
        [
            abs((roundtrip_low - low_after)[axis])
            for axis in range(3)
        ]
        + [
            abs((roundtrip_high - high_after)[axis])
            for axis in range(3)
        ]
    )
    if roundtrip_bound_delta > tolerance:
        raise ValueError("Exported GLB bounds do not match the welded scene")

    roundtrip_welded_topology = []
    for obj in exported_meshes:
        bm = bmesh.new()
        bm.from_mesh(obj.data)
        weld_vertices(obj, bm, tolerance)
        roundtrip_welded_topology.append({"name": obj.name, **topology_stats(bm)})
        bm.free()

    report = {
        "source_glb": str(source),
        "output_glb": str(output_glb),
        "blender_version": bpy.app.version_string,
        "merge_tolerance": tolerance,
        "max_world_bound_delta": max_bound_delta,
        "mesh_objects": results,
        "glb_roundtrip": {
            "imported_meshes": exported_stats,
            "imported_image_count": len(bpy.data.images),
            "face_count_preserved": exported_face_count == expected_face_count,
            "max_world_bound_delta": roundtrip_bound_delta,
            "topology_after_rewelding_uv_corner_splits": roundtrip_welded_topology,
        },
        "limits": "Coincident vertices were welded and face normals recalculated. Triangle counts, UV layer counts and bounds were gated. This does not infer missing geometry or guarantee watertightness.",
    }
    report_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({
        "output_glb": str(output_glb),
        "scene": str(scene_path),
        "report": str(report_path),
        "max_world_bound_delta": max_bound_delta,
        "mesh_objects": results,
    }))


if __name__ == "__main__":
    main()