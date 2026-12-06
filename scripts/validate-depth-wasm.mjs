import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const root=path.resolve('web/public/object-depth-wasm');
const wasm=await import(pathToFileURL(path.join(root,'object_depth_wasm.js')).href);
await wasm.default(await readFile(path.join(root,'object_depth_wasm_bg.wasm')));
const w=16,h=16,n=w*h,rgba=new Uint8Array(n*4),binary=new Uint8Array(n),soft=new Uint8Array(n),ids=new Uint32Array(n);
for(let y=2;y<14;y++)for(let x=2;x<14;x++){if(x>=6&&x<10&&y>=6&&y<10)continue;
  const i=y*w+x;rgba[i*4]=180;rgba[i*4+3]=200;binary[i]=255;soft[i]=200;ids[i]=1;}
const depth=new wasm.BrowserDepth(rgba,binary,soft,ids,w,h,w,h,0.5,0.8,0,1,false,1_000_000,undefined,()=>true);
const normalized=depth.normalized_f32(),valid=depth.validity_u8();
if(process.argv[2])await writeFile(process.argv[2],Buffer.from(normalized.buffer,normalized.byteOffset,normalized.byteLength));
assert.equal(valid[8*w+8],0);assert.equal(normalized[8*w+8],0);
assert(normalized.every((value,i)=>Number.isFinite(value)&&value>=0&&value<=1&&(valid[i]!==0||value===0)));
depth.correct(3,3,0.25);assert.equal(depth.normalized_f32()[3*w+3],0.25);
depth.adjust_segment(1,0.1,2);assert.equal(depth.normalized_f32()[8*w+8],0);
const png16=depth.png16();
assert.equal(Buffer.from(png16).subarray(0,8).toString('hex'),'89504e470d0a1a0a');
assert.equal(png16[24],16); // IHDR bit depth
const f32=depth.scaled_f32_le_bytes();assert.equal(f32.length,n*4);
assert.equal(new DataView(f32.buffer,f32.byteOffset).getFloat32((8*w+8)*4,true),0);
assert.equal(depth.validity_png()[24],8);
const imported=wasm.BrowserDepth.fromHeightPng(rgba,binary,soft,ids,png16,w,h,w,h,0.5,false,1_000_000);
assert.equal(JSON.parse(imported.metadata_json()).method,'height_map_u16');
assert(Math.abs(imported.normalized_f32()[3*w+3]-depth.normalized_f32()[3*w+3])<1/65535);
const raw=new Float32Array(n);raw.fill(0.5);raw[0]=0.25;
const importedF32=wasm.BrowserDepth.fromHeightF32(rgba,binary,soft,ids,raw,undefined,w,h,w,h,0.5,false,1_000_000);
assert.equal(JSON.parse(importedF32.metadata_json()).method,'height_map_f32');
assert.equal(importedF32.normalized_f32()[3*w+3],0.5);assert.equal(importedF32.normalized_f32()[0],0);
console.log(JSON.stringify({result:'PASS',method:JSON.parse(depth.metadata_json()).method,validPixels:valid.filter(Boolean).length,
  png16Bytes:png16.length,f32Bytes:f32.length}));depth.free();imported.free();importedF32.free();
