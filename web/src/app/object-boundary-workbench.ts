import {Component,ElementRef,OnDestroy,ViewChild,signal} from '@angular/core';
import {FormsModule} from '@angular/forms';

type BoundaryOutput={json:string;normalizedJson:string;svg:string;smoothingApplied:boolean;binary:Uint8Array;previews:Uint8Array[];elapsedMs:number};
type BoundaryData={width:number;height:number;boundaries:{boundary_id:number;segment_id:number;is_hole:boolean;
  original_points:number[][];optimized_points:number[][]}[];object_iou:number;original_point_count:number;
  optimized_point_count:number;elapsed_ms:number};
type BoundarySettings={epsilon_px:number;show_outer:boolean;show_holes:boolean;show_segments:boolean;show_points:boolean;curve_smoothing:boolean};

@Component({selector:'app-object-boundary-workbench',imports:[FormsModule],template:`
<section class="boundary-panel" aria-labelledby="boundary-title">
  <p>STEP 04 · LOCAL WASM</p><h2 id="boundary-title">Object Boundary Engine</h2>
  <label>Original RGBA image <input type="file" accept="image/png,image/webp,image/jpeg" (change)="load($event)" /></label>
  <div class="controls">
    <label>View <select [(ngModel)]="view" (change)="render()"><option value="all">Selected layers</option><option value="original">Original image</option><option value="mask">Object mask</option>
      <option value="outer">Outer boundaries</option><option value="holes">Internal holes</option><option value="segments">Segment boundaries</option>
      <option value="points">Vector points</option></select></label>
    <label>Tolerance (px) <input type="number" min="0" max="20" step="0.25" [(ngModel)]="tolerance" /></label>
    <label>Minimum IoU <input type="number" min="0" max="1" step="0.001" [(ngModel)]="minimumIou" /></label>
    <label>Noise area <input type="number" min="1" max="10000" [(ngModel)]="noiseArea" /></label>
    <label><input type="checkbox" [(ngModel)]="normalized" /> Normalized JSON coordinates</label>
    <label><input type="checkbox" [(ngModel)]="smooth" /> Bézier smoothing for SVG (accuracy guarded)</label>
  </div>
  <div class="controls">
    <label><input type="checkbox" [(ngModel)]="showOuter" (change)="render()" /> Outer</label>
    <label><input type="checkbox" [(ngModel)]="showHoles" (change)="render()" /> Holes</label>
    <label><input type="checkbox" [(ngModel)]="showSegments" (change)="render()" /> Segments</label>
    <label><input type="checkbox" [(ngModel)]="showPoints" (change)="render()" /> Points</label>
  </div>
  <button type="button" (click)="run()" [disabled]="!original||busy()">Extract boundaries</button>
  <button type="button" (click)="cancel()" [disabled]="!busy()">Cancel</button>
  <button type="button" (click)="downloadSvg()" [disabled]="!boundary">Download SVG</button>
  <button type="button" (click)="downloadJson()" [disabled]="!boundary">Download JSON</button>
  <button type="button" (click)="downloadPng()" [disabled]="!boundary">Download preview PNG</button>
  <p role="status">{{status()}}</p><p>{{metrics()}}</p>
  <canvas #canvas aria-label="Object boundary preview"></canvas>
</section>`,styles:[`
.boundary-panel{border:1px solid #244253;border-radius:18px;background:#0e2432;padding:26px;margin-top:18px}
.controls{display:flex;flex-wrap:wrap;gap:14px;margin:16px 0;align-items:center}.controls label{display:flex;gap:7px;align-items:center}
.controls input[type=number]{width:75px}button{background:#63e0ce;color:#08212a;border:0;border-radius:8px;padding:9px;margin-right:8px;cursor:pointer}
button:disabled{opacity:.5}canvas{display:block;max-width:100%;max-height:640px;background:repeating-conic-gradient(#aaa 0% 25%,#eee 0% 50%) 50%/20px 20px;image-rendering:pixelated}
`]})
export class ObjectBoundaryWorkbench implements OnDestroy{
  @ViewChild('canvas') canvas!:ElementRef<HTMLCanvasElement>;
  protected original:ImageData|null=null;protected boundary:BoundaryOutput|null=null;
  protected status=signal('Choose a local transparent image.');protected metrics=signal('');protected busy=signal(false);
  protected view='all';protected tolerance=1;protected minimumIou=0.99;protected normalized=false;protected smooth=false;
  protected noiseArea=3;
  protected showOuter=true;protected showHoles=true;protected showSegments=true;protected showPoints=true;
  private worker:Worker|null=null;
  constructor(){void this.loadConfig();}
  private async loadConfig():Promise<void>{try{const response=await fetch('/object-boundary.config.json');if(!response.ok)return;
    const settings=await response.json() as Partial<BoundarySettings>;
    if(typeof settings.epsilon_px==='number'&&Number.isFinite(settings.epsilon_px)&&settings.epsilon_px>=0)this.tolerance=settings.epsilon_px;
    for(const [key,field] of [['show_outer','showOuter'],['show_holes','showHoles'],['show_segments','showSegments'],['show_points','showPoints'],['curve_smoothing','smooth']] as const){
      const value=settings[key];if(typeof value==='boolean')this[field]=value;
    }this.render();}catch{/* Built-in defaults match the checked-in local config. */}}
  protected async load(event:Event):Promise<void>{const file=(event.target as HTMLInputElement).files?.[0];if(!file)return;
    let bitmap:ImageBitmap|undefined;
    try{bitmap=await createImageBitmap(file);if(bitmap.width*bitmap.height>4_000_000)throw Error('Browser limit is 4 million pixels.');
      const c=document.createElement('canvas');c.width=bitmap.width;c.height=bitmap.height;const ctx=c.getContext('2d',{willReadFrequently:true});if(!ctx)throw Error('Canvas unavailable.');
      ctx.drawImage(bitmap,0,0);this.cancel();this.original=ctx.getImageData(0,0,c.width,c.height);this.boundary=null;this.metrics.set('');this.status.set(`${c.width} × ${c.height} image ready.`);this.render();
    }catch(error){this.status.set(String(error));}finally{bitmap?.close();}}
  protected run():void{if(!this.original||this.busy())return;
    if(!Number.isInteger(this.noiseArea)||this.noiseArea<1||this.noiseArea>10000){this.status.set('Noise area must be 1 to 10000.');return;}
    if(!Number.isFinite(this.tolerance)||this.tolerance<0||!Number.isFinite(this.minimumIou)||this.minimumIou<0||this.minimumIou>1){this.status.set('Invalid boundary tolerance or IoU.');return;}
    this.boundary=null;this.metrics.set('');this.render();this.busy.set(true);
    const source=this.original,rgba=new Uint8Array(source.data);const worker=new Worker(new URL('./object-boundary.worker',import.meta.url),{type:'module'});
    this.worker=worker;worker.onmessage=(event:MessageEvent<{type:string;percent?:number;message?:string;data?:BoundaryOutput}>)=>{
      if(this.worker!==worker)return;
      const payload=event.data;if(payload.type==='progress'){this.status.set(`Tracing ${payload.percent}%`);return;}
      if(payload.type==='result'&&payload.data){this.boundary=payload.data;const result=JSON.parse(payload.data.json) as BoundaryData;
        this.metrics.set(`${result.boundaries.length} boundaries · IoU ${(100*result.object_iou).toFixed(2)}% · `+
          `${result.original_point_count} → ${result.optimized_point_count} points · ${payload.data.elapsedMs.toFixed(2)} ms (WASM boundary call)`+
          `${this.smooth?payload.data.smoothingApplied?' · Bézier SVG accepted':' · Bézier rejected; polygon SVG used':''}`);
        this.status.set('Boundary extraction complete.');this.render();
      }else{this.status.set(payload.message||'Boundary worker failed.');}
      worker.terminate();this.worker=null;this.busy.set(false);
    };
    worker.onerror=event=>{if(this.worker!==worker)return;this.status.set(event.message);worker.terminate();this.worker=null;this.busy.set(false);};
    worker.postMessage({rgba,width:source.width,height:source.height,tolerance:this.tolerance,minimumIou:this.minimumIou,smooth:this.smooth,noiseArea:this.noiseArea},[rgba.buffer]);
  }
  protected cancel():void{if(!this.worker)return;this.worker.terminate();this.worker=null;this.busy.set(false);this.status.set('Boundary extraction cancelled.');}
  protected render():void{if(!this.canvas)return;const source=this.original;if(!source)return;const c=this.canvas.nativeElement;
    c.width=source.width;c.height=source.height;const ctx=c.getContext('2d');if(!ctx)return;ctx.clearRect(0,0,c.width,c.height);
    if(this.view==='original'){ctx.putImageData(source,0,0);return;}
    if(this.view==='mask'&&this.boundary){const binary=this.boundary.binary;const pixels=new Uint8ClampedArray(c.width*c.height*4);for(let i=0;i<binary.length;i++){
      pixels.set([binary[i],binary[i],binary[i],255],4*i);}ctx.putImageData(new ImageData(pixels,c.width,c.height),0,0);return;}
    if(!this.boundary)return;
    const pixels=new Uint8ClampedArray(c.width*c.height*4);const [outer,holes,segments]=this.boundary.previews;
    for(let i=0;i<c.width*c.height;i++){const offset=i*4;const filled=this.boundary.binary[i]!=0;
      pixels.set(filled?[82,82,82,255]:[25,25,25,255],offset);}
    const draw=(layer:Uint8Array,skip?:Uint8Array,color?:number[])=>{for(let i=0;i<c.width*c.height;i++){const offset=i*4;if(layer[offset+3]&&(!skip||!skip[offset+3]))pixels.set(color??layer.subarray(offset,offset+4),offset);}};
    if(this.view==='all'){if(this.showSegments)draw(segments,undefined,[48,126,238,255]);if(this.showHoles)draw(holes);
      if(this.showOuter)draw(outer,holes,[96,250,82,255]);}
    else if(this.view==='holes')draw(holes);else if(this.view==='segments')draw(segments);else draw(outer,holes);
    ctx.putImageData(new ImageData(pixels,c.width,c.height),0,0);
    if(this.view==='points'||this.view==='all'&&this.showPoints){const data=JSON.parse(this.boundary.json) as BoundaryData;ctx.fillStyle='#b7d5ff';for(const ring of data.boundaries){if(ring.segment_id)continue;
      for(const [x,y] of ring.optimized_points){ctx.fillRect(x,y,1,1);}}}}
  private download(data:Blob,name:string):void{const url=URL.createObjectURL(data);const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  protected downloadSvg():void{if(!this.boundary)return;this.download(new Blob([this.boundary.svg],{type:'image/svg+xml'}),'object-boundaries.svg');}
  protected downloadJson():void{if(!this.boundary)return;this.download(new Blob([this.normalized?this.boundary.normalizedJson:this.boundary.json],{type:'application/json'}),'object-boundaries.json');}
  protected downloadPng():void{this.canvas.nativeElement.toBlob(blob=>{if(blob)this.download(blob,'object-boundaries-preview.png');},'image/png');}
  ngOnDestroy():void{this.worker?.terminate();this.worker=null;}
}
