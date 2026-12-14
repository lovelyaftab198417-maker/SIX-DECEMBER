export {};
type Exports={memory:WebAssembly.Memory;uv_alloc(len:number):number;uv_dealloc(ptr:number,len:number):void;
  uv_run(vptr:number,vlen:number,fptr:number,flen:number,eptr:number,elen:number,
    rptr:number,rlen:number,mptr:number,mlen:number,cp:number,clen:number):number;
  uv_output_len(kind:number):number;uv_output_ptr(kind:number):number};
type Run={type:'run';vertices:Uint8Array;faces:Uint8Array;evidence:Uint8Array;rgba:Uint8Array;viewsMeta:string;config:string};
function put(wasm:Exports,bytes:Uint8Array):number{const ptr=wasm.uv_alloc(bytes.length);if(!ptr)throw Error('UV WASM allocation failed.');
  new Uint8Array(wasm.memory.buffer,ptr,bytes.length).set(bytes);return ptr;}
function take(wasm:Exports,kind:number):Uint8Array{const len=wasm.uv_output_len(kind);if(!len)return new Uint8Array();
  const ptr=wasm.uv_output_ptr(kind);if(!ptr||ptr+len>wasm.memory.buffer.byteLength)throw Error('UV WASM output bounds invalid.');
  return new Uint8Array(wasm.memory.buffer,ptr,len).slice();}
self.onmessage=async(event:MessageEvent<Run>)=>{if(event.data.type!=='run')return;let wasm:Exports|undefined;
  const allocated:{ptr:number;len:number}[]=[];
  try{const response=await fetch('/object-uv-wasm/object_uv_wasm.wasm');if(!response.ok)throw Error('UV WASM asset missing.');
    const {instance}=await WebAssembly.instantiate(await response.arrayBuffer(),{});wasm=instance.exports as unknown as Exports;
    const encoder=new TextEncoder();
    const data=[event.data.vertices,event.data.faces,event.data.evidence,event.data.rgba,
      encoder.encode(event.data.viewsMeta),encoder.encode(event.data.config)];
    const ptrs=data.map((bytes,index)=>{if(index===2&&bytes.length===0)return 0;const ptr=put(wasm!,bytes);allocated.push({ptr,len:bytes.length});return ptr;});
    const started=performance.now();
    const code=wasm.uv_run(ptrs[0],data[0].length,ptrs[1],data[1].length,
      data[2].length?ptrs[2]:0,data[2].length,ptrs[3],data[3].length,ptrs[4],data[4].length,ptrs[5],data[5].length);
    if(code!==0){const raw=new TextDecoder().decode(take(wasm,4));throw Error(raw||'UV processing failed.');}
    const report=new TextDecoder().decode(take(wasm,0)),uvs=take(wasm,1),atlasPng=take(wasm,2),islandsJson=new TextDecoder().decode(take(wasm,3));
    self.postMessage({type:'result',report,uvs,islandsJson,atlasPng,elapsedMs:performance.now()-started,
      wasmLinearBytes:wasm.memory.buffer.byteLength},
      {transfer:[uvs.buffer,atlasPng.buffer]});
  }catch(error){self.postMessage({type:'error',message:String(error)});}finally{
    if(wasm)for(const item of allocated)wasm.uv_dealloc(item.ptr,item.len);}
};
