"""Orthographic z-buffer diagnostic preview from an existing GLB, without source-photo substitution."""

import argparse
import json
import mmap
import struct
import time
from pathlib import Path

import cv2
import numpy as np


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("glb", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--width", type=int, default=640)
    parser.add_argument("--height", type=int, default=960)
    parser.add_argument("--source", type=Path)
    parser.add_argument("--direct-uv", action="store_true", help="Texture uses direct photo UVs, without per-face atlas tiles")
    parser.add_argument("--uv-origin", choices=("top", "bottom"), default="top",
                        help="glTF uses top; bottom reproduces the historical atlas diagnostic")
    parser.add_argument("--source-y-half", type=float, default=1.5)
    parser.add_argument("--view", choices=("front", "side", "back"), default="front")
    args = parser.parse_args()
    if args.source and args.view != "front":
        parser.error("--source comparison is available only for the front view")
    started = time.perf_counter()
    source = cv2.imread(str(args.source), cv2.IMREAD_UNCHANGED) if args.source else None
    if args.source and (source is None or source.shape[2] != 4):
        raise ValueError("Diagnostic source must be an RGBA PNG")
    comparison = {
        "compared": 0,
        "large_color_difference": 0,
        "source_opaque_atlas_empty": 0,
        "source_opaque_atlas_low_alpha": 0,
        "empty_texel_local_histogram": [0] * 16,
        "empty_in_other_chart": 0,
    }
    with args.glb.open("rb") as stream:
        data = mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ)
        if data[:4] != b"glTF" or struct.unpack_from("<I", data, 8)[0] != len(data):
            raise ValueError("Invalid GLB header")
        json_size = struct.unpack_from("<I", data, 12)[0]
        doc = json.loads(data[20 : 20 + json_size])
        offset = 28 + json_size

        def accessor(index, columns):
            a = doc["accessors"][index]
            v = doc["bufferViews"][a["bufferView"]]
            dtype = {5125: "<u4", 5123: "<u2", 5126: "<f4"}[a["componentType"]]
            return np.frombuffer(
                data,
                dtype=dtype,
                count=a["count"] * columns,
                offset=offset + v.get("byteOffset", 0) + a.get("byteOffset", 0),
            ).reshape(-1, columns)

        image_info = doc["images"][0]
        view = doc["bufferViews"][image_info["bufferView"]]
        encoded = np.frombuffer(
            data, np.uint8, count=view["byteLength"], offset=offset + view["byteOffset"]
        )
        atlas = cv2.imdecode(encoded, cv2.IMREAD_UNCHANGED)
        if atlas is None or atlas.shape[2] != 4:
            raise ValueError("Embedded PNG must be RGBA")
        primitives = doc["meshes"][0]["primitives"]
        first_uv = accessor(primitives[0]["attributes"]["TEXCOORD_0"], 2)
        tile_size = round(abs(float(first_uv[1, 0] - first_uv[0, 0])) * atlas.shape[1]) + 2
        if not args.direct_uv and not 4 <= tile_size <= 128:
            raise ValueError("Invalid inferred atlas tile size")
        comparison["tile_size"] = None if args.direct_uv else tile_size
        comparison["empty_texel_local_histogram"] = [] if args.direct_uv else [0] * (tile_size * tile_size)
        positions = [accessor(p["attributes"]["POSITION"], 3) for p in primitives]
        low = np.min([p.min(axis=0) for p in positions], axis=0)
        high = np.max([p.max(axis=0) for p in positions], axis=0)
        horizontal_axis = 2 if args.view == "side" else 0
        horizontal_sign = -1 if args.view in ("side", "back") else 1
        depth_axis = 0 if args.view == "side" else 2
        depth_sign = -1 if args.view == "back" else 1
        scale = min((args.width - 36) / (high[horizontal_axis] - low[horizontal_axis]), (args.height - 36) / (high[1] - low[1]))
        center = (low + high) / 2
        output = np.zeros((args.height, args.width, 4), np.uint8)
        # Front/side/back use +Z/+X/-Z outward respectively.
        zbuffer = np.full((args.height, args.width), -np.inf, np.float32)
        drawn = 0
        for part_id, primitive in enumerate(primitives):
            xyz = positions[part_id]
            material = doc["materials"][primitive["material"]]
            pbr = material.get("pbrMetallicRoughness", {})
            textured = "baseColorTexture" in pbr
            factor = pbr.get("baseColorFactor", [1, 1, 1, 1])
            base = np.array(factor[2::-1])  # OpenCV output is BGR.
            srgb = np.where(base <= 0.0031308, 12.92 * base, 1.055 * base ** (1 / 2.4) - 0.055)
            solid_color = np.rint(np.append(srgb, factor[3]) * 255).astype(np.uint8)
            xy = np.column_stack(
                (
                    horizontal_sign * (xyz[:, horizontal_axis] - center[horizontal_axis]) * scale + args.width / 2,
                    (center[1] - xyz[:, 1]) * scale + args.height / 2,
                )
            )
            uv = accessor(primitive["attributes"]["TEXCOORD_0"], 2)
            if args.uv_origin == "bottom":
                uv = uv.copy()
                uv[:, 1] = 1 - uv[:, 1]
            indices = accessor(primitive["indices"], 1).reshape(-1, 3)
            for ids in indices:
                tri = xy[ids]
                left = max(0, int(np.floor(tri[:, 0].min())))
                top = max(0, int(np.floor(tri[:, 1].min())))
                right = min(args.width - 1, int(np.ceil(tri[:, 0].max())))
                bottom = min(args.height - 1, int(np.ceil(tri[:, 1].max())))
                if left > right or top > bottom:
                    continue
                (x0, y0), (x1, y1), (x2, y2) = tri
                det = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2)
                if abs(det) < 1e-9:
                    continue
                yy, xx = np.mgrid[top : bottom + 1, left : right + 1]
                px, py = xx + 0.5, yy + 0.5
                w0 = ((y1 - y2) * (px - x2) + (x2 - x1) * (py - y2)) / det
                w1 = ((y2 - y0) * (px - x2) + (x0 - x2) * (py - y2)) / det
                w2 = 1 - w0 - w1
                inside = (w0 >= -1e-6) & (w1 >= -1e-6) & (w2 >= -1e-6)
                if not inside.any():
                    continue
                z = depth_sign * (w0 * xyz[ids[0], depth_axis] + w1 * xyz[ids[1], depth_axis] + w2 * xyz[ids[2], depth_axis])
                region = zbuffer[top : bottom + 1, left : right + 1]
                visible = inside & (z > region)
                if not visible.any():
                    continue
                if textured:
                    texture_uv = (
                        w0[..., None] * uv[ids[0]]
                        + w1[..., None] * uv[ids[1]]
                        + w2[..., None] * uv[ids[2]]
                    )
                    # glTF UVs are normalized texel-center coordinates. Nearest
                    # sampling selects floor(u*size), not round(u*(size-1)).
                    tx = np.clip(
                        np.floor(texture_uv[..., 0] * atlas.shape[1]).astype(np.int32),
                        0,
                        atlas.shape[1] - 1,
                    )
                    ty = np.clip(
                        np.floor(texture_uv[..., 1] * atlas.shape[0]).astype(np.int32),
                        0,
                        atlas.shape[0] - 1,
                    )
                    colors = atlas[ty, tx]
                    if source is not None:
                        wx0 = w0 * xyz[ids[0], 0] + w1 * xyz[ids[1], 0] + w2 * xyz[ids[2], 0]
                        wy0 = w0 * xyz[ids[0], 1] + w1 * xyz[ids[1], 1] + w2 * xyz[ids[2], 1]
                        sx0 = np.clip(
                            np.rint((wx0 + 1.0) / 2.0 * (source.shape[1] - 1)).astype(np.int32),
                            0,
                            source.shape[1] - 1,
                        )
                        sy0 = np.clip(
                            np.rint((args.source_y_half - wy0) / (2 * args.source_y_half) * (source.shape[0] - 1)).astype(np.int32),
                            0,
                            source.shape[0] - 1,
                        )
                        source_opaque = visible & (source[sy0, sx0, 3] > 128)
                        empty = source_opaque & (colors[..., 3] == 0)
                        comparison["source_opaque_atlas_empty"] += int(empty.sum())
                        if empty.any() and not args.direct_uv:
                            slots = (ty[empty] % tile_size) * tile_size + (tx[empty] % tile_size)
                            counts = np.bincount(slots, minlength=tile_size * tile_size)
                            comparison["empty_texel_local_histogram"] = [
                                int(a + b)
                                for a, b in zip(comparison["empty_texel_local_histogram"], counts)
                            ]
                            origin_x = int(np.floor(uv[ids[0], 0] * atlas.shape[1])) - 1
                            origin_y = int(np.floor(uv[ids[0], 1] * atlas.shape[0])) - 1
                            comparison["empty_in_other_chart"] += int(
                                (
                                    (tx[empty] // tile_size != origin_x // tile_size)
                                    | (ty[empty] // tile_size != origin_y // tile_size)
                                ).sum()
                            )
                        comparison["source_opaque_atlas_low_alpha"] += int(
                            (source_opaque & (colors[..., 3] < 128)).sum()
                        )
                    visible &= colors[..., 3] > 0
                else:
                    colors = None
                if not visible.any():
                    continue
                patch = output[top : bottom + 1, left : right + 1]
                if colors is None:
                    patch[visible] = solid_color
                else:
                    patch[visible] = colors[visible]
                    if source is not None:
                        wx = w0 * xyz[ids[0], 0] + w1 * xyz[ids[1], 0] + w2 * xyz[ids[2], 0]
                        wy = w0 * xyz[ids[0], 1] + w1 * xyz[ids[1], 1] + w2 * xyz[ids[2], 1]
                        # The local front-view manifest uses [-1,1] by [-1.5,1.5].
                        sx = np.clip(
                            np.rint((wx + 1.0) / 2.0 * (source.shape[1] - 1)).astype(np.int32),
                            0,
                            source.shape[1] - 1,
                        )
                        sy = np.clip(
                            np.rint((args.source_y_half - wy) / (2 * args.source_y_half) * (source.shape[0] - 1)).astype(np.int32),
                            0,
                            source.shape[0] - 1,
                        )
                        valid_source = visible & (source[sy, sx, 3] > 128)
                        comparison["compared"] += int(valid_source.sum())
                        comparison["large_color_difference"] += int(
                            (
                                valid_source
                                & (
                                    np.max(
                                        np.abs(
                                            colors[:, :, :3].astype(np.int16)
                                            - source[sy, sx, :3].astype(np.int16)
                                        ),
                                        axis=2,
                                    )
                                    > 80
                                )
                            ).sum()
                        )
                region[visible] = z[visible]
                drawn += 1
        args.output.parent.mkdir(parents=True, exist_ok=True)
        if not cv2.imwrite(str(args.output), output):
            raise IOError("Preview PNG write failed")
        print(
            json.dumps(
                {
                    "preview": str(args.output),
                    "glb": str(args.glb),
                    "view": args.view,
                    "size": [args.width, args.height],
                    "rasterized_triangles": drawn,
                    "visible_pixels": int(np.count_nonzero(output[..., 3])),
                    "render_ms": round((time.perf_counter() - started) * 1000, 2),
                    "source_comparison": comparison if source is not None else None,
                    "note": "Software orthographic diagnostic preview; simplified lighting and nearest atlas sampling.",
                }
            )
        )


if __name__ == "__main__":
    main()
