import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';
import {pathToFileURL} from 'node:url';
import path from 'node:path';

const folder=path.resolve('web/public/object-segment-wasm');
const wasm=await import(pathToFileURL(path.join(folder,'object_segment_wasm.js')).href);
await wasm.default(await readFile(path.join(folder,'object_segment_wasm_bg.wasm')));
for(const size of [512,1024]){
  const pixels=size*size,rgba=new Uint8Array(pixels*4),binary=new Uint8Array(pixels),soft=new Uint8Array(pixels);
  for(let y=0;y<size;y++)for(let x=0;x<size;x++){
    const i=y*size+x;if(x>size/8&&x<size*7/8&&y>size/8&&y<size*7/8&&!(x>size*3/8&&x<size*5/8&&y>size*3/8&&y<size*5/8)){
      rgba[4*i]=x<size/2?220:20;rgba[4*i+1]=30;rgba[4*i+2]=x<size/2?30:220;rgba[4*i+3]=200;
      binary[i]=255;soft[i]=200;
    }
  }
  for(const advanced of [false,true]){
    const memoryBefore=process.memoryUsage(),start=performance.now();
    const result=new wasm.BrowserSegmentation(rgba,binary,soft,size,size,advanced,4,6,16,true,1,0n,160_000_000,()=>true);
    result.validate();const duration=performance.now()-start,memoryAfter=process.memoryUsage();
    const map=result.segment_map_u32(),metadata=JSON.parse(result.metadata_json());
    assert.equal(map.length,pixels);assert.equal(metadata.reduce((sum,item)=>sum+item.pixel_count,0),binary.reduce((sum,n)=>sum+(n?1:0),0));
    console.log(JSON.stringify({size,mode:advanced?'advanced':'basic',segments:result.segment_count(),
      inputBytes:rgba.byteLength+binary.byteLength+soft.byteLength,mapBytes:map.byteLength,
      elapsedMs:Number(duration.toFixed(2)),rssDeltaBytes:memoryAfter.rss-memoryBefore.rss,
      arrayBufferDeltaBytes:memoryAfter.arrayBuffers-memoryBefore.arrayBuffers}));
    result.free();
  }
}
