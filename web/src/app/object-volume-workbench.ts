import {Component,Input,OnChanges,OnDestroy,SimpleChanges,inject,signal} from '@angular/core';
import {FormsModule} from '@angular/forms';
import {ObjectVolumeState} from './object-volume-state';
import {RAM_LIMITS,resolveRamProfile,type RamProfile} from './ram-profile';

type Axis=[number,number,number];
type Camera={origin:Axis;right:Axis;up:Axis;forward:Axis;projection:'orthographic'|'perspective';
  scale_or_focal:[number,number];principal:[number,number]};
type InputView={id:string;file?:File;camera:Camera};
type Result={dimensions:Axis;occupied:number;reprojection:{view_id:string;iou:number}[];method:string;
  inferred_geometry:boolean;elapsed_ms:number;estimated_peak_bytes:number;observed_empty_voxels:number;
  inferred_occupied_voxels:number;unknown_voxels:number};
const presets:InputView[]=[
  {id:'front',camera:{origin:[0,0,2],right:[1,0,0],up:[0,1,0],forward:[0,0,-1],projection:'orthographic',scale_or_focal:[2,2],principal:[0,0]}},
  {id:'back',camera:{origin:[0,0,-2],right:[-1,0,0],up:[0,1,0],forward:[0,0,1],projection:'orthographic',scale_or_focal:[2,2],principal:[0,0]}},
  {id:'right',camera:{origin:[2,0,0],right:[0,0,-1],up:[0,1,0],forward:[-1,0,0],projection:'orthographic',scale_or_focal:[2,2],principal:[0,0]}},
  {id:'left',camera:{origin:[-2,0,0],right:[0,0,1],up:[0,1,0],forward:[1,0,0],projection:'orthographic',scale_or_focal:[2,2],principal:[0,0]}},
  {id:'top',camera:{origin:[0,2,0],right:[1,0,0],up:[0,0,-1],forward:[0,-1,0],projection:'orthographic',scale_or_focal:[2,2],principal:[0,0]}},
  {id:'bottom',camera:{origin:[0,-2,0],right:[1,0,0],up:[0,0,1],forward:[0,1,0],projection:'orthographic',scale_or_focal:[2,2],principal:[0,0]}}
];
@Component({selector:'app-object-volume-workbench',imports:[FormsModule],template:`
<section class="volume-panel" aria-labelledby="volume-title">
  <p>STEP 06 · LOCAL WASM</p><h2 id="volume-title">Object Volume Engine</h2>
  <p>Single-view output is inferred thickness. Calibrated silhouettes constrain a visual hull; hidden surfaces remain inferred.</p>
  <div class="volume-controls">
    <label>Mode <select [(ngModel)]="mode"><option value="single">Single-view proxy</option><option value="hull">Multi-view visual hull</option>
      <option value="tsdf">Depth fusion (adapter required)</option><option value="ai">Intelligent (adapter required)</option></select></label>
    <label>Width X <input type="number" min="1" max="512" [(ngModel)]="width" /></label>
    <label>Height Y <input type="number" min="1" max="512" [(ngModel)]="height" /></label>
    <label>Depth Z <input type="number" min="2" max="512" [(ngModel)]="depth" /></label>
    <label>Memory budget MiB <input type="number" min="4" max="1024" [(ngModel)]="budget" /></label>
    <label>Thickness <input type="number" min="0" max="1" step="0.01" [(ngModel)]="thickness" /></label>
    <label>Front adjustment <input type="number" min="-1" max="1" step="0.05" [(ngModel)]="frontAdjust" /></label>
    <label>Back adjustment <input type="number" min="-1" max="1" step="0.05" [(ngModel)]="backAdjust" /></label>
  </div>
  <p>Upload separate, aligned masks. A transparent PNG uses alpha ≥128. An opaque grayscale mask uses brightness ≥128.</p>
  <div class="volume-views">@for (view of views; track view.id) {
    <label>{{view.id}} mask <input type="file" accept="image/png,.png" (change)="choose(view,$event)" /></label>
  }</div>
  <label>Camera JSON (optional, per-view calibration) <textarea rows="5" [(ngModel)]="cameraJson" placeholder="Paste an array of camera records keyed by id"></textarea></label>
  @if (mode==='single') {<label>Aligned normalized Float32 depth proxy (optional; defaults to constant 1)
    <input type="file" accept=".f32,.bin" (change)="chooseDepth($event)" /></label>}
  <div><button type="button" (click)="run()" [disabled]="busy()">Reconstruct volume</button>
    <button type="button" (click)="cancel()" [disabled]="!busy()">Cancel</button></div>
  <p role="status">{{status()}}</p>
  @if (result()) {<p>Occupied {{result()!.occupied}} voxels · {{result()!.method}} · {{elapsed().toFixed(1)}} ms browser call · estimated {{result()!.estimated_peak_bytes}} bytes</p>
    <p>Geometry inferred: {{result()!.inferred_geometry}}. Silhouette IoU is not physical 3D accuracy.</p>
    <p>Observed empty: {{result()!.observed_empty_voxels}} · Inferred occupied: {{result()!.inferred_occupied_voxels}} · Unknown: {{result()!.unknown_voxels}}</p>
    @for (item of result()!.reprojection; track item.view_id) {<span>{{item.view_id}} IoU {{item.iou.toFixed(3)}} · </span>}
    <div class="volume-previews"><div>Front <canvas></canvas></div><div>Back <canvas></canvas></div>
      <div>Right <canvas></canvas></div><div>Left <canvas></canvas></div>
      <div>Top <canvas></canvas></div><div>Bottom <canvas></canvas></div></div>
    <button type="button" (click)="download('rle')">Download compressed volume</button>
    <button type="button" (click)="download('bits')">Download bit-packed volume</button>
    <button type="button" (click)="download('evidence')">Download evidence map</button>
    <button type="button" (click)="download('json')">Download metadata JSON</button>
  }
</section>`,styles:[`.volume-panel{border:1px solid #dce1ee;border-radius:16px;padding:24px;margin:18px 0;background:#ffffff;color:#172033;box-shadow:0 4px 16px #2037780d}
.volume-panel p{color:#5b6478}.volume-controls,.volume-views,.volume-previews{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:12px;margin:16px 0}
.volume-panel label{display:grid;gap:6px}.volume-panel input,.volume-panel select,.volume-panel textarea{background:#ffffff;color:#172033;border:1px solid #dce1ee;padding:6px;max-width:100%}
.volume-panel button{margin:8px 8px 8px 0;padding:8px;background:linear-gradient(135deg,#ffad42,#e65a00);color:#fff;border:0;border-radius:8px;font-weight:700;cursor:pointer}.volume-previews canvas{max-width:100%;image-rendering:pixelated;background:#000}`]})
export class ObjectVolumeWorkbench implements OnChanges,OnDestroy {
  @Input() ramProfile: RamProfile = 'auto';
  private readonly volumeState=inject(ObjectVolumeState);
  protected views=presets.map(v=>({...v}));protected mode:'single'|'hull'|'tsdf'|'ai'='single';
  protected width=256;protected height=384;protected depth=96;protected budget=64;protected thickness=.92;
  protected frontAdjust=0;protected backAdjust=0;protected cameraJson='';
  protected busy=signal(false);protected status=signal('Upload object masks to begin.');protected result=signal<Result|null>(null);
  protected elapsed=signal(0);private worker?:Worker;private bits?:Uint8Array;private rle?:Uint8Array;private evidence?:Uint8Array;private metadata?:string;
  private projections?:{x:Uint8Array;y:Uint8Array;z:Uint8Array};private depthFile?:File;
  ngOnChanges(changes:SimpleChanges):void{if(changes['ramProfile']&&!changes['ramProfile'].firstChange){this.applyRamLimits();this.invalidate();this.status.set('RAM profile changed. Volume settings were safely clamped.');}}
  private applyRamLimits():void{const limits=RAM_LIMITS[resolveRamProfile(this.ramProfile)];this.width=Math.min(this.width,limits.volume[0]);this.height=Math.min(this.height,limits.volume[1]);this.depth=Math.min(this.depth,limits.volume[2]);this.budget=Math.min(this.budget,limits.volumeBudgetMiB);}
  private invalidate():void{this.worker?.terminate();this.worker=undefined;this.busy.set(false);this.result.set(null);
    this.bits=undefined;this.rle=undefined;this.evidence=undefined;this.metadata=undefined;this.projections=undefined;this.volumeState.clear();}
  protected choose(view:InputView,event:Event):void{this.invalidate();view.file=(event.target as HTMLInputElement).files?.[0];}
  protected chooseDepth(event:Event):void{this.invalidate();this.depthFile=(event.target as HTMLInputElement).files?.[0];}
  private async mask(file:File):Promise<{width:number;height:number;mask:number[]}>{
    if(file.type!=='image/png'||file.size>8*1024*1024)throw Error('Use a PNG mask under 8 MiB.');
    const bitmap=await createImageBitmap(file);try{if(bitmap.width*bitmap.height>16_777_216)throw Error('Mask dimensions exceed limit.');
      const canvas=document.createElement('canvas');canvas.width=bitmap.width;canvas.height=bitmap.height;
      const ctx=canvas.getContext('2d',{willReadFrequently:true});if(!ctx)throw Error('Canvas unavailable.');
      ctx.drawImage(bitmap,0,0);const rgba=ctx.getImageData(0,0,bitmap.width,bitmap.height).data;
      let opaque=true;for(let i=3;i<rgba.length;i+=4)if(rgba[i]!==255){opaque=false;break;}
      const mask=new Array<number>(bitmap.width*bitmap.height);for(let i=0;i<mask.length;i++)mask[i]=opaque?
        ((rgba[i*4]+rgba[i*4+1]+rgba[i*4+2])/3>=128?255:0):(rgba[i*4+3]>=128?255:0);
      return {width:bitmap.width,height:bitmap.height,mask};
    }finally{bitmap.close();}
  }
  protected async run():Promise<void>{if(this.busy())return;try{
    this.applyRamLimits();
    if(this.mode==='tsdf'||this.mode==='ai')throw Error('This mode requires an independent adapter and calibrated input. No model is loaded.');
    const selected=this.views.filter(v=>v.file);if(selected.length<(this.mode==='single'?1:2))throw Error('Add enough separate view masks.');
    if(this.mode==='single'&&!this.depthFile)throw Error('Step 5 depth F32 input is required for single-view volume; constant-depth fallback is disabled.');
    if(this.mode==='hull'&&!this.cameraJson.trim())throw Error('Calibrated camera JSON is required for visual-hull volume.');
    if(![this.width,this.height,this.depth,this.budget].every(Number.isInteger)||this.depth<2||Math.min(this.width,this.height,this.budget)<1)
      throw Error('Invalid dimensions or memory budget.');
    if(this.cameraJson){const configs=JSON.parse(this.cameraJson) as {id:string;camera:Camera}[];
      for(const entry of configs){const view=selected.find(v=>v.id===entry.id);if(view)view.camera=entry.camera;}}
    const views=[];let referenceSize:string|undefined;for(const view of selected){const mask=await this.mask(view.file!);const size=`${mask.width}x${mask.height}`;if(referenceSize&&referenceSize!==size)throw Error('All selected view masks must share identical dimensions.');referenceSize=size;views.push({id:view.id,...mask,camera:view.camera});}
    const config={dimensions:[this.width,this.height,this.depth],bounds_min:[-1,-1,-1],bounds_max:[1,1,1],
      max_bytes:this.budget*1048576,chunk_voxels:65536,thickness:this.thickness,front_adjust:this.frontAdjust,back_adjust:this.backAdjust};
    let depth:Float32Array|undefined,validity:Uint8Array|undefined;
    if(this.mode==='single'){const view=views[0];const n=view.width*view.height;
      if(this.depthFile){const bytes=await this.depthFile.arrayBuffer();if(bytes.byteLength!==n*4)throw Error('Depth F32 dimensions mismatch.');
        depth=new Float32Array(bytes);}else throw Error('Step 5 depth F32 input is required.');
      validity=Uint8Array.from(view.mask,v=>v?255:0);}
    this.invalidate();this.busy.set(true);this.status.set('Processing locally…');
    this.worker=new Worker(new URL('./object-volume.worker',import.meta.url),{type:'module'});
    this.worker.onmessage=(event:MessageEvent)=>{const data=event.data;
      if(data.type==='progress')this.status.set(`Voxel processing ${data.percent}%`);
      else if(data.type==='error'){this.status.set(data.message);this.cancel(false);}
      else if(data.type==='result'){this.bits=data.bits;this.rle=data.rle;this.evidence=data.evidence;this.metadata=data.metadata;this.projections={x:data.x,y:data.y,z:data.z};
        this.volumeState.set(data.bits,data.metadata);
        const parsed=JSON.parse(data.metadata) as Result;
        const expected=parsed.dimensions[0]*parsed.dimensions[1]*parsed.dimensions[2];
        if(!Number.isSafeInteger(expected)||parsed.occupied<0||parsed.occupied>expected||data.bits.length===0||data.rle.length===0||data.evidence.length===0){this.status.set('WASM volume output failed consistency validation.');this.cancel(false);return;}
        this.result.set(parsed);this.elapsed.set(data.elapsedMs);this.status.set('Volume and projections ready.');
        this.cancel(false);setTimeout(()=>this.draw(),0);}};
    this.worker.postMessage({type:'run',views:JSON.stringify(views),config:JSON.stringify(config),depth,validity},
      depth&&validity?[depth.buffer,validity.buffer]:[]);
  }catch(error){this.status.set(String(error));this.busy.set(false);}}
  protected cancel(user=true):void{this.worker?.terminate();this.worker=undefined;this.busy.set(false);if(user)this.status.set('Cancelled.');}
  private draw():void{if(!this.projections)return;const canvases=document.querySelectorAll<HTMLCanvasElement>('.volume-previews canvas');
    const result=this.result();if(!result)return;const [x,y,z]=result.dimensions;
    [[this.projections.z,x,y,false,false],[this.projections.z,x,y,true,false],
      [this.projections.x,z,y,true,false],[this.projections.x,z,y,false,false],
      [this.projections.y,x,z,false,false],[this.projections.y,x,z,false,true]].forEach(([pixels,w,h,flipX,flipY],index)=>{
      const canvas=canvases[index];if(!canvas)return;canvas.width=Number(w);canvas.height=Number(h);
      const ctx=canvas.getContext('2d');if(!ctx)return;const image=ctx.createImageData(canvas.width,canvas.height);
      for(let row=0;row<canvas.height;row++)for(let column=0;column<canvas.width;column++){
        const sourceRow=flipY?canvas.height-1-row:row,sourceColumn=flipX?canvas.width-1-column:column;
        const value=(pixels as Uint8Array)[sourceRow*canvas.width+sourceColumn];
        image.data.set([value,value,value,255],(row*canvas.width+column)*4);}
      ctx.putImageData(image,0,0);});}
  protected download(kind:'bits'|'rle'|'evidence'|'json'):void{const data=kind==='bits'?this.bits:kind==='rle'?this.rle:kind==='evidence'?this.evidence:this.metadata;if(!data)return;
    const blob=new Blob([kind==='json'?data as string:Uint8Array.from(data as Uint8Array)],
      {type:kind==='json'?'application/json':'application/octet-stream'});
    const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;
    link.download=kind==='bits'?'object-volume-bitpacked.bin':kind==='rle'?'object-volume.rle':
      kind==='evidence'?'object-volume-evidence-u8.bin':'object-volume-metadata.json';
    link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  ngOnDestroy():void{this.worker?.terminate();this.worker=undefined;}
}
