export {};
type Mask={status():string;binary():Uint8Array;soft():Uint8Array;free():void};
type MaskModule={default():Promise<unknown>;BrowserObjectMask:new(rgba:Uint8Array,width:number,height:number,
  threshold:number,noise:number,erode:boolean,dilate:boolean,open:boolean,close:boolean)=>Mask};
type Segment={segment_map_u32():Uint32Array;free():void};
type SegmentModule={default():Promise<unknown>;BrowserSegmentation:new(rgba:Uint8Array,binary:Uint8Array,soft:Uint8Array,
  width:number,height:number,advanced:boolean,connectivity:number,clusters:number,cell:number,edgeAware:boolean,
  minimumArea:number,seed:bigint,maxBytes:number,progress:(percent:number)=>boolean)=>Segment};
type Depth={width():number;height():number;metadata_json():string;normalized_f32():Float32Array;validity_u8():Uint8Array;
  png8():Uint8Array;png16():Uint8Array;validity_png():Uint8Array;scaled_f32_le_bytes():Uint8Array;
  correct(x:number,y:number,value:number):void;adjust_segment(id:number,offset:number,radius:number):void;free():void};
type DepthModule={default():Promise<unknown>;BrowserDepth:{new(rgba:Uint8Array,binary:Uint8Array,soft:Uint8Array,
  segments:Uint32Array,sourceWidth:number,sourceHeight:number,width:number,height:number,scale:number,gamma:number,
  normalization:number,fixedMaximum:number,smoothing:boolean,maxBytes:number,boundaryJson:string|undefined,
  progress:(percent:number)=>boolean):Depth;
  fromHeightPng(rgba:Uint8Array,binary:Uint8Array,soft:Uint8Array,segments:Uint32Array,png:Uint8Array,
    sourceWidth:number,sourceHeight:number,width:number,height:number,scale:number,smoothing:boolean,maxBytes:number):Depth;
  fromHeightF32(rgba:Uint8Array,binary:Uint8Array,soft:Uint8Array,segments:Uint32Array,samples:Float32Array,
    validity:Uint8Array|undefined,sourceWidth:number,sourceHeight:number,width:number,height:number,scale:number,
    smoothing:boolean,maxBytes:number):Depth}};
type Run={type:'run';rgba:Uint8Array;sourceWidth:number;sourceHeight:number;width:number;height:number;scale:number;gamma:number;
  normalization:number;fixedMaximum:number;smoothing:boolean;segmentMode:'basic'|'advanced';mode:'mathematical'|'height_map'|'intelligent'|'python';
  heightBytes?:Uint8Array;heightType?:'png'|'f32';boundaryJson?:string;maxBytes:number;noiseArea:number;
  binary?:Uint8Array;soft?:Uint8Array;segmentMap?:Uint32Array};
type Edit={type:'correct';x:number;y:number;value:number}|{type:'segment';id:number;offset:number;radius:number};
type Export={type:'export';format:'png8'|'png16'|'f32'|'validity'|'json'};
let depth:Depth|null=null;
let pythonSettings:Record<string,unknown>|undefined;
function metadata(current:Depth){
  const raw=current.metadata_json();
  return pythonSettings?JSON.stringify({...JSON.parse(raw),...pythonSettings}):raw;
}
let segment:Segment|null=null;
async function run(message:Run){let mask:Mask|undefined;
  try{const maskUrl='/object-mask-wasm/object_mask_wasm.js';const m=await import(/* @vite-ignore */ maskUrl) as MaskModule;
    await m.default();
    const depthUrl='/object-depth-wasm/object_depth_wasm.js';const d=await import(/* @vite-ignore */ depthUrl) as DepthModule;
    await d.default();
    const {rgba,sourceWidth,sourceHeight,width,height,scale,gamma,smoothing,maxBytes}=message;
    let binary:Uint8Array,soft:Uint8Array;
    if(message.binary&&message.soft){
      if(message.binary.length!==sourceWidth*sourceHeight||message.soft.length!==sourceWidth*sourceHeight)throw Error('Step 2 mask dimensions do not match the depth source.');
      binary=message.binary;soft=message.soft;
    }else{
      mask=new m.BrowserObjectMask(rgba,sourceWidth,sourceHeight,128,message.noiseArea,false,false,false,false);
      if(mask.status()==='segmentation_required'){
        const {inferForeground}=await import('./onnx-foreground');
        soft=await inferForeground(rgba,sourceWidth,sourceHeight);
        binary=Uint8Array.from(soft,value=>value>=128?255:0);
        self.postMessage({type:'progress',stage:'onnx_foreground',percent:100});
      }else{binary=mask.binary();soft=mask.soft();}
    }
    let ids:Uint32Array;
    if(message.segmentMap){
      if(message.segmentMap.length!==sourceWidth*sourceHeight)throw Error('Step 3 segment-map dimensions do not match the depth source.');
      segment?.free();segment=null;ids=message.segmentMap;
    }else{
      const segmentUrl='/object-segment-wasm/object_segment_wasm.js';const s=await import(/* @vite-ignore */ segmentUrl) as SegmentModule;
      await s.default();
      segment?.free();
      segment=new s.BrowserSegmentation(rgba,binary,soft,sourceWidth,sourceHeight,message.segmentMode==='advanced',4,6,8,true,1,0n,maxBytes,
        percent=>{self.postMessage({type:'progress',stage:'segments',percent});return true;});
      ids=segment.segment_map_u32();
    }
    depth?.free();const started=performance.now();
    pythonSettings=undefined;
    if(message.mode==='python'){
      const query=new URLSearchParams({width:String(sourceWidth),height:String(sourceHeight),
        gamma:String(gamma),normalization:String(message.normalization),fixed:String(message.fixedMaximum??0),budget:String(maxBytes)});
      let response:Response;
      try{
        response=await fetch('http://127.0.0.1:8791/depth?'+query,{method:'POST',
          headers:{'Content-Type':'application/octet-stream'},body:binary.slice(),signal:AbortSignal.timeout(60000)});
      }catch{throw Error('Python depth unavailable. Start scripts/depth_service.py with .venv-unified on port 8791.');}
      if(!response.ok)throw Error('Python depth failed: '+(await response.text()).slice(0,240));
      const samples=new Float32Array(await response.arrayBuffer());
      if(samples.length!==binary.length||!samples.every(v=>Number.isFinite(v)&&v>=0&&v<=1))
        throw Error('Invalid Python depth samples.');
      depth=d.BrowserDepth.fromHeightF32(rgba,binary,soft,ids,samples,undefined,sourceWidth,sourceHeight,width,height,scale,smoothing,maxBytes);
      pythonSettings={method:'python_opencv_distance_transform',gamma,
        normalization:['global_max','fixed_max','per_component_max'][message.normalization],
        fixed_maximum:message.normalization===1?message.fixedMaximum:undefined};
    }else if(message.mode==='intelligent'){
      const {inferDepth}=await import('./onnx-depth');
      const predicted=await inferDepth(rgba,sourceWidth,sourceHeight,binary);
      depth=d.BrowserDepth.fromHeightF32(rgba,binary,soft,ids,predicted.values,predicted.validity,sourceWidth,sourceHeight,width,height,scale,smoothing,maxBytes);
    }else if(message.mode==='mathematical')depth=new d.BrowserDepth(rgba,binary,soft,ids,sourceWidth,sourceHeight,width,height,scale,gamma,
      message.normalization,message.fixedMaximum,smoothing,maxBytes,message.boundaryJson,
      percent=>{self.postMessage({type:'progress',stage:'depth',percent});return true;});
    else if(message.heightType==='png'&&message.heightBytes)
      depth=d.BrowserDepth.fromHeightPng(rgba,binary,soft,ids,message.heightBytes,sourceWidth,sourceHeight,width,height,scale,smoothing,maxBytes);
    else if(message.heightType==='f32'&&message.heightBytes){
      if(message.heightBytes.byteLength!==sourceWidth*sourceHeight*4)throw Error('Float32 height file dimensions mismatch.');
      const view=new DataView(message.heightBytes.buffer,message.heightBytes.byteOffset,message.heightBytes.byteLength);
      const values=new Float32Array(sourceWidth*sourceHeight);for(let i=0;i<values.length;i++)values[i]=view.getFloat32(i*4,true);
      depth=d.BrowserDepth.fromHeightF32(rgba,binary,soft,ids,values,undefined,sourceWidth,sourceHeight,width,height,scale,smoothing,maxBytes);
    }else throw Error('Choose a grayscale height PNG or raw little-endian Float32 file.');
    postResult(performance.now()-started);
  }catch(error){self.postMessage({type:'error',message:String(error)});}finally{mask?.free();}}
function postResult(elapsedMs:number){if(!depth)return;const normalized=depth.normalized_f32(),validity=depth.validity_u8();
  self.postMessage({type:'result',width:depth.width(),height:depth.height(),metadata:metadata(depth),normalized,validity,elapsedMs},
    {transfer:[normalized.buffer,validity.buffer]});}
self.onmessage=(event:MessageEvent<Run|Edit|Export>)=>{const message=event.data;
  if(message.type==='run'){void run(message);return;}
  if(!depth){self.postMessage({type:'error',message:'Depth is not ready.'});return;}
  try{if(message.type==='correct'){depth.correct(message.x,message.y,message.value);postResult(0);return;}
    if(message.type==='segment'){depth.adjust_segment(message.id,message.offset,message.radius);postResult(0);return;}
    if(message.type==='export'){let bytes:Uint8Array;
      if(message.format==='json')bytes=new TextEncoder().encode(metadata(depth));
      else bytes=message.format==='png8'?depth.png8():message.format==='png16'?depth.png16():
        message.format==='validity'?depth.validity_png():depth.scaled_f32_le_bytes();
      self.postMessage({type:'export',format:message.format,bytes},{transfer:[bytes.buffer]});}}
  catch(error){self.postMessage({type:'error',message:String(error)});}
};
