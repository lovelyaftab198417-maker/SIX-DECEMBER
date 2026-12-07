"""Report overlaps between non-neighboring mesh triangles in Blender."""

import json
import sys
from pathlib import Path

import bpy
from mathutils.bvhtree import BVHTree


def inspect(path):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(path))
    positions = {}
    faces = []
    for obj in bpy.context.scene.objects:
        if obj.type != "MESH":
            continue
        remap = []
        for vertex in obj.data.vertices:
            point = tuple(obj.matrix_world @ vertex.co)
            remap.append(positions.setdefault(point, len(positions)))
        obj.data.calc_loop_triangles()
        faces.extend(tuple(remap[index] for index in triangle.vertices) for triangle in obj.data.loop_triangles)
    if not faces or len(faces) > 300_000:
        raise ValueError("Overlap review accepts 1–300,000 triangles.")
    tree = BVHTree.FromPolygons(list(positions), faces, all_triangles=True, epsilon=0)
    overlap = {
        (min(first, second), max(first, second))
        for first, second in tree.overlap(tree)
        if first != second and set(faces[first]).isdisjoint(faces[second])
    }
    return {"model": path.name, "triangles": len(faces), "unique_vertices": len(positions),
            "non_neighbor_overlaps_reported_by_blender": len(overlap),
            "sample_pairs": [list(pair) for pair in sorted(overlap)[:20]],
            "scope": "Blender BVH triangle overlap excluding faces with shared vertices"}


for value in sys.argv[sys.argv.index("--") + 1:]:
    model = Path(value).resolve()
    result = inspect(model)
    model.with_name("surface-overlap.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result))
