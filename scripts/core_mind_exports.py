"""Run with Blender's bundled Python. Produce a mesh and a render from the same GLB."""

import argparse
import math
import sys
import json
from pathlib import Path

import bpy
from mathutils import Vector

parser = argparse.ArgumentParser()
parser.add_argument("folder", type=Path)
parser.add_argument("--review-views", action="store_true")
parser.add_argument("--orbit-check", action="store_true")
parser.add_argument("--frame-from", type=Path)
parser.add_argument("--resolution", choices=(640, 1024, 1280, 1536), type=int, default=640)
parser.add_argument("--turntable", action="store_true")
parser.add_argument("--detail-region", nargs=3, type=float, metavar=("X", "HEIGHT", "SCALE"))
options = parser.parse_args(sys.argv[sys.argv.index("--") + 1:])
folder = options.folder.resolve()
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=str(folder / "model.glb"))
meshes = [obj for obj in bpy.context.scene.objects if obj.type == "MESH" and obj.data.polygons]
if not meshes:
    raise ValueError("The GLB contains no mesh faces")

material_audit = []
for material in {slot.material for obj in meshes for slot in obj.material_slots if slot.material}:
    if not material.use_nodes:
        continue
    for shader in material.node_tree.nodes:
        if shader.type == "BSDF_PRINCIPLED":
            material_audit.append({"material": material.name,
                "base_color_linked": shader.inputs["Base Color"].is_linked,
                "normal_linked": shader.inputs["Normal"].is_linked,
                "roughness_linked": shader.inputs["Roughness"].is_linked,
                "roughness_value": shader.inputs["Roughness"].default_value,
                "specular_ior_level": shader.inputs["Specular IOR Level"].default_value,
                "image_color_spaces": sorted({node.image.colorspace_settings.name for node in material.node_tree.nodes
                    if node.type == "TEX_IMAGE" and node.image})})
(folder / "blender-material-audit.json").write_text(json.dumps(material_audit, indent=2))

if not options.turntable:
    bpy.ops.wm.obj_export(
        filepath=str(folder / "mesh.obj"),
        export_materials=False,
        forward_axis="NEGATIVE_Z",
        up_axis="Y",
    )
def world_corners(objects):
    return [obj.matrix_world @ Vector(corner) for obj in objects if obj.type == "MESH" for corner in obj.bound_box]


corners = world_corners(meshes)
if options.frame_from and options.frame_from.resolve() != folder / "model.glb":
    existing = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=str(options.frame_from.resolve()))
    reference = set(bpy.data.objects) - existing
    corners = world_corners(reference)
    for obj in reference:
        bpy.data.objects.remove(obj, do_unlink=True)
minimum = Vector([min(point[i] for point in corners) for i in range(3)])
maximum = Vector([max(point[i] for point in corners) for i in range(3)])
center = (minimum + maximum) / 2
span = (maximum - minimum).length
if not span > 0:
    raise ValueError("The mesh has no visible extent")

scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.samples = 24
scene.cycles.use_denoising = True
scene.render.image_settings.file_format = "PNG"
scene.render.image_settings.color_mode = "RGB"
scene.render.resolution_x = scene.render.resolution_y = options.resolution
scene.render.resolution_percentage = 100
scene.world = bpy.data.worlds.new("Studio")
scene.world.use_nodes = True
scene.world.node_tree.nodes["Background"].inputs[0].default_value = (.17, .17, .17, 1)
scene.world.node_tree.nodes["Background"].inputs[1].default_value = .42
scene.view_settings.exposure = -0.35

bpy.ops.object.camera_add(location=center + span * Vector((.85, -2.2, .55)))
scene.camera = bpy.context.object
scene.camera.rotation_euler = (center - scene.camera.location).to_track_quat("-Z", "Y").to_euler()
scene.camera.data.type = "ORTHO"
scene.camera.data.ortho_scale = span * 1.22

lights = [((1, -2, 1.5), 230), ((-1, -1, .45), 70), ((-1, .6, 1.2), 55)]
for offset, energy in lights:
    bpy.ops.object.light_add(type="AREA", location=center + span * Vector(offset))
    light = bpy.context.object
    light.data.energy = energy * span ** 2
    light.data.shape = "DISK"
    light.data.size = span
    light.rotation_euler = (center - light.location).to_track_quat("-Z", "Y").to_euler()

if options.turntable:
    scene.cycles.samples = 4
    scene.render.resolution_x = scene.render.resolution_y = 360
    scene.render.fps = 12
    scene.frame_end = 48
    for frame in range(1, 49):
        angle = math.tau * (frame - 1) / 48
        scene.camera.location = center + span * Vector((2.2 * math.sin(angle), -2.2 * math.cos(angle), .25))
        scene.camera.rotation_euler = (center - scene.camera.location).to_track_quat("-Z", "Y").to_euler()
        scene.camera.keyframe_insert(data_path="location", frame=frame)
        scene.camera.keyframe_insert(data_path="rotation_euler", frame=frame)
    scene.render.image_settings.media_type = "VIDEO"
    scene.render.ffmpeg.format = "MPEG4"
    scene.render.ffmpeg.codec = "H264"
    scene.render.ffmpeg.constant_rate_factor = "MEDIUM"
    scene.render.filepath = str(folder / "demo-")
    bpy.ops.render.render(animation=True)
    sys.exit(0)

scene.render.filepath = str(folder / "render.png")
bpy.ops.render.render(write_still=True)

if options.review_views:
    scene.render.film_transparent = True
    scene.render.image_settings.color_mode = "RGBA"
    scene.camera.data.ortho_scale = max(maximum - minimum) * 1.13
    angles = {"front": (0, -2.5, 0), "side": (2.5, 0, 0), "back": (0, 2.5, 0)}
    if options.orbit_check:
        angles.update({
            "left": (-2.5, 0, 0),
            "left-front": (-1.77, -1.77, 0),
            "left-back": (-1.77, 1.77, 0),
            "right-front": (1.77, -1.77, 0),
            "right-back": (1.77, 1.77, 0),
        })
    for name, offset in angles.items():
        scene.camera.location = center + span * Vector(offset)
        scene.camera.rotation_euler = (center - scene.camera.location).to_track_quat("-Z", "Y").to_euler()
        scene.render.filepath = str(folder / f"{name}.png")
        bpy.ops.render.render(write_still=True)

if options.detail_region:
    x, height, zoom = options.detail_region
    target = Vector((minimum.x + (maximum.x - minimum.x) * x, center.y,
                     minimum.z + (maximum.z - minimum.z) * height))
    scene.camera.location = target + Vector((0, -span * 2.5, 0))
    scene.camera.rotation_euler = (target - scene.camera.location).to_track_quat("-Z", "Y").to_euler()
    scene.camera.data.ortho_scale = max(maximum - minimum) * zoom
    scene.render.filepath = str(folder / "detail.png")
    bpy.ops.render.render(write_still=True)
