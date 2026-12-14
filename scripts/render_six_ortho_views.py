"""Render six aligned orthographic RGBA views of a GLB for the six-view pipeline.

Run with Blender: blender -b --python scripts/render_six_ortho_views.py -- INPUT.glb OUTPUT_DIR [SIZE]
"""
import sys
from pathlib import Path

import bpy
from mathutils import Matrix, Vector

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
glb_path = Path(argv[0]).resolve()
out_dir = Path(argv[1]).resolve()
size = int(argv[2]) if len(argv) > 2 else 640

bpy.ops.object.select_all(action="SELECT")
bpy.ops.object.delete(use_global=False)
bpy.ops.import_scene.gltf(filepath=str(glb_path))
meshes = [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]
if not meshes:
    raise SystemExit("No mesh objects in GLB")
points = [obj.matrix_world @ Vector(corner) for obj in meshes for corner in obj.bound_box]
minimum = Vector(tuple(min(p[i] for p in points) for i in range(3)))
maximum = Vector(tuple(max(p[i] for p in points) for i in range(3)))
center = (minimum + maximum) / 2
span = maximum - minimum
fit = max(span.x, span.y, span.z) * 1.08

scene = bpy.context.scene
scene.render.engine = "BLENDER_WORKBENCH"
scene.display.shading.light = "STUDIO"
scene.display.shading.color_type = "TEXTURE"
scene.display.shading.show_shadows = False
scene.display.shading.show_cavity = False
scene.render.film_transparent = True
scene.render.resolution_x = size
scene.render.resolution_y = size
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = "PNG"
scene.render.image_settings.color_mode = "RGBA"
scene.render.image_settings.color_depth = "8"

cam_data = bpy.data.cameras.new("Ortho")
cam_data.type = "ORTHO"
cam_data.ortho_scale = fit
cam = bpy.data.objects.new("Ortho", cam_data)
scene.collection.objects.link(cam)
scene.camera = cam

# (filename, image_right, image_up, outward) matching generate_six_view_quality.py VIEWS
VIEWS = [
    ("front.png",  (1, 0, 0),  (0, 1, 0),  (0, 0, 1)),
    ("back.png",   (-1, 0, 0), (0, 1, 0),  (0, 0, -1)),
    ("right.png",  (0, 0, -1), (0, 1, 0),  (1, 0, 0)),
    ("left.png",   (0, 0, 1),  (0, 1, 0),  (-1, 0, 0)),
    ("top.png",    (1, 0, 0),  (0, 0, -1), (0, 1, 0)),
    ("bottom.png", (1, 0, 0),  (0, 0, 1),  (0, -1, 0)),
]

distance = fit * 4
out_dir.mkdir(parents=True, exist_ok=True)
for filename, right, up, outward in VIEWS:
    r = Vector(right).normalized()
    u = Vector(up).normalized()
    o = Vector(outward).normalized()
    # Camera local axes in world space: X=image right, Y=image up, Z=outward.
    rot = Matrix((r, u, o)).transposed()
    cam.rotation_euler = rot.to_euler()
    cam.location = center + o * distance
    scene.render.filepath = str(out_dir / filename)
    bpy.ops.render.render(write_still=True)
    print("wrote", filename)

print("DONE", out_dir)
