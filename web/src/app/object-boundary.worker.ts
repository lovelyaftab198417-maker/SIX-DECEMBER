export {};
type Mask={status():string;binary():Uint8Array;soft():Uint8Array;free():void};
type MaskModule={default(input:string):Promise<unknown>;BrowserObjectMask:new(rgba:Uint8Array,width:number,height:number,
  threshold:number,noise:number,erode:boolean,dilate:boolean,open:boolean,close:boolean)=>Mask};
type Segmentation={segment_map_u32():Uint32Array;free():void};
type SegmentModule={default(input:string):Promise<unknown>;BrowserSegmentation:new(rgba:Uint8Array,binary:Uint8Array,soft:Uint8Array,
  width:number,height:number,advanced:boolean,connectivity:number,clusters:number,cell:number,edgeAware:boolean,
  minimumArea:number,seed:bigint,maxBytes:number,progress:(percent:number)=>boolean)=>Segmentation};
type Boundary={json():string;normalized_json():string;svg(segments:boolean):string;bezier_svg(binary:Uint8Array,segmentMap:Uint32Array,minimumIou:number):string|undefined;preview_rgba(mode:number):Uint8Array;free():void};
type BoundaryModule={default(input:string):Promise<unknown>;BrowserBoundary:new(rgba:Uint8Array,binary:Uint8Array,soft:Uint8Array,
  segmentMap:Uint32Array,width:number,height:number,tolerance:number,minimumIou:number,maxBytes:number,
  progress:(percent:number)=>boolean)=>Boundary};

self.onmessage=async(event:MessageEvent<{rgba:Uint8Array;width:number;height:number;tolerance:number;minimumIou:number;smooth:boolean;noiseArea:number}>)=>{
  const {rgba,width,height,tolerance,minimumIou,smooth,noiseArea}=event.data;let mask:Mask|undefined;let segment:Segmentation|undefined;let boundary:Boundary|undefined;
  try{
    const maskUrl='/object-mask-wasm/object_mask_wasm.js';const m=await import(/* @vite-ignore */ maskUrl) as MaskModule;
    await m.default('/object-mask-wasm/object_mask_wasm_bg.wasm');
    const segmentUrl='/object-segment-wasm/object_segment_wasm.js';const s=await import(/* @vite-ignore */ segmentUrl) as SegmentModule;
    await s.default('/object-segment-wasm/object_segment_wasm_bg.wasm');
    const boundaryUrl='/object-boundary-wasm/object_boundary_wasm.js';const b=await import(/* @vite-ignore */ boundaryUrl) as BoundaryModule;
    await b.default('/object-boundary-wasm/object_boundary_wasm_bg.wasm');
    mask=new m.BrowserObjectMask(rgba,width,height,128,noiseArea,false,false,false,false);
    let binary:Uint8Array,soft:Uint8Array;
    if(mask.status()==='segmentation_required'){
      const {inferForeground}=await import('./onnx-foreground');
      soft=await inferForeground(rgba,width,height);
      binary=Uint8Array.from(soft,value=>value>=128?255:0);
      self.postMessage({type:'progress',percent:0,message:'ONNX foreground mask ready'});
    }else{binary=mask.binary();soft=mask.soft();}
    segment=new s.BrowserSegmentation(rgba,binary,soft,width,height,true,4,6,8,true,1,0n,160_000_000,()=>true);
    const start=performance.now();
    const segmentMap=segment.segment_map_u32();
    boundary=new b.BrowserBoundary(rgba,binary,soft,segmentMap,width,height,tolerance,minimumIou,160_000_000,
      percent=>{self.postMessage({type:'progress',percent});return true;});
    const elapsedMs=performance.now()-start;
    const smoothed=smooth?boundary.bezier_svg(binary,segmentMap,minimumIou):undefined;
    const previews=[boundary.preview_rgba(0),boundary.preview_rgba(1),boundary.preview_rgba(2)];
    self.postMessage({type:'result',data:{json:boundary.json(),normalizedJson:boundary.normalized_json(),svg:smoothed??boundary.svg(false),smoothingApplied:!!smoothed,
      binary,previews,elapsedMs}},{transfer:[binary.buffer,...previews.map(p=>p.buffer)]});
  }catch(error){self.postMessage({type:'error',message:String(error)});}finally{boundary?.free();segment?.free();mask?.free();}
};
