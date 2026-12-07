"""Add a whole-object skeleton to a Core Mind GLB and validate it with Blender."""

import argparse
import json
import math
import struct
import sys
from pathlib import Path

import bpy
from mathutils import Vector


LIMIT = 256 * 1024 * 1024
ROOT_NAME = "Core Mind Root"
TRANSFORM_KEYS = ("matrix", "translation", "rotation", "scale")


def read_glb(path):
    if not 28 <= path.stat().st_size <= LIMIT:
        raise ValueError("Expected a Core Mind GLB of at most 256 MiB.")
    data = path.read_bytes()
    if struct.unpack_from("<4sII", data) != (b"glTF", 2, len(data)):
        raise ValueError("Expected a glTF 2.0 GLB.")
    json_size, json_type = struct.unpack_from("<I4s", data, 12)
    bin_header = 20 + json_size
    if json_type != b"JSON" or json_size % 4 or bin_header + 8 > len(data):
        raise ValueError("Invalid GLB JSON chunk.")
    binary_size, binary_type = struct.unpack_from("<I4s", data, bin_header)
    if binary_type != b"BIN\0" or bin_header + 8 + binary_size != len(data):
        raise ValueError("Expected one GLB binary chunk.")
    document = json.loads(data[20:bin_header])
    buffers = document.get("buffers", [])
    if len(buffers) != 1 or "uri" in buffers[0] or not 0 <= buffers[0]["byteLength"] <= binary_size:
        raise ValueError("Expected a single embedded buffer.")
    return document, bytearray(memoryview(data)[bin_header + 8:])


def append_accessor(document, binary, data, component_type, count, kind, vertex_buffer=False):
    binary.extend(b"\0" * (-len(binary) % 4))
    view = {"buffer": 0, "byteOffset": len(binary), "byteLength": len(data)}
    if vertex_buffer:
        view["target"] = 34962
    document["bufferViews"].append(view)
    binary.extend(data)
    document["accessors"].append({
        "bufferView": len(document["bufferViews"]) - 1,
        "componentType": component_type,
        "count": count,
        "type": kind,
    })
    return len(document["accessors"]) - 1


def add_root_skin(document, binary):
    nodes = document["nodes"]
    scenes = document["scenes"]
    if (document.get("skins") or document.get("animations") or len(nodes) != 1 or len(scenes) != 1
            or scenes[0].get("nodes") != [0] or "mesh" not in nodes[0] or nodes[0].get("children")):
        raise ValueError("Root rig expects a static, unrigged Core Mind object.")

    mesh_node = nodes[0]
    primitives = document["meshes"][mesh_node["mesh"]]["primitives"]
    if not primitives:
        raise ValueError("The object contains no mesh primitives.")
    binding_ids = {}
    for primitive in primitives:
        attributes = primitive["attributes"]
        count = document["accessors"][attributes["POSITION"]]["count"]
        if type(count) is not int or count <= 0:
            raise ValueError("Invalid mesh position count.")
        if count not in binding_ids:
            # JOINTS is an 8-bit VEC4 and WEIGHTS a normalized 8-bit VEC4.
            # The sole joint has weight one for every vertex.
            if len(binary) + count * 8 + 128 > LIMIT:
                raise ValueError("Adding the root rig would exceed the GLB size limit.")
            joints = append_accessor(document, binary, bytes(count * 4), 5121, count, "VEC4", True)
            weights = append_accessor(document, binary, b"\xff\x00\x00\x00" * count, 5121, count, "VEC4", True)
            document["accessors"][weights]["normalized"] = True
            binding_ids[count] = joints, weights
        attributes["JOINTS_0"], attributes["WEIGHTS_0"] = binding_ids[count]

    identity = struct.pack("<16f", 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)
    inverse_bind = append_accessor(document, binary, identity, 5126, 1, "MAT4")
    # The skinned node's own transform is ignored by glTF. Move it to the
    # joint so the neutral pose retains the original world size and location.
    joint = {key: mesh_node.pop(key) for key in TRANSFORM_KEYS if key in mesh_node}
    joint["name"] = ROOT_NAME
    joint_index = len(nodes)
    nodes.append(joint)
    scenes[0]["nodes"].append(joint_index)
    mesh_node["skin"] = 0
    document["skins"] = [{"name": "Rigid root", "joints": [joint_index], "skeleton": joint_index,
                          "inverseBindMatrices": inverse_bind}]
    document["asset"].setdefault("extras", {})["coreMindRig"] = {
        "type": "rigid_root",
        "jointCount": 1,
        "range": "whole_object",
    }


def write_glb(path, document, binary):
    document["buffers"][0]["byteLength"] = len(binary)
    binary.extend(b"\0" * (-len(binary) % 4))
    encoded = json.dumps(document, separators=(",", ":"), allow_nan=False).encode("utf-8")
    encoded += b" " * (-len(encoded) % 4)
    total_size = 28 + len(encoded) + len(binary)
    if total_size > LIMIT:
        raise ValueError("The rigged model exceeds 256 MiB.")
    with path.open("wb") as stream:
        stream.write(struct.pack("<4sIII4s", b"glTF", 2, total_size, len(encoded), b"JSON"))
        stream.write(encoded)
        stream.write(struct.pack("<I4s", len(binary), b"BIN\0"))
        stream.write(binary)


def import_mesh(path, *, skinned=False):
    for obj in list(bpy.context.scene.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    bpy.ops.import_scene.gltf(filepath=str(path), bone_heuristic="BLENDER")
    meshes = [obj for obj in bpy.context.scene.objects if obj.type == "MESH" and len(obj.data.polygons)]
    if skinned:
        meshes = [obj for obj in meshes if any(modifier.type == "ARMATURE" for modifier in obj.modifiers)]
    if len(meshes) != 1:
        raise ValueError(f"Expected one nonempty mesh in Blender, loaded {len(meshes)}.")
    return meshes[0]


def world_bounds(mesh):
    bpy.context.view_layer.update()
    evaluated = mesh.evaluated_get(bpy.context.evaluated_depsgraph_get())
    corners = [evaluated.matrix_world @ Vector(corner) for corner in evaluated.bound_box]
    return (
        Vector([min(corner[i] for corner in corners) for i in range(3)]),
        Vector([max(corner[i] for corner in corners) for i in range(3)]),
    )


def validate_in_blender(original, candidate):
    mesh = import_mesh(original)
    bounds_before = world_bounds(mesh)
    face_count = len(mesh.data.polygons)
    uv_names = tuple(mesh.data.uv_layers.keys())
    materials = len(mesh.data.materials)

    mesh = import_mesh(candidate, skinned=True)
    rigs = [modifier.object for modifier in mesh.modifiers if modifier.type == "ARMATURE"]
    if len(rigs) != 1 or rigs[0] is None or len(rigs[0].pose.bones) != 1:
        raise ValueError("Blender did not load the expected single-root armature.")
    bone = rigs[0].pose.bones.get(ROOT_NAME)
    if bone is None:
        raise ValueError("Blender did not load the root joint.")
    if (len(mesh.data.polygons) != face_count or tuple(mesh.data.uv_layers.keys()) != uv_names
            or len(mesh.data.materials) != materials):
        raise ValueError("Blender changed mesh faces, UV layers or material slots on import.")
    bounds_after = world_bounds(mesh)
    extent = (bounds_before[1] - bounds_before[0]).length
    if not math.isfinite(extent) or extent <= 0:
        raise ValueError("The source object has no measurable extent.")
    tolerance = max(extent * 1e-5, 1e-7)
    if any((before - after).length > tolerance for before, after in zip(bounds_before, bounds_after)):
        raise ValueError("Root rig changed the mesh bounds in the neutral pose.")

    bone.location.x += max(extent * .05, .01)
    moved = world_bounds(mesh)
    shift_min, shift_max = (after - before for before, after in zip(bounds_after, moved))
    if shift_min.length <= tolerance or (shift_min - shift_max).length > tolerance:
        raise ValueError("The root joint did not move the mesh as one object.")
    print(f"Verified one root joint in Blender. {face_count} faces, {len(uv_names)} UV layers, {materials} material slots.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    options = parser.parse_args(sys.argv[sys.argv.index("--") + 1:])
    folder = options.folder.resolve()
    source = folder / "model.glb"
    temporary = folder / "rigged.tmp.glb"
    result = folder / "rigged.glb"
    document, binary = read_glb(source)
    add_root_skin(document, binary)
    try:
        write_glb(temporary, document, binary)
        validate_in_blender(source, temporary)
        temporary.replace(result)
    finally:
        temporary.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
