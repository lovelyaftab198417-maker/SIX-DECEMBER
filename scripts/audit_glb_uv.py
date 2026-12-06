"""Audit projected GLB chart bounds and linear-filter alpha at triangle samples."""
import argparse
import json
import struct
from pathlib import Path

import cv2
import numpy as np


def audit(path: Path) -> dict:
    with path.open('rb') as stream:
        header = stream.read(20)
        if header[:4] != b'glTF' or struct.unpack_from('<I', header, 8)[0] != path.stat().st_size:
            raise ValueError('Invalid GLB')
        json_size = struct.unpack_from('<I', header, 12)[0]
        document = json.loads(stream.read(json_size))
        binary_start = 28 + json_size

        def accessor(index: int) -> np.ndarray:
            item = document['accessors'][index]
            view = document['bufferViews'][item['bufferView']]
            dtype = {5126: '<f4', 5125: '<u4', 5123: '<u2'}[item['componentType']]
            columns = {'VEC2': 2, 'SCALAR': 1}[item['type']]
            stream.seek(binary_start + view.get('byteOffset', 0) + item.get('byteOffset', 0))
            return np.frombuffer(stream.read(item['count'] * columns * np.dtype(dtype).itemsize), dtype=dtype).reshape(-1, columns)

        image_view = document['bufferViews'][document['images'][0]['bufferView']]
        stream.seek(binary_start + image_view.get('byteOffset', 0))
        atlas = cv2.imdecode(np.frombuffer(stream.read(image_view['byteLength']), np.uint8), cv2.IMREAD_UNCHANGED)
        if atlas is None or atlas.shape[2] != 4:
            raise ValueError('Expected embedded RGBA atlas')
        height, width = atlas.shape[:2]
        primitives = [p for mesh in document['meshes'] for p in mesh['primitives']
                      if p.get('extras', {}).get('textureEvidence') == 'projected']
        if not primitives:
            raise ValueError('Expected projected geometry in the quality GLB')
        corners = []
        for primitive in primitives:
            uv = accessor(primitive['attributes']['TEXCOORD_0'])
            indices = accessor(primitive['indices']).reshape(-1, 3)
            corners.append(uv[indices])
        # glTF (0, 0) addresses the top-left of the embedded PNG.
        xy = np.concatenate(corners) * [width, height] - 0.5
        # Production quality mode has one 6x6 chart per source face.
        tile = 6
        low = np.floor(xy.min(axis=1) / tile).astype(np.int32)
        high = np.floor(xy.max(axis=1) / tile).astype(np.int32)
        crossing = int(np.any(low != high, axis=1).sum())
        unique = len(np.unique(low[:, 1] * ((width + tile - 1) // tile) + low[:, 0]))

        samples = {}
        for label, weights in [('corners', None), ('centers', [1/3] * 3),
                               ('edge_01', [0.5, 0.5, 0]), ('edge_12', [0, 0.5, 0.5]),
                               ('edge_20', [0.5, 0, 0.5])]:
            points = xy.reshape(-1, 2) if weights is None else np.einsum('fcd,c->fd', xy, weights)
            x0 = np.floor(points[:, 0]).astype(np.int32)
            y0 = np.floor(points[:, 1]).astype(np.int32)
            fx, fy = points[:, 0] - x0, points[:, 1] - y0
            alpha = np.zeros(len(points), dtype=np.float64)
            for dx, dy, weight in [(0, 0, (1-fx)*(1-fy)), (1, 0, fx*(1-fy)),
                                   (0, 1, (1-fx)*fy), (1, 1, fx*fy)]:
                xx = np.clip(x0 + dx, 0, width - 1)
                yy = np.clip(y0 + dy, 0, height - 1)
                alpha += atlas[yy, xx, 3] * weight
            samples[label] = {'count': len(points), 'alpha_below_254': int((alpha < 254).sum()),
                              'alpha_below_128': int((alpha < 128).sum()), 'minimum_alpha': float(alpha.min())}

    alpha = atlas[:, :, 3]
    return {'glb': str(path), 'projected_faces': len(xy), 'atlas_size': [width, height],
            'samplers': document.get('samplers', []), 'alpha_zero': int((alpha == 0).sum()),
            'alpha_partial': int(((alpha > 0) & (alpha < 255)).sum()),
            'faces_crossing_tile': crossing, 'distinct_projected_tiles': unique,
            'linear_alpha_samples': samples}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('glb', type=Path)
    parser.add_argument('--output', type=Path)
    arguments = parser.parse_args()
    report = audit(arguments.glb)
    print(json.dumps(report, indent=2))
    if arguments.output:
        arguments.output.parent.mkdir(parents=True, exist_ok=True)
        arguments.output.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
