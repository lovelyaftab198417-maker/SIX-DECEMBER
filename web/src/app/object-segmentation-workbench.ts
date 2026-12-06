import {Component,ElementRef,OnDestroy,ViewChild,signal} from '@angular/core';
import {FormsModule} from '@angular/forms';

type Segment={segment_id:number;pixel_count:number;bounding_box:number[];centroid:number[];average_color:number[];
  adjacent_segments:number[];semantic_label:string|null;confidence:number|null};
type Snapshot={width:number;height:number;count:number;metadata:string;map:Uint32Array;preview:Uint8Array};

@Component({selector:'app-object-segmentation-workbench',imports:[FormsModule],template:`
<section class="segment-panel" aria-labelledby="segment-title">
  <p class="eyebrow">STEP 03 · LOCAL WASM</p><h2 id="segment-title">Object Segmentation Engine</h2>
  <p>Color regions and connected components are geometric groups, not semantic parts.</p>
  <label>Original image <input type="file" accept="image/png,image/webp,image/jpeg" (change)="load($event)" /></label>
  <div class="controls">
    <label>Mode <select [(ngModel)]="mode"><option value="basic">Basic</option><option value="advanced">Advanced</option><option value="intelligent">Intelligent (ONNX adapter required)</option></select></label>
    <label>Connectivity <select [(ngModel)]="connectivity"><option [ngValue]="4">4</option><option [ngValue]="8">8</option></select></label>
    <label>Alpha threshold <input type="number" min="0" max="255" [(ngModel)]="threshold" /></label>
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
    <button type="button" (click)="merge()" [disabled]="!selectedId()">Merge selected</button>
    <button type="button" (click)="split()" [disabled]="!selectedId()">Split selected pixel</button>
    <button type="button" (click)="paint()" [disabled]="!selectedId()">Paint selected pixel into target ID</button>
    <button type="button" (click)="toggleLock()" [disabled]="!selectedId()">{{lockedIds.has(selectedId())?'Unlock':'Lock'}} selected</button>
  </div>
  <div class="controls">
    <button type="button" (click)="downloadMap()" [disabled]="!segments">Download raw u32 map</button>
    <button type="button" (click)="downloadMapPng()" [disabled]="!segments">Download lossless ID PNG</button>
    <button type="button" (click)="downloadMetadata()" [disabled]="!segments">Download JSON metadata</button>
    <button type="button" (click)="downloadPreview()" [disabled]="!segments">Download preview PNG</button>
  </div>
  <p>{{summary()}}</p>
</section>`,styles:[`
.segment-panel{border:1px solid #244253;border-radius:18px;background:#0e2432;padding:26px;margin-top:18px}
.controls{display:flex;flex-wrap:wrap;gap:14px;margin:16px 0;align-items:center}.controls label{display:flex;gap:7px;align-items:center}
.controls input[type=number]{width:75px}button{background:#63e0ce;color:#08212a;border:0;border-radius:8px;padding:9px;cursor:pointer}
button:disabled{opacity:.5}canvas{display:block;max-width:100%;max-height:640px;background:repeating-conic-gradient(#aaa 0% 25%,#eee 0% 50%) 50%/20px 20px;image-rendering:pixelated}
` ]})
export class ObjectSegmentationWorkbench implements OnDestroy {
  @ViewChild('preview') preview!:ElementRef<HTMLCanvasElement>;
  protected mode='advanced';protected connectivity=4;protected threshold=128;protected noiseArea=3;protected clusters=6;
  protected previewMode:'segments'|'source'='segments';
  protected cell=8;protected edgeAware=true;protected minimumArea=1;protected seed=0;protected targetId=1;
  protected status=signal('Choose a local image.');protected summary=signal('');protected busy=signal(false);
  protected selectedId=signal(0);protected lockedIds=new Set<number>();
  protected segments:Snapshot|null=null;protected original:ImageData|null=null;
  private worker:Worker|null=null;private selectedPixel=-1;private requestId=0;
  protected async load(event:Event):Promise<void>{
    const file=(event.target as HTMLInputElement).files?.[0];if(!file)return;
    let bitmap:ImageBitmap|undefined;
    try{bitmap=await createImageBitmap(file);if(bitmap.width*bitmap.height>4_000_000)throw Error('Step 03 browser limit is 4 million pixels.');
      const canvas=document.createElement('canvas');canvas.width=bitmap.width;canvas.height=bitmap.height;
      const context=canvas.getContext('2d',{willReadFrequently:true});if(!context)throw Error('Canvas unavailable.');
      context.drawImage(bitmap,0,0);this.original=context.getImageData(0,0,canvas.width,canvas.height);
      this.worker?.terminate();this.worker=null;this.busy.set(false);this.segments=null;this.selectedId.set(0);this.selectedPixel=-1;this.lockedIds.clear();this.summary.set('');
      if(this.preview)this.preview.nativeElement.width=this.preview.nativeElement.height=0;
      this.status.set(`${canvas.width} × ${canvas.height} local image ready.`);
    }catch(error){this.status.set(String(error));}finally{bitmap?.close();}
  }
  protected async run():Promise<void>{
    if(!this.original||this.busy())return;
    if(this.mode==='intelligent'){this.status.set('No ONNX adapter is installed. Select Basic or Advanced.');return;}
    if(!Number.isInteger(this.noiseArea)||this.noiseArea<1||this.noiseArea>10000){this.status.set('Noise area must be 1 to 10000.');return;}
    this.worker?.terminate();
    const worker=new Worker(new URL('./object-segmentation.worker',import.meta.url),{type:'module'});
    this.worker=worker;this.segments=null;this.selectedId.set(0);this.selectedPixel=-1;this.lockedIds.clear();this.summary.set('');
    if(this.preview)this.preview.nativeElement.width=this.preview.nativeElement.height=0;
    this.busy.set(true);this.status.set('Starting local segmentation…');
    const requestId=++this.requestId,mode=this.mode,source=this.original,rgba=new Uint8Array(source.data);
    worker.onmessage=(event:MessageEvent<Record<string,unknown>>)=>{
      if(this.worker!==worker||Number(event.data['requestId'])!==this.requestId)return;
      const data=event.data;
      if(data['type']==='progress'){this.status.set(`Segmenting ${data['percent']}%`);return;}
      if(data['type']==='error'){this.busy.set(false);this.status.set(String(data['message']));return;}
      if(data['type']==='snapshot'){
        this.segments={width:Number(data['width']),height:Number(data['height']),count:Number(data['count']),metadata:String(data['metadata']),map:data['map'] as Uint32Array,preview:data['preview'] as Uint8Array};
        this.selectedId.set(Number(data['selectedId']));this.render();this.busy.set(false);
        this.status.set(`${this.segments.count} segments · local ${mode} mode`);
      }else if(data['type']==='export'){
        const kind=String(data['kind']),names:Record<string,[string,string]>={map:['object-segments-u32le.bin','application/octet-stream'],png:['object-segments-id-rgba.png','image/png'],metadata:['object-segments.json','application/json']};
        const info=names[kind];if(info)this.download(data['bytes'] as Uint8Array,...info);
      }
    };
    worker.onerror=event=>{if(this.worker===worker){this.busy.set(false);this.status.set(event.message);}};
    worker.postMessage({type:'run',requestId,rgba,width:source.width,height:source.height,threshold:this.threshold,noiseArea:this.noiseArea,mode,
      connectivity:this.connectivity,clusters:this.clusters,cell:this.cell,edgeAware:this.edgeAware,minimumArea:this.minimumArea,seed:this.seed},[rgba.buffer]);
  }
  protected cancel():void{if(!this.busy())return;this.worker?.terminate();this.worker=null;this.requestId++;this.busy.set(false);this.status.set('Segmentation cancelled.');}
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
  private edit(op:string):void{if(!this.worker||!this.segments)return;this.worker.postMessage({type:'edit',requestId:++this.requestId,op,id:this.selectedId(),target:this.targetId,index:this.selectedPixel});}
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
