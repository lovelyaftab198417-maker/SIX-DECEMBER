"""Write a compact, indexed, untextured icosphere GLB (80 triangles)."""
import json
import math
import struct
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOUBLE = "--double" in sys.argv
OUT = ROOT / "outputs" / "sphere-test" / ("double-sphere.glb" if DOUBLE else "tiny-sphere.glb")
t = (1 + math.sqrt(5)) / 2
points = [(-1,t,0),(1,t,0),(-1,-t,0),(1,-t,0),(0,-1,t),(0,1,t),(0,-1,-t),(0,1,-t),(t,0,-1),(t,0,1),(-t,0,-1),(-t,0,1)]
vertices = [tuple(v / math.sqrt(sum(q*q for q in p)) for v in p) for p in points]
faces = [(0,11,5),(0,5,1),(0,1,7),(0,7,10),(0,10,11),(1,5,9),(5,11,4),(11,10,2),(10,7,6),(7,1,8),(3,9,4),(3,4,2),(3,2,6),(3,6,8),(3,8,9),(4,9,5),(2,4,11),(6,2,10),(8,6,7),(9,8,1)]
edge_midpoints = {}

def midpoint(a, b):
    edge = tuple(sorted((a, b)))
    if edge not in edge_midpoints:
        p = tuple((vertices[a][i] + vertices[b][i]) / 2 for i in range(3))
        length = math.sqrt(sum(x*x for x in p))
        edge_midpoints[edge] = len(vertices)
        vertices.append(tuple(x / length for x in p))
    return edge_midpoints[edge]

triangles = []
for a,b,c in faces:
    ab,bc,ca = midpoint(a,b),midpoint(b,c),midpoint(c,a)
    triangles.extend(((a,ab,ca),(b,bc,ab),(c,ca,bc),(ab,bc,ca)))

if DOUBLE:
    # Splitting one shared edge adds one vertex and two triangles. Spread
    # forty splits around the surface to reach 82 unique points, 160 faces.
    edges = sorted({tuple(sorted((a,b))) for face in triangles
                    for a,b in ((face[0],face[1]),(face[1],face[2]),(face[2],face[0]))})
    chosen = []
    endpoint_load = [0] * len(vertices)
    for _ in range(40):
        edge = min((e for e in edges if e not in chosen),
                   key=lambda e: (endpoint_load[e[0]] + endpoint_load[e[1]], e))
        chosen.append(edge)
        endpoint_load[edge[0]] += 1
        endpoint_load[edge[1]] += 1
    for a,b in chosen:
        p = tuple((vertices[a][q] + vertices[b][q]) / 2 for q in range(3))
        length = math.sqrt(sum(x*x for x in p))
        mid = len(vertices)
        vertices.append(tuple(x / length for x in p))
        updated = []
        for face in triangles:
            if a in face and b in face:
                k = next(q for q in range(3) if face[q] not in (a,b))
                c = face[k]
                # Keep the original triangle orientation on both halves.
                x,y,z = face
                if (x,y)==(a,b) or (y,z)==(a,b) or (z,x)==(a,b):
                    updated.extend(((a,mid,c),(mid,b,c)))
                else:
                    updated.extend(((b,mid,c),(mid,a,c)))
            else:
                updated.append(face)
        triangles = updated
    # Two duplicated indexed vertices are a geometric seam. They preserve
    # positions and winding while meeting the requested 84-vertex GLB count.
    for face_number, corner in ((0,0),(1,0)):
        face = list(triangles[face_number])
        vertices.append(vertices[face[corner]])
        face[corner] = len(vertices)-1
        triangles[face_number] = tuple(face)

positions = b"".join(struct.pack("<3f", *p) for p in vertices)
indices = b"".join(struct.pack("<3H", *face) for face in triangles)
binary = positions + indices
document = {
    "asset":{"version":"2.0"},
    "buffers":[{"byteLength":len(binary)}],
    "bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":len(positions),"target":34962},{"buffer":0,"byteOffset":len(positions),"byteLength":len(indices),"target":34963}],
    "accessors":[{"bufferView":0,"componentType":5126,"count":len(vertices),"type":"VEC3","min":[-1,-1,-1],"max":[1,1,1]},{"bufferView":1,"componentType":5123,"count":len(triangles)*3,"type":"SCALAR"}],
    "meshes":[{"primitives":[{"attributes":{"POSITION":0},"indices":1,"mode":4}]}],
    "nodes":[{"mesh":0}],"scenes":[{"nodes":[0]}],"scene":0,
}
json_chunk = json.dumps(document, separators=(",", ":")).encode()
json_chunk += b" " * (-len(json_chunk) % 4)
binary += b"\0" * (-len(binary) % 4)
glb = struct.pack("<4sII", b"glTF", 2, 12+8+len(json_chunk)+8+len(binary))
glb += struct.pack("<I4s", len(json_chunk), b"JSON") + json_chunk
glb += struct.pack("<I4s", len(binary), b"BIN\0") + binary
OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_bytes(glb)
print(f"{OUT}: {len(glb)} bytes, {len(vertices)} vertices, {len(triangles)} triangles")
