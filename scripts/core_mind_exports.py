"""Run with Blender's bundled Python. Produce a mesh and a render from the same GLB."""

import sys
from pathlib import Path

import bpy
from mathutils import Vector

folder = Path(sys.argv[sys.argv.index("--") + 1])
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=str(folder / "model.glb"))
meshes = [obj for obj in bpy.context.scene.objects if obj.type == "MESH" and obj.data.polygons]
if not meshes:
    raise ValueError("The GLB contains no mesh faces")

bpy.ops.wm.obj_export(
    filepath=str(folder / "mesh.obj"),
    export_materials=False,
    forward_axis="NEGATIVE_Z",
    up_axis="Y",
)
corners = [obj.matrix_world @ Vector(corner) for obj in meshes for corner in obj.bound_box]
minimum = Vector([min(point[i] for point in corners) for i in range(3)])
maximum = Vector([max(point[i] for point in corners) for i in range(3)])
center = (minimum + maximum) / 2
span = (maximum - minimum).length
if not span > 0:
    raise ValueError("The mesh has no visible extent")

scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.samples = 24
scene.cycles.use_denoising = False
scene.render.image_settings.file_format = "PNG"
scene.render.image_settings.color_mode = "RGB"
scene.render.resolution_x = scene.render.resolution_y = 640
scene.render.resolution_percentage = 100
scene.world = bpy.data.worlds.new("Studio")
scene.world.use_nodes = True
scene.world.node_tree.nodes["Background"].inputs[0].default_value = (.18, .22, .3, 1)
scene.world.node_tree.nodes["Background"].inputs[1].default_value = .6

bpy.ops.object.camera_add(location=center + span * Vector((.85, -2.2, .55)))
scene.camera = bpy.context.object
scene.camera.rotation_euler = (center - scene.camera.location).to_track_quat("-Z", "Y").to_euler()
scene.camera.data.type = "ORTHO"
scene.camera.data.ortho_scale = span * 1.22

for offset, energy in [((1, -2, 1.5), 580), ((-1, .6, .9), 220)]:
    bpy.ops.object.light_add(type="AREA", location=center + span * Vector(offset))
    light = bpy.context.object
    light.data.energy = energy * span ** 2
    light.data.shape = "DISK"
    light.data.size = span
    light.rotation_euler = (center - light.location).to_track_quat("-Z", "Y").to_euler()

scene.render.filepath = str(folder / "render.png")
bpy.ops.render.render(write_still=True)
