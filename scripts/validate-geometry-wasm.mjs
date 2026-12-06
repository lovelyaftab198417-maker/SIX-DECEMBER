import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const wasmBytes=await readFile('web/public/object-geometry-wasm/object_geometry_wasm.wasm');
const events=[];let cancel=false;const {instance}=await WebAssembly.instantiate(wasmBytes,{env:{geometry_progress:(p)=>{events.push(p);return cancel?0:1;}}});
const wasm=instance.exports;
function put(data){const ptr=wasm.geometry_alloc(data.length);assert.ok(ptr);new Uint8Array(wasm.memory.buffer,ptr,data.length).set(data);return ptr;}
function take(kind){const len=wasm.geometry_output_len(kind);assert.ok(len);const ptr=wasm.geometry_alloc(len);assert.ok(ptr);
  assert.equal(wasm.geometry_output_copy(kind,ptr,len),0);const data=new Uint8Array(wasm.memory.buffer,ptr,len).slice();wasm.geometry_dealloc(ptr,len);return data;}
const dims=[16,16,16],n=dims.reduce((a,b)=>a*b,1),bits=new Uint8Array(n/8);
for(let y=4;y<12;y++)for(let x=4;x<12;x++)for(let z=4;z<12;z++){const i=(y*16+x)*16+z;bits[i>>3]|=1<<(i&7);}
const metadata={method:'single_view',axis_order:'YXZ',coordinate_system:'right_handed_x_right_y_up_z_depth_image_top_left',
  dimensions:dims,bounds_min:[-1,-1,-1],bounds_max:[1,1,1],occupied:512,observed_views:['front'],
  inferred_geometry:true,observed_empty_voxels:0,inferred_occupied_voxels:512,unknown_voxels:0,
  reprojection:[],estimated_peak_bytes:0,elapsed_ms:0,limitations:[]};
const config={max_bytes:64*1024*1024,max_vertices:100000,max_faces:200000};const encoder=new TextEncoder();
const m=encoder.encode(JSON.stringify(metadata)),c=encoder.encode(JSON.stringify(config));
const bp=put(bits),mp=put(m),cp=put(c);assert.equal(wasm.geometry_run(bp,bits.length,mp,m.length,cp,c.length),0);
const report=JSON.parse(new TextDecoder().decode(take(0)));assert.ok(report.validation.valid);assert.equal(report.observed_faces,0);
const positions=take(1),indices=take(2),normals=take(3);
assert.equal(positions.length,report.vertices*12);assert.equal(indices.length,report.faces*12);assert.equal(normals.length,positions.length);
assert.ok(events.includes(100));
const p=new Float32Array(positions.buffer),f=new Uint32Array(indices.buffer),normal=new Float32Array(normals.buffer);
assert.ok(p.every(Number.isFinite));assert.ok(normal.every(Number.isFinite));assert.ok(f.every(i=>i<report.vertices));
for(const quality of ['balanced','high_quality']){
  const bytes=encoder.encode(JSON.stringify({...config,quality})),ptr=put(bytes);
  assert.equal(wasm.geometry_run(bp,bits.length,mp,m.length,ptr,bytes.length),0);
  const improved=JSON.parse(new TextDecoder().decode(take(0)));
  assert.equal(improved.quality,quality);assert.ok(improved.validation.valid);
  assert.equal(improved.validation.connected_components,report.validation.connected_components);
  const volumeChange=Math.abs(improved.validation.signed_volume/report.validation.signed_volume-1);
  assert.ok(volumeChange<.05,`${quality} volume changed ${volumeChange}`);
  wasm.geometry_dealloc(ptr,bytes.length);
}
const low=encoder.encode(JSON.stringify({...config,max_bytes:1})),lp=put(low);
assert.equal(wasm.geometry_run(bp,bits.length,mp,m.length,lp,low.length),1);
assert.equal(JSON.parse(new TextDecoder().decode(take(4))).code,'memory_limit');wasm.geometry_dealloc(lp,low.length);
cancel=true;assert.equal(wasm.geometry_run(bp,bits.length,mp,m.length,cp,c.length),1);
assert.equal(JSON.parse(new TextDecoder().decode(take(4))).code,'cancelled');
wasm.geometry_dealloc(bp,bits.length);wasm.geometry_dealloc(mp,m.length);wasm.geometry_dealloc(cp,c.length);
console.log(`PASS: direct geometry WASM ${report.vertices} vertices, ${report.faces} faces, typed arrays, validation and progress.`);
