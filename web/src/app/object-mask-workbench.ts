import { Component, ElementRef, EventEmitter, Input, OnChanges, OnDestroy, Output, SimpleChanges, ViewChild, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { StepMaskArtifact } from './reconstruction-artifacts';
import { RAM_LIMITS, fitImageToRamProfile, resolveRamProfile, type RamProfile } from './ram-profile';
import type { StepOneFilterResult } from './step-one-wasm-filter';

type Mask = {
  width(): number; height(): number; status(): string; foreground(): number; background(): number;
  regions(): number; coverage(): number; bounds_json(): string; soft(): Uint8Array; binary(): Uint8Array;
  soft_png(): Uint8Array; binary_png(): Uint8Array; correct(x:number,y:number,radius:number,foreground:boolean):void; free():void;
};
type MaskModule = { default(): Promise<unknown>; BrowserObjectMask: new(
  rgba:Uint8Array,width:number,height:number,threshold:number|undefined,noiseArea:number|undefined,
  erode:boolean,dilate:boolean,open:boolean,close:boolean)=>Mask };

@Component({
  selector: 'app-object-mask-workbench', imports: [FormsModule],
  template: `
  <section class="mask-panel" aria-labelledby="mask-title">
    <p class="eyebrow">STEP 02 · LOCAL WASM</p><h2 id="mask-title">Object Mask Engine</h2>
    <p>Choose a Step 1 view to inspect its alpha channel. Fully opaque images need an aligned foreground mask in Step 3.</p>
    @if (filteredBatch.length) {
      <div class="mask-handoff" data-step-two-handoff>
        <strong>Step 1 WASM handoff: {{ filteredBatch.length }} filtered images</strong>
        <span>All six are {{ filteredBatch[0].width }} × {{ filteredBatch[0].height }} px PNG files.</span>
        <div class="batch-list">
          @for (item of filteredBatch; track item.id) {
            <span>{{ item.index }} · {{ item.status === 'ready' ? 'mask ready' : item.status === 'segmentation_required' ? 'needs segmentation' : item.status }}</span>
          }
        </div>
      </div>
    }
    <div class="mask-settings">
      <label>Step 1 view <select [(ngModel)]="sourceView" (ngModelChange)="changeView()">
        <option value="front">Front</option><option value="back">Back</option><option value="left">Left</option><option value="right">Right</option>
        @if (filteredBatch.length) { <optgroup label="Step 1 six-image handoff">@for (item of filteredBatch; track item.id) { <option [value]="item.id">Image {{ item.index }} · {{ item.file.name }}</option> }</optgroup> }
      </select></label>
      <button type="button" (click)="loadSelectedSource()" [disabled]="!selectedSource()">Load selected view</button>
      <span>{{selectedSource()?.name || 'Choose this view in Step 1 first'}}</span>
    </div>
    <div class="mask-settings">
      <label>Alpha threshold {{threshold}} <input type="range" min="0" max="255" [(ngModel)]="threshold" (change)="process()" /></label>
      <label>Noise area <input type="number" min="1" max="10000" [(ngModel)]="noiseArea" (change)="process()" /></label>
      <label><input type="checkbox" [(ngModel)]="erode" (change)="process()" /> Erode</label>
      <label><input type="checkbox" [(ngModel)]="dilate" (change)="process()" /> Dilate</label>
      <label><input type="checkbox" [(ngModel)]="open" (change)="process()" /> Open</label>
      <label><input type="checkbox" [(ngModel)]="close" (change)="process()" /> Close</label>
    </div>
    <div class="mask-settings">
      <label>Preview <select [(ngModel)]="mode" (change)="draw()"><option value="original">Original</option><option value="binary">Binary</option><option value="soft">Soft</option><option value="overlay">Overlay</option></select></label>
      <label>Brush radius <input type="number" min="0" max="256" [(ngModel)]="radius" /></label>
      <label><input type="radio" name="mask-brush" [value]="true" [(ngModel)]="paint" /> Add</label>
      <label><input type="radio" name="mask-brush" [value]="false" [(ngModel)]="paint" /> Remove</label>
    </div>
    <button type="button" (click)="undo()" [disabled]="!brushStrokes.length">Undo brush</button>
    <button type="button" (click)="resetMask()" [disabled]="!mask">Reset mask</button>
    <p role="status">{{status()}}</p>
    <canvas #preview (pointerdown)="correct($event)" aria-label="Object mask preview; click to correct binary mask"></canvas>
    <div class="mask-actions"><button type="button" (click)="download('binary')" [disabled]="!mask || mask.status() !== 'ready'">Download binary PNG</button><button type="button" (click)="download('soft')" [disabled]="!mask || mask.status() !== 'ready'">Download soft PNG</button></div>
  </section>`,
  styles: [`
    .mask-panel{border:1px solid #dce1ee;border-radius:18px;background:#ffffff;padding:26px;margin-top:18px;box-shadow:0 4px 16px #2037780d}
    .mask-settings{display:flex;flex-wrap:wrap;gap:20px;margin:18px 0;color:#5b6478;align-items:center}
    .mask-settings label{display:flex;align-items:center;gap:8px}
    .mask-settings input[type=number]{width:76px}
    .mask-handoff{display:grid;gap:7px;border:1px solid #cde7d8;border-radius:12px;padding:12px;background:#f4fbf6;color:#177245}
    .mask-handoff span{font-size:.88rem;color:#4c6c59}.batch-list{display:flex;flex-wrap:wrap;gap:7px}.batch-list span{border:1px solid #cde7d8;border-radius:999px;padding:3px 8px;background:#fff}
    canvas{display:block;max-width:100%;max-height:640px;background:repeating-conic-gradient(#d8dcea 0% 25%,#f5f6fc 0% 50%) 50%/20px 20px;image-rendering:pixelated;touch-action:none}
    .mask-actions{display:flex;gap:12px;margin-top:18px}
    button{background:linear-gradient(135deg,#ffad42,#e65a00);border:0;border-radius:8px;padding:10px;color:#fff;cursor:pointer;font-weight:700}
    button:disabled{opacity:.5}
  `]
})
export class ObjectMaskWorkbench implements OnChanges, OnDestroy {
  @ViewChild('preview') preview!: ElementRef<HTMLCanvasElement>;
  @Output() maskReady = new EventEmitter<{ view: string; source: File; artifact: StepMaskArtifact | null }>();
  @Input() sourceFiles: Record<string, File | undefined> = {};
  @Input() filteredBatch: readonly StepOneFilterResult[] = [];
  @Input() ramProfile: RamProfile = 'auto';
  protected sourceView = 'front';
  protected status = signal('Choose a local image.');
  protected threshold = 128; protected noiseArea = 1;
  protected erode = false; protected dilate = false; protected open = false; protected close = false;
  protected mode = 'original'; protected radius = 4; protected paint = true;
  protected mask: Mask | null = null;
  private original: ImageData | null = null;
  private loadedFile: File | null = null;
  private loadedView = '';
  private wasm: MaskModule | null = null;
  private loadRequest = 0;
  protected brushStrokes: Array<{x:number;y:number;radius:number;foreground:boolean}> = [];

  private readonly edits = new WeakMap<File, ReturnType<ObjectMaskWorkbench['snapshot']>>();
  private snapshot() {
    const {threshold, noiseArea, erode, dilate, open, close} = this;
    return { threshold, noiseArea, erode, dilate, open, close, brushStrokes: [...this.brushStrokes] };
  }
  private defaults = this.snapshot();
  protected changeView(): void {
    this.resetLoadedState('Load the selected view to edit its mask.');
    Object.assign(this, this.defaults, {brushStrokes: []});
  }
  protected undo(): void {
    this.brushStrokes.pop();
    this.process();
  }
  protected resetMask(): void {
    Object.assign(this, this.defaults, {brushStrokes: []});
    this.process();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if ((changes['sourceFiles'] || changes['filteredBatch']) && this.loadedFile && this.selectedSource(this.loadedView) !== this.loadedFile) {
      this.resetLoadedState('The Step 1 source changed. Load the new view before editing the mask.');
    }
    if (changes['ramProfile'] && !changes['ramProfile'].firstChange && this.loadedFile) {
      const source = this.selectedSource(this.loadedView);
      if (source) void this.loadFile(source, this.loadedView);
    }
  }

  protected selectedSource(view = this.sourceView): File | undefined {
    return this.sourceFiles[view] ?? this.filteredBatch.find(item => item.id === view)?.file;
  }

  private resetLoadedState(message: string): void {
    ++this.loadRequest;
    this.mask?.free(); this.mask = null; this.original = null; this.loadedFile = null; this.loadedView = '';
    this.brushStrokes = [];
    if (this.preview) { this.preview.nativeElement.width = 0; this.preview.nativeElement.height = 0; }
    this.status.set(message);
  }

  protected loadSelectedSource(): void {
    const file = this.selectedSource();
    if (!file) { this.status.set('Choose this view in Step 1 first.'); return; }
    void this.loadFile(file, this.sourceView);
  }

  private async loadFile(file: File, view: string): Promise<void> {
    this.resetLoadedState('Loading mask…');
    const request = this.loadRequest;
    let bitmap: ImageBitmap | undefined;
    try {
      const profile = resolveRamProfile(this.ramProfile);
      const fitted = await fitImageToRamProfile(file, RAM_LIMITS[profile], file.name);
      bitmap = await createImageBitmap(fitted);
      const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
      const context = canvas.getContext('2d', {willReadFrequently:true}); if (!context) throw Error('Canvas unavailable.');
      context.drawImage(bitmap,0,0); const original = context.getImageData(0,0,canvas.width,canvas.height);
      if (request !== this.loadRequest || this.selectedSource() !== file) return;
      this.original = original;
      this.loadedFile = file;
      this.loadedView = view;
      const saved = this.edits.get(file);
      Object.assign(this, saved ?? this.defaults, {brushStrokes: [...(saved?.brushStrokes ?? [])]});
      if (!this.wasm) {
        const moduleUrl = '/object-mask-wasm/object_mask_wasm.js';
        const module = await import(/* @vite-ignore */ moduleUrl) as MaskModule;
        await module.default();
        this.wasm = module;
      }
      if (request === this.loadRequest) this.process(!saved);
    } catch(error) { if (request === this.loadRequest) this.status.set(error instanceof Error ? error.message : String(error)); }
    finally { bitmap?.close(); }
  }
  protected process(publish = true): void {
    if (!this.original || !this.wasm) return;
    if (this.selectedSource() !== this.loadedFile || this.sourceView !== this.loadedView) {
      this.status.set('The selected Step 1 view changed. Load it before adjusting the mask.');
      return;
    }
    if (!Number.isInteger(this.threshold) || this.threshold < 0 || this.threshold > 255 ||
        !Number.isInteger(this.noiseArea) || this.noiseArea < 1 || this.noiseArea > 10000) {
      this.status.set('Use an integer threshold (0–255) and noise area (1–10000). Last mask retained.');
      return;
    }
    try {
      const next = new this.wasm.BrowserObjectMask(new Uint8Array(this.original.data),this.original.width,this.original.height,
        this.threshold,this.noiseArea,this.erode,this.dilate,this.open,this.close);
      this.mask?.free();
      this.mask = next;
      for (const stroke of this.brushStrokes) next.correct(stroke.x, stroke.y, stroke.radius, stroke.foreground);
      this.updateStatus(); this.draw();
      if (publish) this.publishMask();
    } catch(error) { this.status.set(String(error)); }
  }
  private updateStatus(): void {
    if (!this.mask) return;
    if (this.mask.status() === 'segmentation_required') {this.status.set('Fully opaque image: background segmentation required.');return;}
    if (this.mask.status() === 'empty') { this.status.set('Empty mask. Last accepted mask retained. Reset or undo to recover.'); return; }
    const bounds = JSON.parse(this.mask.bounds_json()) as {x:number;y:number;width:number;height:number}|null;
    this.status.set(`${this.mask.width()} × ${this.mask.height()} · ${this.mask.foreground()} foreground · ${this.mask.background()} background · ${this.mask.coverage().toFixed(2)}% coverage · ${this.mask.regions()} regions · bbox ${bounds ? `${bounds.x},${bounds.y} ${bounds.width}×${bounds.height}` : 'empty'}`);
  }
  protected draw(): void {
    if (!this.original || !this.mask || !this.preview) return;
    const canvas = this.preview.nativeElement; canvas.width=this.original.width; canvas.height=this.original.height;
    const context=canvas.getContext('2d'); if(!context)return;
    const pixels=new Uint8ClampedArray(this.original.data);
    const soft=this.mask.soft(), binary=this.mask.binary();
    for(let i=0;i<binary.length;i++) {
      const j=i*4;
      if(this.mode==='binary'||this.mode==='soft') {const value=this.mode==='binary'?binary[i]:soft[i];pixels[j]=value;pixels[j+1]=value;pixels[j+2]=value;pixels[j+3]=255;}
      if(this.mode==='overlay'&&binary[i]) {pixels[j]=Math.round(pixels[j]*.45);pixels[j+1]=Math.round(pixels[j+1]*.45+140);pixels[j+2]=Math.round(pixels[j+2]*.45+90);pixels[j+3]=255;}
    }
    context.putImageData(new ImageData(pixels,canvas.width,canvas.height),0,0);
  }
  protected correct(event: PointerEvent): void {
    if (!this.mask || this.mask.status()==='segmentation_required') return;
    if (!Number.isInteger(this.radius) || this.radius < 0 || this.radius > 256) {
      this.status.set('Brush radius must be an integer from 0 to 256.'); return;
    }
    const rect=this.preview.nativeElement.getBoundingClientRect();
    const x=Math.floor((event.clientX-rect.left)*this.mask.width()/rect.width),y=Math.floor((event.clientY-rect.top)*this.mask.height()/rect.height);
    try {this.mask.correct(x,y,this.radius,this.paint);this.brushStrokes.push({x,y,radius:this.radius,foreground:this.paint});this.updateStatus();this.draw();this.publishMask();}catch(error){this.status.set(String(error));}
  }
  private publishMask(): void {
    if (!this.mask || !this.loadedFile || !this.loadedView || this.mask.status() !== 'ready'
      || this.selectedSource(this.loadedView) !== this.loadedFile) return;
    this.edits.set(this.loadedFile, this.snapshot());
    const bytes = this.mask.binary_png();
    const file = new File([Uint8Array.from(bytes)], `${this.loadedView}-step-02-mask.png`, { type: 'image/png' });
    this.maskReady.emit({ view: this.loadedView, source: this.loadedFile, artifact: {
      source: this.loadedFile, file, width: this.mask.width(), height: this.mask.height(),
      binary: this.mask.binary(), soft: this.mask.soft(),
    } });
  }
  protected download(which:'binary'|'soft'): void {
    if(!this.mask || this.mask.status() !== 'ready')return; const bytes=which==='binary'?this.mask.binary_png():this.mask.soft_png();
    const blob=new Blob([Uint8Array.from(bytes)],{type:'image/png'});const url=URL.createObjectURL(blob);
    const link=document.createElement('a');link.href=url;link.download=`${this.loadedView}-${which}-mask.png`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  ngOnDestroy(): void { ++this.loadRequest; this.mask?.free(); this.mask = null; }
}
