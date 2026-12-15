import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';

const bytes=await readFile('web/public/object-uv-wasm/object_uv_wasm.wasm');
const {instance}=await WebAssembly.instantiate(bytes,{});
const wasm=instance.exports;
function put(data){const pointer=wasm.uv_alloc(data.length);assert.ok(pointer);new Uint8Array(wasm.memory.buffer,pointer,data.length).set(data);return pointer;}
function take(kind){const length=wasm.uv_output_len(kind);assert.ok(length);const pointer=wasm.uv_alloc(length);assert.ok(pointer);
  assert.equal(wasm.uv_output_copy(kind,pointer,length),0);const output=new Uint8Array(wasm.memory.buffer,pointer,length).slice();wasm.uv_dealloc(pointer,length);return output;}
const encoder=new TextEncoder();
// Tetrahedron mesh identical to the Rust unit fixture.
const vertices=new Float32Array([0,0,0, 1,0,0, 0,1,0, 0,0,1]);
const faces=new Uint32Array([0,2,1, 0,1,3, 0,3,2, 1,2,3]);
const rgba=new Uint8Array(4*4*4);
for(let i=0;i<rgba.length;i+=4)rgba.set([230,40,20,255],i);
const projection={horizontal:[1,0,0],vertical:[0,1,0],outward:[0,0,-1],horizontal_range:[-1,1],vertical_range:[-1,1]};
const meta=encoder.encode(JSON.stringify([{id:'synthetic',width:4,height:4,projection,offset:0,length:rgba.length}]));
const config=encoder.encode(JSON.stringify({tile_size:8,max_atlas_bytes:128*1024*1024}));
const vp=put(new Uint8Array(vertices.buffer)),fp=put(new Uint8Array(faces.buffer)),
  rp=put(rgba),mp=put(meta),cp=put(config);
assert.equal(wasm.uv_run(vp,vertices.byteLength,fp,faces.byteLength,0,0,rp,rgba.length,mp,meta.length,cp,config.length),0);
const report=JSON.parse(new TextDecoder().decode(take(0)));
assert.equal(report.face_count,4);assert.equal(report.geometry_fingerprint>0,true);
const uvs=take(1);assert.equal(uvs.length,4*3*2*4);
const png=take(2);assert.deepEqual([...png.slice(0,8)],[0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
const islands=JSON.parse(new TextDecoder().decode(take(3)));assert.equal(islands.length,4);
assert.ok(report.projected_faces>=1);assert.ok(report.unobserved_faces>=1);
assert.ok(islands.some(i=>i.source_view_id==='synthetic'));
// The compact browser path must retain UVs and integrity counts without serializing one JSON object per face.
assert.equal(wasm.uv_output_len(5),0);
const compact=encoder.encode(JSON.stringify({tile_size:8,max_atlas_bytes:128*1024*1024,compact_report:true,polish_seams:true,recheck_visibility:true,estimate_gaps:true}));
const compactPtr=put(compact);
assert.equal(wasm.uv_run(vp,vertices.byteLength,fp,faces.byteLength,0,0,rp,rgba.length,mp,meta.length,compactPtr,compact.length),0);
assert.deepEqual(take(1),uvs);
assert.equal(wasm.uv_output_len(3),0);
const compactReport=JSON.parse(new TextDecoder().decode(take(0)));
assert.equal(compactReport.integrity.island_count,4);
assert.equal(compactReport.integrity.out_of_bounds_uv_corners,0);
assert.equal(compactReport.seam_polish,null);
// The three hidden faces can inherit color but never qualify as projected.
assert.equal(compactReport.visibility_recheck.initial_unobserved,3);
assert.equal(compactReport.visibility_recheck.recovered,0);
assert.equal(compactReport.projected_faces,1);
assert.equal(compactReport.estimated_preview.inferred_faces,3);
assert.equal(compactReport.estimated_preview.remaining_blank,0);
assert.deepEqual(take(2),png);
const estimated=take(5);
assert.deepEqual(estimated.slice(0,8),png.slice(0,8));
assert.notDeepEqual(estimated,png);
wasm.uv_dealloc(compactPtr,compact.length);
const broken=new Uint32Array(faces);broken[0]=999;
const brokenPtr=put(new Uint8Array(broken.buffer));
assert.equal(wasm.uv_run(vp,vertices.byteLength,brokenPtr,broken.byteLength,0,0,rp,rgba.length,mp,meta.length,cp,config.length),1);
assert.match(new TextDecoder().decode(take(4)),/index outside mesh/);
wasm.uv_dealloc(brokenPtr,broken.byteLength);
// Error path: empty vertex buffer must fail cleanly.
wasm.uv_dealloc(vp,vertices.byteLength);wasm.uv_dealloc(fp,faces.byteLength);
wasm.uv_dealloc(rp,rgba.length);wasm.uv_dealloc(mp,meta.length);wasm.uv_dealloc(cp,config.length);
const bad=put(new Uint8Array(4));
assert.equal(wasm.uv_run(bad,4,bad,4,0,0,bad,4,bad,4,bad,4),1);
const err=new TextDecoder().decode(take(4));assert.ok(err.length>0);
wasm.uv_dealloc(bad,4);
console.log('PASS: direct UV WASM mesh+texture -> report, per-face UVs, atlas PNG and islands.',JSON.stringify({projected:report.projected_faces,unobserved:report.unobserved_faces,atlas:report.atlas_size}));
