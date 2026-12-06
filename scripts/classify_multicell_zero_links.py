"""Sample local strictly-positive links in every unresolved zero-field fixture.

Finite sphere/circle sampling is evidence only, not a certified topology proof.
"""

import json
import math
from pathlib import Path

ROOT = Path("outputs/step-07")
source = json.loads((ROOT / "cube-multicell-zero-diagnostic.json").read_text())


def sampler(item):
    nx, ny, nz = item["field_shape_xyz"]
    values = item["scalar_values_xyz_linear"]

    def node(x, y, z):
        return values[(z * ny + y) * nx + x]

    def value(x, y, z):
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

    return value


def patches(signs):
    rows, cols = len(signs), len(signs[0])
    sizes = []
    for wanted in (True, False):
        remaining = {(r, c) for r in range(rows) for c in range(cols) if signs[r][c] == wanted}
        groups = []
        while remaining:
            stack = [remaining.pop()]
            count = 0
            while stack:
                r, c = stack.pop()
                count += 1
                for neighbor in ((r - 1, c), (r + 1, c), (r, (c - 1) % cols), (r, (c + 1) % cols)):
                    if neighbor in remaining:
                        remaining.remove(neighbor)
                        stack.append(neighbor)
            groups.append(count)
        sizes.append(sorted(groups, reverse=True))
    return sizes


def classify(item):
    value = sampler(item)
    nodes = [entry["grid_xyz"] for entry in item["zero_nodes"]]
    sphere = []
    for x, y, z in nodes:
        rows, cols, radius = 32, 64, 0.04
        signs = []
        for row in range(rows):
            phi = math.pi * (row + 0.5) / rows
            signs.append(
                [
                    value(
                        x + radius * math.sin(phi) * math.cos(2 * math.pi * col / cols),
                        y + radius * math.sin(phi) * math.sin(2 * math.pi * col / cols),
                        z + radius * math.cos(phi),
                    )
                    > 0
                    for col in range(cols)
                ]
            )
        positive, negative = patches(signs)
        sphere.append(
            {
                "grid_xyz": [x, y, z],
                "positive_patch_sizes": positive,
                "negative_patch_sizes": negative,
            }
        )
    edges = []
    for i, a in enumerate(nodes):
        for b in nodes[i + 1 :]:
            if sum(abs(a[axis] - b[axis]) for axis in range(3)) != 1:
                continue
            axis = next(axis for axis in range(3) if a[axis] != b[axis])
            transverse = [component for component in range(3) if component != axis]
            center = [(a[component] + b[component]) / 2 for component in range(3)]
            signs = []
            for i in range(360):
                angle = 2 * math.pi * i / 360
                point = center.copy()
                point[transverse[0]] += 0.04 * math.cos(angle)
                point[transverse[1]] += 0.04 * math.sin(angle)
                signs.append(value(*point) > 0)
            transitions = sum(signs[i] != signs[(i + 1) % len(signs)] for i in range(len(signs)))
            edges.append({"node_a": a, "node_b": b, "sign_transitions": transitions})
    signal = any(
        len(entry["positive_patch_sizes"]) > 1 or len(entry["negative_patch_sizes"]) > 1
        for entry in sphere
    ) or any(entry["sign_transitions"] >= 4 for entry in edges)
    return {
        "seed": item["seed"],
        "shape": item["shape"],
        "zero_nodes": nodes,
        "sampled_spheres": sphere,
        "sampled_edges": edges,
        "multi_sheet_signal": signal,
    }


if __name__ == "__main__":
    # Signed-zero pairs have equal topology and scalar values; retain one of each.
    unique = [item for item in source["unresolved"] if not item["signed_zero"]]
    cases = [classify(item) for item in unique]
    result = {
        "unique_unresolved_fields": len(cases),
        "sampled_multi_sheet_signal_count": sum(item["multi_sheet_signal"] for item in cases),
        "no_sampled_signal_count": sum(not item["multi_sheet_signal"] for item in cases),
        "cases": cases,
        "limitations": [
            "Angular resolution is finite and may miss narrow links or exact tangencies.",
            "A multi-sheet signal supports, but does not certify, scalar-field singularity.",
            "No signal does not prove the extractor is at fault.",
        ],
    }
    (ROOT / "cube-multicell-zero-all-links.json").write_text(json.dumps(result, indent=2) + "\n")
    print(
        "unique=",
        len(cases),
        "multi_sheet_signal=",
        result["sampled_multi_sheet_signal_count"],
        "no_signal=",
        result["no_sampled_signal_count"],
    )
