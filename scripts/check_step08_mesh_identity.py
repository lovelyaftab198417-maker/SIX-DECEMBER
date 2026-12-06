"""Reject a texture candidate whose face count differs from Step 7."""

import argparse
import json
import struct
from pathlib import Path


def ply_counts(path: Path) -> tuple[int, int]:
    with path.open("rb") as stream:
        header = stream.read(4096).split(b"end_header\n", 1)[0].decode("ascii")
    vertices = faces = None
    for line in header.splitlines():
        if line.startswith("element vertex "):
            vertices = int(line.rsplit(" ", 1)[1])
        if line.startswith("element face "):
            faces = int(line.rsplit(" ", 1)[1])
    if vertices is None or faces is None:
        raise ValueError("PLY vertex/face counts missing")
    return vertices, faces


def glb_counts(path: Path) -> tuple[int, int]:
    with path.open("rb") as stream:
        header = stream.read(20)
        magic, version, length, json_length, kind = struct.unpack("<4sIIII", header)
        if magic != b"glTF" or version != 2 or kind != 0x4E4F534A or length != path.stat().st_size:
            raise ValueError("Invalid GLB header")
        doc = json.loads(stream.read(json_length))
    vertices = faces = 0
    for mesh in doc["meshes"]:
        for primitive in mesh["primitives"]:
            vertices += doc["accessors"][primitive["attributes"]["POSITION"]]["count"]
            index_count = doc["accessors"][primitive["indices"]]["count"]
            if index_count % 3:
                raise ValueError("GLB contains non-triangle indices")
            faces += index_count // 3
    return vertices, faces


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("step7_ply", type=Path)
    parser.add_argument("texture_glb", type=Path)
    args = parser.parse_args()
    expected = ply_counts(args.step7_ply)
    actual = glb_counts(args.texture_glb)
    print(json.dumps({"step7_vertices_faces": expected, "glb_vertices_faces": actual,
                      "same_face_count": expected[1] == actual[1]}))
    return 0 if expected[1] == actual[1] else 1


if __name__ == "__main__":
    raise SystemExit(main())
