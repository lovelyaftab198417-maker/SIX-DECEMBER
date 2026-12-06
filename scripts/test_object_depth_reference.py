import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

from object_depth_reference import generate_object_depth, import_height_map, export_depth


class DepthReferenceTests(unittest.TestCase):
    def test_convex_concave_disconnected_hole(self):
        mask = np.zeros((32, 32), np.uint8)
        cv2.circle(mask, (10, 10), 8, 255, -1)
        cv2.circle(mask, (10, 10), 2, 0, -1)
        mask[22:29, 22:29] = 255
        result = generate_object_depth(mask)
        self.assertEqual(result["metadata"]["units"], "relative_proxy")
        self.assertEqual(result["normalized"][10, 10], 0)
        self.assertGreater(result["normalized"][10, 15], 0)
        self.assertGreater(result["normalized"][24, 24], 0)
        self.assertEqual(np.count_nonzero(result["validity"]), np.count_nonzero(mask))

    def test_full_mask_thin_and_aspect(self):
        mask = np.full((2, 4), 255, np.uint8)
        result = generate_object_depth(mask, width=8, height=8)
        self.assertEqual(result["normalized"].shape, (8, 8))
        self.assertEqual(np.count_nonzero(result["validity"]), 32)
        self.assertEqual(result["normalized"][0, 0], 0)
        thin = np.zeros((9, 9), np.uint8)
        thin[4, :] = 255
        self.assertGreater(generate_object_depth(thin)["normalized"][4, 4], 0)

    def test_empty_invalid_memory_and_height(self):
        with self.assertRaises(ValueError):
            generate_object_depth(np.zeros((4, 4), np.uint8))
        mask = np.full((4, 4), 255, np.uint8)
        with self.assertRaises(MemoryError):
            generate_object_depth(mask, max_bytes=1)
        samples = np.full((4, 4), 32768, np.uint16)
        result = import_height_map(mask, samples)
        self.assertAlmostEqual(float(result["normalized"][0, 0]), 32768 / 65535, places=5)
        bad = np.full((4, 4), np.nan, np.float32)
        with self.assertRaises(ValueError):
            import_height_map(mask, bad)

    def test_16bit_png_round_trip(self):
        mask = np.zeros((16, 16), np.uint8)
        mask[2:14, 2:14] = 255
        result = generate_object_depth(mask)
        with tempfile.TemporaryDirectory() as folder:
            export_depth(result, folder)
            image = cv2.imread(str(Path(folder) / "object-depth-16bit.png"), cv2.IMREAD_UNCHANGED)
            self.assertEqual(image.dtype, np.uint16)
            self.assertEqual(image.shape, mask.shape)
            self.assertTrue(
                np.array_equal(image, np.rint(result["normalized"] * 65535).astype(np.uint16))
            )


if __name__ == "__main__":
    unittest.main()
