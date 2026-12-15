import {Component,ElementRef,EventEmitter,Input,OnChanges,OnDestroy,Output,ViewChild,signal} from '@angular/core';
import {FormsModule} from '@angular/forms';
import type { MaskRaster, SegmentArtifact, StepMaskArtifact, ViewArtifacts } from './reconstruction-artifacts';
import type { StepOneFilterResult } from './step-one-wasm-filter';

type Edit={op:string;id:number;target:number;index:number};
type Session={mask:File|null;history:Edit[];settings:ReturnType<ObjectSegmentationWorkbench['settings']>};
type Segment={segment_id:number;pixel_count:number;bounding_box:number[];centroid:number[];average_color:number[];
  adjacent_segments:number[];semantic_label:string|null;confidence:number|null};
type Snapshot={width:number;height:number;count:number;metadata:string;map:Uint32Array;preview:Uint8Array};

@Component({selector:'app-object-segmentation-workbench',imports:[FormsModule],template:`
<section class="segment-panel" aria-labelledby="segment-title">
  <p class="eyebrow">STEP 03 · LOCAL WASM</p><h2 id="segment-title">Object Segmentation Engine</h2>
  <p>Color regions and connected components are geometric groups, not semantic parts.</p>
  @if (filteredBatch.length) {
    <div class="segment-handoff" data-step-three-handoff>
      <strong>Step 2 → Step 3 handoff: {{ filteredBatch.length }} filtered images</strong>
      <span>{{completed().length}} / {{filteredBatch.length}} verified · edited views retain their settings</span>
      <button type="button" data-segment-all (click)="processBatch()" [disabled]="busy()||batchRunning()">Segment all images</button>
      @for(item of filteredBatch; track item.id){
        <span>Image {{item.index}} · {{completed().includes(item.id)?'Verified':item.status==='ready'?'Ready':item.status}}</span>
      }
    </div>
  }
  <div class="controls">
    <label>Step 1 view <select [(ngModel)]="sourceView" (ngModelChange)="switchView()" [disabled]="busy()||batchRunning()"><option value="front">Front</option><option value="back">Back</option><option value="left">Left</option><option value="right">Right</option>
      @if (filteredBatch.length) { <optgroup label="Step 2 six-image handoff">@for (item of filteredBatch; track item.id) { <option [value]="item.id">Image {{ item.index }} · {{ item.file.name }}</option> }</optgroup> }
    </select></label>
    <button type="button" (click)="loadSelectedSource()" [disabled]="!selectedSource()||busy()||batchRunning()">Load selected view</button>
    <span>{{selectedSource()?.name || 'Choose this view in Step 1 first'}}</span>
  </div>
  <label>Additional aligned foreground mask <input type="file" accept="image/png" (change)="loadMask($event)" [disabled]="!original||busy()||batchRunning()" /></label>
  <p class="hint">The assigned Step 1 or Step 2 mask travels with this view. For Step 4, assign any replacement mask in Step 1. This workbench also accepts a same-size PNG for an independent inspection.</p>
  <fieldset class="controls" [disabled]="busy()||batchRunning()">
    <label>Mode <select [(ngModel)]="mode"><option value="basic">Basic</option><option value="advanced">Advanced</option><option value="intelligent">Intelligent (ONNX adapter required)</option></select></label>
    <label>Connectivity <select [(ngModel)]="connectivity"><option [ngValue]="4">4</option><option [ngValue]="8">8</option></select></label>
    <label>Mask threshold <input type="number" min="0" max="255" [(ngModel)]="threshold" /></label>
    <label>Noise area <input type="number" min="1" max="10000" [(ngModel)]="noiseArea" /></label>
    <label>Color clusters <input type="number" min="1" max="32" [(ngModel)]="clusters" /></label>
    <label>Superpixel size <input type="number" min="2" max="64" [(ngModel)]="cell" /></label>
    <label><input type="checkbox" [(ngModel)]="edgeAware" /> Edge aware</label>
    <label>Minimum area <input type="number" min="1" max="10000" [(ngModel)]="minimumArea" /></label>
    <button type="button" (click)="minimumArea=8">Reduce small regions (8 px)</button>
    <button type="button" (click)="minimumArea=1">Keep fine details (1 px)</button>
    <label>Seed <input type="number" min="0" [(ngModel)]="seed" /></label>
  </fieldset>
  <p class="hint">For fewer small regions, increase minimum area. Running again replaces edits on this view.</p>
  <button type="button" (click)="run()" [disabled]="!original||busy()||batchRunning()">{{busy()?'Processing…':'Segment object'}}</button>
  <button type="button" (click)="cancel()" [disabled]="!busy()&&!batchRunning()">Cancel</button>
  <button type="button" (click)="undo()" [disabled]="!session?.history?.length||busy()||batchRunning()">Undo edit</button>
  <p role="status">{{status()}}</p>
  <label>Preview <select [(ngModel)]="previewMode" (change)="render()"><option value="segments">False-color segment IDs</option><option value="source">Original colors (including gray and black)</option></select></label>
  <canvas #preview (pointerdown)="select($event)" aria-label="Color-coded object segments; click to select" ></canvas>
  @if (selectedId()) {<p>Selected segment: {{selectedId()}}</p>}
  <div class="controls">
    <label>Merge into ID <input type="number" min="1" [(ngModel)]="targetId" /></label>
    <button type="button" (click)="merge()" [disabled]="!selectedId() || busy() || batchRunning()">Merge selected</button>
    <button type="button" (click)="split()" [disabled]="!selectedId() || busy() || batchRunning()">Split selected pixel</button>
    <button type="button" (click)="paint()" [disabled]="!selectedId() || busy() || batchRunning()">Paint selected pixel into target ID</button>
    <button type="button" (click)="toggleLock()" [disabled]="!selectedId() || busy() || batchRunning()">{{lockedIds.has(selectedId())?'Unlock':'Lock'}} selected</button>
  </div>
  <div class="controls">
    <button type="button" (click)="downloadMap()" [disabled]="!segments||busy()||batchRunning()">Download raw u32 map</button>
    <button type="button" (click)="downloadMapPng()" [disabled]="!segments||busy()||batchRunning()">Download lossless ID PNG</button>
    <button type="button" (click)="downloadMetadata()" [disabled]="!segments||busy()||batchRunning()">Download JSON metadata</button>
    <button type="button" (click)="downloadPreview()" [disabled]="!segments||busy()||batchRunning()">Download preview PNG</button>
  </div>
  <p>{{summary()}}</p>
</section>`,styles:[`
.segment-panel{border:1px solid #dce1ee;border-radius:18px;background:#ffffff;padding:26px;margin-top:18px;box-shadow:0 4px 16px #2037780d}.hint{margin:8px 0;color:#5b6478;font-size:.88rem}
fieldset{border:0;padding:0;min-width:0}select,input{max-width:100%}.controls{display:flex;flex-wrap:wrap;gap:14px;margin:16px 0;align-items:center}.controls label{display:flex;gap:7px;align-items:center}
.controls input[type=number]{width:75px}.segment-handoff{display:grid;gap:7px;border:1px solid #cde7d8;border-radius:12px;padding:12px;background:#f4fbf6;color:#177245;margin:14px 0}.segment-handoff span{font-size:.88rem;color:#4c6c59}
button{background:linear-gradient(135deg,#ffad42,#e65a00);color:#fff;border:0;border-radius:8px;padding:9px;cursor:pointer;font-weight:700}
button:disabled{opacity:.5}canvas{display:block;max-width:100%;max-height:640px;background:repeating-conic-gradient(#d8dcea 0% 25%,#f5f6fc 0% 50%) 50%/20px 20px;image-rendering:pixelated}
` ]})
export class ObjectSegmentationWorkbench implements OnChanges, OnDestroy {
  @ViewChild('preview') preview!:ElementRef<HTMLCanvasElement>;
  @Input() sourceFiles:Record<string,File|undefined>={};
  @Input() sourceMasks:Record<string,File|undefined>={};
  @Input() stepMasks:ViewArtifacts<StepMaskArtifact>={};
  @Input() filteredBatch: readonly StepOneFilterResult[] = [];
  @Output() segmentsReady = new EventEmitter<{ view: string; source: File; artifact: SegmentArtifact | null }>();
  protected sourceView='front';
  protected mode='advanced';protected connectivity=4;protected threshold=128;protected noiseArea=3;protected clusters=6;
  protected previewMode:'segments'|'source'='segments';
  protected cell=8;protected edgeAware=true;protected minimumArea=1;protected seed=0;protected targetId=1;
  protected status=signal('Choose a local image.');protected summary=signal('');protected busy=signal(false);
  protected selectedId=signal(0);protected lockedIds=new Set<number>();
  protected segments:Snapshot|null=null;protected original:ImageData|null=null;
  private alignedMask: { width: number; height: number; values: Uint8Array } | null = null;
  private loadedSourceFile:File|null=null;private loadedSourceView='';private loadedStepMaskFile:File|null=null;
  private imageRequest=0;private maskRequest=0;
  private worker:Worker|null=null;private selectedPixel=-1;private requestId=0;
  private actualMaskFile: File | null = null;
  private masksForSnapshot: MaskRaster | null = null;
  private maskLoading = false;

  protected batchRunning = signal(false);
  protected completed = signal<string[]>([]);
  private batchToken = 0;
  private finish?: (success:boolean)=>void;
  public settings() {
    const {mode,connectivity,threshold,noiseArea,clusters,cell,edgeAware,minimumArea,seed}=this;
    return {mode,connectivity,threshold,noiseArea,clusters,cell,edgeAware,minimumArea,seed};
  }
  private sessions = new WeakMap<File,Session>();
  protected session?:Session;
  private pending?:Edit;
  private previousBatch: readonly StepOneFilterResult[] = [];

  protected switchView():void {
    this.imageRequest++;
    this.maskRequest++;
    this.resetSegments();
    this.original=null;
    this.loadedSourceFile=null;
    this.alignedMask=null;
    this.actualMaskFile=null;
    this.status.set('Load the selected view.');
  }

  protected async processBatch():Promise<void>{
    if(this.busy()||this.batchRunning())return;
    const items=this.filteredBatch;
    const invalid=items.filter(i=>i.status!=='ready'||!i.binaryFile||!i.soft||!i.binary);
    if(invalid.length){
      this.status.set('Prepare masks first for images '+invalid.map(i=>i.index).join(', '));
      return;
    }
    const token=++this.batchToken;
    const settings=this.settings();
    this.batchRunning.set(true);
    try {
      for(const item of items){
        this.sourceView=item.id;
        this.switchView();
        await this.loadSelectedSource(false);
        if(token!==this.batchToken||this.loadedSourceFile!==item.file||!this.actualMaskFile)return;
        const saved=this.sessions.get(item.file);
        const keep=saved?.mask===item.binaryFile && saved.history.length>0 ? saved : undefined;
        Object.assign(this,keep?.settings??settings);
        const success=await new Promise<boolean>(resolve=>{
          this.finish=resolve;
          void this.run(keep).then(()=>{if(!this.busy())resolve(false);}).catch(error=>{
            this.status.set(String(error));resolve(false);
          });
        });
        this.finish=undefined;
        if(!success||token!==this.batchToken)return;
      }
      this.status.set('Batch complete · '+items.length+' segment maps verified.');
    } finally {
      if(token===this.batchToken){this.batchRunning.set(false);this.finish=undefined;}
    }
  }

  protected undo():void {
    if(!this.session?.history.length)return;
    Object.assign(this,this.session.settings);
    void this.run({...this.session,history:this.session.history.slice(0,-1)});
  }

  ngOnChanges(): void {
    if(this.previousBatch!==this.filteredBatch){
      const old=this.previousBatch;
      this.previousBatch=this.filteredBatch;
      this.completed.update(ids=>ids.filter(id=>{
        const item=this.selectedBatchItem(id), prior=old.find(i=>i.id===id);
        return item && item.file===prior?.file && item.binaryFile===prior.binaryFile;
      }));
      if(this.batchRunning() && old.some(i=>this.selectedBatchItem(i.id)?.binaryFile!==i.binaryFile))this.cancel();
    }
    if (this.loadedSourceFile && !this.projectSourceMatches()) {
      if(this.batchRunning())this.cancel();
      this.imageRequest++;
      this.maskRequest++;
      this.resetSegments();
      this.original = null;
      this.alignedMask = null;
      this.loadedSourceFile = null;
      this.actualMaskFile = null;
      this.maskLoading = false;
      this.status.set('Step 1 view or aligned mask changed. Load the selected view again.');
    }
  }

  private projectSourceMatches(): boolean {
    return this.selectedSource(this.loadedSourceView) === this.loadedSourceFile
      && this.selectedMask(this.loadedSourceView) === this.loadedStepMaskFile;
  }

  private selectedBatchItem(view = this.sourceView): StepOneFilterResult | undefined {
    return this.filteredBatch.find(item => item.id === view);
  }

  protected selectedSource(view = this.sourceView): File | undefined {
    return this.sourceFiles[view] ?? this.selectedBatchItem(view)?.file;
  }

  private selectedMask(view = this.sourceView): File | null {
    const batch = this.selectedBatchItem(view);
    if (batch?.status === 'ready' && batch.binaryFile) return batch.binaryFile;
    return this.sourceMasks[view] ?? null;
  }

  private resetSegments(): void {
    this.session=undefined;this.pending=undefined;
    this.worker?.terminate();
    this.worker = null;
    this.busy.set(false);
    this.segments = null;
    this.masksForSnapshot = null;
    this.selectedId.set(0);
    this.selectedPixel = -1;
    this.lockedIds.clear();
    this.summary.set('');
    if (this.preview) this.preview.nativeElement.width = this.preview.nativeElement.height = 0;
  }

  private publishSegments(artifact: SegmentArtifact | null): void {
    if (this.loadedSourceFile && this.projectSourceMatches()) {
      this.segmentsReady.emit({ view: this.loadedSourceView, source: this.loadedSourceFile, artifact });
    }
  }
  protected async loadSelectedSource(restore=true):Promise<void>{
    const view=this.sourceView,file=this.selectedSource(view);if(!file){this.status.set('Choose this view in Step 1 first.');return;}
    if(!await this.loadFile(file)||this.sourceView!==view||this.selectedSource(view)!==file)return;
    this.loadedSourceFile=file;this.loadedSourceView=view;
    const batch=this.selectedBatchItem(view),mask=this.selectedMask(view);this.loadedStepMaskFile=mask;
    if(batch?.status==='ready'&&batch.binary&&batch.soft&&mask){
      if(batch.width!==this.original!.width||batch.height!==this.original!.height){this.status.set('Step 2 mask dimensions do not match the selected batch image.');return;}
      this.alignedMask={width:batch.width,height:batch.height,values:new Uint8Array(batch.binary)};
      this.actualMaskFile=mask;this.maskLoading=false;
      this.status.set(`${this.original!.width} × ${this.original!.height} image ready with its Step 2 WASM mask.`);
    } else if(mask && !await this.loadMaskFile(mask))return;
    const saved=this.sessions.get(file);
    if(restore && saved && saved.mask===mask && this.projectSourceMatches()){Object.assign(this,saved.settings);await this.run(saved);}
  }
  protected loadMask(event:Event):void{
    const file=(event.target as HTMLInputElement).files?.[0];if(file){
      this.resetSegments();
      void this.loadMaskFile(file);
    }
  }
  private async loadFile(file:File):Promise<boolean>{
    const request=++this.imageRequest;
    let bitmap:ImageBitmap|undefined;
    try{bitmap=await createImageBitmap(file);if(bitmap.width*bitmap.height>4_000_000)throw Error('Step 03 browser limit is 4 million pixels.');
      const canvas=document.createElement('canvas');canvas.width=bitmap.width;canvas.height=bitmap.height;
      const context=canvas.getContext('2d',{willReadFrequently:true});if(!context)throw Error('Canvas unavailable.');
      context.drawImage(bitmap,0,0);const original=context.getImageData(0,0,canvas.width,canvas.height);
      if(request!==this.imageRequest || this.selectedSource()!==file)return false;
      this.original=original;this.alignedMask=null;this.actualMaskFile=null;this.maskLoading=false;this.maskRequest++;
      this.resetSegments();
      this.status.set(`${canvas.width} × ${canvas.height} local image ready.`);
      return true;
    }catch(error){if(request===this.imageRequest)this.status.set(String(error));return false;}finally{bitmap?.close();}
  }
  private async loadMaskFile(file:File):Promise<boolean>{
    const source=this.original;
    if(!source){this.status.set('Load a Step 1 image before its aligned mask.');return false;}
    const request=++this.maskRequest;
    this.maskLoading=true;this.actualMaskFile=null;this.alignedMask=null;
    let bitmap:ImageBitmap|undefined;
    try{
      bitmap=await createImageBitmap(file);
      if(request!==this.maskRequest||source!==this.original)return false;
      if(bitmap.width!==source.width||bitmap.height!==source.height)throw Error(`Mask must match source dimensions (${source.width} x ${source.height}).`);
      const canvas=document.createElement('canvas');canvas.width=bitmap.width;canvas.height=bitmap.height;
      const context=canvas.getContext('2d',{willReadFrequently:true});if(!context)throw Error('Mask canvas unavailable.');
      context.drawImage(bitmap,0,0);const rgba=context.getImageData(0,0,canvas.width,canvas.height).data;
      let usesAlpha=false;for(let i=3;i<rgba.length;i+=4)if(rgba[i]!==255){usesAlpha=true;break;}
      const values=new Uint8Array(bitmap.width*bitmap.height);
      for(let pixel=0;pixel<values.length;pixel++){
        const i=pixel*4;values[pixel]=usesAlpha?rgba[i+3]:Math.round(.2126*rgba[i]+.7152*rgba[i+1]+.0722*rgba[i+2]);
      }
      if(request!==this.maskRequest||source!==this.original)return false;
      this.alignedMask={width:bitmap.width,height:bitmap.height,values};
      this.actualMaskFile=file;
      this.status.set(`Aligned mask loaded (${bitmap.width} x ${bitmap.height}); white foreground, black background.`);
      return true;
    }catch(error){if(request===this.maskRequest){this.alignedMask=null;this.actualMaskFile=null;this.status.set(error instanceof Error?error.message:String(error));}return false;}
    finally{if(request===this.maskRequest)this.maskLoading=false;bitmap?.close();}
  }
  protected async run(restore?:Session):Promise<void>{
    if(!this.original||this.busy())return;
    if(this.sourceView!==this.loadedSourceView||this.selectedSource(this.sourceView)!==this.loadedSourceFile){this.status.set('The selected Step 1 view changed. Load it before segmenting.');return;}
    if(this.selectedMask(this.sourceView)!==this.loadedStepMaskFile){this.status.set('The Step 1 or Step 2 aligned mask changed. Reload the selected view before segmenting.');return;}
    if(this.maskLoading || (this.loadedStepMaskFile && !this.actualMaskFile)){
      this.status.set('Load the assigned mask before segmenting.');return;
    }
    if(this.mode==='intelligent'){this.status.set('No ONNX adapter is installed. Select Basic or Advanced.');return;}
    if(!Number.isInteger(this.noiseArea)||this.noiseArea<1||this.noiseArea>10000){this.status.set('Noise area must be 1 to 10000.');return;}
    if(!Number.isInteger(this.threshold)||this.threshold<0||this.threshold>255){this.status.set('Mask threshold must be 0 to 255.');return;}
    if(![4,8].includes(this.connectivity)){this.status.set('Connectivity must be 4 or 8.');return;}
    if(!Number.isInteger(this.clusters)||this.clusters<1||this.clusters>32){this.status.set('Color clusters must be 1 to 32.');return;}
    if(!Number.isInteger(this.cell)||this.cell<2||this.cell>64){this.status.set('Superpixel size must be 2 to 64.');return;}
    if(!Number.isInteger(this.minimumArea)||this.minimumArea<1||this.minimumArea>10000){this.status.set('Minimum area must be 1 to 10000.');return;}
    if(!Number.isSafeInteger(this.seed)||this.seed<0){this.status.set('Seed must be a non-negative safe integer.');return;}
    const source=this.original;
    const fullyOpaque=source.data.every((value,index)=>index%4!==3||value===255);
    if(fullyOpaque&&!this.alignedMask){this.status.set('This image is fully opaque. Load a same-size foreground mask before segmentation.');return;}
    const session=restore??{settings:this.settings(),mask:this.actualMaskFile,history:[] as Edit[]};
    this.resetSegments();
    const worker=new Worker(new URL('./object-segmentation.worker',import.meta.url),{type:'module'});
    this.worker=worker;this.segments=null;this.selectedId.set(0);this.selectedPixel=-1;this.lockedIds.clear();this.summary.set('');
    if(this.preview)this.preview.nativeElement.width=this.preview.nativeElement.height=0;
    this.busy.set(true);this.status.set('Starting local segmentation…');
    const requestId=++this.requestId,mode=this.mode,rgba=new Uint8Array(source.data);
    const batch=this.selectedBatchItem(this.sourceView);
    const assigned = this.stepMasks[this.sourceView];
    const step2Mask = batch && batch.file === this.loadedSourceFile && batch.binary && batch.soft && batch.binaryFile === this.actualMaskFile
      ? { binary: new Uint8Array(batch.binary), soft: new Uint8Array(batch.soft) }
      : assigned && assigned.source === this.loadedSourceFile && assigned.file === this.actualMaskFile
        ? { binary: new Uint8Array(assigned.binary), soft: new Uint8Array(assigned.soft) } : undefined;
    if (step2Mask && (step2Mask.binary.length !== source.width * source.height || step2Mask.soft.length !== source.width * source.height)) {
      this.resetSegments();
      this.status.set('Step 2 mask coordinates do not match the selected source.');
      return;
    }
    const foregroundMask=!step2Mask&&this.alignedMask?new Uint8Array(this.alignedMask.values):undefined;
    worker.onmessage=(event:MessageEvent<Record<string,unknown>>)=>{
      if(this.worker!==worker||Number(event.data['requestId'])!==this.requestId)return;
      if (!this.projectSourceMatches()) { this.resetSegments(); return; }
      const data=event.data;
      if(data['type']==='progress'){this.status.set(`Segmenting ${data['percent']}%`);return;}
      if(data['type']==='error'){this.finish?.(false);this.pending=undefined;this.busy.set(false);this.status.set(String(data['message']));return;}
      if(data['type']==='snapshot'){
        const snapshotWidth=Number(data['width']), snapshotHeight=Number(data['height']);
        const snapshotMap=data['map'] as Uint32Array;
        if(snapshotWidth!==this.original?.width||snapshotHeight!==this.original?.height||snapshotMap.length!==snapshotWidth*snapshotHeight||Number(data['count'])<1){this.busy.set(false);this.finish?.(false);this.status.set('Segmentation output failed source/Blender-compatible validation.');return;}
        const binary=(data['binary'] as Uint8Array | undefined)??this.masksForSnapshot?.binary;
        if(!binary||binary.length!==snapshotMap.length||snapshotMap.some((id,i)=>!!id!==!!binary[i])){
          this.resetSegments();this.finish?.(false);this.status.set('Mask and segment pixels differ. Reload the view.');return;
        }
        if(this.pending){session.history.push(this.pending);this.pending=undefined;}
        this.session=session;
        this.lockedIds.clear();
        for(const edit of session.history){
          if(edit.op==='lock')this.lockedIds.add(edit.id);
          if(edit.op==='unlock')this.lockedIds.delete(edit.id);
        }
        this.segments={width:snapshotWidth,height:snapshotHeight,count:Number(data['count']),metadata:String(data['metadata']),map:snapshotMap,preview:data['preview'] as Uint8Array};
        this.selectedId.set(Number(data['selectedId']));this.render();this.busy.set(false);
        if (data['binary'] instanceof Uint8Array && data['soft'] instanceof Uint8Array) this.masksForSnapshot = {
          width: this.segments.width, height: this.segments.height, binary: data['binary'], soft: data['soft'],
        };
        const tracked = this.actualMaskFile === this.loadedStepMaskFile;
        if (tracked && this.masksForSnapshot && this.loadedSourceFile) this.publishSegments({
          ...this.masksForSnapshot, source: this.loadedSourceFile, maskFile: this.actualMaskFile, segmentMap: this.segments.map,
        });
        if(tracked&&this.loadedSourceFile){
          this.sessions.set(this.loadedSourceFile,session);
          if(this.selectedBatchItem())this.completed.update(ids=>ids.includes(this.loadedSourceView)?ids:[...ids,this.loadedSourceView]);
        }
        this.finish?.(true);
        this.status.set(`${this.segments.count} segments · local ${mode} mode${tracked ? '' : ' · assign this mask in Step 1 to use the result in Step 4'}`);
      }else if(data['type']==='export'){
        const kind=String(data['kind']),names:Record<string,[string,string]>={map:['object-segments-u32le.bin','application/octet-stream'],png:['object-segments-id-rgba.png','image/png'],metadata:['object-segments.json','application/json']};
        const info=names[kind];if(info)this.download(data['bytes'] as Uint8Array,...info);
      }
    };
    worker.onerror=event=>{if(this.worker===worker){this.busy.set(false);this.finish?.(false);this.status.set(event.message);}};
    const transfer:Transferable[]=[rgba.buffer];if(foregroundMask)transfer.push(foregroundMask.buffer);
    if(step2Mask)transfer.push(step2Mask.binary.buffer,step2Mask.soft.buffer);
    worker.postMessage({type:'run',history:session.history,requestId,rgba,foregroundMask,step2Mask,width:source.width,height:source.height,threshold:this.threshold,noiseArea:this.noiseArea,mode,
      connectivity:this.connectivity,clusters:this.clusters,cell:this.cell,edgeAware:this.edgeAware,minimumArea:this.minimumArea,seed:this.seed},transfer);
  }
  protected cancel():void{this.batchToken++;this.finish?.(false);this.finish=undefined;this.batchRunning.set(false);this.imageRequest++;this.maskRequest++;this.resetSegments();this.requestId++;this.status.set('Segmentation cancelled. Reload the view to restore saved edits.');}
  private render():void{if(!this.segments||!this.preview)return;const canvas=this.preview.nativeElement;
    canvas.width=this.segments.width;canvas.height=this.segments.height;
    let pixels:Uint8ClampedArray<ArrayBuffer>;
    if(this.previewMode==='source'&&this.original){
      pixels=new Uint8ClampedArray(this.original.data);
      for(let i=0;i<this.segments.map.length;i++)if(this.segments.map[i]===0)pixels[i*4+3]=0;
    }else pixels=Uint8ClampedArray.from(this.segments.preview);
    canvas.getContext('2d')?.putImageData(new ImageData(pixels,canvas.width,canvas.height),0,0);
    const items=JSON.parse(this.segments.metadata) as Segment[];
    this.summary.set(`${items.reduce((n,s)=>n+s.pixel_count,0)} foreground pixels · ${items.length} regions · ${items.filter(i=>i.pixel_count<8).length} below 8 px`);
  }
  protected select(event:PointerEvent):void{if(!this.segments||this.busy())return;const canvas=this.preview.nativeElement,rect=canvas.getBoundingClientRect();
    const x=Math.floor((event.clientX-rect.left)*canvas.width/rect.width),y=Math.floor((event.clientY-rect.top)*canvas.height/rect.height);
    if(x<0||x>=canvas.width||y<0||y>=canvas.height)return;this.selectedPixel=y*canvas.width+x;
    this.selectedId.set(this.segments.map[this.selectedPixel]);
  }
  private edit(op:string):void{
    if(this.batchRunning()||!this.worker||!this.segments||this.busy()||this.sourceView!==this.loadedSourceView||!this.projectSourceMatches())return;
    const id=this.selectedId();
    if(op!=='unlock'&&this.lockedIds.has(id)){this.status.set('Unlock the selected region first.');return;}
    if(['merge','paint'].includes(op)&&(!Number.isInteger(this.targetId)||this.targetId<=0||this.targetId===id||this.lockedIds.has(this.targetId)||!this.segments.map.includes(this.targetId))){
      this.status.set('Choose a different, unlocked target ID present in this image.');return;
    }
    this.pending={op,id,target:this.targetId,index:this.selectedPixel};
    this.busy.set(true);
    this.worker.postMessage({type:'edit',requestId:++this.requestId,...this.pending});
  }
  protected merge():void{this.edit('merge');}
  protected split():void{if(this.selectedPixel>=0)this.edit('split');}
  protected paint():void{if(this.selectedPixel>=0)this.edit('paint');}
  protected toggleLock():void{if(!this.worker||!this.selectedId())return;const id=this.selectedId(),op=this.lockedIds.has(id)?'unlock':'lock';this.edit(op);}
  private download(bytes:Uint8Array,name:string,type:string):void{const blob=new Blob([Uint8Array.from(bytes)],{type});const url=URL.createObjectURL(blob);
    const link=document.createElement('a');link.href=url;link.download=this.loadedSourceView+'-'+name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  private export(kind:string):void{this.worker?.postMessage({type:'export',requestId:this.requestId,kind});}
  protected downloadMap():void{this.export('map');}
  protected downloadMapPng():void{this.export('png');}
  protected downloadMetadata():void{this.export('metadata');}
  protected downloadPreview():void{if(!this.segments)return;this.preview.nativeElement.toBlob(blob=>{if(!blob)return;
    const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=this.loadedSourceView+'-'+(this.previewMode==='source'?'object-source-preview.png':'object-segments-preview.png');link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);},'image/png');}
  ngOnDestroy():void{this.cancel();this.worker=null;this.segments=null;}
}
