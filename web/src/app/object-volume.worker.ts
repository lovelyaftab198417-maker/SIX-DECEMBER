export {};
type Exports={memory:WebAssembly.Memory;volume_alloc(len:number):number;volume_dealloc(ptr:number,len:number):void;
  volume_run(vptr:number,vlen:number,cptr:number,clen:number,dptr:number,dlen:number,mptr:number,mlen:number):number;
  volume_output_len(kind:number):number;volume_output_copy(kind:number,ptr:number,len:number):number};
type Run={type:'run';views:string;config:string;depth?:Float32Array;validity?:Uint8Array};
function put(wasm:Exports,bytes:Uint8Array):number{if(bytes.length===0)return 0;const ptr=wasm.volume_alloc(bytes.length);
  if(!ptr)throw Error('WASM input allocation failed.');new Uint8Array(wasm.memory.buffer,ptr,bytes.length).set(bytes);return ptr;}
function take(wasm:Exports,kind:number):Uint8Array{const len=wasm.volume_output_len(kind);
  if(len===0)return new Uint8Array();const ptr=wasm.volume_alloc(len);if(!ptr)throw Error('WASM output allocation failed.');
  try{if(wasm.volume_output_copy(kind,ptr,len)!==0)throw Error('WASM output copy failed.');
    return new Uint8Array(wasm.memory.buffer,ptr,len).slice();}finally{wasm.volume_dealloc(ptr,len);}}
self.onmessage=async(event:MessageEvent<Run>)=>{if(event.data.type!=='run')return;let wasm:Exports|undefined;
  const allocated:{ptr:number;len:number}[]=[];
  try{const response=await fetch('/object-volume-wasm/object_volume_wasm.wasm');if(!response.ok)throw Error('Volume WASM asset missing.');
    const {instance}=await WebAssembly.instantiate(await response.arrayBuffer(),{env:{volume_progress:(percent:number)=>{
      self.postMessage({type:'progress',percent});return 1;}}});wasm=instance.exports as unknown as Exports;
    const input=new TextEncoder(),views=input.encode(event.data.views),config=input.encode(event.data.config);
    const depth=event.data.depth?new Uint8Array(event.data.depth.buffer,event.data.depth.byteOffset,event.data.depth.byteLength):new Uint8Array();
    const valid=event.data.validity??new Uint8Array();
    const args=[views,config,depth,valid].map(bytes=>{const ptr=put(wasm!,bytes);allocated.push({ptr,len:bytes.length});return ptr;});
    const started=performance.now();const code=wasm.volume_run(args[0],views.length,args[1],config.length,args[2],depth.length,args[3],valid.length);
    if(code!==0)throw Error(new TextDecoder().decode(take(wasm,7))||'Volume reconstruction failed.');
    const metadata=new TextDecoder().decode(take(wasm,0)),bits=take(wasm,1),rle=take(wasm,2),evidence=take(wasm,3);
    const x=take(wasm,4),y=take(wasm,5),z=take(wasm,6);
    self.postMessage({type:'result',metadata,bits,rle,evidence,x,y,z,elapsedMs:performance.now()-started},
      {transfer:[bits.buffer,rle.buffer,evidence.buffer,x.buffer,y.buffer,z.buffer]});
  }catch(error){self.postMessage({type:'error',message:String(error)});}finally{
    if(wasm)for(const item of allocated)if(item.ptr)wasm.volume_dealloc(item.ptr,item.len);}
};
