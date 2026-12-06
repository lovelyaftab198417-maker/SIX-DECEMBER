"""Independent sampled piecewise-trilinear links for two Step 07-H.6 fixtures.

Angular samples are numerical evidence, not a certified topology proof.
"""

import json
import math
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path("outputs/step-07")


def analyze(seed, shape):
    data = json.loads((ROOT / f"cube-multicell-trace-{seed}-{shape}.json").read_text())
    nx, ny, nz = data["field_shape_xyz"]
    values = data["scalar_values_xyz_linear"]

    def node(x, y, z):
        return values[(z * ny + y) * nx + x]

    def trilinear(x, y, z):
        ix, iy, iz = math.floor(x), math.floor(y), math.floor(z)
        tx, ty, tz = x - ix, y - iy, z - iz
        return sum(
            node(ix + dx, iy + dy, iz + dz)
            * (tx if dx else 1 - tx)
            * (ty if dy else 1 - ty)
            * (tz if dz else 1 - tz)
            for dx in (0, 1)
            for dy in (0, 1)
            for dz in (0, 1)
        )

    faces = data["faces"]
    vertices = data["vertices"]
    incidence = Counter(
        tuple(sorted((a, b)))
        for face in faces
        for a, b in ((face[0], face[1]), (face[1], face[2]), (face[2], face[0]))
    )
    bad_edges = [
        {"vertices": list(edge), "count": count} for edge, count in incidence.items() if count != 2
    ]
    for entry in bad_edges:
        a, b = [vertices[i] for i in entry["vertices"]]
        center = [((a[i] + b[i]) / 2 + 1) * 2 + 1 for i in range(3)]
        entry["sampled_midpoint_scalar"] = trilinear(*center)
        tangent = [b[i] - a[i] for i in range(3)]
        length = math.sqrt(sum(v * v for v in tangent))
        tangent = [v / length for v in tangent]
        reference = [0, 0, 1] if abs(tangent[2]) < 0.8 else [0, 1, 0]
        first = [
            tangent[1] * reference[2] - tangent[2] * reference[1],
            tangent[2] * reference[0] - tangent[0] * reference[2],
            tangent[0] * reference[1] - tangent[1] * reference[0],
        ]
        norm = math.sqrt(sum(v * v for v in first))
        first = [v / norm for v in first]
        second = [
            tangent[1] * first[2] - tangent[2] * first[1],
            tangent[2] * first[0] - tangent[0] * first[2],
            tangent[0] * first[1] - tangent[1] * first[0],
        ]
        signs = []
        for i in range(720):
            angle = 2 * math.pi * i / 720
            point = [
                center[axis]
                + 0.02 * (math.cos(angle) * first[axis] + math.sin(angle) * second[axis])
                for axis in range(3)
            ]
            signs.append(trilinear(*point) > 0)
        entry["sampled_circle_sign_transitions"] = sum(
            signs[i] != signs[(i + 1) % len(signs)] for i in range(len(signs))
        )
        entry["sampled_circle_positive"] = sum(signs)
    zero_vertices = []
    for zero in data["zero_nodes"]:
        matches = [i for i, point in enumerate(vertices) if point == zero["world_xyz"]]
        links = []
        for vertex_id in matches:
            graph = defaultdict(set)
            for face in faces:
                if vertex_id in face:
                    other = [i for i in face if i != vertex_id]
                    if len(other) == 2:
                        graph[other[0]].add(other[1])
                        graph[other[1]].add(other[0])
            remaining = set(graph)
            components = 0
            while remaining:
                components += 1
                stack = [remaining.pop()]
                while stack:
                    for neighbor in graph[stack.pop()]:
                        if neighbor in remaining:
                            remaining.remove(neighbor)
                            stack.append(neighbor)
            links.append(
                {
                    "vertex_id": vertex_id,
                    "link_components": components,
                    "link_degrees": dict(Counter(len(v) for v in graph.values())),
                }
            )
        zero_vertices.append(
            {
                "grid_xyz": zero["grid_xyz"],
                "node_id": zero["node_id"],
                "world_xyz": zero["world_xyz"],
                "mesh_vertex_ids": matches,
                "vertex_links": links,
            }
        )

    # At a zero corner, sample the sign on a small closed sphere. Multiple
    # positive patches are evidence of a disconnected local upper link.
    sphere = None
    if shape == 0:
        cx, cy, cz = data["zero_nodes"][0]["grid_xyz"]
        rows, cols, radius = 64, 128, 0.05
        signs = []
        for row in range(rows):
            phi = math.pi * (row + 0.5) / rows
            signs.append(
                [
                    trilinear(
                        cx + radius * math.sin(phi) * math.cos(2 * math.pi * col / cols),
                        cy + radius * math.sin(phi) * math.sin(2 * math.pi * col / cols),
                        cz + radius * math.cos(phi),
                    )
                    > 0
                    for col in range(cols)
                ]
            )

        def patch_sizes(wanted):
            remaining = {(r, c) for r in range(rows) for c in range(cols) if signs[r][c] == wanted}
            patches = []
            while remaining:
                stack = [remaining.pop()]
                area = 0
                while stack:
                    r, c = stack.pop()
                    area += 1
                    for neighbor in (
                        (r - 1, c),
                        (r + 1, c),
                        (r, (c - 1) % cols),
                        (r, (c + 1) % cols),
                    ):
                        if neighbor in remaining:
                            remaining.remove(neighbor)
                            stack.append(neighbor)
                patches.append(area)
            return sorted(patches, reverse=True)

        sphere = {
            "radius_grid_units": radius,
            "positive_patch_sizes": patch_sizes(True),
            "negative_patch_sizes": patch_sizes(False),
            "samples": rows * cols,
        }

    circle = None
    if shape == 1:
        cx, cy, cz = data["zero_nodes"][0]["grid_xyz"]
        signs = [
            trilinear(
                cx + 0.5,
                cy + 0.05 * math.cos(2 * math.pi * i / 720),
                cz + 0.05 * math.sin(2 * math.pi * i / 720),
            )
            > 0
            for i in range(720)
        ]
        transitions = sum(signs[i] != signs[(i + 1) % len(signs)] for i in range(len(signs)))
        circle = {
            "radius_grid_units": 0.05,
            "sign_transitions": transitions,
            "positive_samples": sum(signs),
            "samples": len(signs),
        }

    return {
        "seed": seed,
        "shape": shape,
        "field_shape_xyz": data["field_shape_xyz"],
        "zero_vertices": zero_vertices,
        "bad_edges": bad_edges,
        "bad_edge_count": len(bad_edges),
        "sampled_sphere_link": sphere,
        "sampled_edge_cross_section": circle,
        "limitations": "Finite angular sampling is not a certified topological proof.",
    }


if __name__ == "__main__":
    result = {"fixtures": [analyze(2, 0), analyze(2, 1), analyze(7, 3)]}
    (ROOT / "cube-multicell-zero-local-analysis.json").write_text(
        json.dumps(result, indent=2) + "\n"
    )
    for item in result["fixtures"]:
        print(
            f"shape={item['shape']} bad_edges={item['bad_edge_count']} "
            f"sphere={item['sampled_sphere_link']} circle={item['sampled_edge_cross_section']}"
        )
