import { ObjectGlbInspector } from './object-glb-inspector';
// @ts-expect-error JavaScript package without bundled declarations
import * as THREE from 'three';

describe('GLB surface inspection', () => {
  it('keeps geometry, UVs and source textures intact when switching views', () => {
    const inspector = new ObjectGlbInspector() as any;
    const texture = new THREE.Texture();
    const source = new THREE.MeshStandardMaterial({ map: texture, roughness: .4 });
    const geometry = new THREE.BoxGeometry();
    const uv = geometry.getAttribute('uv').array.slice();
    const mesh = new THREE.Mesh(geometry, [source, source]);
    inspector.model = new THREE.Group();
    inspector.scene = new THREE.Scene();
    inspector.model.add(mesh);
    const change = (value: string) => inspector.setSurfaceView({ target: { value } });
    change('unlit');
    expect(mesh.material[0].isMeshBasicMaterial).toBe(true);
    expect(mesh.material[0].map).toBe(texture);
    change('solid');
    expect(mesh.material[0].isMeshStandardMaterial).toBe(true);
    expect(mesh.material[0].map).toBeNull();
    change('normals');
    expect(mesh.material[0].isMeshNormalMaterial).toBe(true);
    change('textured');
    expect(mesh.material).toEqual([source, source]);
    expect(mesh.geometry).toBe(geometry);
    expect(geometry.getAttribute('uv').array).toEqual(uv);
    expect(source.map).toBe(texture);
    expect(inspector.previewMaterials.size).toBe(0);
    inspector.ngOnDestroy();
  });
});
