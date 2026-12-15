import { Component, ElementRef, Input, OnDestroy, ViewChild, signal } from '@angular/core';
import {RAM_LIMITS,resolveRamProfile,type RamProfile} from './ram-profile';
import { FormsModule } from '@angular/forms';
import type { SegmentArtifact, ViewArtifacts } from './reconstruction-artifacts';
import type { StepOneFilterResult } from './step-one-wasm-filter';

export type DepthOutput = {
  id: string; name: string; source: File; width: number; height: number;
  normalized: Float32Array; validity: Uint8Array; validPixels?:number;
};

type DepthMetadata = {
  method: string; normalization: unknown; units: string; depth_scale: number; gamma: number;
  width: number; height: number; valid_pixels: number; limitations: string[]
};
type DepthMessage = {
  type: string; stage?: string; percent?: number; message?: string; width?: number; height?: number;
  metadata?: string; normalized?: Float32Array; validity?: Uint8Array; elapsedMs?: number;
  format?: string; bytes?: Uint8Array
};

@Component({
  selector: 'app-object-depth-workbench', imports: [FormsModule], template:`
<section class="depth-panel" aria-labelledby="depth-title">
  <p>STEP 05 · LOCAL WASM</p><h2 id="depth-title">Object Depth Engine</h2>
  <p>Distance Transform generates a silhouette-derived thickness proxy. It does not measure physical depth or hidden surfaces.</p>
  @if (filteredBatch.length) {
    <div class="depth-handoff" data-step-five-handoff>
      <strong>Step 4 → Step 5 handoff: {{ readyCount() }} boundary-ready images</strong>
      <span>Distance Transform uses the current mask and segment map. Complete Step 4 for each image first. Running again replaces its depth edits.</span>
      <button type="button" data-depth-all (click)="startBatch()" [disabled]="busy()||batchActive()||readyCount()!==filteredBatch.length||(mode!=='mathematical'&&mode!=='python')">Process all depth maps</button>
      @for(output of outputs();track output.id){
        @if(output.id!=='local'){<span data-depth-result>{{output.id}} · {{output.width}} × {{output.height}} · {{output.validPixels}} valid pixels</span>}
      }
      <div class="controls"><label>Batch source <select [(ngModel)]="batchView" [disabled]="busy()||batchActive()" (ngModelChange)="clearSource()">
        @for (item of filteredBatch; track item.id) { <option [value]="item.id">Image {{ item.index }} · {{ item.file.name }}</option> }
      </select></label><button type="button" (click)="loadBatchSource()" [disabled]="busy()||batchActive()">Load selected batch</button><span>{{ selectedBatch()?.file?.name || 'Choose a batch image' }}</span></div>
    </div>
  }
  <fieldset [disabled]="busy()||batchActive()">
  <div class="controls">
    <label>Original RGBA image <input type="file" accept="image/png,image/webp,image/jpeg" (change)="loadImage($event)" /></label>
    <label>Height map (PNG or raw F32LE) <input type="file" accept="image/png,.png,.f32" (change)="loadHeight($event)" /></label>
    <label>Step 04 boundary JSON (optional) <input type="file" accept="application/json,.json" (change)="loadBoundary($event)" /></label>
  </div>
  <div class="controls">
    <label>Mode <select data-depth-mode [(ngModel)]="mode"><option value="mathematical">Distance Transform</option><option value="python">Python / OpenCV · local distance transform</option><option value="height_map">User height map</option>
      <option value="intelligent">Intelligent (adapter required)</option><option value="multi_view">Multi-view (Step 06)</option></select></label>
    <label>Width <input type="number" min="1" max="4096" [(ngModel)]="width" /></label>
    <label>Height <input type="number" min="1" max="4096" [(ngModel)]="height" /></label>
    <label>Depth scale <input type="number" min="0.001" step="0.05" [(ngModel)]="scale" /></label>
    <label>Curvature gamma <input type="number" min="0.01" max="16" step="0.1" [(ngModel)]="gamma" /></label>
    <label>Noise area <input type="number" min="1" max="10000" [(ngModel)]="noiseArea" /></label>
    <label>Normalization <select [(ngModel)]="normalization"><option [ngValue]="0">Global maximum</option><option [ngValue]="1">Fixed maximum</option>
      <option [ngValue]="2">Per component</option></select></label>
    @if (normalization===1) {<label>Fixed maximum px <input type="number" min="0.001" step="0.1" [(ngModel)]="fixedMaximum" /></label>}
    <label>Precision <select [(ngModel)]="precision"><option value="float32">Float32</option><option value="uint16">UInt16</option><option value="uint8">UInt8</option></select></label>
    <label>Segments <select [(ngModel)]="segmentMode"><option value="basic">Components</option><option value="advanced">Color regions</option></select></label>
    <label><input type="checkbox" [(ngModel)]="smoothing" /> Edge-aware smoothing</label>
  </div>
  </fieldset>
  <button type="button" (click)="run()" [disabled]="!image||busy()||batchActive()">Process depth</button>
  <button type="button" (click)="cancel()" [disabled]="!busy()&&!batchActive()">Cancel</button>
  <p role="status">{{status()}}</p><p>{{summary()}}</p>
  <div class="controls">
    <label>Preview <select [(ngModel)]="previewMode" (change)="renderPreview()"><option value="grayscale">Grayscale</option>
      <option value="color">Color depth</option><option value="validity">Validity mask</option></select></label>
    <label>Manual value <input type="number" min="0" max="1" step="0.05" [(ngModel)]="manualValue" /></label>
    <p>Click a valid pixel in the depth preview to correct its normalized value.</p>
  </div>
  <canvas #preview (pointerdown)="correct($event)" aria-label="Interactive object depth map"></canvas>
  <div class="controls">
    <label>Segment ID <input type="number" min="1" [(ngModel)]="segmentId" /></label>
    <label>Depth offset <input type="number" min="-1" max="1" step="0.05" [(ngModel)]="segmentOffset" /></label>
    <label>Blend radius <input type="number" min="0" max="32" [(ngModel)]="blendRadius" /></label>
    <button type="button" (click)="adjustSegment()" [disabled]="!normalized">Adjust segment</button>
  </div>
  <p>Drag to rotate the sampled surface proxy. This view does not create a final mesh.</p>
  <canvas #surface width="640" height="360" (pointerdown)="surfaceDown($event)" (pointermove)="surfaceMove($event)"
    (pointerup)="surfaceUp()" (pointercancel)="surfaceUp()" aria-label="Interactive sampled depth surface preview"></canvas>
  <div class="controls">
    <button type="button" (click)="downloadDepth()" [disabled]="!normalized">Download {{precision}} depth</button>
    <small>Float32 exports and Step 6 use normalized depth (0–1). Scale applies to the optional scaled file.</small>
    <button type="button" (click)="requestExport('f32')" [disabled]="!normalized">Download scaled F32</button>
    <button type="button" (click)="requestExport('validity')" [disabled]="!normalized">Download validity PNG</button>
    <button type="button" (click)="requestExport('json')" [disabled]="!normalized">Download metadata JSON</button>
  </div>
</section>`, styles: [`
.depth-panel{border:1px solid #dce1ee;border-radius:18px;background:#ffffff;padding:26px;margin-top:18px;box-shadow:0 4px 16px #2037780d;color:#172033}
.controls{display:flex;flex-wrap:wrap;gap:12px;margin:15px 0;align-items:center}.controls label{display:flex;gap:6px;align-items:center}
.controls:first-of-type label{display:grid;min-width:0;max-width:100%}.controls:first-of-type input[type=file]{width:100%;min-width:0}
.controls input[type=number]{width:78px}.depth-handoff{display:grid;gap:7px;border:1px solid #cde7d8;border-radius:12px;padding:12px;background:#f4fbf6;color:#177245;margin:14px 0}.depth-handoff span{font-size:.88rem;color:#4c6c59}
button{background:linear-gradient(135deg,#ffad42,#e65a00);color:#fff;border:0;border-radius:8px;padding:9px;margin-right:7px;cursor:pointer;font-weight:700}
button:disabled{opacity:.5}canvas{display:block;max-width:100%;margin:10px 0 20px;background:#111;image-rendering:pixelated}
#depth-title{margin-top:5px}
`]
})
export class ObjectDepthWorkbench implements OnDestroy {
  @ViewChild('preview') preview!: ElementRef<HTMLCanvasElement>;
  @ViewChild('surface') surface!: ElementRef<HTMLCanvasElement>;
  @Input() filteredBatch: readonly StepOneFilterResult[] = [];
  @Input() segmentArtifacts: ViewArtifacts<SegmentArtifact> = {};
  protected image: ImageData | null = null; protected heightFile: File | null = null; protected boundaryJson: string | undefined;
  protected mode = 'mathematical'; protected width = 1024; protected height = 1536; protected scale = 0.5; protected gamma = 0.8;
  protected noiseArea = 3;
  protected normalization = 0; protected fixedMaximum = 100; protected smoothing = false; protected precision = 'float32';
  protected segmentMode = 'basic'; protected previewMode = 'grayscale'; protected manualValue = 0.5; protected segmentId = 1;
  protected segmentOffset = 0.1; protected blendRadius = 3;
  protected status = signal('Choose a local RGBA image.'); protected summary = signal(''); protected busy = signal(false);
  protected normalized: Float32Array | null = null; protected validity: Uint8Array | null = null; protected metadata: DepthMetadata | null = null;
  @Input() boundaries: ViewArtifacts<{source:SegmentArtifact;json:Blob}> = {};
  @Input() ramProfile: RamProfile='auto';
  protected batchActive=signal(false);
  private queue:StepOneFilterResult[]=[];
  private loadedBoundary?:Blob;
  private origins=new Map<string,Blob>();
  protected ready(item:StepOneFilterResult):boolean {
    const entry=this.boundaries[item.id], s=entry?.source;
    return !!s && s===this.segmentArtifacts[item.id] && s.source===item.file && s.maskFile===item.binaryFile
      && item.status==='ready' && s.width===item.width && s.height===item.height;
  }
  protected readyCount():number{return this.filteredBatch.filter(item=>this.ready(item)).length;}
  ngOnChanges():void{
    const valid=(id:string)=>this.boundaries[id]?.json;
    if(this.batchActive() && this.queue.some(item=>!this.ready(item)))this.cancel();
    if(this.batchSourceId && this.loadedBoundary!==valid(this.batchSourceId))this.clearSource();
    this.outputs.update(items=>items.filter(item=>item.id==='local'||(valid(item.id)&&this.origins.get(item.id)===valid(item.id))));
    for(const [id,blob] of this.origins)if(blob!==valid(id))this.origins.delete(id);
  }
  protected clearSource():void{
    this.cancel();
    this.sourceFile=undefined;this.image=null;this.batchSourceId=null;this.loadedBoundary=undefined;
    this.batchMask=null;this.batchSegmentMap=null;this.boundaryJson=undefined;
    this.normalized=null;this.validity=null;this.metadata=null;this.summary.set('');
    if(this.preview)this.preview.nativeElement.width=0;
    if(this.surface)this.surface.nativeElement.width=640;
    this.status.set('Load a current source to process depth.');
  }
  protected startBatch():void{
    if(this.busy()||this.batchActive()||this.readyCount()!==this.filteredBatch.length||(this.mode!=='mathematical'&&this.mode!=='python'))return;
    this.queue=[...this.filteredBatch];this.batchActive.set(true);
    void this.advance();
  }
  private async advance():Promise<void>{
    const queue=this.queue;
    if(!queue.length){
      this.batchActive.set(false);
      this.status.set('Batch complete · '+this.filteredBatch.length+' relative depth maps verified.');
      return;
    }
    this.batchView=queue[0].id;
    try{
      await this.loadBatchSource();
      if(queue!==this.queue)return;
      if(this.sourceFile!==queue[0].file||this.loadedBoundary!==this.boundaries[this.batchView]?.json){this.batchActive.set(false);return;}
      await this.run();
      if(!this.busy())this.batchActive.set(false);
    }catch(error){this.cancel();this.status.set(String(error));}
  }
  protected batchView = 'batch-1';
  readonly outputs = signal<readonly DepthOutput[]>([]);
  private sourceFile?: File;
  private loadId = 0;
  private batchSourceId: string | null = null;
  private batchMask: { binary: Uint8Array; soft: Uint8Array } | null = null;
  private batchSegmentMap: Uint32Array | null = null;
  private worker: Worker | null = null; private yaw = 0.3; private pitch = 0.45; private dragging = false; private lastX = 0; private lastY = 0;
  constructor() { void this.loadConfig(); }
  private async loadConfig(): Promise<void> {
    try {
      const response = await fetch('/object-depth.config.json'); if (!response.ok) return;
      const config = await response.json() as Record<string, unknown>;
      if(this.loadId)return;
      if (config['mode'] === 'distance_transform') this.mode = 'mathematical';
      for (const [key, field] of [['depth_scale', 'scale'], ['gamma', 'gamma'], ['width', 'width'], ['height', 'height']] as const) {
        const value = config[key]; if (typeof value === 'number' && Number.isFinite(value) && value > 0) this[field] = value;
      }
      if (['float32', 'uint16', 'uint8'].includes(String(config['precision']))) this.precision = String(config['precision']);
    } catch {/* Checked-in defaults remain available offline. */ }
  }
  protected selectedBatch(): StepOneFilterResult | undefined { return this.filteredBatch.find(item => item.id === this.batchView); }
  protected async loadBatchSource(): Promise<void> {
    const item = this.selectedBatch();
    if (!item) { this.status.set('Choose a Step 1 batch image first.'); return; }
    if(!this.ready(item)){this.status.set('Extract a matching Step 4 boundary first.');return;}
    await this.loadSourceFile(item.file, item);
  }
  protected async loadImage(event: Event): Promise<void> {
    const file = (event.target as HTMLInputElement).files?.[0]; if (!file) return;
    await this.loadSourceFile(file);
  }
  private async loadSourceFile(file: File, batch?: StepOneFilterResult): Promise<void> {
    this.image=null;this.sourceFile=undefined;this.worker?.terminate();this.worker=null;
    this.normalized=null;this.summary.set('');this.preview.nativeElement.width=0;this.surface.nativeElement.width=640;
    const request = ++this.loadId;
    const boundary=batch?this.boundaries[batch.id]?.json:undefined;
    let bitmap: ImageBitmap | undefined;
    try {
      const json=await boundary?.text();
      bitmap = await createImageBitmap(file);
      if(batch&&(!this.ready(batch)||this.boundaries[batch.id]?.json!==boundary))return;
      if (request !== this.loadId) return;
      if (bitmap.width * bitmap.height > 8_000_000) throw Error('Browser input limit is 8 million pixels.');
      const c = document.createElement('canvas'); c.width = bitmap.width; c.height = bitmap.height; const ctx = c.getContext('2d', { willReadFrequently: true }); if (!ctx) throw Error('Canvas unavailable.');
      ctx.drawImage(bitmap, 0, 0); this.busy.set(false); this.image = ctx.getImageData(0, 0, c.width, c.height);
      this.batchSourceId = batch?.id ?? null;
      this.sourceFile = file;
      if (!batch) this.outputs.update(items => items.filter(item => item.id !== 'local'));
      this.batchMask = batch?.status === 'ready' && batch.binary && batch.soft ? { binary: new Uint8Array(batch.binary), soft: new Uint8Array(batch.soft) } : null;
      const segments = batch ? this.segmentArtifacts[batch.id] : undefined;
      this.batchSegmentMap = segments && segments.source === batch?.file && segments.maskFile === batch?.binaryFile
        ? new Uint32Array(segments.segmentMap) : null;
      if (batch) { this.width = c.width; this.height = c.height; }
      this.loadedBoundary=boundary;this.boundaryJson=json; this.normalized = null; this.validity = null; this.metadata = null; this.summary.set('');
      if (this.preview) this.preview.nativeElement.width = this.preview.nativeElement.height = 0;
      this.status.set(`${c.width} × ${c.height} ${batch ? 'Step 4 batch source with mask/segments ready' : 'local image ready'}.`);
    } catch (error) { this.status.set(String(error)); } finally { bitmap?.close(); }
  }
  protected loadHeight(event: Event): void { this.heightFile = (event.target as HTMLInputElement).files?.[0] ?? null; }
  protected async loadBoundary(event: Event): Promise<void> {
    const file = (event.target as HTMLInputElement).files?.[0]; if (!file) return;
    try {
      if(this.batchSourceId){this.status.set('Batch uses its verified Step 4 boundary.');return;}
      const request=this.loadId,json=await file.text();if(request!==this.loadId)return;
      this.boundaryJson = json; const data = JSON.parse(this.boundaryJson) as { width: number; height: number };
      if (!this.image || data.width !== this.image.width || data.height !== this.image.height) throw Error('Boundary JSON must align with the loaded image.');
      this.status.set('Step 04 boundary JSON ready.');
    } catch (error) { this.boundaryJson = undefined; this.status.set(String(error)); }
  }
  protected async run(): Promise<void> {
    if (!this.image || this.busy()) return;
    if (this.mode === 'multi_view') { this.status.set('Calibrated multi-view fusion is reserved for Step 06.'); return; }
    if(this.batchSourceId && (!this.batchMask||!this.batchSegmentMap||!this.boundaryJson||this.batchSourceId!==this.batchView||
      this.width!==this.image.width||this.height!==this.image.height)){
      this.status.set('Batch depth requires matching source dimensions, masks, segments and boundaries.');return;
    }
    if(!Number.isInteger(this.width)||!Number.isInteger(this.height)||this.width>4096||this.height>4096||
      !Number.isFinite(this.gamma)||this.gamma<=0||this.gamma>16||!Number.isFinite(this.scale)||this.scale<=0){
      this.status.set('Check dimensions, scale and gamma.');return;
    }
    if (this.width * this.height > 8_000_000 || this.width < 1 || this.height < 1) { this.status.set('Output resolution must be 1 to 8 million pixels.'); return; }
    if (!Number.isInteger(this.noiseArea) || this.noiseArea < 1 || this.noiseArea > 10000) { this.status.set('Noise area must be 1 to 10000.'); return; }
    if (this.mode === 'height_map' && !this.heightFile) { this.status.set('Choose a grayscale height PNG or raw F32LE file.'); return; }
    let heightBytes: Uint8Array | undefined; let heightType: 'png' | 'f32' | undefined;
    if (this.mode === 'height_map' && this.heightFile) { heightBytes = new Uint8Array(await this.heightFile.arrayBuffer()); heightType = this.heightFile.name.toLowerCase().endsWith('.f32') ? 'f32' : 'png'; }
    const id = this.batchSourceId ?? 'local';
    this.outputs.update(items => items.filter(item => item.id !== id));
    this.worker?.terminate(); this.normalized = null; this.validity = null; this.metadata = null; this.summary.set('');
    if (this.preview) this.preview.nativeElement.width = this.preview.nativeElement.height = 0;
    const worker = new Worker(new URL('./object-depth.worker', import.meta.url), { type: 'module' }); this.worker = worker;
    this.busy.set(true); this.status.set('Starting local depth worker…'); const source = this.image, rgba = new Uint8Array(source.data);
    worker.onmessage = (event: MessageEvent<DepthMessage>) => {
      if (this.worker !== worker) return; const message = event.data;
      if (message.type === 'progress') { this.status.set(`${message.stage}: ${message.percent}%`); return; }
      if (message.type === 'result' && message.normalized && message.validity && message.metadata) {
        this.normalized = message.normalized; this.validity = message.validity; this.metadata = JSON.parse(message.metadata) as DepthMetadata;
        const n=this.metadata.width*this.metadata.height;
        const valid=this.validity;
        if(!this.sourceFile||this.normalized.length!==n||valid.length!==n||!this.metadata.valid_pixels||
          valid.reduce((sum,v)=>sum+Number(v!==0),0)!==this.metadata.valid_pixels||
          this.normalized.some((v,i)=>!Number.isFinite(v)||v<0||v>1||(!valid[i]&&v!==0))||
          (this.batchMask&&this.metadata.method==='distance_transform'&&
            (this.metadata.width!==source.width||this.metadata.height!==source.height||this.batchMask.binary.some((v,i)=>!!v!==!!valid[i])))){
          this.clearSource();this.status.set('Invalid depth values or foreground mismatch.');return;
        }
        if(this.loadedBoundary)this.origins.set(id,this.loadedBoundary);
        const output: DepthOutput = {id,validPixels:this.metadata.valid_pixels, name: this.sourceFile.name, source: this.sourceFile, width: this.metadata.width,
          height: this.metadata.height, normalized: this.normalized, validity: this.validity};
        this.outputs.update(items => [output, ...items.filter(item => item.id !== id)]);
        this.status.set('Depth processing complete.'); this.busy.set(false);
        this.summary.set(`${this.metadata.method} · ${this.metadata.units} · ${this.metadata.valid_pixels} valid pixels · ` +
          `${(message.elapsedMs ?? 0).toFixed(2)} ms WASM call · ${this.metadata.limitations.join(' ')}`);
        this.renderPreview(); this.renderSurface();
        if(this.batchActive()){this.queue.shift();void this.advance();}
        return;
      }
      if (message.type === 'export' && message.bytes && message.format) { this.saveExport(message.format, message.bytes); return; }
      if (message.type === 'error') { this.batchActive.set(false); this.status.set(message.message ?? 'Depth worker failed.'); this.busy.set(false); }
    };
    worker.onerror = event => { if (this.worker !== worker) return; this.batchActive.set(false);this.status.set(event.message); this.busy.set(false); };
    const binary = this.batchMask ? new Uint8Array(this.batchMask.binary) : undefined;
    const soft = this.batchMask ? new Uint8Array(this.batchMask.soft) : undefined;
    const segmentMap = this.batchSegmentMap ? new Uint32Array(this.batchSegmentMap) : undefined;
    worker.postMessage({
      type: 'run', rgba, sourceWidth: source.width, sourceHeight: source.height, width: this.width, height: this.height,
      scale: this.scale, gamma: this.gamma, normalization: this.normalization, fixedMaximum: this.fixedMaximum, smoothing: this.smoothing,
      segmentMode: this.segmentMode, mode: this.mode, heightBytes, heightType, boundaryJson: this.boundaryJson, maxBytes: RAM_LIMITS[resolveRamProfile(this.ramProfile)].depthMaxBytes, noiseArea: this.noiseArea,
      binary, soft, segmentMap
    },
      { transfer: [rgba.buffer, ...(heightBytes ? [heightBytes.buffer] : []), ...(binary ? [binary.buffer] : []), ...(soft ? [soft.buffer] : []), ...(segmentMap ? [segmentMap.buffer] : [])] });
  }
  protected cancel(): void { ++this.loadId;this.queue=[];this.batchActive.set(false); this.worker?.terminate(); this.worker = null; this.busy.set(false); this.status.set('Depth processing cancelled.'); }
  protected renderPreview(): void {
    if (!this.preview || !this.normalized || !this.validity || !this.metadata) return;
    const c = this.preview.nativeElement; c.width = this.metadata.width; c.height = this.metadata.height;
    const pixels = new Uint8ClampedArray(c.width * c.height * 4); for (let i = 0; i < this.normalized.length; i++) {
      const v = this.normalized[i], valid = this.validity[i] != 0, o = i * 4;
      if (this.previewMode === 'validity') { const color = valid ? 255 : 0; pixels.set([color, color, color, 255], o); continue; }
      if (!valid) { pixels[o + 3] = 255; continue; }
      if (this.previewMode === 'color') { pixels.set([Math.round(v * 255), Math.round((1 - Math.abs(2 * v - 1)) * 255), Math.round((1 - v) * 255), 255], o); }
      else { const color = Math.round(v * 255); pixels.set([color, color, color, 255], o); }
    }
    c.getContext('2d')?.putImageData(new ImageData(pixels, c.width, c.height), 0, 0);
  }
  protected correct(event: PointerEvent): void {
    if (!this.worker || !this.metadata || !this.validity) return;
    const rect = this.preview.nativeElement.getBoundingClientRect(); const x = Math.floor((event.clientX - rect.left) * this.metadata.width / rect.width);
    const y = Math.floor((event.clientY - rect.top) * this.metadata.height / rect.height);
    if (x < 0 || y < 0 || x >= this.metadata.width || y >= this.metadata.height || this.validity[y * this.metadata.width + x] == 0) return;
    this.worker.postMessage({ type: 'correct', x, y, value: this.manualValue });
  }
  protected adjustSegment(): void { this.worker?.postMessage({ type: 'segment', id: this.segmentId, offset: this.segmentOffset, radius: this.blendRadius }); }
  protected surfaceDown(event: PointerEvent): void { this.dragging = true; this.lastX = event.clientX; this.lastY = event.clientY; this.surface.nativeElement.setPointerCapture(event.pointerId); }
  protected surfaceMove(event: PointerEvent): void {
    if (!this.dragging) return; this.yaw += (event.clientX - this.lastX) * 0.01; this.pitch = Math.max(-1.2, Math.min(1.2, this.pitch + (event.clientY - this.lastY) * 0.01));
    this.lastX = event.clientX; this.lastY = event.clientY; this.renderSurface();
  }
  protected surfaceUp(): void { this.dragging = false; }
  private renderSurface(): void {
    if (!this.surface || !this.normalized || !this.validity || !this.metadata) return; const c = this.surface.nativeElement, ctx = c.getContext('2d'); if (!ctx) return;
    ctx.fillStyle = '#101923'; ctx.fillRect(0, 0, c.width, c.height); const w = this.metadata.width, h = this.metadata.height;
    const step = Math.max(1, Math.ceil(Math.max(w, h) / 48)); const scale = 260 / Math.max(w, h); const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw);
    const sp = Math.sin(this.pitch), cp = Math.cos(this.pitch); const project = (x: number, y: number, z: number): [number, number] => {
      const xx = (x - w / 2) * scale, yy = (y - h / 2) * scale, zz = z * 85; const rx = xx * cy + zz * sy, rz = -xx * sy + zz * cy;
      return [c.width / 2 + rx, c.height / 2 + yy * cp - rz * sp];
    };
    ctx.strokeStyle = '#67d6c4'; ctx.lineWidth = 0.7; for (let y = 0; y < h; y += step) {
      ctx.beginPath(); let connected = false; for (let x = 0; x < w; x += step) {
        const i = y * w + x;
        if (this.validity[i] == 0) { connected = false; continue; } const [px, py] = project(x, y, this.normalized[i]); if (connected) ctx.lineTo(px, py); else ctx.moveTo(px, py); connected = true;
      } ctx.stroke();
    }
    for (let x = 0; x < w; x += step) {
      ctx.beginPath(); let connected = false; for (let y = 0; y < h; y += step) {
        const i = y * w + x;
        if (this.validity[i] == 0) { connected = false; continue; } const [px, py] = project(x, y, this.normalized[i]); if (connected) ctx.lineTo(px, py); else ctx.moveTo(px, py); connected = true;
      } ctx.stroke();
    }
  }
  protected downloadDepth(): void {
    if (this.precision === 'float32' && this.normalized) {
      const data = new DataView(new ArrayBuffer(this.normalized.byteLength));
      this.normalized.forEach((v, i) => data.setFloat32(i * 4, v, true));
      this.saveExport('normalized', new Uint8Array(data.buffer));
    } else this.requestExport(this.precision === 'uint8' ? 'png8' : 'png16');
  }
  protected requestExport(format: 'png8' | 'png16' | 'f32' | 'validity' | 'json'): void { this.worker?.postMessage({ type: 'export', format }); }
  private saveExport(format: string, bytes: Uint8Array): void {
    const types: Record<string, [string, string]> = {
      png8: ['object-depth-8bit.png', 'image/png'],
      png16: ['object-depth-16bit.png', 'image/png'], normalized: ['object-depth-f32le.bin', 'application/octet-stream'],
      f32: ['object-depth-scaled-f32le.bin', 'application/octet-stream'],
      validity: ['object-depth-validity.png', 'image/png'], json: ['object-depth-metadata.json', 'application/json']
    };
    const [name, type] = types[format]; const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type })); const link = document.createElement('a');
    link.href = url; link.download = this.batchSourceId ? this.batchSourceId+'-'+name : name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  ngOnDestroy(): void { this.cancel(); }
}
