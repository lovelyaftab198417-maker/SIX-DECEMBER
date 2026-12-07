"""Check one Core Mind mesh against fixed camera frames and its UV chart layout."""

import argparse
import io
import json
from pathlib import Path

import cv2
import numpy as np
from PIL import Image
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components

from core_mind_bridge import CAMERAS
from core_mind_materials import read_glb
from finish_object_glb import mesh_arrays


def atlas_dimensions(document, binary):
    material = next(mat for mat in document["materials"]
                    if "baseColorTexture" in mat.get("pbrMetallicRoughness", {}))
    texture = material["pbrMetallicRoughness"]["baseColorTexture"]["index"]
    image = document["images"][document["textures"][texture]["source"]]
    view = document["bufferViews"][image["bufferView"]]
    offset = view.get("byteOffset", 0)
    with Image.open(io.BytesIO(binary[offset:offset + view["byteLength"]])) as atlas:
        return atlas.size


def camera_silhouette(vertices, faces, image, camera, dimensions):
    horizontal, vertical, _ = CAMERAS[camera]
    half = np.asarray(dimensions) / 2
    frame_x = np.dot(half, np.abs(horizontal))
    frame_y = np.dot(half, np.abs(vertical))
    width, height = image.size
    pixel_x = ((vertices @ horizontal) / (2 * frame_x) + .5) * width - .5
    pixel_y = (.5 - (vertices @ vertical) / (2 * frame_y)) * height - .5
    coords = np.rint(np.stack([pixel_x, pixel_y], axis=1) * 256).astype(np.int32)
    canvas = np.zeros((height, width), dtype=np.uint8)
    for triangle in coords[faces]:
        cv2.fillConvexPoly(canvas, triangle, 1, lineType=cv2.LINE_8, shift=8)
    expected = np.asarray(image.convert("RGBA"))[..., 3] >= 128
    intersection = int(np.count_nonzero(canvas & expected))
    union = int(np.count_nonzero(canvas | expected))
    return {"iou": round(intersection / union, 5) if union else None,
            "matched_pixels": intersection, "union_pixels": union}


def analyse_model(model, references, dimensions):
    document, binary = read_glb(model)
    parts = mesh_arrays(document, binary)
    triangles = np.concatenate([positions[indices] for indices, positions, _, _ in parts])
    vertices, inverse = np.unique(triangles.reshape(-1, 3), axis=0, return_inverse=True)
    faces = inverse.reshape(-1, 3)
    edges = np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]])
    edges, incidence = np.unique(np.sort(edges, axis=1), axis=0, return_counts=True)
    graph = coo_matrix((np.ones(len(edges)), (edges[:, 0], edges[:, 1])),
                       shape=(len(vertices), len(vertices))).tocsr()
    components = connected_components(graph, directed=False, return_labels=False)
    duplicate_faces = len(faces) - len(np.unique(np.sort(faces, axis=1), axis=0))
    uv = np.concatenate([uv[indices] for indices, _, _, uv in parts])
    width, height = atlas_dimensions(document, binary)
    pixels = np.floor(uv * [width, height] + 1e-5).astype(np.int32)
    tile_size = int(pixels[0, 1, 0] - pixels[0, 0, 0] + 2)
    origin = pixels[:, 0] - 1
    expected = origin[:, None] + [[1, 1], [tile_size - 1, 1], [1, tile_size - 1]]
    tile_layout_valid = bool(4 <= tile_size <= 16 and np.array_equal(pixels, expected)
                             and np.all(origin >= 0) and np.all(origin + tile_size <= [width, height])
                             and np.all(origin % tile_size == 0))
    overlap_tiles = int(len(origin) - len(np.unique(origin, axis=0))) if tile_layout_valid else None
    return {
        "mesh_faces": len(faces), "welded_vertices": len(vertices), "connected_components": int(components),
        "boundary_edges": int(np.count_nonzero(incidence == 1)),
        "edges_with_more_than_two_faces": int(np.count_nonzero(incidence > 2)),
        "duplicate_triangles": int(duplicate_faces), "uv_tile_layout_valid": tile_layout_valid,
        "overlapping_uv_tiles": overlap_tiles,
        "mesh_bounds_model_units": [vertices.min(axis=0).tolist(), vertices.max(axis=0).tolist()],
        "camera_silhouettes": {name: camera_silhouette(vertices, faces, image, name, dimensions)
                               for name, image in references.items()},
        "checked_overlap": "Duplicate triangles and per-face UV tiles",
        "unchecked_overlap": "General 3D triangle self-intersection",
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", type=Path)
    parser.add_argument("--views", type=Path, required=True, help="Folder containing front.png, back.png and optional side views")
    parser.add_argument("--dimensions", nargs=3, type=float, required=True, metavar=("X", "Y", "Z"))
    options = parser.parse_args()
    references = {}
    for name in CAMERAS:
        path = options.views / f"{name}.png"
        if path.exists():
            with Image.open(path) as image:
                references[name] = image.convert("RGBA")
    if not references or any(value <= 0 or not np.isfinite(value) for value in options.dimensions):
        parser.error("Provide camera images and positive finite frame dimensions.")
    print(json.dumps(analyse_model(options.model.read_bytes(), references, options.dimensions), indent=2))


if __name__ == "__main__":
    main()
