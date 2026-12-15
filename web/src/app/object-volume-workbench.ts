import {afterNextRender,Component,ElementRef,Injector,Input,OnChanges,OnDestroy,SimpleChanges,inject,signal} from '@angular/core';
import {FormsModule} from '@angular/forms';
import type {DepthOutput} from './object-depth-workbench';
import {orthographicProjection} from './uv-input';
import {alignOpposing} from './volume-alignment';
import {ObjectVolumeState} from './object-volume-state';
import {reviewVolume} from './core-mind-volume-hook';
import type {VolumePlan} from './core-mind-volume-engine';
import {RAM_LIMITS,resolveRamProfile,type RamProfile} from './ram-profile';

type Axis=[number,number,number];
type Camera={origin:Axis;right:Axis;up:Axis;forward:Axis;projection:'orthographic'|'perspective';
  scale_or_focal:[number,number];principal:[number,number]};
type InputView={id:string;file?:File;camera:Camera};
type Result={dimensions:Axis;bounds_max:Axis;bounds_min:Axis;occupied:number;reprojection:{view_id:string;iou:number}[];method:string;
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
  @if (mode==='single' && depths.length) {
    <label>Step 5 depth and validity mask
      <select class="depth-source" [(ngModel)]="sourceId" (ngModelChange)="settingsChanged()">
        @for (item of depths; track item.id) {
          <option [value]="item.id">{{item.id}} · {{item.name}} · {{item.width}} × {{item.height}}</option>
        }
        <option value="">Upload files manually</option>
      </select>
    </label>
  }
  <div class="volume-controls" (input)="settingsChanged()" (change)="settingsChanged()">
    <label>Mode <select [(ngModel)]="mode"><option value="single">Single-view proxy</option><option value="hull">Multi-view visual hull</option>
      <option value="tsdf" disabled>Depth fusion (metric depth adapter required)</option></select></label>
    <label>Width X <input type="number" min="1" max="512" [(ngModel)]="width" /></label>
    <label>Height Y <input type="number" min="1" max="576" [(ngModel)]="height" /></label>
    <label>Depth Z <input type="number" min="2" max="512" [(ngModel)]="depth" /></label>
    <label>Memory budget MiB <input type="number" min="4" max="1024" [(ngModel)]="budget" /></label>
    @if (mode==='single') {
    <label>Thickness <input type="number" min="0" max="1" step="0.01" [(ngModel)]="thickness" /></label>
    <label>Front adjustment <input type="number" min="-1" max="1" step="0.05" [(ngModel)]="frontAdjust" /></label>
    <label>Back adjustment <input type="number" min="-1" max="1" step="0.05" [(ngModel)]="backAdjust" /></label>
    }
  </div>
  @if (mode==='hull') {
    <label><span><input type="checkbox" [(ngModel)]="alignPairs" (ngModelChange)="settingsChanged()" [disabled]="!!cameraJson.trim()" /> Align opposing preset masks by translation</span></label>
    <p>Upright presets preserve the input aspect ratio. Use separate camera views. Left and right refer to the camera position. Custom calibration disables automatic shifts.</p>
    <label><span><input type="checkbox" [(ngModel)]="finerDepth" (ngModelChange)="settingsChanged()" [disabled]="busy()" /> Finer Z layers (comparison)</span></label>
    @if (finerDepth) {
      <label>Depth layer multiplier <select [(ngModel)]="depthMultiplier" (ngModelChange)="settingsChanged()" [disabled]="busy()">
        <option [ngValue]="2">2x (original comparison)</option>
        <option [ngValue]="2.5">2.5x</option>
        <option [ngValue]="3">3x</option>
        <option [ngValue]="'exact'">Exact Z layers (all views)</option>
      </select></label>
      @if (depthMultiplier==='exact') {
        <label>Shared Z layer count <input type="number" min="2" max="512" step="1" [(ngModel)]="exactDepth" (ngModelChange)="settingsChanged()" [disabled]="busy()" /></label>
      }
    }
    <p>Use the same masks, X/Y and bounds; add depth samples only. Standard remains the default.</p>
  }
  @if (mode!=='single' || !sourceId) {
  <p>Upload separate, aligned masks. A transparent PNG uses alpha ≥128. An opaque grayscale mask uses brightness ≥128.</p>
  <div class="volume-views">@for (view of views; track view.id) {
    <label>{{view.id}} mask
      @if (mode==='hull' && depths.length) {
        <select class="hull-source" [(ngModel)]="assignments[view.id]" (ngModelChange)="settingsChanged()">
          <option value="">Use uploaded mask or leave empty</option>
          @for (item of depths; track item.id) { <option [value]="item.id">{{item.id}} · {{item.name}}</option> }
        </select>
      }
      <input [disabled]="mode==='hull' && !!assignments[view.id]" type="file" accept="image/png,.png" (change)="choose(view,$event)" /></label>
  }</div>
  }
  <label>Camera JSON (optional per-view calibration override) <textarea rows="5" [(ngModel)]="cameraJson" (ngModelChange)="settingsChanged()" placeholder="Paste an array of camera records keyed by id; presets are used when empty"></textarea></label>
  @if (mode==='single' && !sourceId) {<label>Aligned Float32 depth (required, little-endian, normalized 0–1)
    <input type="file" accept=".f32,.bin" (change)="chooseDepth($event)" /></label>
    <label>File scale (1 for normalized files, use depth_scale from metadata for older scaled files)
      <input type="number" min="0.000001" step="any" [(ngModel)]="fileScale" (ngModelChange)="settingsChanged()" />
    </label>}
  <fieldset>
    <legend>Core Mind · local rules</legend>
    <button type="button" data-review-volume (click)="review()" [disabled]="busy()">Check inputs</button>
    @if (plan(); as advice) {
      <p data-volume-advice>{{advice.reason}}</p>
      @if (advice.action!=='stop') {
        <button type="button" data-apply-volume (click)="applyPlan()" [disabled]="busy()">Run {{advice.action}}</button>
      }
    }
    <ng-content />
  </fieldset>
  @if (mode==='single' && depths.length>1 && sourceId) {
    <button type="button" data-volume-all (click)="compare()" [disabled]="busy()">Compare all {{depths.length}} volumes</button>
    <p>Independent estimates, processed one at a time. Only the selected source is kept for preview and geometry.</p>
    @for (row of comparison(); track row.id) {
      <p data-volume-row>{{row.id}} · {{row.occupied}} occupied voxels</p>
    }
  }
  <div><button type="button" (click)="run()" [disabled]="busy()">Reconstruct volume</button>
    <button type="button" (click)="cancel()" [disabled]="!busy()">Cancel</button></div>
  <p role="status">{{status()}}</p>
  @for (pair of alignment(); track pair.view) {
    <p class="alignment">{{pair.reference}} / {{pair.view}} mirrored IoU {{(pair.before*100).toFixed(2)}}% → {{(pair.after*100).toFixed(2)}}% · {{pair.view}} shift ({{pair.dx}}, {{pair.dy}}) px</p>
  }
  @if (result()) {<p>Occupied {{result()!.occupied}} voxels · {{result()!.method}} · {{elapsed().toFixed(1)}} ms browser call · estimated {{result()!.estimated_peak_bytes}} bytes</p>
    <p>Grid: {{result()!.dimensions.join(' × ')}}{{candidateOutput ? ' · Finer Z comparison' : ''}}</p>
    <p>Geometry inferred: {{result()!.inferred_geometry}}. Silhouette IoU is not physical 3D accuracy.</p>
    <p>Observed empty: {{result()!.observed_empty_voxels}} · Inferred occupied: {{result()!.inferred_occupied_voxels}} · Unknown: {{result()!.unknown_voxels}}</p>
    <p>All six previews share {{result()!.dimensions[2]}} Z layers. Z is across the side views, vertical in Top/Bottom, and along the line of sight in Front/Back.</p>
    <div class="volume-previews">
      @for (angle of views; track angle.id) {
        <div><strong>{{angle.id}}</strong>
          @if (angleIou(angle.id); as evidence) {
            <small>Reference compared: {{(evidence.iou*100).toFixed(2)}}% IoU</small>
          } @else {<small>Preview only: no reference</small>}
          <canvas [attr.aria-label]="angle.id + ' volume projection'"></canvas>
        </div>
      }
    </div>
    <button type="button" (click)="download('rle')">Download compressed volume</button>
    <button type="button" (click)="download('bits')">Download bit-packed volume</button>
    <button type="button" (click)="download('evidence')">Download evidence map</button>
    <button type="button" (click)="download('json')">Download metadata JSON</button>
  }
</section>`,styles:[`.volume-panel{border:1px solid #dce1ee;border-radius:16px;padding:24px;margin:18px 0;background:#ffffff;color:#172033;box-shadow:0 4px 16px #2037780d}
.volume-panel p{color:#5b6478}.volume-controls,.volume-views,.volume-previews{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:12px;margin:16px 0}
.volume-panel label{display:grid;gap:6px}.volume-panel input,.volume-panel select,.volume-panel textarea{background:#ffffff;color:#172033;border:1px solid #dce1ee;padding:6px;max-width:100%}
.volume-panel button{margin:8px 8px 8px 0;padding:8px;background:linear-gradient(135deg,#ffad42,#e65a00);color:#fff;border:0;border-radius:8px;font-weight:700;cursor:pointer}.volume-previews small{display:block;margin:3px 0 6px}.volume-previews canvas{display:block;max-width:100%;image-rendering:pixelated;background:#000}`]})
export class ObjectVolumeWorkbench implements OnChanges,OnDestroy {
  @Input() depths: readonly DepthOutput[] = [];
  protected sourceId='';
  protected assignments:Record<string,string>={};
  protected fileScale=1;
  protected alignPairs=true;
  protected alignment=signal<ReturnType<typeof alignOpposing>[]>([]);
  private revision=0;
  protected plan=signal<VolumePlan|null>(null);
  protected review():void{
    if(this.mode==='single'&&!this.sourceId&&this.depths.length){
      this.plan.set({action:'stop',reason:'Select a Step 5 source for local review or reconstruct manual files directly.'});
      return;
    }
    this.plan.set(reviewVolume(this.depths,this.mode==='hull'?this.views:[],this.assignments));
  }
  protected applyPlan():void{
    if(this.busy())return;
    this.review();
    const action=this.plan()?.action;
    if(!action || action==='stop')return;
    this.mode=action==='hull'?'hull':'single';
    if(this.mode==='single'&&!this.sourceId)this.sourceId=this.depths[0].id;
    if(action==='compare')this.compare();
    else void this.run();
  }
  protected comparison=signal<{id:string;occupied:number}[]>([]);
  protected compare():void{
    if(this.busy() || !this.sourceId)return;
    this.comparison.set([]);
    void this.run([...this.depths.filter(d=>d.id!==this.sourceId).map(d=>d.id),this.sourceId]);
  }
  @Input() ramProfile: RamProfile = 'auto';
  private readonly volumeState=inject(ObjectVolumeState);
  private readonly injector=inject(Injector);
  private readonly host:ElementRef<HTMLElement>=inject(ElementRef);
  protected views=presets.map(v=>({...v}));protected mode:'single'|'hull'|'tsdf'|'ai'='single';
  protected width=256;protected height=384;protected depth=128;protected budget=128;protected thickness=.92;
  protected frontAdjust=0;protected backAdjust=0;protected cameraJson='';
  protected finerDepth=false;protected depthMultiplier:2|2.5|3|'exact'=2;
  protected exactDepth=192;protected candidateOutput=false;
  protected angleIou(id:string){return this.result()?.reprojection.find(view=>view.view_id===id);}
  protected busy=signal(false);protected status=signal('Upload object masks to begin.');protected result=signal<Result|null>(null);
  protected elapsed=signal(0);private worker?:Worker;private bits?:Uint8Array;private rle?:Uint8Array;private evidence?:Uint8Array;private metadata?:string;
  private projections?:{x:Uint8Array;y:Uint8Array;z:Uint8Array};private depthFile?:File;
  ngOnChanges(changes:SimpleChanges):void{
    if(changes['ramProfile']){
      const limits=RAM_LIMITS[resolveRamProfile(this.ramProfile)];
      [this.width,this.height,this.depth]=limits.volume;
      this.budget=limits.volumeBudgetMiB;
      if(!changes['ramProfile'].firstChange)this.settingsChanged();
    }
    if(changes['depths']){
      if(!this.depths.some(d=>d.id===this.sourceId))this.sourceId=this.depths[0]?.id ?? '';
      for(const id of Object.keys(this.assignments)){
        if(!this.depths.some(d=>d.id===this.assignments[id]))delete this.assignments[id];
      }
      this.invalidate();
      this.status.set(this.sourceId?'Step 5 normalized depth and mask ready.':'Upload object masks to begin.');
    }
  }
  protected settingsChanged():void{
    this.invalidate();
    this.status.set('Settings changed. Reconstruct the volume to update the previews.');
  }
  private applyRamLimits():void{const limits=RAM_LIMITS[resolveRamProfile(this.ramProfile)];this.width=Math.min(this.width,limits.volume[0]);this.height=Math.min(this.height,limits.volume[1]);this.depth=Math.min(this.depth,limits.volume[2]);this.budget=Math.min(this.budget,limits.volumeBudgetMiB);}
  private invalidate(keepComparison=false):void{
    this.plan.set(null);
    if(!keepComparison)this.comparison.set([]);
    this.revision++;this.alignment.set([]);this.worker?.terminate();this.worker=undefined;this.busy.set(false);this.result.set(null);
    this.bits=undefined;this.rle=undefined;this.evidence=undefined;this.metadata=undefined;this.projections=undefined;this.candidateOutput=false;this.volumeState.clear();}
  protected choose(view:InputView,event:Event):void{this.settingsChanged();view.file=(event.target as HTMLInputElement).files?.[0];}
  protected chooseDepth(event:Event):void{this.settingsChanged();this.depthFile=(event.target as HTMLInputElement).files?.[0];}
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
  protected async run(queue?:string[]):Promise<void>{if(this.busy())return;
    this.invalidate(!!queue);
    const source=queue?.[0]??this.sourceId;
    const request=this.revision;
    try{
    this.busy.set(true);
    this.status.set('Preparing volume inputs…');
    if(![this.width,this.height,this.depth,this.budget].every(Number.isInteger))
      throw Error('Enter whole grid dimensions and a memory budget.');
    this.applyRamLimits();
    if(this.mode==='tsdf'||this.mode==='ai')throw Error('This mode requires an independent adapter and calibrated input. No model is loaded.');
    const single=this.mode==='single';
    const linked=single && source ? this.depths.find(d=>d.id===source) : undefined;
    if(single && this.sourceId && !linked)throw Error('Load the Step 5 depth again.');
    const selected=this.views.map(v=>({...v,output:single ? (v.id==='front'?linked:undefined) :
      this.depths.find(d=>d.id===this.assignments[v.id])})).filter(v=>linked ? !!v.output : !!v.file || !!v.output);
    if(single && selected.length!==1)throw Error('Use exactly one mask for single-view volume.');
    if(!single && selected.length<2)throw Error('Add at least two separate view masks.');
    const ids=selected.flatMap(v=>v.output?[v.output.id]:[]);
    if(new Set(ids).size!==ids.length)throw Error('Assign each Step 5 image to only one camera.');
    if(single && !linked && !this.depthFile)throw Error('Step 5 depth F32 input is required for single-view volume.');
    // Preset cameras already carry the default orthographic calibration;
    // cameraJson remains an optional per-view override.
    if(![this.width,this.height,this.depth,this.budget].every(Number.isInteger)||this.depth<2||this.budget<4||Math.min(this.width,this.height)<1)
      throw Error('Invalid dimensions or memory budget.');
    if(this.cameraJson.trim()){const configs=JSON.parse(this.cameraJson) as {id:string;camera:Camera}[];
      for(const entry of configs){const view=selected.find(v=>v.id===entry.id);if(view)view.camera=entry.camera;}}
    const views:{id:string;width:number;height:number;mask:number[];camera:Camera}[]=[];
    let referenceSize:string|undefined;
    for(const view of selected){
      const d=view.output;
      const mask=d ? {width:d.width,height:d.height,mask:Array.from(d.validity,v=>v?255:0)} : await this.mask(view.file!);
      if(request!==this.revision)return;
      const size=mask.width+'x'+mask.height;
      if(referenceSize && referenceSize!==size)throw Error('All selected view masks must share identical dimensions.');
      referenceSize=size;
      views.push({id:view.id,...mask,camera:view.camera});
    }
    const shifts:ReturnType<typeof alignOpposing>[]=[];
    if(!single && this.alignPairs && !this.cameraJson.trim()){
      for(const [a,b] of [['front','back'],['right','left']]){
        const ref=views.find(v=>v.id===a), other=views.find(v=>v.id===b);
        if(ref && other)shifts.push(alignOpposing(ref,other));
      }
    }
    const candidate=this.mode==='hull'&&this.finerDepth;
    const exact=candidate&&this.depthMultiplier==='exact';
    if(exact&&(!Number.isInteger(this.exactDepth)||this.exactDepth<2||this.exactDepth>512))
      throw Error('Shared Z layers must be a whole number from 2 to 512.');
    const multiplier=this.depthMultiplier==='exact'?2:this.depthMultiplier;
    const expandedDepth=Math.floor(this.depth*multiplier);
    const depthLayers=exact?this.exactDepth:candidate
      ? (multiplier===2?Math.min(expandedDepth,this.width,this.height,512):Math.min(expandedDepth,512))
      : this.depth;
    if(candidate){
      if(!exact&&depthLayers<=this.depth)throw Error('This grid already has enough Z layers for comparison.');
      // Include headroom for the WASM/worker copies and encoded outputs.
      const cells=this.width*this.height*depthLayers;
      const sourcePixels=views.reduce((sum,view)=>sum+view.width*view.height,0);
      const estimate=cells*1.5+sourcePixels*10+8*1048576;
      if(cells>128000000||estimate>this.budget*1048576)
        throw Error('Finer Z exceeds the selected memory budget; choose fewer Z layers or a larger RAM profile.');
    }
    // Preserve square input pixels on the upright preset cameras. Grid counts
    // determine sampling density, not the physical aspect ratio of the subject.
    const upright=!this.cameraJson.trim() && views.every(v=>v.id!=='top' && v.id!=='bottom');
    const halfHeight=upright ? views[0].height/views[0].width : 1;
    if(upright)for(const v of views)v.camera={...v.camera,scale_or_focal:[2,2*halfHeight]};
    const config={dimensions:[this.width,this.height,depthLayers],bounds_min:[-1,-halfHeight,-1],bounds_max:[1,halfHeight,1],
      max_bytes:this.budget*1048576,chunk_voxels:65536,thickness:this.thickness,front_adjust:this.frontAdjust,back_adjust:this.backAdjust};
    let depth:Float32Array|undefined,validity:Uint8Array|undefined;
    if(this.mode==='single'){const view=views[0];const n=view.width*view.height;
      if(linked)depth=linked.normalized.slice();
      else {
        if(!this.depthFile || this.depthFile.size!==n*4)throw Error('Depth F32 dimensions mismatch.');
        if(!Number.isFinite(this.fileScale)||this.fileScale<=0)throw Error('File scale must be positive.');
        const bytes=new DataView(await this.depthFile.arrayBuffer());
        if(request!==this.revision)return;
        depth=new Float32Array(n);
        for(let i=0;i<n;i++)depth[i]=bytes.getFloat32(i*4,true)/this.fileScale;
      }
      if(depth.length!==n || !depth.every(v=>Number.isFinite(v)&&v>=0&&v<=1))throw Error('Depth must be normalized to 0–1. Check file scale.');
      validity=Uint8Array.from(view.mask,v=>v?255:0);
    }
    this.alignment.set(shifts);
    if(request!==this.revision)return;
    this.busy.set(true);this.status.set(candidate?'Processing finer Z comparison locally.':'Processing locally.');
    this.worker=new Worker(new URL('./object-volume.worker',import.meta.url),{type:'module'});
    this.worker.onerror=event=>{if(request===this.revision){this.status.set(event.message);this.cancel(false);}};
    this.worker.onmessage=(event:MessageEvent)=>{if(request!==this.revision)return;const data=event.data;
      if(data.type==='progress')this.status.set((queue?source+' · ':'')+`Voxel processing ${data.percent}%`);
      else if(data.type==='error'){this.status.set(data.message);this.cancel(false);}
      else if(data.type==='result'){
        const parsed=JSON.parse(data.metadata) as Result;
        const [x,y,z]=parsed.dimensions;
        const expected=x*y*z;
        if(parsed.dimensions.some((size,axis)=>size!==config.dimensions[axis])||
          !Number.isSafeInteger(expected)||!Number.isInteger(parsed.occupied)||parsed.occupied<0||parsed.occupied>expected||
          data.bits.length!==Math.ceil(expected/8)||data.rle.length===0||data.evidence.length!==expected||
          data.x.length!==z*y||data.y.length!==x*z||data.z.length!==x*y){
          this.status.set('WASM volume output failed consistency validation.');this.cancel(false);return;}
        if(!parsed.occupied){this.status.set('Empty volume. Check masks and camera alignment.');this.cancel(false);return;}
        if(queue){
          this.comparison.update(rows=>[...rows,{id:source,occupied:parsed.occupied}]);
          if(queue.length>1){
            this.cancel(false);
            void this.run(queue.slice(1));
            return;
          }
        }
        this.bits=data.bits;this.rle=data.rle;this.evidence=data.evidence;this.metadata=JSON.stringify({...parsed,alignment:shifts,
          inputs:selected.map(v=>({view:v.id,source:v.output?.name??v.file?.name,batch:v.output?.id})),
          depth_encoding:single?'normalized_0_1':undefined});this.projections={x:data.x,y:data.y,z:data.z};
        this.candidateOutput=candidate;
        const sources=views.flatMap((view,i)=>{
          const output=selected[i].output;
          if(!output || view.camera.projection!=='orthographic')return [];
          const shift=shifts.find(s=>s.view===view.id);
          return [{id:view.id,image:output.source,width:view.width,height:view.height,
            validity:output.validity,dx:shift?.dx??0,dy:shift?.dy??0,
            projection:orthographicProjection(view.camera)}];
        });
        this.volumeState.set(data.bits,this.metadata!,sources);
        this.result.set(parsed);this.elapsed.set(data.elapsedMs);
        this.status.set(candidate?'Finer Z comparison ready. Standard export files are unchanged.':'Volume and projections ready.');
        this.cancel(false);afterNextRender(()=>this.draw(),{injector:this.injector});}};
    this.worker.postMessage({type:'run',views:JSON.stringify(views),config:JSON.stringify(config),depth,validity},
      depth&&validity?[depth.buffer,validity.buffer]:[]);
  }catch(error){if(request!==this.revision)return;this.status.set(String(error));this.cancel(false);}}
  protected cancel(user=true):void{this.revision++;this.worker?.terminate();this.worker=undefined;this.busy.set(false);if(user)this.status.set('Cancelled.');}
  private draw():void{if(!this.projections)return;const canvases=this.host.nativeElement.querySelectorAll<HTMLCanvasElement>('.volume-previews canvas');
    const result=this.result();if(!result)return;const [x,y,z]=result.dimensions;
    [[this.projections.z,x,y,false,false],[this.projections.z,x,y,true,false],
      [this.projections.x,z,y,true,false],[this.projections.x,z,y,false,false],
      [this.projections.y,x,z,false,false],[this.projections.y,x,z,false,true]].forEach(([pixels,w,h,flipX,flipY],index)=>{
      const canvas=canvases[index];if(!canvas)return;canvas.width=Number(w);canvas.height=Number(h);
      const span=result.bounds_max.map((v,i)=>v-result.bounds_min[i]);
      canvas.style.aspectRatio=index<2?span[0]+'/'+span[1]:index<4?span[2]+'/'+span[1]:span[0]+'/'+span[2];
      canvas.style.width='100%';canvas.style.height='auto';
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
    const prefix=this.candidateOutput?'object-volume-finer-z-'+this.result()?.dimensions.join('x'):'object-volume';
    link.download=prefix+(kind==='bits'?'-bitpacked.bin':kind==='rle'?'.rle':
      kind==='evidence'?'-evidence-u8.bin':'-metadata.json');
    link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  ngOnDestroy():void{this.revision++;this.worker?.terminate();this.worker=undefined;}
}
