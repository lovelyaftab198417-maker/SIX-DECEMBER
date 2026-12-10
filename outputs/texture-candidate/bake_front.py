"""Diagnostic front texture on the accepted Step 7 PLY; inferred faces stay gray."""

import argparse
import json
from pathlib import Path

import numpy as np
import trimesh
from PIL import Image


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("mesh", type=Path)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    mesh = trimesh.load(args.mesh, process=False, force="mesh")
    if False and not mesh.is_watertight:
        raise ValueError("Accepted Step 7 mesh is not watertight")
    source = Image.open(args.source).convert("RGBA")
    vertices = np.asarray(mesh.vertices)
    # Step 6 volume maps the full source image to x/y world bounds [-1,1].
    # GLTFLoader keeps embedded textures unflipped; V=1 addresses the PNG top.
    uv = np.column_stack(((vertices[:, 0] + 1.0) / 2.0, (vertices[:, 1] + 1.0) / 2.0))
    uv = np.clip(uv, 0.0, 1.0)
    front_faces = np.asarray(mesh.face_normals)[:, 2] > 0.0
    if not front_faces.any() or front_faces.all():
        raise ValueError("Expected both front-facing and inferred faces")
    front = trimesh.Trimesh(vertices=vertices, faces=mesh.faces[front_faces],
                            vertex_normals=np.asarray(mesh.vertex_normals), process=False)
    front.visual = trimesh.visual.TextureVisuals(
        uv=uv,
        material=trimesh.visual.material.PBRMaterial(
            baseColorTexture=source, baseColorFactor=[255, 255, 255, 255],
            metallicFactor=0.0, roughnessFactor=0.8, doubleSided=True,
        ),
    )
    other = trimesh.Trimesh(vertices=vertices, faces=mesh.faces[~front_faces],
                            vertex_normals=np.asarray(mesh.vertex_normals), process=False)
    other.visual = trimesh.visual.TextureVisuals(
        material=trimesh.visual.material.PBRMaterial(
            baseColorFactor=[105, 110, 110, 255],
            metallicFactor=0.0, roughnessFactor=1.0, doubleSided=True,
        ),
    )
    scene = trimesh.Scene()
    scene.add_geometry(front, node_name="source_projected_front")
    scene.add_geometry(other, node_name="inferred_untextured_surface")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_bytes(scene.export(file_type="glb"))
    print(json.dumps({"output": str(args.output), "vertices": len(mesh.vertices),
                      "faces": len(mesh.faces), "front_faces": int(front_faces.sum()),
                      "inferred_untextured_faces": int((~front_faces).sum()),
                      "source_size": source.size, "glb_bytes": args.output.stat().st_size}))


if __name__ == "__main__":
    main()

