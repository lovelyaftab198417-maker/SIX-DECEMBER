import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';
import {pathToFileURL} from 'node:url';
import path from 'node:path';

const folder=path.resolve('web/public/object-boundary-wasm');
const wasm=await import(pathToFileURL(path.join(folder,'object_boundary_wasm.js')).href);
await wasm.default(await readFile(path.join(folder,'object_boundary_wasm_bg.wasm')));
const segmentFolder=path.resolve('web/public/object-segment-wasm');
const segmentWasm=await import(pathToFileURL(path.join(segmentFolder,'object_segment_wasm.js')).href);
await segmentWasm.default(await readFile(path.join(segmentFolder,'object_segment_wasm_bg.wasm')));
for(const size of [512,1024]){
  const n=size*size,rgba=new Uint8Array(n*4),binary=new Uint8Array(n),soft=new Uint8Array(n),ids=new Uint32Array(n);
  for(let y=0;y<size;y++)for(let x=0;x<size;x++){
    const i=y*size+x;const outer=x>size/8&&x<size*7/8&&y>size/8&&y<size*7/8;
    const hole=x>size*3/8&&x<size*5/8&&y>size*3/8&&y<size*5/8;
    if(outer&&!hole){rgba[4*i]=220;rgba[4*i+3]=200;binary[i]=255;soft[i]=200;ids[i]=x<size/2?1:2;}
  }
  const before=process.memoryUsage(),start=performance.now();
  const result=new wasm.BrowserBoundary(rgba,binary,soft,ids,size,size,1,0.99,160_000_000,()=>true);
  const elapsed=performance.now()-start,after=process.memoryUsage();const data=JSON.parse(result.json());
  assert(data.object_iou>=0.99);assert(data.boundaries.length>=3);
  console.log(JSON.stringify({size,boundaries:data.boundaries.length,iou:data.object_iou,points:data.original_point_count,
    optimizedPoints:data.optimized_point_count,inputBytes:rgba.byteLength+binary.byteLength+soft.byteLength+ids.byteLength,
    elapsedMs:Number(elapsed.toFixed(2)),rssDeltaBytes:after.rss-before.rss}));result.free();
  const segmentation=new segmentWasm.BrowserSegmentation(rgba,binary,soft,size,size,true,4,6,8,true,1,0n,160_000_000,()=>true);
  const advancedIds=segmentation.segment_map_u32();segmentation.free();
  const advancedBefore=process.memoryUsage(),advancedStart=performance.now();
  const advanced=new wasm.BrowserBoundary(rgba,binary,soft,advancedIds,size,size,1,0.99,160_000_000,()=>true);
  const advancedElapsed=performance.now()-advancedStart,advancedAfter=process.memoryUsage();const advancedData=JSON.parse(advanced.json());
  assert(advancedData.object_iou>=0.99);
  console.log(JSON.stringify({size,mode:'advanced-segment-map',boundaries:advancedData.boundaries.length,iou:advancedData.object_iou,
    elapsedMs:Number(advancedElapsed.toFixed(2)),rssDeltaBytes:advancedAfter.rss-advancedBefore.rss}));advanced.free();
}
