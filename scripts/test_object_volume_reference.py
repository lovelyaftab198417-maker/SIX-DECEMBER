import tempfile
import unittest
from pathlib import Path

import numpy as np

from object_volume_reference import (
    Camera,
    View,
    reconstruct_object_volume,
    save_volume,
    visual_hull,
)

FRONT = Camera((0, 0, 2), (1, 0, 0), (0, 1, 0), (0, 0, -1))
SIDE = Camera((2, 0, 0), (0, 0, -1), (0, 1, 0), (-1, 0, 0))
TOP = Camera((0, 2, 0), (1, 0, 0), (0, 0, -1), (0, -1, 0))


class VolumeTests(unittest.TestCase):
    def test_single_view_holes_and_components(self):
        mask = np.zeros((16, 16), np.uint8)
        mask[2:11, 2:11] = 255
        mask[5:8, 5:8] = 0
        mask[12:14, 12:14] = 255
        volume, report = reconstruct_object_volume(mask, np.ones_like(mask, np.float32), 16, 12)
        np.testing.assert_array_equal(volume.any(axis=2), mask != 0)
        self.assertEqual(report["reprojection"]["front"], 1.0)
        self.assertFalse(volume[6, 6].any())
        self.assertTrue(volume[12, 12].any())
        self.assertTrue(report["inferred_geometry"])

    def test_visual_hull_cube_sphere_cylinder_and_irregular(self):
        box = np.zeros((16, 16), np.uint8)
        box[3:13, 3:13] = 255
        for shape in (
            box,
            np.where(
                (np.indices((16, 16))[0] - 7.5) ** 2 + (np.indices((16, 16))[1] - 7.5) ** 2 < 36,
                255,
                0,
            ).astype(np.uint8),
        ):
            volume, report = visual_hull(
                [View("front", shape, FRONT), View("side", shape, SIDE)], (16, 16, 16)
            )
            self.assertGreater(volume.sum(), 0)
            self.assertLess(volume.sum(), volume.size)
            self.assertGreater(report["reprojection"]["front"], 0.8)
        top = np.full((16, 16), 255, np.uint8)
        cylinder, _ = visual_hull([View("front", box, FRONT), View("top", top, TOP)], (16, 16, 16))
        self.assertGreater(cylinder.sum(), 0)
        irregular = box.copy()
        irregular[3:7, 3:7] = 0
        hollow, _ = visual_hull(
            [View("front", irregular, FRONT), View("side", box, SIDE)], (16, 16, 16)
        )
        self.assertFalse(hollow[4, 4].any())

    def test_invalid_and_budget(self):
        mask = np.ones((8, 8), np.uint8) * 255
        with self.assertRaises(ValueError):
            reconstruct_object_volume(mask, np.ones((7, 8), np.float32))
        with self.assertRaises(MemoryError):
            reconstruct_object_volume(
                mask, np.ones((8, 8), np.float32), 256, 96, memory_budget_mib=1
            )
        with self.assertRaises(ValueError):
            visual_hull([View("one", mask, FRONT)], (8, 8, 8))
        with self.assertRaises(ValueError):
            visual_hull(
                [
                    View("one", mask, FRONT),
                    View("two", mask, Camera((0, 0, 0), (2, 0, 0), (0, 1, 0), (0, 0, 1))),
                ],
                (8, 8, 8),
            )
        with self.assertRaises(RuntimeError):
            reconstruct_object_volume(
                mask, np.ones((8, 8), np.float32), 8, 8, progress=lambda _: False
            )

    def test_save_round_trip(self):
        mask = np.ones((8, 8), np.uint8) * 255
        volume, report = reconstruct_object_volume(mask, np.ones((8, 8), np.float32), 8, 8)
        with tempfile.TemporaryDirectory() as directory:
            save_volume(volume, report, Path(directory))
            with np.load(Path(directory) / "object-volume.npz", allow_pickle=False) as data:
                np.testing.assert_array_equal(data["occupancy"], volume)
            self.assertTrue((Path(directory) / "object-volume-front.png").is_file())

    def test_perspective_and_inconsistent_calibration(self):
        mask = np.zeros((16, 16), np.uint8)
        mask[3:13, 3:13] = 255
        perspective = Camera(
            (0, 0, 2), (1, 0, 0), (0, 1, 0), (0, 0, -1), "perspective", (16, 16), (8, 8)
        )
        volume, report = visual_hull(
            [View("front", mask, perspective), View("side", mask, SIDE)], (16, 16, 16)
        )
        self.assertGreater(volume.sum(), 0)
        self.assertIn("front", report["reprojection"])
        displaced = Camera((100, 0, 2), (1, 0, 0), (0, 1, 0), (0, 0, -1))
        with self.assertRaisesRegex(ValueError, "consistent"):
            visual_hull(
                [View("front", mask, FRONT), View("displaced", mask, displaced)], (16, 16, 16)
            )

    def test_rejects_reflected_camera_frame(self):
        reflected = Camera(
            (0, 0, 2), (1, 0, 0), (0, 1, 0), (0, 0, 1), "orthographic", (2, 2), (0, 0)
        )
        with self.assertRaisesRegex(ValueError, "right-handed"):
            reflected.validate()

    def test_thin_structure(self):
        mask = np.zeros((16, 16), np.uint8)
        mask[2:14, 7] = 255
        volume, _ = reconstruct_object_volume(mask, np.ones_like(mask, np.float32), 16, 8)
        np.testing.assert_array_equal(volume.any(axis=2), mask != 0)


if __name__ == "__main__":
    unittest.main()
