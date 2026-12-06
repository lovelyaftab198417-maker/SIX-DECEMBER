"""CPU glTF skin equation audit of saved two-joint bind and posed fixtures."""

import json
import mmap
import struct
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "outputs/step-13"


def load(path):
    with path.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
        length = struct.unpack_from("<I", data, 12)[0]
        doc = json.loads(data[20 : 20 + length])
        primitive = doc["meshes"][0]["primitives"][0]

        def read(index, dtype, columns):
            accessor = doc["accessors"][index]
            view = doc["bufferViews"][accessor["bufferView"]]
            return (
                np.frombuffer(
                    data,
                    dtype=dtype,
                    count=accessor["count"] * columns,
                    offset=28 + length + view["byteOffset"] + accessor.get("byteOffset", 0),
                )
                .reshape(-1, columns)
                .copy()
            )

        attributes = primitive["attributes"]
        return (
            doc,
            read(attributes["POSITION"], "<f4", 3),
            read(attributes["JOINTS_0"], "<u2", 4),
            read(attributes["WEIGHTS_0"], "<f4", 4),
            read(doc["skins"][0]["inverseBindMatrices"], "<f4", 16),
            read(primitive["indices"], "<u4", 1),
        )


def deformed(doc, positions, joints, weights, inverse_binds):
    nodes = doc["nodes"]
    skin_nodes = doc["skins"][0]["joints"]
    assert len(skin_nodes) == 2
    root, child = skin_nodes
    assert child in nodes[root]["children"]
    root_matrix = np.array(nodes[root]["matrix"], dtype=np.float64).reshape(4, 4).T
    child_local = np.array(nodes[child]["matrix"], dtype=np.float64).reshape(4, 4).T
    matrices = [root_matrix, root_matrix @ child_local]
    skin_matrices = [
        matrices[i] @ inverse_binds[i].astype(np.float64).reshape(4, 4).T for i in range(2)
    ]
    homogeneous = np.column_stack((positions.astype(np.float64), np.ones(len(positions))))
    output = np.zeros((len(positions), 3), np.float64)
    for slot in range(4):
        for joint in range(2):
            select = (joints[:, slot] == joint) & (weights[:, slot] > 0)
            if select.any():
                output[select] += (
                    weights[select, slot, None]
                    * (homogeneous[select] @ skin_matrices[joint].T)[:, :3]
                )
    return output


bind = load(OUT / "fractional-surface-weighted-bind-experimental.glb")
pose = load(OUT / "fractional-surface-weighted-pose-experimental.glb")
bind_doc, positions, joints, weights, inverse_binds, indices = bind
pose_doc, posed_positions, posed_joints, posed_weights, posed_inverse_binds, posed_indices = pose
assert np.array_equal(positions, posed_positions) and np.array_equal(indices, posed_indices)
assert np.array_equal(joints, posed_joints) and np.array_equal(weights, posed_weights)
assert np.array_equal(inverse_binds, posed_inverse_binds)
assert np.allclose(weights.sum(axis=1), 1, atol=1e-6) and joints.max() < 2
at_bind = deformed(bind_doc, positions, joints, weights, inverse_binds)
at_pose = deformed(pose_doc, positions, joints, weights, inverse_binds)
delta = at_pose - at_bind
expected_x = weights[:, 1].astype(np.float64) * 0.2
bind_error = float(np.max(np.abs(at_bind - positions)))
pose_x_error = float(np.max(np.abs(delta[:, 0] - expected_x)))
pose_yz_error = float(np.max(np.abs(delta[:, 1:])))
assert bind_error < 1e-6 and pose_x_error < 1e-6 and pose_yz_error < 1e-6
result = {
    "status": "cpu_skin_equation_pass",
    "vertices": len(positions),
    "triangles": len(indices) // 3,
    "joint_count": 2,
    "hierarchy": "root -> child",
    "binding": "weighted",
    "bind_position_max_abs_error": bind_error,
    "posed_x_max_abs_error": pose_x_error,
    "posed_yz_max_abs_error": pose_yz_error,
    "posed_max_x_displacement": float(delta[:, 0].max()),
    "vertices_with_nonzero_child_weight": int(np.count_nonzero(weights[:, 1])),
    "limitations": [
        "CPU evaluation of exported glTF skin matrices, not an interactive viewer deformation check.",
        "No animation clip or time-varying playback was tested.",
    ],
}
path = OUT / "fractional-surface-weighted-deformation-validation.json"
path.write_text(json.dumps(result, indent=2), encoding="utf-8")
print(json.dumps(result, indent=2))
