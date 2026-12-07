import io
import json
import struct
import unittest

from PIL import Image
from core_mind_materials import apply_pbr_maps, decode_map, png, read_glb


def fixture():
    binary = bytearray(struct.pack('<24f', *([0., 0., 0., 1., 0., 0., 0., 1., 0.] + [0., 0., 1.] * 3 + [0., 0., 1., 0., 0., 1.])))
    atlas = png(Image.new('RGBA', (4, 8), (200, 70, 30, 255)))
    offset = len(binary)
    binary.extend(atlas)
    document = {'asset': {'version': '2.0', 'extras': {'evidence': 'test'}},
                'buffers': [{'byteLength': len(binary)}],
                'bufferViews': [{'buffer': 0, 'byteOffset': 0, 'byteLength': offset},
                                {'buffer': 0, 'byteOffset': offset, 'byteLength': len(atlas)}],
                'images': [{'bufferView': 1, 'mimeType': 'image/png'}], 'textures': [{'source': 0}],
                'materials': [{'pbrMetallicRoughness': {'baseColorTexture': {'index': 0}, 'roughnessFactor': .6, 'metallicFactor': .2}},
                              {'pbrMetallicRoughness': {'baseColorFactor': [.5, .5, .5, 1]}}],
                'meshes': [{'primitives': [{'material': 0, 'attributes': {'NORMAL': 1, 'POSITION': 0, 'TEXCOORD_0': 2}}]}]}
    encoded = json.dumps(document).encode()
    encoded += b' ' * (-len(encoded) % 4)
    binary.extend(b'\0' * (-len(binary) % 4))
    return struct.pack('<4sII', b'glTF', 2, 28+len(encoded)+len(binary)) + struct.pack('<I4s', len(encoded), b'JSON') + encoded + struct.pack('<I4s', len(binary), b'BIN\0') + binary


class PbrMaps(unittest.TestCase):
    def image_for_texture(self, doc, binary, index):
        image = doc['images'][doc['textures'][index]['source']]
        view = doc['bufferViews'][image['bufferView']]
        return Image.open(io.BytesIO(binary[view['byteOffset']:view['byteOffset']+view['byteLength']]))

    def test_defaults_are_explicit_and_geometry_is_unchanged(self):
        original = fixture()
        before, binary = read_glb(original)
        result, maps = apply_pbr_maps(original)
        after, changed = read_glb(result)
        self.assertEqual(changed[:len(binary)], binary)
        self.assertEqual(after['meshes'], before['meshes'])
        self.assertEqual(after['asset'], before['asset'])
        self.assertEqual(after['materials'][1], before['materials'][1])
        material = after['materials'][0]
        self.assertEqual(material['normalTexture']['scale'], 0)
        self.assertEqual(material['extras']['pbrMapEvidence']['normal'], 'neutral_default_no_added_detail')
        self.assertEqual(set(maps), {'base-color.png', 'normal.png', 'roughness.png'})

    def test_supplied_maps_keep_orientation_and_pack_roughness_in_green(self):
        normal = Image.new('RGB', (4, 8), (128, 128, 255))
        normal.putpixel((0, 0), (160, 120, 240))
        roughness = Image.new('L', (4, 8), 73)
        roughness.putpixel((0, 0), 220)
        result, _ = apply_pbr_maps(fixture(), png(normal), png(roughness), .75)
        doc, binary = read_glb(result)
        mat = doc['materials'][0]
        self.assertEqual(mat['normalTexture']['scale'], .75)
        with self.image_for_texture(doc, binary, mat['normalTexture']['index']) as image:
            self.assertEqual(image.tobytes(), normal.tobytes())
        pbr = mat['pbrMetallicRoughness']
        self.assertEqual(pbr['roughnessFactor'], 1)
        self.assertEqual(pbr['metallicFactor'], .2)
        with self.image_for_texture(doc, binary, pbr['metallicRoughnessTexture']['index']) as image:
            self.assertEqual(image.getpixel((0, 0)), (255, 220, 255))
            self.assertEqual(image.getpixel((3, 7)), (255, 73, 255))

    def test_misaligned_maps_and_invalid_inputs_are_rejected(self):
        for raw, name in [(png(Image.new('RGB', (2, 2))), 'Normal map'),
                          (png(Image.new('L', (4, 8))), 'Normal map'),
                          (png(Image.new('RGB', (4, 8), (0, 100, 0))), 'Roughness map')]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                decode_map(raw, name, (4, 8))
        with self.assertRaises(ValueError):
            apply_pbr_maps(fixture(), normal_strength=float('nan'))
        with self.assertRaises(ValueError):
            read_glb(b'not a GLB')
        result, _ = apply_pbr_maps(fixture())
        with self.assertRaises(ValueError):
            apply_pbr_maps(result)


if __name__ == '__main__':
    unittest.main(verbosity=2)
