import subprocess
import tempfile
import unittest
from pathlib import Path

import numpy as np

from object_depth_reference import generate_object_depth


class CrossReferenceTests(unittest.TestCase):
    def test_wasm_matches_precise_opencv_edt(self):
        root = Path(__file__).resolve().parents[1]
        mask = np.zeros((16, 16), np.uint8)
        mask[2:14, 2:14] = 255
        mask[6:10, 6:10] = 0
        expected = generate_object_depth(mask, width=16, height=16, depth_scale=0.5, gamma=0.8)[
            "normalized"
        ]
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "wasm.f32"
            subprocess.run(
                ["node", "scripts/validate-depth-wasm.mjs", str(target)],
                cwd=root,
                check=True,
                capture_output=True,
                text=True,
            )
            actual = np.fromfile(target, dtype="<f4").reshape((16, 16))
        self.assertLess(float(np.max(np.abs(actual - expected))), 1e-6)


if __name__ == "__main__":
    unittest.main()
