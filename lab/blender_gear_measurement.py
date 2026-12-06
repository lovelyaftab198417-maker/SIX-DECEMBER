"""Build and measure a simple straight gear from traced image values.

Run: blender -b --python lab/blender_gear_measurement.py -- INPUT.json OUTPUT.blend REPORT.json
This is a dimensional lesson, not an involute or manufacturing-ready gear.
"""
import json
import math
import sys
from pathlib import Path

import bmesh
import bpy


def require_positive(data, key):
    value = data[key]
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        raise ValueError(f"{key} must be a positive finite number")
    return float(value)


def main():
    args = sys.argv[sys.argv.index("--") + 1:]
    if len(args) != 3:
        raise SystemExit("Expected INPUT.json OUTPUT.blend REPORT.json")
    input_path, blend_path, report_path = map(Path, args)
    data = json.loads(input_path.read_text(encoding="utf-8"))
    pixels = require_positive(data, "outer_diameter_px")
    root_pixels = require_positive(data, "root_diameter_px")
    bore_pixels = require_positive(data, "bore_diameter_px")
    diameter_mm = require_positive(data, "known_outer_diameter_mm")
    thickness_mm = require_positive(data, "estimated_thickness_mm")
    teeth = data["teeth"]
    if isinstance(teeth, bool) or not isinstance(teeth, int) or not 6 <= teeth <= 200:
        raise ValueError("teeth must be an integer from 6 to 200")
    if not 0 < bore_pixels < root_pixels < pixels:
        raise ValueError("Need 0 < bore < root < outer diameter in pixels")

    mm_per_pixel = diameter_mm / pixels
    root_radius = root_pixels * mm_per_pixel / 2000.0
    outer_radius = diameter_mm / 2000.0
    bore_radius = bore_pixels * mm_per_pixel / 2000.0
    half_thickness = thickness_mm / 2000.0
    n = 4 * teeth
    profile = [root_radius, outer_radius, outer_radius, root_radius] * teeth
    vertices = []
    for z, radius_group in ((-half_thickness, profile), (half_thickness, profile),
                            (-half_thickness, [bore_radius] * n), (half_thickness, [bore_radius] * n)):
        for i, radius in enumerate(radius_group):
            angle = 2 * math.pi * i / n
            vertices.append((radius * math.cos(angle), radius * math.sin(angle), z))
    faces = []
    for i in range(n):
        j = (i + 1) % n
        faces.extend(((n + i, n + j, 3 * n + j, 3 * n + i),
                      (j, i, 2 * n + i, 2 * n + j),
                      (i, j, n + j, n + i),
                      (2 * n + j, 2 * n + i, 3 * n + i, 3 * n + j)))

    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.unit_settings.system = "METRIC"
    scene.unit_settings.scale_length = 1.0
    scene.unit_settings.length_unit = "MILLIMETERS"
    mesh = bpy.data.meshes.new("traced_gear_mesh")
    mesh.from_pydata(vertices, [], faces)
    mesh.update()
    obj = bpy.data.objects.new("Gear - observed outline, estimated thickness", mesh)
    scene.collection.objects.link(obj)
    bpy.context.view_layer.objects.active = obj
    obj.select_set(True)
    bm = bmesh.new()
    bm.from_mesh(mesh)
    boundary_edges = sum(edge.is_boundary for edge in bm.edges)
    non_manifold_edges = sum(not edge.is_manifold for edge in bm.edges)
    bm.free()
    measured_mm = [float(value) * 1000 for value in obj.dimensions]
    radial_diameter_mm = 2 * max(math.hypot(vertex.co.x, vertex.co.y) for vertex in mesh.vertices) * 1000
    tolerance_mm = 0.001
    comparison_pass = (abs(radial_diameter_mm - diameter_mm) <= tolerance_mm and
                       abs(measured_mm[2] - thickness_mm) <= tolerance_mm)
    report = {
        "input": str(input_path.resolve()),
        "blender_version": bpy.app.version_string,
        "scale_math": {"mm_per_pixel": mm_per_pixel, "formula": "known_outer_diameter_mm / outer_diameter_px"},
        "image_measurements_px": {"outer_diameter": pixels, "root_diameter": root_pixels, "bore_diameter": bore_pixels},
        "derived_mm": {"outer_diameter": diameter_mm, "root_diameter": root_pixels * mm_per_pixel,
                       "bore_diameter": bore_pixels * mm_per_pixel,
                       "outer_circle_spacing_per_tooth": math.pi * diameter_mm / teeth},
        "blender_dimensions_mm": measured_mm,
        "measured_radial_outer_diameter_mm": radial_diameter_mm,
        "expected_radial_outer_diameter_mm": diameter_mm,
        "expected_thickness_mm": thickness_mm,
        "bounding_box_note": "X/Y bounds can be smaller than radial diameter when tooth tips do not align with the coordinate axes.",
        "dimension_check_pass": comparison_pass,
        "boundary_edges": boundary_edges,
        "non_manifold_edges": non_manifold_edges,
        "provenance": {"front_outline": "observed_pixel_measurements_if_input_is_traced_from_a_real_image",
                       "scale": "known_outer_diameter_supplied_externally",
                       "thickness": "estimated_from_user_input",
                       "tooth_profile": "simplified_non_involute"},
        "limits": "A single front image does not reveal thickness, tooth flank geometry, bevel, material, or manufacturing tolerances. Pixel-to-mm scale requires a trustworthy real diameter and a near-orthographic/rectified image. This mesh is not a production gear."
    }
    blend_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(blend_path))
    report_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({"blend": str(blend_path), "report": str(report_path), "pass": comparison_pass,
                      "dimensions_mm": measured_mm}))
    if not comparison_pass or boundary_edges or non_manifold_edges:
        raise SystemExit("Blender geometry check failed")


if __name__ == "__main__":
    main()
