import {removeSmallIslands} from './geometry-islands';
type Exports={memory:WebAssembly.Memory;geometry_alloc(len:number):number;geometry_dealloc(ptr:number,len:number):void;
  geometry_run(bptr:number,blen:number,mptr:number,mlen:number,cptr:number,clen:number):number;
  geometry_output_len(kind:number):number;geometry_output_ptr(kind:number):number};
type Run={type:'run';bits:Uint8Array;metadata:string;config:string;filterIslands:boolean};
function put(wasm:Exports,bytes:Uint8Array):number{const ptr=wasm.geometry_alloc(bytes.length);if(!ptr)throw Error('Geometry WASM allocation failed.');
  new Uint8Array(wasm.memory.buffer,ptr,bytes.length).set(bytes);return ptr;}
function take(wasm:Exports,kind:number):Uint8Array{const len=wasm.geometry_output_len(kind);if(!len)return new Uint8Array();
  const ptr=wasm.geometry_output_ptr(kind);if(!ptr||ptr+len>wasm.memory.buffer.byteLength)throw Error('Geometry WASM output bounds invalid.');
  return new Uint8Array(wasm.memory.buffer,ptr,len).slice();}
self.onmessage=async(event:MessageEvent<Run>)=>{if(event.data.type!=='run')return;let wasm:Exports|undefined;
  const allocated:{ptr:number;len:number}[]=[];
  try{const response=await fetch('/object-geometry-wasm/object_geometry_wasm.wasm');if(!response.ok)throw Error('Geometry WASM asset missing.');
    const {instance}=await WebAssembly.instantiate(await response.arrayBuffer(),{env:{geometry_progress:(percent:number)=>{
      self.postMessage({type:'progress',percent});return 1;}}});wasm=instance.exports as unknown as Exports;
    let removed=0;
    if(event.data.filterIslands){
      const meta=JSON.parse(event.data.metadata);
      removed=removeSmallIslands(event.data.bits,meta.dimensions,meta.occupied,JSON.parse(event.data.config).max_bytes);
      meta.occupied-=removed;
      meta.inferred_occupied_voxels-=removed;
      meta.unknown_voxels+=removed;
      event.data.metadata=JSON.stringify(meta);
    }
    const encoder=new TextEncoder();const data=[event.data.bits,encoder.encode(event.data.metadata),encoder.encode(event.data.config)];
    const ptrs=data.map(bytes=>{const ptr=put(wasm!,bytes);allocated.push({ptr,len:bytes.length});return ptr;});
    const started=performance.now();const code=wasm.geometry_run(ptrs[0],data[0].length,ptrs[1],data[1].length,ptrs[2],data[2].length);
    if(code!==0){const raw=new TextDecoder().decode(take(wasm,4));let message=raw||'Geometry processing failed.';
      try{const parsed=JSON.parse(raw) as {code?:string;message?:string};message=`${parsed.code}: ${parsed.message}`;}catch{}
      throw Error(message);}
    const report=new TextDecoder().decode(take(wasm,0)),positions=take(wasm,1),indices=take(wasm,2),normals=take(wasm,3);
    const vertices=new Float32Array(positions.buffer),faces=new Uint32Array(indices.buffer),vertexNormals=new Float32Array(normals.buffer);
    self.postMessage({type:'result',removed,report,vertices,faces,normals:vertexNormals,elapsedMs:performance.now()-started,
      wasmLinearBytes:wasm.memory.buffer.byteLength},
      {transfer:[vertices.buffer,faces.buffer,vertexNormals.buffer]});
  }catch(error){self.postMessage({type:'error',message:String(error)});}finally{
    if(wasm)for(const item of allocated)wasm.geometry_dealloc(item.ptr,item.len);}
};
