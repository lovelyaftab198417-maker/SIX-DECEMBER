"""Attach UV-aligned PBR atlas maps without rewriting mesh buffers.

RGB photos do not determine physical normals or roughness. Missing maps use an
explicit neutral normal and the existing material's constant roughness.
"""
import argparse
import io
import json
from pathlib import Path
import struct

from PIL import Image, UnidentifiedImageError

MAX_GLB = 256 * 1024 * 1024
MAX_MAP_PIXELS = 16_000_000


def read_glb(data):
    if len(data) < 28 or len(data) > MAX_GLB or struct.unpack_from('<4sII', data) != (b'glTF', 2, len(data)):
        raise ValueError('Expected a glTF 2.0 GLB of at most 256 MiB.')
    json_size, kind = struct.unpack_from('<I4s', data, 12)
    binary_header = 20 + json_size
    if kind != b'JSON' or json_size % 4 or binary_header + 8 > len(data):
        raise ValueError('Invalid GLB JSON chunk.')
    document = json.loads(data[20:binary_header])
    binary_size, kind = struct.unpack_from('<I4s', data, binary_header)
    if kind != b'BIN\0' or binary_header + 8 + binary_size != len(data):
        raise ValueError('Expected one embedded GLB binary chunk.')
    buffers = document.get('buffers', [])
    if len(buffers) != 1 or 'uri' in buffers[0] or not 0 <= buffers[0].get('byteLength', -1) <= binary_size:
        raise ValueError('Expected a single embedded buffer.')
    return document, bytearray(data[binary_header+8:])


def write_glb_bytes(document, binary):
    document['buffers'][0]['byteLength'] = len(binary)
    binary.extend(b'\0' * (-len(binary) % 4))
    encoded = json.dumps(document, separators=(',', ':'), allow_nan=False).encode()
    encoded += b' ' * (-len(encoded) % 4)
    total = 28 + len(encoded) + len(binary)
    if total > MAX_GLB:
        raise ValueError('Model exceeds 256 MiB.')
    return b''.join((struct.pack('<4sII', b'glTF', 2, total), struct.pack('<I4s', len(encoded), b'JSON'), encoded,
                     struct.pack('<I4s', len(binary), b'BIN\0'), binary))


def png(image):
    output = io.BytesIO()
    image.save(output, format='PNG')
    return output.getvalue()


def decode_map(raw, name, expected_size=None):
    try:
        with Image.open(io.BytesIO(raw)) as source:
            if source.format != 'PNG' or source.width * source.height > MAX_MAP_PIXELS:
                raise ValueError(f'{name} must be a PNG with at most 16 million pixels.')
            if expected_size and source.size not in {(1, 1), expected_size}:
                raise ValueError(f'{name} must match the base-color atlas size {expected_size[0]}×{expected_size[1]}, or be 1×1.')
            if name == 'Normal map' and source.mode not in {'RGB', 'RGBA'}:
                raise ValueError('Normal map must be an RGB/RGBA OpenGL tangent-space PNG.')
            if name == 'Roughness map':
                if source.mode in {'RGB', 'RGBA'}:
                    red, green, blue = source.convert('RGB').split()
                    if red.tobytes() != green.tobytes() or red.tobytes() != blue.tobytes():
                        raise ValueError('Roughness map must be grayscale, not an already packed ORM image.')
                elif source.mode not in {'L', 'LA'}:
                    raise ValueError('Roughness map must be an 8-bit grayscale PNG.')
                return source.convert('L')
            return source.convert('RGB')
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as exc:
        raise ValueError(f'{name} could not be decoded.') from exc


def apply_pbr_maps(data, normal=None, roughness=None, normal_strength=1.0, matte=False):
    if type(normal_strength) not in (int, float) or not 0 <= normal_strength <= 2:
        raise ValueError('Normal strength must be between 0 and 2.')
    document, binary = read_glb(data)
    materials = [material for material in document.get('materials', [])
                 if 'baseColorTexture' in material.get('pbrMetallicRoughness', {})]
    if not materials:
        raise ValueError('The model has no base-color texture atlas.')
    if any('normalTexture' in material or 'metallicRoughnessTexture' in material['pbrMetallicRoughness'] for material in materials):
        raise ValueError('Apply maps to the original reconstruction GLB, before PBR maps have been attached.')
    texture_ids = {material['pbrMetallicRoughness']['baseColorTexture']['index'] for material in materials}
    if len(texture_ids) != 1:
        raise ValueError('Expected one shared base-color atlas.')
    for mesh in document.get('meshes', []):
        for primitive in mesh.get('primitives', []):
            if document['materials'][primitive.get('material', 0)] in materials:
                if not {'NORMAL', 'TEXCOORD_0'} <= primitive.get('attributes', {}).keys():
                    raise ValueError('PBR mapping requires mesh normals and UV coordinates.')
    texture = document['textures'][next(iter(texture_ids))]
    image = document['images'][texture['source']]
    view = document['bufferViews'][image['bufferView']]
    start, length = view.get('byteOffset', 0), view['byteLength']
    if start < 0 or length < 0 or start + length > len(binary):
        raise ValueError('Invalid base-color image buffer range.')
    base_color = bytes(binary[start:start+length])
    with Image.open(io.BytesIO(base_color)) as source:
        atlas_size = source.size
    normal_image = decode_map(normal, 'Normal map', atlas_size) if normal else Image.new('RGB', (1, 1), (128, 128, 255))
    roughness_values = {material['pbrMetallicRoughness'].get('roughnessFactor', 1) for material in materials}
    if len(roughness_values) != 1:
        raise ValueError('Expected one roughness value for the shared atlas.')
    default_roughness = max(.94, next(iter(roughness_values))) if matte else next(iter(roughness_values))
    roughness_image = decode_map(roughness, 'Roughness map', atlas_size) if roughness else Image.new('L', (1, 1), round(default_roughness * 255))
    # glTF uses linear G=roughness and B=metallic. B=1 retains metallicFactor.
    packed = Image.merge('RGB', (Image.new('L', roughness_image.size, 255), roughness_image, Image.new('L', roughness_image.size, 255)))
    normal_png, roughness_png = png(normal_image), png(roughness_image)
    def attach(raw, name):
        binary.extend(b'\0' * (-len(binary) % 4))
        offset = len(binary)
        binary.extend(raw)
        document['bufferViews'].append({'buffer': 0, 'byteOffset': offset, 'byteLength': len(raw)})
        document['images'].append({'bufferView': len(document['bufferViews'])-1, 'mimeType': 'image/png', 'name': name})
        document['textures'].append({'source': len(document['images'])-1, 'sampler': texture.get('sampler', 0)})
        return len(document['textures'])-1
    if not document.get('samplers'):
        document['samplers'] = [{'magFilter': 9729, 'minFilter': 9729, 'wrapS': 33071, 'wrapT': 33071}]
    normal_id = attach(normal_png, 'Tangent-space normal (linear)')
    roughness_id = attach(png(packed), 'Roughness G / metallic multiplier B (linear)')
    for material in materials:
        pbr = material['pbrMetallicRoughness']
        if pbr['baseColorTexture'].get('texCoord', 0) != 0 or pbr['baseColorTexture'].get('extensions'):
            raise ValueError('Expected an untransformed UV0 atlas.')
        material['normalTexture'] = {'index': normal_id, 'texCoord': 0, 'scale': normal_strength if normal else 0}
        pbr['metallicRoughnessTexture'] = {'index': roughness_id, 'texCoord': 0}
        pbr['roughnessFactor'] = 1
        material.setdefault('extras', {})['pbrMapEvidence'] = {
            'normal': 'user_supplied_uv_atlas' if normal else 'neutral_default_no_added_detail',
            'roughness': 'user_supplied_uv_atlas' if roughness else 'constant_material_setting',
            'normalConvention': 'OpenGL_tangent_space_positive_Y',
            'geometryModified': False,
        }
    if matte:
        extension = 'KHR_materials_specular'
        for material in document['materials']:
            pbr = material.get('pbrMetallicRoughness', {})
            if pbr.get('metallicFactor', 1) >= .5:
                continue
            material.setdefault('extensions', {}).setdefault(extension, {'specularFactor': .4})
            if 'metallicRoughnessTexture' not in pbr:
                pbr['roughnessFactor'] = max(.94, pbr.get('roughnessFactor', 1))
        if any(extension in m.get('extensions', {}) for m in document['materials']):
            used = document.setdefault('extensionsUsed', [])
            if extension not in used:
                used.append(extension)
    glb = write_glb_bytes(document, binary)
    return glb, {'base-color.png': base_color, 'normal.png': normal_png, 'roughness.png': roughness_png}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('input', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--normal', type=Path)
    parser.add_argument('--roughness', type=Path)
    parser.add_argument('--normal-strength', type=float, default=1)
    args = parser.parse_args()
    if args.input.resolve() == args.output.resolve():
        parser.error('Choose a separate output GLB to preserve the original.')
    result, maps = apply_pbr_maps(args.input.read_bytes(), args.normal.read_bytes() if args.normal else None,
                                args.roughness.read_bytes() if args.roughness else None, args.normal_strength)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_bytes(result)
    for name, content in maps.items():
        args.output.with_name(f'{args.output.stem}-{name}').write_bytes(content)
    print(f'PBR GLB saved: {args.output}')


if __name__ == '__main__':
    main()
