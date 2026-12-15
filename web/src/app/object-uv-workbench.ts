import {surfaceNormals} from './surface-normals';
import {afterNextRender,Component,ElementRef,EventEmitter,inject,Injector,Input,OnChanges,OnDestroy,Output,SimpleChanges,ViewChild,signal} from '@angular/core';
import {FormsModule} from '@angular/forms';
import {RAM_LIMITS,resolveRamProfile,type RamProfile} from './ram-profile';
import {atlasPlan,textureRect,type TextureSource,type UvMesh,type Projection} from './uv-input';

type UvReport={
  face_count:number; atlas_size:[number,number]; tile_size:number;
  projected_faces:number; unobserved_faces:number; seam_edges:number; overlap_cells:number;
  degenerate_uv_faces:number; maximum_shape_stretch_ratio:number; limitations:string[];
  integrity:{island_count:number;duplicate_tiles:number;out_of_bounds_uv_corners:number};
  visibility_recheck?:{initial_unobserved:number;recovered:number;no_facing_view:number;outside_or_masked:number;occluded_or_partial:number};
  estimated_preview?:{inferred_faces:number;remaining_blank:number;max_edge_hops:number};
  seam_polish?:{compared_pairs:number;blended_pairs:number;rgb_delta_before:number;rgb_delta_after:number};
};
type UvView={id:string;image?:File;projection?:File};
type Decoded={id:string;width:number;height:number;projection:Projection;rgba:Uint8Array};
type Surface={vertices:Float32Array;faces:Uint32Array;moved?:number;maxShift?:number};
type FinishInput={mesh:UvMesh;views:UvView[];tile:number;budget:number};

@Component({selector:'app-object-uv-workbench',imports:[FormsModule],template:`
<section class="uv-panel" [attr.aria-labelledby]="finish?'finish-title':'uv-title'">
  <header><div><strong>STEP {{stage<10?'0':''}}{{stage}} · LOCAL</strong><h2 [id]="finish?'finish-title':'uv-title'">{{finish?(stage===12?'Material & Render':'Texture Mapping'):stage===9?'Surface Refinement':stage===10?'Mesh Optimization':'Object UV & Texture Atlas Engine'}}</h2></div>
    @if (mesh) {<span>{{finish?'Step 10':'Step 07'}} · {{mesh.faces.length/3}} triangles</span>}
  </header>
  @if(finish){
    <p role="status">{{status()}}</p>
    @if(busy()){<button type="button" (click)="reset('Texture mapping cancelled.')">Cancel</button>}
    @else if(!report()){<button type="button" (click)="generate()">Retry texture mapping</button>}
    @if(stage===12 && previewReady()){
      <p>Soft studio light · shared surface normals · roughness {{roughness}} · metallic {{metallic}}</p>
      <button type="button" data-render-png [disabled]="switching()" (click)="saveRender()">Save current render PNG</button>
    }
  } @else if(stage===9 || stage===10){
    <p role="status" data-surface-status>{{surfaceStatus()}}</p>
    @if(processing()){
      <button type="button" (click)="stopSurface()">Cancel</button>
    } @else if(report() && !(stage===9?refined():optimized())){
      <button type="button" (click)="advance()">Retry</button>
    }
    @if(refined();as mesh9){
      <p data-refined>{{mesh9.moved}} vertices adjusted · maximum shift {{mesh9.maxShift?.toFixed(6)}} model units · triangle orientation checked</p>
    }
    @if(stage===10 && optimized();as compact){
      <p data-optimized>{{compact.vertices.length/3}} shared positions · {{compact.faces.length/3}} triangles · {{compact.faces.length}} UV corners</p>
      <p>{{((compact.vertices.byteLength+compact.faces.byteLength)/1048576).toFixed(2)}} MiB indexed positions and faces vs {{(compact.faces.length*12/1048576).toFixed(2)}} MiB expanded positions. UV storage unchanged.</p>
      <button type="button" data-compact-ply (click)="exportSurface(compact)">Download textured PLY</button>
      <small>Keep object-step08-atlas.png beside the PLY. Use a viewer supporting face texcoords.</small>
    }
  } @else {
  @if(mesh){
    <label><input type="checkbox" [(ngModel)]="useMesh" (ngModelChange)="reset()" /> Use the current validated mesh</label>
  }
  @if(!useMesh || !mesh){
    <div class="uv-controls">
      <label>Vertex positions · Float32 <input type="file" accept=".bin" (change)="positionsFile=file($event);reset()" /></label>
      <label>Face indices · Uint32 <input type="file" accept=".bin" (change)="facesFile=file($event);reset()" /></label>
    </div>
  }
  @if (useMesh && mesh?.sources?.length) {
    <label><input type="checkbox" [(ngModel)]="useSources" (ngModelChange)="reset()" /> Use matching camera views from Step 06</label>
  }
  @if(useMesh && useSources && mesh?.sources?.length){
    <div class="sources">
      @for (s of mesh!.sources; track s.id) {
        <span>{{s.id}} · {{s.image.name}} · offset ({{s.dx}}, {{s.dy}}) px</span>
      }
    </div>
  } @else {
    <p>Each PNG needs an orthographic projection JSON with horizontal, vertical and outward axes and their image ranges.</p>
    @for (view of views; track view) {
      <fieldset><legend>View {{$index+1}}</legend>
        <div class="uv-controls">
          <label>View ID <input type="text" [(ngModel)]="view.id" (ngModelChange)="reset()" /></label>
          <label>Texture PNG <input type="file" accept="image/png" (change)="view.image=file($event);reset()" /></label>
          <label>Projection JSON <input type="file" accept=".json,application/json" (change)="view.projection=file($event);reset()" /></label>
          <button type="button" (click)="views.splice($index,1);reset()" [disabled]="views.length<=1">Remove</button>
        </div>
      </fieldset>
    }
    <button type="button" (click)="addView()">Add view</button>
  }
  <div class="uv-controls">
    <label>Maximum tile size (px) <input type="number" min="4" max="64" [(ngModel)]="tileSize" (ngModelChange)="reset()" /></label>
    <label>Atlas + visibility (MiB) <input type="number" min="1" [max]="budgetLimit" [(ngModel)]="atlasMiB" (ngModelChange)="reset()" /></label>
    <label><input type="checkbox" [(ngModel)]="polish" (ngModelChange)="reset()" /> Soften low-contrast camera seams</label>
    <label><input class="estimate-gaps" type="checkbox" [(ngModel)]="estimateGaps" (ngModelChange)="reset()" /> Also estimate missing colors from adjacent faces</label>
  </div>
  <div class="uv-controls">
    <button type="button" class="bake" [disabled]="busy()" (click)="generate()">Generate UV Atlas</button>
    @if (busy()) {<button type="button" (click)="reset('UV processing cancelled.')">Cancel</button>}
    <span role="status">{{status()}}</span>
  </div>
  }
  @if(report();as r){
    <div class="metrics">
      <span><b>{{(100*r.projected_faces/r.face_count).toFixed(2)}}%</b>Projected faces</span>
      <span><b>{{r.unobserved_faces}}</b>Unobserved faces</span>
      <span><b>{{r.atlas_size.join(' × ')}}</b>Atlas · {{r.tile_size}} px tiles</span>
      <span><b>{{r.overlap_cells}} / {{r.degenerate_uv_faces}}</b>Overlaps / degenerate UVs</span>
    </div>
    @if(r.visibility_recheck;as v){
      <p>Visibility recheck recovered {{v.recovered}} of {{v.initial_unobserved}} missing faces.
      Remaining gaps · {{v.occluded_or_partial}} occluded or partly visible · {{v.outside_or_masked}} outside the image or masked · {{v.no_facing_view}} without a facing view.</p>
    }
    @if(r.tile_size<tileSize){
      <p>Tile size reduced from {{tileSize}} to {{r.tile_size}} px to fit the atlas dimensions and memory budget.</p>
    }
    @if(r.estimated_preview;as e){
      @if(estimatedUrl()){
      <label><input type="checkbox" class="show-estimates" [disabled]="switching() || !previewReady()" [(ngModel)]="showEstimates" (ngModelChange)="changeTexture($event)" />
        Show estimated colors · {{e.inferred_faces}} inferred faces · {{e.remaining_blank}} still blank</label>
      <small>Estimates use nearby mesh colors within {{e.max_edge_hops}} edges. Projected coverage excludes estimates.</small>
      } @else {
        <p>No missing faces could be filled within {{e.max_edge_hops}} mesh edges.</p>
      }
    }
    <div class="preview-grid">
      <div>
        <canvas #preview class="uv-canvas" aria-label="Textured mesh preview"></canvas>
        @if(previewReady()){
          <div class="uv-controls">
            <label>Mesh view <select [(ngModel)]="previewView" (change)="renderPreview()">
              @for (side of sides;track side){<option [value]="side">{{side}}</option>}
            </select></label>
            <span>Drag to orbit · Wheel to zoom</span>
          </div>
          <small>{{showEstimates ? 'Estimated preview includes inferred colors.' : 'Projected texture only.'}} Gray areas have transparent atlas tiles.</small>
        }
      </div>
      <div><img [src]="showEstimates ? estimatedUrl() : atlasUrl()" alt="Generated UV atlas" class="atlas-preview" /><small>UV atlas · one island per triangle</small></div>
    </div>
    <div class="uv-controls">
      <button type="button" (click)="download('atlas')">Download atlas PNG</button>
      @if(estimatedUrl()){<button type="button" (click)="download('estimated')">Download estimated atlas PNG</button>}
      <button type="button" (click)="download('uv')">Download UV coordinates</button>
      <button type="button" (click)="download('report')">Download UV report</button>
    </div>
    @if (r.seam_polish;as s) {
      <p>Blended {{s.blended_pairs}} of {{s.compared_pairs}} cross-camera edge sample pairs.
      @if (s.compared_pairs) {Mean absolute channel difference {{(s.rgb_delta_before/(3*s.compared_pairs)).toFixed(2)}} → {{(s.rgb_delta_after/(3*s.compared_pairs)).toFixed(2)}} on a 0–255 scale.}</p>
    }
    <details><summary>Atlas checks and limitations</summary>
      <p>{{r.projected_faces}} / {{r.face_count}} faces projected · {{r.seam_edges}} seam edges · {{r.integrity.island_count}} islands · Max stretch {{r.maximum_shape_stretch_ratio.toFixed(3)}} · {{elapsedMs().toFixed(0)}} ms WASM</p>
      @for (limit of r.limitations;track limit) {<p>{{limit}}</p>}
    </details>
  }
</section>`,styles:[`
.uv-panel{border:1px solid #dce1ee;border-radius:16px;padding:clamp(12px,2vw,24px);margin:18px 0;background:white;color:#172033;overflow-wrap:anywhere}
header,.uv-controls,.sources{display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin:16px 0}
header{justify-content:space-between}header strong{color:#bb4900;letter-spacing:.12em;font-size:.75rem}h2{margin:4px 0}
p,small,.uv-controls span{color:#506077}.sources span,header span{background:#eff7f4;color:#136444;border-radius:8px;padding:7px 10px;font-size:.84rem}
.uv-controls label{min-width:0;display:grid;gap:6px}.uv-panel label:has(input[type=checkbox]){display:flex;align-items:center;gap:6px;margin:8px 0}
input,select,button{min-width:0;max-width:100%;border:1px solid #cbd3e1;border-radius:8px;padding:8px;background:white;color:#172033}
button,summary{cursor:pointer;font-weight:650}button.bake{background:#c95100;color:white;border-color:#c95100}button:disabled{opacity:.55}
fieldset{border:1px solid #dce1ee;border-radius:12px;min-width:0}
.metrics,.preview-grid{display:grid;gap:12px;margin:16px 0}.metrics{grid-template-columns:repeat(auto-fit,minmax(140px,1fr))}
.metrics span{background:#f4f6fb;padding:12px;border-radius:10px;font-size:.82rem}.metrics b{display:block;font-size:1.1rem}
.preview-grid{grid-template-columns:minmax(0,2fr) minmax(0,1fr)}
.atlas-preview,.uv-canvas{width:100%;border-radius:10px;display:block;background:#101d2b}
.uv-canvas{height:clamp(320px,55vh,640px);touch-action:none;cursor:grab}
@media(max-width:720px){.preview-grid{grid-template-columns:1fr}.atlas-preview{max-width:320px}}
`]})
export class ObjectUvWorkbench implements OnChanges,OnDestroy {
  readonly finishInput=signal<FinishInput|null>(null);
  @Input() finish?:FinishInput;
  @Input() roughness=0.82;
  @Input() metallic=0;
  @Input() opacity=1;
  @Input() light=1;
  @Output() renderChange=new EventEmitter<boolean>();
  @Output() finalModel=new EventEmitter<Blob|null>();
  @Output() exportError=new EventEmitter<string>();
  private pack?:()=>Promise<Blob>;
  private packId=0;
  private async publish(){
    if(!this.pack||this.stage!==13||this.switching())return;
    const id=++this.packId;
    try{
      const blob=await this.pack();
      if(id===this.packId)this.finalModel.emit(blob);
    }catch(error){if(id===this.packId)this.exportError.emit(String(error));}
  }
  private relight?:()=>void;
  protected saveRender(){
    const canvas=this.previewCanvas?.nativeElement;
    if(!canvas||!this.previewReady())return;
    const link=document.createElement('a');
    link.href=canvas.toDataURL('image/png');
    link.download='step12-'+this.previewView.toLowerCase()+(this.showEstimates?'-estimated':'')+'.png';
    link.click();
  }
  @Input() stage=8;
  @Output() surfaceChange=new EventEmitter<number>();
  protected refined=signal<Surface|null>(null);
  protected optimized=signal<Surface|null>(null);
  protected processing=signal(false);
  protected surfaceStatus=signal('Generate the Step 08 atlas first.');
  private original?:Surface;
  private surfaceWorker?:Worker;
  private displaySurface?:(mesh:Surface)=>void;
  private selectedSurface(){
    return (this.stage===9?this.refined():this.stage===10||this.stage===11?this.optimized():null)??this.original;
  }
  protected stopSurface(){
    this.surfaceWorker?.terminate();this.surfaceWorker=undefined;
    this.processing.set(false);
    this.surfaceStatus.set('Processing cancelled. Previous results preserved.');
  }
  protected advance(){
    if(this.finish){this.relight?.();void this.publish();return;}
    const compact=this.optimized();
    if(compact&&!this.finishInput()&&(this.stage===11||this.stage===12)){
      this.finishInput.set({mesh:{...compact,sources:this.useMesh&&this.useSources?this.mesh?.sources??[]:[]},
        views:this.views.map(v=>({...v})),tile:this.tileSize,budget:this.atlasMiB});
    }
    const selected=this.selectedSurface();
    if(selected)this.displaySurface?.(selected);
    if(!this.original||this.processing()||this.stage<9||this.stage>12)return;
    const step=this.refined()?10:9;
    if(step>this.stage||this.optimized()){
      this.surfaceStatus.set(this.stage===9?'Refined surface ready.':'Optimized surface ready.');
      return;
    }
    const input=this.refined()??this.original;
    const workingBytes=input.vertices.length/3*80+input.faces.byteLength*3;
    if(workingBytes>this.budgetLimit*2*1048576){
      this.surfaceStatus.set('Mesh exceeds this RAM profile. Reduce the Step 07 grid.');return;
    }
    this.surfaceStatus.set(step===9?'Refining surface…':'Optimizing vertex order…');
    this.processing.set(true);
    try{
      const worker=this.surfaceWorker=new Worker(new URL('./surface.worker',import.meta.url),{type:'module'});
      worker.onerror=e=>{if(worker===this.surfaceWorker){this.stopSurface();this.surfaceStatus.set(e.message);}};
      worker.onmessage=({data})=>{
        if(worker!==this.surfaceWorker)return;
        this.stopSurface();
        if(data.error){this.surfaceStatus.set(data.error);return;}
        (step===9?this.refined:this.optimized).set(data);
        this.surfaceChange.emit(step);
        this.advance();
      };
      worker.postMessage({step,vertices:input.vertices,faces:input.faces});
    }catch(error){this.stopSurface();this.surfaceStatus.set(String(error));}
  }
  protected exportSurface({vertices,faces}:Surface){
    if(!this.meshUvs)return;
    const header=['ply','format binary_little_endian 1.0','comment TextureFile object-step08-atlas.png',
      'element vertex '+vertices.length/3,'property float x','property float y','property float z',
      'element face '+faces.length/3,'property list uchar uint vertex_indices','property list uchar float texcoord','end_header',''].join('\n');
    const body=new Uint8Array(faces.length/3*38),view=new DataView(body.buffer);
    let offset=0;
    for(let i=0;i<faces.length;i+=3){
      body[offset++]=3;
      for(let j=0;j<3;j++,offset+=4)view.setUint32(offset,faces[i+j],true);
      body[offset++]=6;
      for(let j=0;j<6;j++,offset+=4)view.setFloat32(offset,this.meshUvs[2*i+j],true);
    }
    const url=URL.createObjectURL(new Blob([header,vertices.slice().buffer,body]));
    const link=document.createElement('a');link.href=url;link.download='object-step10.ply';link.click();
    setTimeout(()=>URL.revokeObjectURL(url),2000);
  }
  @Input() ramProfile:RamProfile='auto';
  @Input() mesh:UvMesh|null=null;
  @Output() readyChange=new EventEmitter<boolean>();
  protected useMesh=true; protected useSources=true; protected polish=true;
  protected estimateGaps=false; protected showEstimates=false;
  protected estimatedUrl=signal(''); protected switching=signal(false);
  protected tileSize=8; protected atlasMiB=128; protected budgetLimit=128;
  protected busy=signal(false); protected status=signal('Generate a mesh in Step 07 or load mesh buffers.');
  protected report=signal<UvReport|null>(null);
  protected elapsedMs=signal(0); protected atlasUrl=signal('');
  protected previewReady=signal(false); protected previewView='Front';
  protected readonly sides=['Front','Back','Left','Right','Top','Bottom'];
  @ViewChild('preview') private previewCanvas?:ElementRef<HTMLCanvasElement>;
  private readonly injector=inject(Injector);
  protected views:UvView[]=[{id:'front'}];
  protected positionsFile?:File; protected facesFile?:File;
  private worker?:Worker; private revision=0; private reportText='';
  private meshUvs?:Float32Array;
  private previewScene?:{render(view:string):void;replaceTexture(url:string):Promise<void>;dispose():void};

  ngOnChanges(changes:SimpleChanges):void{
    if(!changes['mesh']&&!changes['ramProfile']){
      if(this.finish&&(changes['roughness']||changes['metallic']||changes['opacity'])){
        ++this.packId;this.finalModel.emit(null);
      }
      this.advance();return;
    }
    if(changes['ramProfile']){
      this.budgetLimit=Math.min(512,RAM_LIMITS[resolveRamProfile(this.ramProfile)].volumeBudgetMiB);
      this.atlasMiB=this.budgetLimit;
    }
    if(changes['mesh']){this.useMesh=!!this.mesh;this.useSources=!!this.mesh?.sources.length;}
    this.reset(this.mesh?'Step 07 mesh ready.':'Generate a mesh in Step 07 or load mesh buffers.');
    if(this.finish){
      this.tileSize=this.finish.tile;this.atlasMiB=Math.min(this.finish.budget,this.budgetLimit);
      this.views=this.finish.views;this.estimateGaps=true;
      void this.generate();
    }
  }
  protected file(event:Event){return (event.target as HTMLInputElement).files?.[0];}
  protected addView(){this.views.push({id:'view'+(this.views.length+1)});this.reset();}
  protected reset(message='Inputs changed. Generate the atlas again.'){
    this.finishInput.set(null);this.relight=undefined;
    if(this.finish){++this.packId;this.pack=undefined;this.finalModel.emit(null);this.renderChange.emit(false);}
    this.stopSurface();this.original=undefined;this.displaySurface=undefined;
    this.refined.set(null);this.optimized.set(null);this.surfaceChange.emit(0);
    this.surfaceStatus.set('Generate the Step 08 atlas first.');
    ++this.revision;
    this.worker?.terminate();this.worker=undefined;this.busy.set(false);
    this.previewScene?.dispose();this.previewScene=undefined;this.previewReady.set(false);
    if(this.atlasUrl())URL.revokeObjectURL(this.atlasUrl());
    if(this.estimatedUrl())URL.revokeObjectURL(this.estimatedUrl());
    this.estimatedUrl.set('');this.switching.set(false);this.showEstimates=false;
    this.atlasUrl.set('');this.meshUvs=undefined;this.reportText='';
    if(this.report())this.readyChange.emit(false);
    this.report.set(null);this.status.set(message);
  }
  private async decode(view:UvView|TextureSource):Promise<Decoded>{
    const id=view.id.trim();
    if(!id||!view.image||!view.projection)throw Error('Each camera needs an ID, an image and a projection.');
    const linked='validity' in view ? view : undefined;
    const projection:Projection=linked ? linked.projection :
      JSON.parse(await (view.projection as File).text()).projection;
    if(!projection || ![projection.horizontal,projection.vertical,projection.outward].every(a=>
        Array.isArray(a)&&a.length===3&&a.every(Number.isFinite)) ||
        ![projection.horizontal_range,projection.vertical_range].every(a=>
        Array.isArray(a)&&a.length===2&&a.every(Number.isFinite)&&a[1]>a[0]))
      throw Error('Invalid orthographic projection for '+id+'.');
    const bitmap=await createImageBitmap(view.image);
    try{
      const width=linked?.width??bitmap.width,height=linked?.height??bitmap.height;
      if(width*height*16>this.atlasMiB*1048576)throw Error('Image exceeds visibility budget for '+id+'.');
      const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
      const ctx=canvas.getContext('2d');if(!ctx)throw Error('Canvas unavailable.');
      const rect=textureRect(bitmap.width,bitmap.height,width,height);
      const dx=linked?.dx??0,dy=linked?.dy??0;
      ctx.drawImage(bitmap,rect.x+dx,rect.y+dy,rect.width,rect.height);
      const rgba=new Uint8Array(ctx.getImageData(0,0,width,height).data.buffer);
      if(linked){
        if(linked.validity.length!==width*height)throw Error('Mask dimensions differ for '+id+'.');
        for(let y=0;y<height;y++)for(let x=0;x<width;x++){
          const u=x-dx,v=y-dy;
          if(u<0||v<0||u>=width||v>=height||!linked.validity[v*width+u])rgba[4*(y*width+x)+3]=0;
        }
      }
      return {id,projection,width,height,rgba};
    }finally{bitmap.close();}
  }

  protected async generate(){
    if(this.busy())return;
    this.reset('Preparing mesh and texture views…');
    const rev=this.revision;
    this.busy.set(true);
    try{
      const linked=this.useMesh?this.mesh:null;
      if(!linked&&(!this.positionsFile||!this.facesFile))throw Error('Load positions and faces .bin files.');
      if(!Number.isInteger(this.atlasMiB)||this.atlasMiB<1||this.atlasMiB>this.budgetLimit)
        throw Error('Set the atlas and visibility budget between 1 and '+this.budgetLimit+' MiB.');
      const list=linked?.sources.length&&this.useSources?linked.sources:this.views;
      if(!list.length||new Set(list.map(v=>v.id.trim())).size!==list.length)throw Error('Choose distinct camera IDs.');
      const bytes=linked?linked.faces.byteLength:this.facesFile!.size;
      if(!bytes||bytes%12)throw Error('Face buffer must contain complete index triples.');
      const knownPixels=linked&&this.useSources?linked.sources.reduce((sum,s)=>sum+s.width*s.height,0):0;
      atlasPlan(bytes/12,knownPixels||1,this.atlasMiB,this.tileSize);
      let coords:Float32Array,indices:Uint32Array;
      if(linked){
        coords=linked.vertices;
        indices=linked.faces;
      }else{
        if(this.positionsFile!.size%12)throw Error('Position buffer must contain complete XYZ triples.');
        const [positions,faces]=await Promise.all([this.positionsFile!.arrayBuffer(),this.facesFile!.arrayBuffer()]);
        coords=new Float32Array(positions);
        indices=new Uint32Array(faces);
      }
      if(rev!==this.revision)return;
      if(coords.length%3||indices.length%3)
        throw Error('Mesh buffers must contain complete XYZ or index triples.');
      if(coords.length<9||!coords.every(Number.isFinite)||indices.some(i=>i>=coords.length/3))
        throw Error('Invalid vertex positions or face indices.');
      const decoded:Decoded[]=[];
      let pixels=0;
      for(const view of list){
        const d=await this.decode(view);
        if(rev!==this.revision)return;
        pixels+=d.width*d.height;
        atlasPlan(indices.length/3,pixels,this.atlasMiB,this.tileSize);
        decoded.push(d);
      }
      const plan=atlasPlan(indices.length/3,pixels,this.atlasMiB,this.tileSize);
      const rgba=decoded.length===1?decoded[0].rgba:new Uint8Array(pixels*4);
      let offset=0;
      const meta=decoded.map(({rgba:bytes,...item})=>{
        if(rgba!==bytes)rgba.set(bytes,offset);
        const entry={...item,offset,length:bytes.length};
        offset+=bytes.length;return entry;
      });
      const config=JSON.stringify({tile_size:plan.tile,max_atlas_bytes:this.atlasMiB*1048576,
        polish_seams:this.polish,compact_report:true,recheck_visibility:true,estimate_gaps:this.estimateGaps});
      this.status.set('Baking '+plan.width+' × '+plan.height+' atlas with '+plan.tile+' px tiles…');
      const worker=this.worker=new Worker(new URL('./object-uv.worker',import.meta.url),{type:'module'});
      const fail=(message:string)=>{if(this.worker===worker)this.reset(message);};
      worker.onerror=e=>fail(e.message||'UV worker failed.');
      worker.onmessage=async event=>{
        if(this.worker!==worker)return;
        const data=event.data;
        if(data.type==='error'){fail(data.message);return;}
        try{
          const r=JSON.parse(data.report) as UvReport;
          const uv=new Float32Array(data.uvs.buffer,data.uvs.byteOffset,data.uvs.byteLength/4);
          if(r.tile_size!==plan.tile||r.face_count*3!==indices.length||r.integrity.island_count!==r.face_count||
             ![r.projected_faces,r.unobserved_faces].every(n=>Number.isInteger(n)&&n>=0)||
             r.atlas_size[0]!==plan.width||r.atlas_size[1]!==plan.height||
             r.projected_faces+r.unobserved_faces!==r.face_count||
             r.overlap_cells||r.degenerate_uv_faces||r.integrity.out_of_bounds_uv_corners||
             uv.length!==indices.length*2||!uv.every(v=>Number.isFinite(v)&&v>=0&&v<=1))
            throw Error('UV integrity check failed.');
          if(!r.projected_faces)throw Error('No surface received texture. Check the camera axes, ranges and image alpha.');
          const checkAtlas=async(bytes:Uint8Array<ArrayBuffer>)=>{
            const blob=new Blob([bytes],{type:'image/png'});
            const image=await createImageBitmap(blob);
            try{
              if(image.width!==plan.width||image.height!==plan.height)throw Error('Atlas PNG dimensions differ from the UV plan.');
            }finally{image.close();}
            return blob;
          };
          const atlas=await checkAtlas(data.atlasPng);
          if(rev!==this.revision)return;
          const estimated=data.estimatedPng?.byteLength?await checkAtlas(data.estimatedPng):undefined;
          if(rev!==this.revision)return;
          this.meshUvs=uv;this.reportText=data.report;this.elapsedMs.set(data.elapsedMs);
          this.atlasUrl.set(URL.createObjectURL(atlas));
          if(estimated)this.estimatedUrl.set(URL.createObjectURL(estimated));
          this.original={vertices:coords,faces:indices};
          this.report.set(r);this.busy.set(false);this.readyChange.emit(true);this.advance();
          this.status.set('UV atlas ready. Loading textured preview…');
          worker.terminate();this.worker=undefined;
          afterNextRender(()=>void this.initPreview(rev,coords,indices,uv),{injector:this.injector});
        }catch(e){fail(String(e));}
      };
      // Transfer dedicated copies only. Step 07 and the preview retain their typed arrays.
      const v=new Uint8Array(coords.slice().buffer),f=new Uint8Array(indices.slice().buffer);
      worker.postMessage({type:'run',vertices:v,faces:f,evidence:new Uint8Array(0),rgba,
        viewsMeta:JSON.stringify(meta),config},{transfer:[v.buffer,f.buffer,rgba.buffer]});
    }catch(e){if(rev===this.revision)this.reset(String(e));}
  }
  protected renderPreview(){this.previewScene?.render(this.previewView);}
  protected async changeTexture(estimated:boolean){
    const rev=this.revision;
    if(!this.previewScene||this.switching())return;
    if(this.finish){++this.packId;this.finalModel.emit(null);}
    this.switching.set(true);
    try{
      await this.previewScene.replaceTexture(estimated?this.estimatedUrl():this.atlasUrl());
      if(rev===this.revision)this.status.set('UV atlas ready.');
    }catch(e){
      if(rev===this.revision){this.showEstimates=!estimated;this.status.set('Could not switch textures. '+String(e));}
    }finally{if(rev===this.revision){this.switching.set(false);void this.publish();}}
  }
  protected download(kind:'atlas'|'estimated'|'uv'|'report'){
    if(!this.report()||!this.meshUvs)return;
    const a=document.createElement('a');
    const url=kind==='estimated'?this.estimatedUrl():kind==='atlas'?this.atlasUrl():URL.createObjectURL(kind==='uv'?
      new Blob([this.meshUvs.slice().buffer],{type:'application/octet-stream'}):
      new Blob([this.reportText],{type:'application/json'}));
    a.href=url;a.download=(this.finish?'object-step11-':'object-step08-')+({atlas:'atlas.png',estimated:'estimated-atlas.png',uv:'uv-f32le.bin',report:'report.json'})[kind];
    a.click();if(kind!=='atlas'&&kind!=='estimated')setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  ngOnDestroy(){this.reset();}
  private async initPreview(rev:number,coords:Float32Array,indices:Uint32Array,uv:Float32Array){
    const canvas=this.previewCanvas?.nativeElement;
    if(!canvas||rev!==this.revision)return;
    const cleanup:(()=>void)[]=[];
    const dispose=()=>{for(const free of cleanup.reverse())free();cleanup.length=0;};
    try{
      // @ts-expect-error Three is installed without its declaration package.
      const THREE=await import('three');
      // @ts-expect-error The controls ship as JavaScript alongside Three.
      const {OrbitControls}=await import('three/examples/jsm/controls/OrbitControls.js');
      if(rev!==this.revision)return;
      const texture=await new THREE.TextureLoader().loadAsync(this.atlasUrl());
      cleanup.push(()=>texture.dispose());
      if(rev!==this.revision){dispose();return;}
      const renderer=new THREE.WebGLRenderer({canvas,antialias:true,preserveDrawingBuffer:true});
      cleanup.push(()=>renderer.dispose());
      if(texture.image.width>renderer.capabilities.maxTextureSize)throw Error('Atlas exceeds the GPU texture size.');
      texture.colorSpace=THREE.SRGBColorSpace;
      // Rust outputs bottom-origin UVs. Three flips the PNG during upload.
      // Avoid mip levels that would combine unrelated triangle tiles.
      texture.flipY=true;texture.generateMipmaps=false;
      texture.minFilter=THREE.LinearFilter;texture.magFilter=THREE.LinearFilter;
      const pos=new Float32Array(indices.length*3);
      for(let i=0;i<indices.length;i++){
        const j=indices[i]*3;
        pos[i*3]=coords[j];pos[i*3+1]=coords[j+1];pos[i*3+2]=coords[j+2];
      }
      const geometry=new THREE.BufferGeometry();
      cleanup.push(()=>geometry.dispose());
      geometry.setAttribute('position',new THREE.BufferAttribute(pos,3));
      geometry.setAttribute('uv',new THREE.BufferAttribute(uv,2));
      geometry.computeBoundingSphere();
      const {center,radius}=geometry.boundingSphere;
      const material=new THREE.MeshBasicMaterial({map:texture,side:THREE.DoubleSide});
      cleanup.push(()=>material.dispose());
      material.onBeforeCompile=(shader:{vertexShader:string;fragmentShader:string})=>{
        // With MSAA the pixel center can lie outside a thin triangle, so its
        // extrapolated UV can land in another island. Sample inside coverage.
        for(const stage of ['vertex','fragment'] as const){
          const chunk='uv_pars_'+stage;
          const key=stage==='vertex'?'vertexShader':'fragmentShader';
          shader[key]=shader[key].replace('#include <'+chunk+'>',
            THREE.ShaderChunk[chunk].replace('varying vec2 vMapUv;', 'centroid varying vec2 vMapUv;'));
        }
        shader.fragmentShader=shader.fragmentShader.replace('#include <map_fragment>',
          '#include <map_fragment>\n if (diffuseColor.a < 0.5) diffuseColor=vec4(0.26,0.30,0.34,1.0);');
      };
      const scene=new THREE.Scene();scene.background=new THREE.Color(0x101d2b);
      const model=new THREE.Mesh(geometry,material);
      scene.add(model);
      const camera=new THREE.OrthographicCamera(-1,1,1,-1,radius*.01,radius*10);
      renderer.setPixelRatio(Math.min(devicePixelRatio||1,2));
      const controls=new OrbitControls(camera,canvas);
      cleanup.push(()=>controls.dispose());
      controls.enablePan=false;controls.minZoom=0.5;controls.maxZoom=12;
      controls.target.copy(center);
      const draw=()=>renderer.render(scene,camera);
      if(this.finish){
        // Compute normals before splitting UV corners so texture seams don't become hard edges.
        const shared=new THREE.BufferGeometry();
        shared.setAttribute('position',new THREE.BufferAttribute(coords,3));
        shared.setIndex(new THREE.BufferAttribute(indices,1));
        shared.computeVertexNormals();
        const base:Float32Array=shared.attributes.normal.array;
        const normals=surfaceNormals(base,indices);
        shared.dispose();
        geometry.setAttribute('normal',new THREE.BufferAttribute(normals,3));
        this.pack=async()=>{
          const {finishedGlb}=await import('./finished-glb');
          return finishedGlb(pos,normals,uv,texture.image,this.roughness,this.metallic,this.opacity,this.showEstimates);
        };
        const studio=new THREE.MeshStandardMaterial({map:texture,side:THREE.DoubleSide});
        studio.onBeforeCompile=material.onBeforeCompile;
        cleanup.push(()=>studio.dispose());
        const sky=new THREE.HemisphereLight(0xfffaf4,0xd8e1ee,2.25);
        const key=new THREE.DirectionalLight(0xfff4e5,1.05);
        key.position.set(-3,4,5);
        const fill=new THREE.DirectionalLight(0xe6f0ff,0.42);
        fill.position.set(4,1,-2);
        scene.add(sky,key,fill);
        this.relight=()=>{
          const lit=this.stage===12;
          model.material=lit?studio:material;
          const clamp=(n:number,max=1)=>Math.max(0,Math.min(n,max));
          studio.roughness=clamp(this.roughness);
          studio.metalness=clamp(this.metallic);
          studio.opacity=clamp(this.opacity);
          studio.transparent=studio.opacity<1;
          const power=clamp(this.light,4);
          sky.intensity=2.81*power;key.intensity=0.60*power;fill.intensity=0.32*power;
          draw();
          if(lit)this.renderChange.emit(true);
        };
      }
      controls.addEventListener('change',draw);
      const resize=()=>{
        const w=canvas.clientWidth,h=canvas.clientHeight;
        if(!w||!h)return;
        const sx=radius*1.08*Math.max(1,w/h),sy=radius*1.08*Math.max(1,h/w);
        camera.left=-sx;camera.right=sx;camera.top=sy;camera.bottom=-sy;
        renderer.setSize(w,h,false);camera.updateProjectionMatrix();draw();
      };
      const observer=new ResizeObserver(resize);observer.observe(canvas);
      cleanup.push(()=>observer.disconnect());
      const directions:Record<string,number[]>={Front:[0,0,1],Back:[0,0,-1],Right:[1,0,0],Left:[-1,0,0],Top:[0,1,0],Bottom:[0,-1,0]};
      const render=(side:string)=>{
        const axis=directions[side];
        camera.position.copy(center).addScaledVector(new THREE.Vector3(...axis),radius*3);
        camera.zoom=1;controls.update();resize();
      };
      const replaceTexture=async(url:string)=>{
        const image=new Image();image.src=url;await image.decode();
        if(rev!==this.revision)return;
        texture.image=image;texture.needsUpdate=true;draw();
      };
      let shown=this.original;
      this.displaySurface=mesh=>{
        if(mesh===shown)return;
        shown=mesh;
        for(let i=0;i<mesh.faces.length;i++){
          const j=mesh.faces[i]*3;
          for(let k=0;k<3;k++)pos[i*3+k]=mesh.vertices[j+k];
        }
        geometry.attributes.position.needsUpdate=true;
        draw();
      };
      const selected=this.selectedSurface();
      if(selected)this.displaySurface(selected);
      this.previewScene={render,dispose,replaceTexture};this.previewReady.set(true);this.renderPreview();
      this.relight?.();
      void this.publish();
      this.status.set('UV atlas ready.');
    }catch(e){
      dispose();if(rev!==this.revision)return;
      this.previewScene=undefined;this.previewReady.set(false);
      if(rev===this.revision)this.status.set('Atlas ready. Textured preview unavailable. '+String(e));
    }
  }
}
