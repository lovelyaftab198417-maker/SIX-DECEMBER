"""Blender background render of the front of a Y-up reconstruction GLB."""
from pathlib import Path
import sys
import bpy
from mathutils import Vector

src, dst = map(lambda s: Path(s).resolve(), sys.argv[sys.argv.index("--")+1:])
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=str(src), merge_vertices=False)
s = bpy.context.scene
bpy.context.view_layer.update()
corners = [o.matrix_world @ Vector(v) for o in s.objects if o.type == 'MESH' for v in o.bound_box]
lo, hi = (Vector(fn(p[k] for p in corners) for k in range(3)) for fn in (min, max))
center = (lo+hi)/2
span = max((hi-lo).z, (hi-lo).x*1.5)
bpy.ops.object.camera_add(location=center+Vector((0,-3*span,0)))
s.camera = bpy.context.object
s.camera.rotation_euler = (center-s.camera.location).to_track_quat('-Z','Y').to_euler()
s.camera.data.type = 'ORTHO'
s.camera.data.ortho_scale = span*1.10
s.world = bpy.data.worlds.new('Studio')
world = s.world.node_tree
world.nodes.get('Background').inputs[0].default_value=(0.009,0.018,0.032,1)
for material in bpy.data.materials:
    tree = material.node_tree
    if not tree:
        continue
    tex = next((n for n in tree.nodes if n.type == 'TEX_IMAGE'), None)
    if tex:
        emission = tree.nodes.new('ShaderNodeEmission')
        tree.links.new(tex.outputs['Color'], emission.inputs['Color'])
        output = next(n for n in tree.nodes if n.type == 'OUTPUT_MATERIAL')
        tree.links.new(emission.outputs[0], output.inputs['Surface'])
s.render.engine='CYCLES'
s.cycles.samples=8
s.cycles.max_bounces=1
s.cycles.use_denoising=False
s.view_settings.view_transform='Standard'
s.render.resolution_x=900
s.render.resolution_y=1350
s.render.resolution_percentage=100
s.render.film_transparent=False
s.render.image_settings.file_format='PNG'
s.render.image_settings.color_mode='RGB'
s.render.filepath=str(dst)
bpy.ops.render.render(write_still=True)
