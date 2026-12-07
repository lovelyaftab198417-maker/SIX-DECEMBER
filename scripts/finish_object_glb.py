"""Finish an existing Core Mind photo mesh and render the result in one command."""

import argparse
import hashlib
import io
import json
from pathlib import Path
import subprocess

import numpy as np
from PIL import Image
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import dijkstra

from core_mind_materials import png, read_glb, write_glb_bytes


def accessor(document, binary, index, shape, dtype):
    item = document["accessors"][index]
    view = document["bufferViews"][item["bufferView"]]
    size = np.dtype(dtype).itemsize * shape
    offset = item.get("byteOffset", 0)
    if "sparse" in item or view.get("byteStride", size) != size or offset + item["count"] * size > view["byteLength"]:
        raise ValueError("Expected a tightly packed reconstruction accessor.")
    return np.ndarray((item["count"], shape), dtype=dtype, buffer=binary,
                      offset=view.get("byteOffset", 0) + offset)


def mesh_arrays(document, binary):
    if len(document["meshes"]) != 1 or document.get("skins"):
        raise ValueError("Finish mode expects a single unrigged reconstruction mesh.")
    parts = []
    for part in document["meshes"][0]["primitives"]:
        ids = part["attributes"]
        index = part["indices"]
        dtype = {5123: "<u2", 5125: "<u4"}[document["accessors"][index]["componentType"]]
        parts.append((
            accessor(document, binary, index, 1, dtype).reshape(-1, 3),
            accessor(document, binary, ids["POSITION"], 3, "<f4"),
            accessor(document, binary, ids["NORMAL"], 3, "<f4"),
            accessor(document, binary, ids["TEXCOORD_0"], 2, "<f4"),
        ))
    return parts


def face_vectors(vertices, faces):
    a, b, c = np.asarray(vertices, dtype=np.float64)[faces].transpose(1, 0, 2)
    return np.cross(b - a, c - a), (a + b + c) / 3, np.einsum("ij,ij->i", a, np.cross(b, c)).sum() / 6


def face_graph(faces):
    edges = np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]])
    ids = np.tile(np.arange(len(faces)), 3)
    edges.sort(axis=1)
    order = np.lexsort((edges[:, 1], edges[:, 0]))
    if len(order) % 2:
        raise ValueError("Expected a closed reconstruction mesh.")
    pairs = edges[order].reshape(-1, 2, 2)
    if np.any(pairs[:, 0] != pairs[:, 1]) or np.any(np.all(pairs[1:, 0] == pairs[:-1, 0], axis=1)):
        raise ValueError("Expected exactly two faces per welded edge.")
    return ids[order].reshape(-1, 2).T


def transfer_geometry(document, binary, candidate):
    other, other_bin = read_glb(candidate)
    parts, replacement = mesh_arrays(document, binary), mesh_arrays(other, other_bin)
    if len(parts) != len(replacement) or document.get("nodes") != other.get("nodes"):
        raise ValueError("Geometry candidate must use the same mesh partition and transforms.")
    for (indices, positions, normals, uv), (new_indices, new_positions, new_normals, new_uv) in zip(parts, replacement):
        if not (np.array_equal(indices, new_indices) and np.array_equal(uv, new_uv)
                and positions.shape == new_positions.shape and normals.shape == new_normals.shape):
            raise ValueError("Geometry candidate must use the same positions layout, indices and UVs.")
    vertices = np.concatenate([part[1] for part in parts])
    updated = np.concatenate([part[1] for part in replacement])
    if not np.isfinite(updated).all() or not all(np.isfinite(part[2]).all() for part in replacement):
        raise ValueError("Geometry candidate contains non-finite positions or normals.")
    faces = np.concatenate([part[0] + offset for part, offset in zip(
        parts, np.cumsum([0] + [len(part[1]) for part in parts[:-1]]))])
    _, original_vertex_ids = np.unique(vertices, axis=0, return_inverse=True)
    original_vertex_ids = original_vertex_ids.ravel()
    _, updated_vertex_ids = np.unique(updated, axis=0, return_inverse=True)
    updated_vertex_ids = updated_vertex_ids.ravel()
    if len(np.unique(np.column_stack((original_vertex_ids, updated_vertex_ids)), axis=0)) != (
            original_vertex_ids.max() + 1) or original_vertex_ids.max() != updated_vertex_ids.max():
        raise ValueError("Geometry candidate splits or merges welded vertices.")
    edge_a, edge_b = face_graph(original_vertex_ids[faces])
    old, _, old_volume = face_vectors(vertices, faces)
    new, _, new_volume = face_vectors(updated, faces)
    if abs(old_volume) <= 1e-12:
        raise ValueError("Geometry source has zero signed volume.")
    max_displacement = np.linalg.norm(updated - vertices, axis=1).max()
    volume_change = (new_volume - old_volume) / old_volume
    if (np.any(np.einsum("ij,ij->i", old, new) <= 0) or np.any(np.linalg.norm(new, axis=1) <= 1e-12)
            or not np.isfinite(volume_change) or abs(volume_change) > .05 or max_displacement > .01 * np.ptp(vertices, axis=0).max()):
        raise ValueError("Geometry candidate exceeds the face, displacement or volume limits.")

    def edge_p95(vectors):
        unit = vectors / np.linalg.norm(vectors, axis=1, keepdims=True)
        return float(np.quantile(np.degrees(np.arccos(np.clip(
            np.einsum("ij,ij->i", unit[edge_a], unit[edge_b]), -1, 1))), .95))

    for part, (_, positions, normals, _), (_, new_positions, new_normals, _) in zip(
            document["meshes"][0]["primitives"], parts, replacement):
        positions[:] = new_positions
        normals[:] = new_normals
        item = document["accessors"][part["attributes"]["POSITION"]]
        item.update(min=positions.min(axis=0).tolist(), max=positions.max(axis=0).tolist())
    extras = document["meshes"][0].setdefault("extras", {})
    fingerprint = extras.pop("geometryFingerprint", None)
    if fingerprint is not None:
        extras["sourceGeometryFingerprint"] = fingerprint
    return {"faces": len(faces),
            "welded_vertices": int(original_vertex_ids.max() + 1), "flipped_faces": 0,
            "max_displacement_model_units": float(max_displacement),
            "signed_volume_change_percent": float(volume_change * 100),
            "adjacent_face_angle_p95_before_degrees": edge_p95(old),
            "adjacent_face_angle_p95_after_degrees": edge_p95(new)}


def complete_atlas(document, binary, legacy_unobserved_v):
    parts = mesh_arrays(document, binary)
    primitives = document["meshes"][0]["primitives"]
    projected = [p for p in primitives if p.get("extras", {}).get("textureEvidence") == "projected"]
    if not projected or any(p["material"] != projected[0]["material"] for p in projected):
        raise ValueError("Expected one shared projected material.")
    material_id = projected[0]["material"]
    material = document["materials"][material_id]
    pbr = material["pbrMetallicRoughness"]
    if pbr.get("baseColorFactor", [1, 1, 1, 1]) != [1, 1, 1, 1]:
        raise ValueError("Finish mode requires an opaque photo material.")
    texture = document["textures"][pbr["baseColorTexture"]["index"]]
    image = document["images"][texture["source"]]
    view = document["bufferViews"][image["bufferView"]]
    start = view.get("byteOffset", 0)
    with Image.open(io.BytesIO(binary[start:start + view["byteLength"]])) as source:
        atlas = np.array(source.convert("RGBA"))
    height, width = atlas.shape[:2]
    pixel_uv, expected, triangles = [], [], []
    for primitive, (indices, positions, _, uv) in zip(primitives, parts):
        kind = primitive["extras"]["textureEvidence"]
        if kind not in {"projected", "unobserved"}:
            raise ValueError("Expected projected or unobserved texture evidence.")
        is_projected = kind == "projected"
        if legacy_unobserved_v and not is_projected:
            uv[:, 1] = 1 - uv[:, 1]
        pixel_uv.append(uv[indices] * [width, height])
        expected.extend([is_projected] * len(indices))
        triangles.append(positions[indices])
    photo_face = np.array(expected, dtype=bool)
    coordinates = np.concatenate(pixel_uv)
    corners = np.floor(coordinates + 1e-5).astype(np.int32)
    tile = int(corners[0, 1, 0] - corners[0, 0, 0] + 2)
    origin = corners[:, 0] - 1
    if (tile < 4 or tile > 16 or not np.all(corners == origin[:, None] + [[1, 1], [tile - 1, 1], [1, tile - 1]])
            or np.any(origin < 0) or np.any(origin + tile > [width, height]) or np.any(origin % tile)
            or len(np.unique(origin, axis=0)) != len(origin)):
        raise ValueError("The GLB must have one nonoverlapping UV tile per triangle. Check the legacy V flag.")
    yy, xx = np.mgrid[:tile, :tile]
    rows, cols = origin[:, 1, None, None] + yy, origin[:, 0, None, None] + xx
    tiles = atlas[rows, cols]
    observed = (tiles[..., 3] >= 128) & photo_face[:, None, None]
    seeded = observed.any(axis=(1, 2))
    if not seeded.any():
        raise ValueError("No observed RGB samples found in the UV atlas.")
    points, inverse = np.unique(np.concatenate(triangles).reshape(-1, 3), axis=0, return_inverse=True)
    faces = inverse.reshape(-1, 3)
    edge_a, edge_b = face_graph(faces)
    vectors, centers, _ = face_vectors(points, faces)
    unit = vectors / np.linalg.norm(vectors, axis=1, keepdims=True)
    cost = np.linalg.norm(centers[edge_a] - centers[edge_b], axis=1)
    cost *= 1 + (1 - np.einsum("ij,ij->i", unit[edge_a], unit[edge_b])).clip(0, 2)
    graph = csr_matrix((np.tile(cost, 2), (np.r_[edge_a, edge_b], np.r_[edge_b, edge_a])),
                       shape=(len(faces), len(faces)))
    _, _, closest = dijkstra(graph, indices=np.flatnonzero(seeded), min_only=True, return_predecessors=True)
    if np.any(closest < 0):
        raise ValueError("A disconnected mesh component has no observed color.")
    seed_color = (tiles[..., :3] * observed[..., None]).sum(axis=(1, 2)) / observed.sum(axis=(1, 2)).clip(1)[:, None]
    color = seed_color[closest]
    # Smooth estimated colors across welded face edges while fixing the observed seeds.
    weights = graph.copy()
    weights.data = 1 / weights.data.clip(1e-8)
    row_total = np.asarray(weights.sum(axis=1)).ravel()
    for _ in range(12):
        proposal = (weights @ color) / row_total[:, None]
        color[~seeded] = .35 * color[~seeded] + .65 * proposal[~seeded]
    missing = ~observed
    inferred = color.round().clip(0, 255).astype(np.uint8)
    tiles[..., :3] = np.where(missing[..., None], inferred[:, None, None], tiles[..., :3])
    tiles[..., 3] = 255
    atlas[rows, cols] = tiles
    encoded = png(Image.fromarray(atlas))
    binary.extend(b"\0" * (-len(binary) % 4))
    document["bufferViews"].append({"buffer": 0, "byteOffset": len(binary), "byteLength": len(encoded)})
    binary.extend(encoded)
    image["bufferView"] = len(document["bufferViews"]) - 1
    material["alphaMode"] = "OPAQUE"
    fallback_ids = set()
    for primitive in primitives:
        if primitive["extras"]["textureEvidence"] == "unobserved":
            fallback_ids.add(primitive["material"])
            primitive["extras"]["colorSource"] = "estimated_from_connected_observed_surface"
    for index in fallback_ids:
        fallback = document["materials"][index]
        surface = fallback["pbrMetallicRoughness"]
        surface["baseColorFactor"] = [1, 1, 1, 1]
        surface["baseColorTexture"] = pbr["baseColorTexture"].copy()
        fallback["alphaMode"] = "OPAQUE"
        fallback.setdefault("extras", {})["colorSource"] = "estimated_from_connected_observed_surface"
    material.setdefault("extras", {})["atlasCompletion"] = "missing_color_estimated_from_connected_surface"
    return {"original_projected_faces": int(photo_face.sum()), "original_unobserved_faces": int((~photo_face).sum()),
            "rgb_samples_preserved": int(observed.sum()), "estimated_texels": int(missing.sum()),
            "legacy_unobserved_v_corrected": legacy_unobserved_v}, encoded


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--geometry", required=True, type=Path, help="Relaxed GLB with matching UVs and topology")
    parser.add_argument("--legacy-unobserved-v", action="store_true")
    parser.add_argument("--blender", required=True, type=Path)
    args = parser.parse_args()
    source, geometry = args.source.resolve(), args.geometry.resolve()
    output = args.output.resolve()
    if any(output / "model.glb" == path for path in (source, geometry)):
        parser.error("Choose a separate output directory.")
    document, binary = read_glb(source.read_bytes())
    candidate = geometry.read_bytes()
    metrics = {"source": str(source), "geometry_candidate_sha256": hashlib.sha256(candidate).hexdigest()}
    metrics["geometry"] = transfer_geometry(document, binary, candidate)
    metrics["atlas"], atlas = complete_atlas(document, binary, args.legacy_unobserved_v)
    output.mkdir(parents=True, exist_ok=True)
    (output / "model.glb").write_bytes(write_glb_bytes(document, binary))
    (output / "base-color.png").write_bytes(atlas)
    (output / "verification.json").write_text(json.dumps(metrics, indent=2) + "\n", encoding="utf-8")
    with (output / "blender.log").open("wb") as log:
        subprocess.run([str(args.blender), "-b", "-t", "4", "--factory-startup", "--python-exit-code", "2",
                        "--python", str(Path(__file__).with_name("core_mind_exports.py").resolve()),
                        "--", str(output), "--review-views", "--frame-from", str(source)],
                       stdout=log, stderr=subprocess.STDOUT, check=True)
    for name in ("mesh.obj", "render.png", "front.png", "side.png"):
        if not (output / name).stat().st_size:
            raise ValueError(f"Blender produced an empty {name}.")
    print(json.dumps(metrics, indent=2))


if __name__ == "__main__":
    main()
