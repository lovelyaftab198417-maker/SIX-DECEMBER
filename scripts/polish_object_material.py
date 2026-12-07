"""Soften photo-atlas seams and reflections on an existing finished GLB."""

import argparse
import io
import json
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.spatial import cKDTree

from core_mind_materials import png, read_glb, write_glb_bytes
from finish_object_glb import face_graph, face_vectors, mesh_arrays


def soften_shared_edges(tiles, corners, vertices, faces, estimated):
    first, second = face_graph(faces)
    vectors, _, _ = face_vectors(vertices, faces)
    directions = vectors / np.linalg.norm(vectors, axis=1, keepdims=True)
    compatible = np.einsum("ij,ij->i", directions[first], directions[second]) > .82
    first, second = first[compatible], second[compatible]

    # Pair each UV edge in mesh-vertex order, including reversed chart edges.
    _, left, right = np.where(faces[first, :, None] == faces[second, None, :])
    left = corners[left.reshape(-1, 2)]
    right = corners[right.reshape(-1, 2)]
    rgb = tiles[..., :3].astype(np.float32)
    changes = np.zeros_like(rgb)
    count = np.zeros(tiles.shape[:-1], dtype=np.uint8)
    span = tiles.shape[1] - 2
    for step in range(span + 1):
        a = ((span - step) * left[:, 0] + step * left[:, 1]) // span
        b = ((span - step) * right[:, 0] + step * right[:, 1]) // span
        pa = (first, a[:, 1], a[:, 0])
        pb = (second, b[:, 1], b[:, 0])
        delta = rgb[pb] - rgb[pa]
        gap = np.max(np.abs(delta), axis=1)
        weight = np.clip((56 - gap) / 32, 0, 1) * (gap >= 3)
        # Estimate-to-photo boundaries can move more on the estimated side.
        amount_a = np.where(estimated[first], .45, np.where(estimated[second], .16, .24))
        amount_b = np.where(estimated[second], .45, np.where(estimated[first], .16, .24))
        np.add.at(changes, pa, delta * (weight * amount_a)[:, None])
        np.add.at(changes, pb, -delta * (weight * amount_b)[:, None])
        np.add.at(count, pa, weight > 0)
        np.add.at(count, pb, weight > 0)
    adjusted = np.rint(rgb + changes / np.maximum(count[..., None], 1)).clip(0, 255).astype(np.uint8)
    return adjusted, int(np.count_nonzero(np.any(adjusted != tiles[..., :3], axis=3)))


def pad_tile_rgb(rgb):
    tile = rgb.shape[1]
    y, x = np.mgrid[:tile, :tile]
    sx, sy = x.clip(1, tile - 1), y.clip(1, tile - 1)
    outside = sx + sy > tile
    sx[outside] = ((x[outside] - y[outside] + tile + 1) // 2).clip(1, tile - 1)
    sy[outside] = tile - sx[outside]
    return rgb[:, sy, sx]


def repair_green_suit_shoulders(rgb, centers, points):
    """Replace pale edge contamination in the shoulder band with nearby fabric."""
    lower = points.min(axis=0)
    span = np.ptp(points, axis=0)
    location = (centers - lower) / span
    shoulder = ((location[:, 1] > .809) & (location[:, 1] < .858)
                & (abs(location[:, 0] - .5) > .16) & (abs(location[:, 2] - .5) < .18))
    pale = (rgb.min(axis=3) > 155) & (np.ptp(rgb, axis=3) < 36)
    repair = np.flatnonzero(shoulder & pale.any(axis=(1, 2)))
    if not len(repair):
        return 0

    red, green, blue = np.moveaxis(rgb.astype(np.int16), -1, 0)
    cloth = (green - np.maximum(red, blue) >= 12) & (green < 145)
    seeds = ((location[:, 1] > .79) & (location[:, 1] < .865)
             & (abs(location[:, 0] - .5) > .16) & (cloth.sum(axis=(1, 2)) >= 12))
    if np.count_nonzero(seeds) < 4:
        return 0
    raw = rgb[seeds]
    mask = cloth[seeds]
    seed_rgb = (raw * mask[..., None]).sum(axis=(1, 2)) / mask.sum(axis=(1, 2))[:, None]
    distance, neighbor = cKDTree(centers[seeds]).query(centers[repair], k=4)
    close = distance[:, 0] < .019 * span.max()
    repair = repair[close]
    weights = 1 / np.maximum(distance[close], .005)
    colors = np.einsum("ij,ijk->ik", weights, seed_rgb[neighbor[close]]) / weights.sum(axis=1, keepdims=True)
    region = pale[repair]
    rgb[repair] = np.where(region[..., None], colors.round().astype(np.uint8)[:, None, None], rgb[repair])
    return int(region.sum())


def polish(source, repair_shoulders=False):
    document, binary = read_glb(source)
    parts = mesh_arrays(document, binary)
    primitives = document["meshes"][0]["primitives"]
    materials = [document["materials"][i] for i in sorted({p["material"] for p in primitives})]
    colors = {m["pbrMetallicRoughness"]["baseColorTexture"]["index"] for m in materials}
    if len(colors) != 1:
        raise ValueError("Expected one base-color atlas shared by all surface materials.")
    texture = document["textures"][colors.pop()]
    image = document["images"][texture["source"]]
    view = document["bufferViews"][image["bufferView"]]
    offset = view.get("byteOffset", 0)
    with Image.open(io.BytesIO(binary[offset:offset + view["byteLength"]])) as decoded:
        atlas = np.array(decoded.convert("RGBA"))
    height, width = atlas.shape[:2]
    points, inverse = np.unique(np.concatenate([positions[faces] for faces, positions, _, _ in parts]).reshape(-1, 3),
                                axis=0, return_inverse=True)
    pixel_uv = np.concatenate([uv[faces] for faces, _, _, uv in parts]) * [width, height]
    pixel_uv = np.floor(pixel_uv + 1e-5).astype(np.int32)
    tile = int(pixel_uv[0, 1, 0] - pixel_uv[0, 0, 0] + 2)
    corners = np.array([[1, 1], [tile - 1, 1], [1, tile - 1]], dtype=np.int32)
    origin = pixel_uv[:, 0] - 1
    if (not 4 <= tile <= 16 or np.any(pixel_uv != origin[:, None] + corners)
            or np.any(origin < 0) or np.any(origin + tile > [width, height]) or np.any(origin % tile)
            or len(np.unique(origin, axis=0)) != len(origin)):
        raise ValueError("Expected one fixed-size UV tile per triangle.")
    y, x = np.mgrid[:tile, :tile]
    row = origin[:, 1, None, None] + y
    col = origin[:, 0, None, None] + x
    tiles = atlas[row, col]
    if np.any(tiles[..., 3] != 255):
        raise ValueError("Complete the atlas before touching UV seams.")
    estimated = np.concatenate([np.full(len(part[0]), primitive["extras"]["textureEvidence"] == "unobserved")
                                for part, primitive in zip(parts, primitives)])
    faces = inverse.reshape(-1, 3)
    rgb, seam_texels = soften_shared_edges(tiles, corners, points, faces, estimated)
    fringe = repair_green_suit_shoulders(rgb, points[faces].mean(axis=1), points) if repair_shoulders else 0

    # The green fabric already has lighting in its photo. Gently compress its
    # brighter pixels, using color confidence to keep skin, shirt and shoes intact.
    red, green, blue = np.moveaxis(rgb.astype(np.float32), -1, 0)
    fabric = np.clip((green - np.maximum(red, blue) - 4) / 14, 0, 1)
    bright = np.clip((green - 75) / 78, 0, 1)
    gain = 1 - .16 * fabric * bright
    rgb = np.rint(rgb * gain[..., None]).astype(np.uint8)
    atlas[row, col, :3] = pad_tile_rgb(rgb)
    color_png = png(Image.fromarray(atlas))
    binary.extend(b"\0" * (-len(binary) % 4))
    document["bufferViews"].append({"buffer": 0, "byteOffset": len(binary), "byteLength": len(color_png)})
    binary.extend(color_png)
    image["bufferView"] = len(document["bufferViews"]) - 1

    extension = "KHR_materials_specular"
    for material in materials:
        pbr = material["pbrMetallicRoughness"]
        if pbr.get("metallicFactor", 1) != 0:
            raise ValueError("Matte finish expects a nonmetallic photo material.")
        pbr.pop("metallicRoughnessTexture", None)
        pbr["roughnessFactor"] = .95
        material.setdefault("extensions", {})[extension] = {"specularFactor": .36}
        material.setdefault("extras", {})["surfaceFinish"] = {
            "roughnessSource": "artist_selected_matte_setting",
            "sourceColorAdjustment": "shared_edge_blending_and_green_highlight_compression",
            "shoulderFringe": "estimated_from_nearby_fabric" if fringe else "untouched",
        }
    used = document.setdefault("extensionsUsed", [])
    if extension not in used:
        used.append(extension)
    metrics = {"faces": len(pixel_uv), "seam_texels_adjusted": seam_texels,
               "green_suit_shoulder_fringe_texels": fringe,
               "green_highlight_texels_adjusted": int(np.count_nonzero(gain < .997)),
               "roughness": .95, "specular_factor": .36}
    return write_glb_bytes(document, binary), color_png, metrics


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--green-suit-shoulders", action="store_true", help="Correct the known pale shoulder strip on the green-suit model")
    options = parser.parse_args()
    output = options.output.resolve()
    if options.source.resolve() == output / "model.glb":
        parser.error("Choose a separate output folder.")
    model, atlas, report = polish(options.source.read_bytes(), options.green_suit_shoulders)
    output.mkdir(parents=True, exist_ok=True)
    (output / "model.glb").write_bytes(model)
    (output / "base-color.png").write_bytes(atlas)
    (output / "verification.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
