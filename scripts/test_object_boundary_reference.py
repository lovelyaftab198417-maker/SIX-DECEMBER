import unittest

import numpy as np

from object_boundary_reference import extract_boundaries, to_svg


class BoundaryReferenceTests(unittest.TestCase):
    def fixture(self, mask, ids=None):
        height, width = mask.shape
        rgba = np.zeros((height, width, 4), np.uint8)
        rgba[:, :, 3] = mask
        return rgba, mask, mask.copy(), ids if ids is not None else (mask != 0).astype(np.uint32)

    def test_nested_holes_and_disconnected_regions(self):
        mask = np.zeros((48, 48), np.uint8)
        mask[2:40, 2:40] = 255
        mask[8:34, 8:34] = 0
        mask[13:29, 13:29] = 255
        mask[42:46, 42:46] = 255
        result = extract_boundaries(*self.fixture(mask), epsilon=0)
        self.assertTrue(any(b["depth"] == 2 for b in result["boundaries"] if b["segment_id"] == 0))
        self.assertTrue(any(b["is_hole"] for b in result["boundaries"]))
        self.assertIn('fill-rule="evenodd"', to_svg(result))

    def test_thin_structure_uses_accuracy_gate(self):
        mask = np.zeros((64, 64), np.uint8)
        mask[31, 2:62] = 255
        mask[2:62, 31] = 255
        result = extract_boundaries(*self.fixture(mask), epsilon=12)
        self.assertGreaterEqual(result["object_iou"], result["reference_original_iou"])

    def test_segment_ids_and_transparent_edges(self):
        mask = np.zeros((16, 16), np.uint8)
        mask[2:8, 2:8] = 128
        mask[10:14, 10:14] = 255
        ids = np.zeros((16, 16), np.uint32)
        ids[2:8, 2:8] = 1
        ids[10:14, 10:14] = 2
        result = extract_boundaries(*self.fixture(mask, ids))
        self.assertEqual({b["segment_id"] for b in result["boundaries"]}, {0, 1, 2})

    def test_invalid_inputs(self):
        mask = np.zeros((8, 8), np.uint8)
        args = list(self.fixture(mask))
        args[3] = args[3][:7]
        with self.assertRaises(ValueError):
            extract_boundaries(*args)


if __name__ == "__main__":
    unittest.main()
