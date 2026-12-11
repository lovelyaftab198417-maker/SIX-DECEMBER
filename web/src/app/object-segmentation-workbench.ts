import {Component,ElementRef,EventEmitter,Input,OnChanges,OnDestroy,Output,ViewChild,signal} from '@angular/core';
import {FormsModule} from '@angular/forms';
import type { MaskRaster, SegmentArtifact, StepMaskArtifact, ViewArtifacts } from './reconstruction-artifacts';

type Segment={segment_id:number;pixel_count:number;bounding_box:number[];centroid:number[];average_color:number[];
  adjacent_segments:number[];semantic_label:string|null;confidence:number|null};
type Snapshot={width:number;height:number;count:number;metadata:string;map:Uint32Array;preview:Uint8Array};

@Component({selector:'app-object-segmentation-workbench',imports:[FormsModule],template:`
<section class="segment-panel" aria-labelledby="segment-title">
  <p class="eyebrow">STEP 03 · LOCAL WASM</p><h2 id="segment-title">Object Segmentation Engine</h2>
  <p>Color regions and connected components are geometric groups, not semantic parts.</p>
  <div class="controls">
    <label>Step 1 view <select [(ngModel)]="sourceView"><option value="front">Front</option><option value="back">Back</option><option value="left">Left</option><option value="right">Right</option></select></label>
    <button type="button" (click)="loadSelectedSource()" [disabled]="!sourceFiles[sourceView]">Load selected view</button>
    <span>{{sourceFiles[sourceView]?.name || 'Choose this view in Step 1 first'}}</span>
  </div>
  <label>Additional aligned foreground mask <input type="file" accept="image/png" (change)="loadMask($event)" [disabled]="!original" /></label>
  <p class="hint">The assigned Step 1 or Step 2 mask travels with this view. For Step 4, assign any replacement mask in Step 1. This workbench also accepts a same-size PNG for an independent inspection.</p>
  <div class="controls">
    <label>Mode <select [(ngModel)]="mode"><option value="basic">Basic</option><option value="advanced">Advanced</option><option value="intelligent">Intelligent (ONNX adapter required)</option></select></label>
    <label>Connectivity <select [(ngModel)]="connectivity"><option [ngValue]="4">4</option><option [ngValue]="8">8</option></select></label>
    <label>Mask threshold <input type="number" min="0" max="255" [(ngModel)]="threshold" /></label>
    <label>Noise area <input type="number" min="1" max="10000" [(ngModel)]="noiseArea" /></label>
    <label>Color clusters <input type="number" min="1" max="32" [(ngModel)]="clusters" /></label>
    <label>Superpixel size <input type="number" min="2" max="64" [(ngModel)]="cell" /></label>
    <label><input type="checkbox" [(ngModel)]="edgeAware" /> Edge aware</label>
    <label>Minimum area <input type="number" min="1" max="10000" [(ngModel)]="minimumArea" /></label>
    <label>Seed <input type="number" min="0" [(ngModel)]="seed" /></label>
  </div>
  <button type="button" (click)="run()" [disabled]="!original||busy()">{{busy()?'Processing…':'Segment object'}}</button>
  <button type="button" (click)="cancel()" [disabled]="!busy()">Cancel</button>
  <p role="status">{{status()}}</p>
  <label>Preview <select [(ngModel)]="previewMode" (change)="render()"><option value="segments">False-color segment IDs</option><option value="source">Original colors (including gray and black)</option></select></label>
  <canvas #preview (pointerdown)="select($event)" aria-label="Color-coded object segments; click to select" ></canvas>
  @if (selectedId()) {<p>Selected segment: {{selectedId()}}</p>}
  <div class="controls">
    <label>Merge into ID <input type="number" min="1" [(ngModel)]="targetId" /></label>
    <button type="button" (click)="merge()" [disabled]="!selectedId() || busy()">Merge selected</button>
    <button type="button" (click)="split()" [disabled]="!selectedId() || busy()">Split selected pixel</button>
    <button type="button" (click)="paint()" [disabled]="!selectedId() || busy()">Paint selected pixel into target ID</button>
    <button type="button" (click)="toggleLock()" [disabled]="!selectedId() || busy()">{{lockedIds.has(selectedId())?'Unlock':'Lock'}} selected</button>
  </div>
  <div class="controls">
    <button type="button" (click)="downloadMap()" [disabled]="!segments">Download raw u32 map</button>
    <button type="button" (click)="downloadMapPng()" [disabled]="!segments">Download lossless ID PNG</button>
    <button type="button" (click)="downloadMetadata()" [disabled]="!segments">Download JSON metadata</button>
    <button type="button" (click)="downloadPreview()" [disabled]="!segments">Download preview PNG</button>
  </div>
  <p>{{summary()}}</p>
</section>`,styles:[`
.segment-panel{border:1px solid #dce1ee;border-radius:18px;background:#ffffff;padding:26px;margin-top:18px;box-shadow:0 4px 16px #2037780d}.hint{margin:8px 0;color:#5b6478;font-size:.88rem}
.controls{display:flex;flex-wrap:wrap;gap:14px;margin:16px 0;align-items:center}.controls label{display:flex;gap:7px;align-items:center}
.controls input[type=number]{width:75px}button{background:linear-gradient(135deg,#ffad42,#e65a00);color:#fff;border:0;border-radius:8px;padding:9px;cursor:pointer;font-weight:700}
button:disabled{opacity:.5}canvas{display:block;max-width:100%;max-height:640px;background:repeating-conic-gradient(#d8dcea 0% 25%,#f5f6fc 0% 50%) 50%/20px 20px;image-rendering:pixelated}
` ]})
export class ObjectSegmentationWorkbench implements OnChanges, OnDestroy {
  @ViewChild('preview') preview!:ElementRef<HTMLCanvasElement>;
  @Input() sourceFiles:Record<string,File|undefined>={};
  @Input() sourceMasks:Record<string,File|undefined>={};
  @Input() stepMasks:ViewArtifacts<StepMaskArtifact>={};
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

  ngOnChanges(): void {
    if (this.loadedSourceFile && !this.projectSourceMatches()) {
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
    return this.sourceFiles[this.loadedSourceView] === this.loadedSourceFile
      && (this.sourceMasks[this.loadedSourceView] ?? null) === this.loadedStepMaskFile;
  }

  private resetSegments(): void {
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
  protected async loadSelectedSource():Promise<void>{
    const view=this.sourceView,file=this.sourceFiles[view];if(!file){this.status.set('Choose this view in Step 1 first.');return;}
    if(!await this.loadFile(file)||this.sourceView!==view||this.sourceFiles[view]!==file)return;
    this.loadedSourceFile=file;this.loadedSourceView=view;
    const mask=this.sourceMasks[view]??null;this.loadedStepMaskFile=mask;
    if(mask) await this.loadMaskFile(mask);
  }
  protected loadMask(event:Event):void{
    const file=(event.target as HTMLInputElement).files?.[0];if(file){
      this.publishSegments(null);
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
      if(request!==this.imageRequest)return false;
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
  protected async run():Promise<void>{
    if(!this.original||this.busy())return;
    if(this.sourceView!==this.loadedSourceView||this.sourceFiles[this.sourceView]!==this.loadedSourceFile){this.status.set('The selected Step 1 view changed. Load it before segmenting.');return;}
    if((this.sourceMasks[this.sourceView]??null)!==this.loadedStepMaskFile){this.status.set('The Step 1 aligned mask changed. Reload the selected view before segmenting.');return;}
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
    this.publishSegments(null);
    this.resetSegments();
    const worker=new Worker(new URL('./object-segmentation.worker',import.meta.url),{type:'module'});
    this.worker=worker;this.segments=null;this.selectedId.set(0);this.selectedPixel=-1;this.lockedIds.clear();this.summary.set('');
    if(this.preview)this.preview.nativeElement.width=this.preview.nativeElement.height=0;
    this.busy.set(true);this.status.set('Starting local segmentation…');
    const requestId=++this.requestId,mode=this.mode,rgba=new Uint8Array(source.data);
    const assigned = this.stepMasks[this.sourceView];
    const step2Mask = assigned && assigned.source === this.loadedSourceFile && assigned.file === this.actualMaskFile
      ? { binary: new Uint8Array(assigned.binary), soft: new Uint8Array(assigned.soft) } : undefined;
    if (step2Mask && (assigned!.width !== source.width || assigned!.height !== source.height)) {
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
      if(data['type']==='error'){this.busy.set(false);this.status.set(String(data['message']));return;}
      if(data['type']==='snapshot'){
        const snapshotWidth=Number(data['width']), snapshotHeight=Number(data['height']);
        const snapshotMap=data['map'] as Uint32Array;
        if(snapshotWidth!==this.original?.width||snapshotHeight!==this.original?.height||snapshotMap.length!==snapshotWidth*snapshotHeight||Number(data['count'])<1){this.busy.set(false);this.status.set('Segmentation output failed source/Blender-compatible validation.');return;}
        this.segments={width:snapshotWidth,height:snapshotHeight,count:Number(data['count']),metadata:String(data['metadata']),map:snapshotMap,preview:data['preview'] as Uint8Array};
        this.selectedId.set(Number(data['selectedId']));this.render();this.busy.set(false);
        if (data['binary'] instanceof Uint8Array && data['soft'] instanceof Uint8Array) this.masksForSnapshot = {
          width: this.segments.width, height: this.segments.height, binary: data['binary'], soft: data['soft'],
        };
        const tracked = this.actualMaskFile === this.loadedStepMaskFile;
        if (tracked && this.masksForSnapshot && this.loadedSourceFile) this.publishSegments({
          ...this.masksForSnapshot, source: this.loadedSourceFile, maskFile: this.actualMaskFile, segmentMap: this.segments.map,
        });
        this.status.set(`${this.segments.count} segments · local ${mode} mode${tracked ? '' : ' · assign this mask in Step 1 to use the result in Step 4'}`);
      }else if(data['type']==='export'){
        const kind=String(data['kind']),names:Record<string,[string,string]>={map:['object-segments-u32le.bin','application/octet-stream'],png:['object-segments-id-rgba.png','image/png'],metadata:['object-segments.json','application/json']};
        const info=names[kind];if(info)this.download(data['bytes'] as Uint8Array,...info);
      }
    };
    worker.onerror=event=>{if(this.worker===worker){this.busy.set(false);this.status.set(event.message);}};
    const transfer:Transferable[]=[rgba.buffer];if(foregroundMask)transfer.push(foregroundMask.buffer);
    if(step2Mask)transfer.push(step2Mask.binary.buffer,step2Mask.soft.buffer);
    worker.postMessage({type:'run',requestId,rgba,foregroundMask,step2Mask,width:source.width,height:source.height,threshold:this.threshold,noiseArea:this.noiseArea,mode,
      connectivity:this.connectivity,clusters:this.clusters,cell:this.cell,edgeAware:this.edgeAware,minimumArea:this.minimumArea,seed:this.seed},transfer);
  }
  protected cancel():void{if(!this.busy())return;this.resetSegments();this.requestId++;this.status.set('Segmentation cancelled.');}
  private render():void{if(!this.segments||!this.preview)return;const canvas=this.preview.nativeElement;
    canvas.width=this.segments.width;canvas.height=this.segments.height;
    let pixels:Uint8ClampedArray<ArrayBuffer>;
    if(this.previewMode==='source'&&this.original){
      pixels=new Uint8ClampedArray(this.original.data);
      for(let i=0;i<this.segments.map.length;i++)if(this.segments.map[i]===0)pixels[i*4+3]=0;
    }else pixels=Uint8ClampedArray.from(this.segments.preview);
    canvas.getContext('2d')?.putImageData(new ImageData(pixels,canvas.width,canvas.height),0,0);
    const items=JSON.parse(this.segments.metadata) as Segment[];
    this.summary.set(`${items.reduce((n,s)=>n+s.pixel_count,0)} foreground pixels · ${items.length} segment metadata entries`);
  }
  protected select(event:PointerEvent):void{if(!this.segments)return;const canvas=this.preview.nativeElement,rect=canvas.getBoundingClientRect();
    const x=Math.floor((event.clientX-rect.left)*canvas.width/rect.width),y=Math.floor((event.clientY-rect.top)*canvas.height/rect.height);
    if(x<0||x>=canvas.width||y<0||y>=canvas.height)return;this.selectedPixel=y*canvas.width+x;
    this.selectedId.set(this.segments.map[this.selectedPixel]);
  }
  private edit(op:string):void{
    if(!this.worker||!this.segments||this.busy()||this.sourceView!==this.loadedSourceView||!this.projectSourceMatches())return;
    this.publishSegments(null);
    this.busy.set(true);
    this.worker.postMessage({type:'edit',requestId:++this.requestId,op,id:this.selectedId(),target:this.targetId,index:this.selectedPixel});
  }
  protected merge():void{this.edit('merge');}
  protected split():void{if(this.selectedPixel>=0)this.edit('split');}
  protected paint():void{if(this.selectedPixel>=0)this.edit('paint');}
  protected toggleLock():void{if(!this.worker||!this.selectedId())return;const id=this.selectedId(),op=this.lockedIds.has(id)?'unlock':'lock';this.edit(op);if(op==='lock')this.lockedIds.add(id);else this.lockedIds.delete(id);}
  private download(bytes:Uint8Array,name:string,type:string):void{const blob=new Blob([Uint8Array.from(bytes)],{type});const url=URL.createObjectURL(blob);
    const link=document.createElement('a');link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  private export(kind:string):void{this.worker?.postMessage({type:'export',requestId:this.requestId,kind});}
  protected downloadMap():void{this.export('map');}
  protected downloadMapPng():void{this.export('png');}
  protected downloadMetadata():void{this.export('metadata');}
  protected downloadPreview():void{if(!this.segments)return;this.preview.nativeElement.toBlob(blob=>{if(!blob)return;
    const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=this.previewMode==='source'?'object-source-preview.png':'object-segments-preview.png';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);},'image/png');}
  ngOnDestroy():void{this.worker?.terminate();this.worker=null;this.segments=null;}
}
