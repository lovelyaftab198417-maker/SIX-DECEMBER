"""Compare input, recorded API/native result, GLB primitives and viewer-style count."""
import argparse
import json
import struct
from pathlib import Path

from PIL import Image

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('glb', type=Path)
    parser.add_argument('--report', type=Path)
    args = parser.parse_args()
    with args.glb.open('rb') as stream:
        header = stream.read(20)
        if len(header) < 20 or header[:4] != b'glTF' or struct.unpack_from('<I', header, 8)[0] != args.glb.stat().st_size:
            raise ValueError('Invalid GLB header or length')
        json_length = struct.unpack_from('<I', header, 12)[0]
        document = json.loads(stream.read(json_length))
    primitives = [p for m in document['meshes'] for p in m['primitives'] if p.get('mode', 4) == 4]
    counts = [document['accessors'][p.get('indices', p['attributes']['POSITION'])]['count'] // 3 for p in primitives]
    report = json.loads(args.report.read_text(encoding='utf-8')) if args.report else {}
    source = Path(report.get('source_folder', ''))
    input_views = []
    if source.is_dir():
        for path in sorted(source.glob('*.png')):
            with Image.open(path) as image:
                rgba = image.convert('RGBA')
                alpha = rgba.getchannel('A')
                input_views.append({'name':path.name,'size':image.size,'alpha_bounds':alpha.getbbox(),
                                    'opaque_pixels':sum(v >= 128 for v in alpha.tobytes())})
    measured = sum(counts)
    stated = report.get('faces')
    result = {'mode':report.get('mode'),'resolution':report.get('resolution',report.get('volume_resolution')),
              'input_views':input_views,'recorded_api_or_native_faces':stated,
              'glb_primitive_faces':counts,'glb_faces':measured,'viewer_index_count_equivalent':measured,
              'counts_agree':stated is None or int(stated) == measured,
              'material_alpha_modes':[m.get('alphaMode','OPAQUE') for m in document.get('materials',[])]}
    print(json.dumps(result,indent=2))
    if not result['counts_agree']:
        raise SystemExit('Recorded count differs from GLB')

if __name__ == '__main__':
    main()
