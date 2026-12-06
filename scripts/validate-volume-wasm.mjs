import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';

const bytes=await readFile('web/public/object-volume-wasm/object_volume_wasm.wasm');
const progress=[];const {instance}=await WebAssembly.instantiate(bytes,{env:{volume_progress:(percent)=>{progress.push(percent);return 1;}}});
const wasm=instance.exports;
function put(data){const pointer=wasm.volume_alloc(data.length);assert.ok(pointer);new Uint8Array(wasm.memory.buffer,pointer,data.length).set(data);return pointer;}
function take(kind){const length=wasm.volume_output_len(kind);assert.ok(length);const pointer=wasm.volume_alloc(length);assert.ok(pointer);
  assert.equal(wasm.volume_output_copy(kind,pointer,length),0);const output=new Uint8Array(wasm.memory.buffer,pointer,length).slice();wasm.volume_dealloc(pointer,length);return output;}
const encoder=new TextEncoder();const mask=Array.from({length:256},(_,i)=>{const x=i%16,y=i>>4;
  return x>=3&&x<13&&y>=3&&y<13&&!(x>=6&&x<9&&y>=6&&y<9)?255:0;});
const camera={origin:[0,0,2],right:[1,0,0],up:[0,1,0],forward:[0,0,-1],projection:'orthographic',
  scale_or_focal:[2,2],principal:[0,0]};
const view={id:'front',width:16,height:16,mask,camera};const config={dimensions:[16,16,16],bounds_min:[-1,-1,-1],
  bounds_max:[1,1,1],max_bytes:4*1024*1024,chunk_voxels:64,thickness:.92,front_adjust:0,back_adjust:0};
const v=encoder.encode(JSON.stringify([view])),c=encoder.encode(JSON.stringify(config));
const depth=new Float32Array(256).fill(1),validity=Uint8Array.from(mask,n=>n?255:0);
let vp=put(v),cp=put(c),dp=put(new Uint8Array(depth.buffer)),mp=put(validity);
assert.equal(wasm.volume_run(vp,v.length,cp,c.length,dp,depth.byteLength,mp,validity.length),0);
let metadata=JSON.parse(new TextDecoder().decode(take(0)));
assert.equal(metadata.method,'single_view');assert.equal(metadata.axis_order,'YXZ');
assert.equal(metadata.reprojection[0].iou,1);assert.equal(metadata.unknown_voxels+metadata.observed_empty_voxels+metadata.inferred_occupied_voxels,4096);
assert.equal(take(1).length,512);assert.equal(take(3).length,4096);assert.deepEqual([...take(2).slice(0,4)],[79,86,82,49]);
assert.deepEqual([...take(6)],mask);wasm.volume_dealloc(dp,depth.byteLength);wasm.volume_dealloc(mp,validity.length);
const side={...view,id:'side',camera:{...camera,origin:[2,0,0],right:[0,0,-1],forward:[-1,0,0]}};
wasm.volume_dealloc(vp,v.length);const two=encoder.encode(JSON.stringify([view,side]));vp=put(two);
assert.equal(wasm.volume_run(vp,two.length,cp,c.length,0,0,0,0),0);
metadata=JSON.parse(new TextDecoder().decode(take(0)));assert.equal(metadata.method,'visual_hull');
assert.equal(metadata.reprojection.length,2);assert.ok(metadata.occupied>0);
assert.ok(progress.includes(100));
wasm.volume_dealloc(vp,two.length);wasm.volume_dealloc(cp,c.length);
console.log('PASS: direct WASM single-view and visual-hull, projection, evidence, compressed RLE, and metadata.');
