import bpy
import math
from mathutils import Vector
from pathlib import Path

folder = Path(__file__).resolve().parent
bpy.ops.object.select_all(action='SELECT')
bpy.ops.object.delete(use_global=False)
bpy.ops.import_scene.gltf(filepath=str(folder / 'man-suit-front-view.glb'))
meshes = [obj for obj in bpy.context.scene.objects if obj.type == 'MESH']
points = [obj.matrix_world @ Vector(corner) for obj in meshes for corner in obj.bound_box]
minimum = Vector(tuple(min(p[i] for p in points) for i in range(3)))
maximum = Vector(tuple(max(p[i] for p in points) for i in range(3)))
center = (minimum + maximum) / 2
size = maximum - minimum

world = bpy.context.scene.world
world.color = (0.8, 0.8, 0.8)
for name, location, power in [('Key', (3, -4, 5), 900), ('Fill', (-4, -2, 2), 550)]:
    data = bpy.data.lights.new(name, 'AREA')
    data.energy = power
    data.shape = 'DISK'
    data.size = 5
    light = bpy.data.objects.new(name, data)
    bpy.context.collection.objects.link(light)
    light.location = center + Vector(location)
    light.rotation_euler = (center - light.location).to_track_quat('-Z', 'Y').to_euler()

camera_data = bpy.data.cameras.new('Preview Camera')
camera = bpy.data.objects.new('Preview Camera', camera_data)
bpy.context.collection.objects.link(camera)
camera.location = center + Vector((max(size.x, size.z) * 2.3, 0, max(size.z * 0.15, 0.2)))
camera.rotation_euler = (center - camera.location).to_track_quat('-Z', 'Y').to_euler()
camera_data.type = 'ORTHO'
camera_data.ortho_scale = max(size.z * 1.3, size.x * 1.7)
bpy.context.scene.camera = camera
scene = bpy.context.scene
scene.render.engine = 'CYCLES'
scene.cycles.samples = 32
scene.render.resolution_x = 900
scene.render.resolution_y = 900
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = 'PNG'
scene.render.filepath = str(folder / 'man-suit-side-view-preview.png')
bpy.ops.render.render(write_still=True)
