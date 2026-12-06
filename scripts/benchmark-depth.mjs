import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const size=Number(process.argv[2]??512);if(![512,1024,1536].includes(size))throw Error('Use 512, 1024 or 1536');
const folder=path.resolve('web/public/object-depth-wasm');
const wasm=await import(pathToFileURL(path.join(folder,'object_depth_wasm.js')).href);
await wasm.default(await readFile(path.join(folder,'object_depth_wasm_bg.wasm')));
const n=size*size,rgba=new Uint8Array(n*4),binary=new Uint8Array(n),soft=new Uint8Array(n),ids=new Uint32Array(n);
for(let y=0;y<size;y++)for(let x=0;x<size;x++){const i=y*size+x;
  const inside=x>size/8&&x<size*7/8&&y>size/8&&y<size*7/8&&!(x>size*3/8&&x<size*5/8&&y>size*3/8&&y<size*5/8);
  if(inside){rgba[4*i]=120;rgba[4*i+3]=200;binary[i]=255;soft[i]=200;ids[i]=x<size/2?1:2;}}
const before=process.memoryUsage().rss,started=performance.now();
const result=new wasm.BrowserDepth(rgba,binary,soft,ids,size,size,size,size,0.5,0.8,0,1,false,160_000_000,undefined,()=>true);
const elapsedMs=performance.now()-started;const normalized=result.normalized_f32(),valid=result.validity_u8();
assert.equal(normalized.length,n);assert(normalized.every((value,i)=>valid[i]!==0?value>=0&&value<=1:value===0));
const after=process.memoryUsage().rss,peak=process.resourceUsage().maxRSS*1024;
console.log(JSON.stringify({size,elapsedMs:Number(elapsedMs.toFixed(2)),inputBytes:rgba.byteLength+binary.byteLength+soft.byteLength+ids.byteLength,
  outputBytes:normalized.byteLength+valid.byteLength,rssBeforeBytes:before,rssAfterBytes:after,peakProcessRssBytes:peak,
  peakAboveBeforeBytes:Math.max(0,peak-before),validPixels:valid.filter(Boolean).length}));result.free();
