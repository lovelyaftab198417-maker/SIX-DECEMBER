export {};

type Mask={status():string;binary():Uint8Array;soft():Uint8Array;free():void};
type MaskModule={default(input:string):Promise<unknown>;BrowserObjectMask:new(rgba:Uint8Array,width:number,height:number,threshold:number,noise:number,erode:boolean,dilate:boolean,open:boolean,close:boolean)=>Mask};
type Segmentation={width():number;height():number;segment_count():number;metadata_json():string;segment_map_u32():Uint32Array;preview_rgba():Uint8Array;segment_map_png():Uint8Array;lock(id:number):void;unlock(id:number):void;merge(from:number,into:number):void;split(id:number,selection:Uint8Array):number;paint(indices:Uint32Array,id:number):void;validate():void;free():void};
type SegmentModule={default(input:string):Promise<unknown>;BrowserSegmentation:new(rgba:Uint8Array,binary:Uint8Array,soft:Uint8Array,width:number,height:number,advanced:boolean,connectivity:number,clusters:number,cell:number,edgeAware:boolean,minimumArea:number,seed:bigint,maxBytes:number,progress:(percent:number)=>boolean)=>Segmentation};

let segments:Segmentation|undefined;
let maskModule:MaskModule|undefined;
let segmentModule:SegmentModule|undefined;
const scope=self as unknown as {postMessage(message:unknown,transfer?:Transferable[]):void;onmessage:((event:MessageEvent<Record<string,unknown>>)=>void)|null};

function snapshot(requestId:number,selectedId=0):void{
  if(!segments)throw Error('No segmentation loaded.');
  const map=segments.segment_map_u32(),preview=segments.preview_rgba();
  scope.postMessage({type:'snapshot',requestId,selectedId,width:segments.width(),height:segments.height(),count:segments.segment_count(),metadata:segments.metadata_json(),map,preview},[map.buffer as ArrayBuffer,preview.buffer as ArrayBuffer]);
}

scope.onmessage=async(event:MessageEvent<Record<string,unknown>>)=>{
  const message=event.data,requestId=Number(message['requestId']??0);
  try{
    if(message['type']==='run'){
      if(!maskModule){const url='/object-mask-wasm/object_mask_wasm.js';maskModule=await import(/* @vite-ignore */ url) as MaskModule;await maskModule.default('/object-mask-wasm/object_mask_wasm_bg.wasm');}
      if(!segmentModule){const url='/object-segment-wasm/object_segment_wasm.js';segmentModule=await import(/* @vite-ignore */ url) as SegmentModule;await segmentModule.default('/object-segment-wasm/object_segment_wasm_bg.wasm');}
      const rgba=message['rgba'] as Uint8Array,width=Number(message['width']),height=Number(message['height']);
      const mask=new maskModule.BrowserObjectMask(rgba,width,height,Number(message['threshold']),Number(message['noiseArea']),false,false,false,false);
      let binary:Uint8Array,soft:Uint8Array;
      try{if(mask.status()==='segmentation_required')throw Error('Fully opaque image requires an independent background segmentation adapter.');binary=mask.binary();soft=mask.soft();}finally{mask.free();}
      const next=new segmentModule.BrowserSegmentation(rgba,binary,soft,width,height,message['mode']==='advanced',Number(message['connectivity']),Number(message['clusters']),Number(message['cell']),Boolean(message['edgeAware']),Number(message['minimumArea']),BigInt(String(message['seed'])),160_000_000,
        percent=>{scope.postMessage({type:'progress',requestId,percent});return true;});
      try{next.validate();}catch(error){next.free();throw error;}
      segments?.free();segments=next;snapshot(requestId);
    }else if(message['type']==='edit'){
      if(!segments)throw Error('No segmentation loaded.');
      const op=message['op'],id=Number(message['id']),target=Number(message['target']),index=Number(message['index']);let selectedId=id;
      if(op==='lock')segments.lock(id);
      else if(op==='unlock')segments.unlock(id);
      else if(op==='merge'){segments.merge(id,target);selectedId=target;}
      else if(op==='split'){const selection=new Uint8Array(segments.width()*segments.height());selection[index]=1;selectedId=segments.split(id,selection);}
      else if(op==='paint'){segments.paint(new Uint32Array([index]),target);selectedId=target;}
      else throw Error('Unknown segment operation.');
      snapshot(requestId,selectedId);
    }else if(message['type']==='export'){
      if(!segments)throw Error('No segmentation loaded.');
      const kind=message['kind'];let bytes:Uint8Array;
      if(kind==='map'){const map=segments.segment_map_u32();bytes=new Uint8Array(map.buffer);}
      else if(kind==='png')bytes=segments.segment_map_png();
      else if(kind==='metadata'){const json=JSON.stringify({width:segments.width(),height:segments.height(),map_encoding:'u32le',background_id:0,segments:JSON.parse(segments.metadata_json())},null,2);bytes=new TextEncoder().encode(json);}
      else throw Error('Unknown export.');
      scope.postMessage({type:'export',requestId,kind,bytes},[bytes.buffer as ArrayBuffer]);
    }
  }catch(error){scope.postMessage({type:'error',requestId,message:String(error)});}
};
