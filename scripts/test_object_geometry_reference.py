import json
import tempfile
import unittest
from pathlib import Path

import numpy as np

from object_geometry_reference import (
    extract_geometry,
    front_silhouette_iou,
    load_volume,
    save_geometry,
)


class GeometryTests(unittest.TestCase):
    def test_cube_reference(self):
        volume = np.zeros((32, 32, 32), bool)
        volume[8:24, 8:24, 8:24] = True
        vertices, faces, normals, report = extract_geometry(
            volume, bounds_min=(0, 0, 0), bounds_max=(32, 32, 32)
        )
        self.assertEqual((len(vertices), len(faces)), (1536, 3068))
        self.assertTrue(report["validation"]["valid"])
        self.assertAlmostEqual(report["validation"]["signed_volume"], 4072.6666667, places=4)
        self.assertEqual(normals.shape, vertices.shape)

    def test_single_sphere_and_hollow(self):
        single = np.zeros((8, 8, 8), bool)
        single[4, 4, 4] = True
        self.assertTrue(extract_geometry(single)[3]["validation"]["watertight"])
        yy, xx, zz = np.indices((24, 24, 24))
        r = (xx - 11.5) ** 2 + (yy - 11.5) ** 2 + (zz - 11.5) ** 2
        for volume in (r < 9**2, (r < 9**2) & (r > 4**2)):
            report = extract_geometry(volume)[3]
            self.assertTrue(report["validation"]["valid"])
            self.assertGreater(report["faces"], 0)

    def test_disconnected_thin_and_boundary(self):
        disconnected = np.zeros((16, 16, 16), bool)
        disconnected[1:4, 1:4, 1:4] = 1
        disconnected[12:15, 12:15, 12:15] = 1
        self.assertEqual(extract_geometry(disconnected)[3]["validation"]["connected_components"], 2)
        thin = np.zeros((16, 16, 16), bool)
        thin[1:15, 7, 7] = 1
        self.assertTrue(extract_geometry(thin)[3]["validation"]["valid"])
        edge = np.zeros((8, 8, 8), bool)
        edge[:3, :3, :3] = 1
        self.assertTrue(extract_geometry(edge)[3]["validation"]["watertight"])

    def test_spacing_limits_cancel_and_invalid(self):
        volume = np.zeros((8, 8, 8), bool)
        volume[2:6, 2:6, 2:6] = 1
        vertices, _, _, report = extract_geometry(
            volume, bounds_min=(-2, -1, -0.5), bounds_max=(2, 3, 0.5)
        )
        self.assertEqual(report["spacing_xyz"], [0.5, 0.5, 0.125])
        self.assertTrue(np.all(np.isfinite(vertices)))
        with self.assertRaises(MemoryError):
            extract_geometry(volume, memory_budget_mib=1)
        with self.assertRaises(RuntimeError):
            extract_geometry(volume, progress=lambda _: False)
        with self.assertRaises(ValueError):
            extract_geometry(np.zeros((8, 8, 8), bool))
        with self.assertRaises(ValueError):
            extract_geometry(np.full((8, 8, 8), 2, np.uint8))
        with self.assertRaises(ValueError):
            extract_geometry(volume, bounds_max=(float("nan"), 1, 1))

    def test_ambiguous_and_source_schema(self):
        volume = np.zeros((8, 8, 8), bool)
        volume[2, 2, 2] = 1
        volume[3, 3, 3] = 1
        report = extract_geometry(volume)[3]
        if report["validation"]["valid"]:
            self.assertTrue(report["validation"]["watertight"])
            self.assertEqual(report["validation"]["nonmanifold_vertices"], 0)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            np.savez_compressed(
                path / "input.npz",
                occupancy=volume,
                axis_order="ZYX",
                method="test",
                voxel_size=1.0,
            )
            (path / "report.json").write_text(
                json.dumps(
                    {
                        "axis_order": "ZYX",
                        "shape_yxz": list(volume.shape),
                        "method": "test",
                        "occupied": 2,
                    }
                )
            )
            with self.assertRaises(ValueError):
                load_volume(path / "input.npz", path / "report.json")

    def test_exports_and_actual_step06(self):
        base = Path("outputs/step-06")
        volume, source = load_volume(base / "object-volume.npz", base / "object-volume-report.json")
        self.assertEqual(source["occupied"], int(volume.sum()))
        vertices, faces, normals, report = extract_geometry(volume)
        self.assertTrue(report["validation"]["valid"])
        self.assertGreater(front_silhouette_iou(vertices, faces, volume.any(axis=2)), 0.95)
        with tempfile.TemporaryDirectory() as directory:
            save_geometry(vertices, faces, normals, report, Path(directory))
            self.assertTrue((Path(directory) / "object-geometry.ply").is_file())
            with np.load(Path(directory) / "object-geometry.npz", allow_pickle=False) as data:
                self.assertEqual(data["faces"].shape, faces.shape)

    def test_user_reference_volume_matches_supplied_geometry_counts(self):
        base = Path("core-mind/references")
        volume, _ = load_volume(
            base / "step-06-user-volume.npz", base / "step-06-object-volume-report.json"
        )
        vertices, faces, _, report = extract_geometry(volume)
        self.assertEqual((len(vertices), len(faces)), (131048, 262092))
        self.assertTrue(report["validation"]["valid"])


if __name__ == "__main__":
    unittest.main()
