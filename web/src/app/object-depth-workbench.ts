import { Component, ElementRef, OnDestroy, ViewChild, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';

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
  <div class="controls">
    <label>Original RGBA image <input type="file" accept="image/png,image/webp,image/jpeg" (change)="loadImage($event)" /></label>
    <label>Height map (PNG or raw F32LE) <input type="file" accept="image/png,.png,.f32" (change)="loadHeight($event)" /></label>
    <label>Step 04 boundary JSON (optional) <input type="file" accept="application/json,.json" (change)="loadBoundary($event)" /></label>
  </div>
  <div class="controls">
    <label>Mode <select [(ngModel)]="mode"><option value="mathematical">Distance Transform</option><option value="height_map">User height map</option>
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
  <button type="button" (click)="run()" [disabled]="!image||busy()">Process depth</button>
  <button type="button" (click)="cancel()" [disabled]="!busy()">Cancel</button>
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
    <button type="button" (click)="requestExport('validity')" [disabled]="!normalized">Download validity PNG</button>
    <button type="button" (click)="requestExport('json')" [disabled]="!normalized">Download metadata JSON</button>
  </div>
</section>`, styles: [`
.depth-panel{border:1px solid #244253;border-radius:18px;background:#0e2432;padding:26px;margin-top:18px}
.controls{display:flex;flex-wrap:wrap;gap:12px;margin:15px 0;align-items:center}.controls label{display:flex;gap:6px;align-items:center}
.controls:first-of-type label{display:grid;min-width:0;max-width:100%}.controls:first-of-type input[type=file]{width:100%;min-width:0}
.controls input[type=number]{width:78px}button{background:#63e0ce;color:#08212a;border:0;border-radius:8px;padding:9px;margin-right:7px;cursor:pointer}
button:disabled{opacity:.5}canvas{display:block;max-width:100%;margin:10px 0 20px;background:#111;image-rendering:pixelated}
#depth-title{margin-top:5px}
`]
})
export class ObjectDepthWorkbench implements OnDestroy {
  @ViewChild('preview') preview!: ElementRef<HTMLCanvasElement>;
  @ViewChild('surface') surface!: ElementRef<HTMLCanvasElement>;
  protected image: ImageData | null = null; protected heightFile: File | null = null; protected boundaryJson: string | undefined;
  protected mode = 'mathematical'; protected width = 1024; protected height = 1536; protected scale = 0.5; protected gamma = 0.8;
  protected noiseArea = 3;
  protected normalization = 0; protected fixedMaximum = 100; protected smoothing = false; protected precision = 'float32';
  protected segmentMode = 'basic'; protected previewMode = 'grayscale'; protected manualValue = 0.5; protected segmentId = 1;
  protected segmentOffset = 0.1; protected blendRadius = 3;
  protected status = signal('Choose a local RGBA image.'); protected summary = signal(''); protected busy = signal(false);
  protected normalized: Float32Array | null = null; protected validity: Uint8Array | null = null; protected metadata: DepthMetadata | null = null;
  private worker: Worker | null = null; private yaw = 0.3; private pitch = 0.45; private dragging = false; private lastX = 0; private lastY = 0;
  constructor() { void this.loadConfig(); }
  private async loadConfig(): Promise<void> {
    try {
      const response = await fetch('/object-depth.config.json'); if (!response.ok) return;
      const config = await response.json() as Record<string, unknown>;
      if (config['mode'] === 'distance_transform') this.mode = 'mathematical';
      for (const [key, field] of [['depth_scale', 'scale'], ['gamma', 'gamma'], ['width', 'width'], ['height', 'height']] as const) {
        const value = config[key]; if (typeof value === 'number' && Number.isFinite(value) && value > 0) this[field] = value;
      }
      if (['float32', 'uint16', 'uint8'].includes(String(config['precision']))) this.precision = String(config['precision']);
    } catch {/* Checked-in defaults remain available offline. */ }
  }
  protected async loadImage(event: Event): Promise<void> {
    const file = (event.target as HTMLInputElement).files?.[0]; if (!file) return;
    let bitmap: ImageBitmap | undefined;
    try {
      bitmap = await createImageBitmap(file); if (bitmap.width * bitmap.height > 4_000_000) throw Error('Browser input limit is 4 million pixels.');
      const c = document.createElement('canvas'); c.width = bitmap.width; c.height = bitmap.height; const ctx = c.getContext('2d', { willReadFrequently: true }); if (!ctx) throw Error('Canvas unavailable.');
      ctx.drawImage(bitmap, 0, 0); this.worker?.terminate(); this.worker = null; this.busy.set(false); this.image = ctx.getImageData(0, 0, c.width, c.height);
      this.boundaryJson = undefined; this.normalized = null; this.validity = null; this.metadata = null; this.summary.set('');
      if (this.preview) this.preview.nativeElement.width = this.preview.nativeElement.height = 0;
      this.status.set(`${c.width} × ${c.height} local image ready.`);
    } catch (error) { this.status.set(String(error)); } finally { bitmap?.close(); }
  }
  protected loadHeight(event: Event): void { this.heightFile = (event.target as HTMLInputElement).files?.[0] ?? null; }
  protected async loadBoundary(event: Event): Promise<void> {
    const file = (event.target as HTMLInputElement).files?.[0]; if (!file) return;
    try {
      this.boundaryJson = await file.text(); const data = JSON.parse(this.boundaryJson) as { width: number; height: number };
      if (!this.image || data.width !== this.image.width || data.height !== this.image.height) throw Error('Boundary JSON must align with the loaded image.');
      this.status.set('Step 04 boundary JSON ready.');
    } catch (error) { this.boundaryJson = undefined; this.status.set(String(error)); }
  }
  protected async run(): Promise<void> {
    if (!this.image || this.busy()) return;
    if (this.mode === 'intelligent') { this.status.set('No local ONNX depth adapter is installed.'); return; }
    if (this.mode === 'multi_view') { this.status.set('Calibrated multi-view fusion is reserved for Step 06.'); return; }
    if (this.width * this.height > 4_000_000 || this.width < 1 || this.height < 1) { this.status.set('Output resolution must be 1 to 4 million pixels.'); return; }
    if (!Number.isInteger(this.noiseArea) || this.noiseArea < 1 || this.noiseArea > 10000) { this.status.set('Noise area must be 1 to 10000.'); return; }
    if (this.mode === 'height_map' && !this.heightFile) { this.status.set('Choose a grayscale height PNG or raw F32LE file.'); return; }
    let heightBytes: Uint8Array | undefined; let heightType: 'png' | 'f32' | undefined;
    if (this.mode === 'height_map' && this.heightFile) { heightBytes = new Uint8Array(await this.heightFile.arrayBuffer()); heightType = this.heightFile.name.toLowerCase().endsWith('.f32') ? 'f32' : 'png'; }
    this.worker?.terminate(); this.normalized = null; this.validity = null; this.metadata = null; this.summary.set('');
    if (this.preview) this.preview.nativeElement.width = this.preview.nativeElement.height = 0;
    const worker = new Worker(new URL('./object-depth.worker', import.meta.url), { type: 'module' }); this.worker = worker;
    this.busy.set(true); this.status.set('Starting local depth worker…'); const source = this.image, rgba = new Uint8Array(source.data);
    worker.onmessage = (event: MessageEvent<DepthMessage>) => {
      if (this.worker !== worker) return; const message = event.data;
      if (message.type === 'progress') { this.status.set(`${message.stage}: ${message.percent}%`); return; }
      if (message.type === 'result' && message.normalized && message.validity && message.metadata) {
        this.normalized = message.normalized; this.validity = message.validity; this.metadata = JSON.parse(message.metadata) as DepthMetadata;
        this.status.set('Depth processing complete.'); this.busy.set(false);
        this.summary.set(`${this.metadata.method} · ${this.metadata.units} · ${this.metadata.valid_pixels} valid pixels · ` +
          `${(message.elapsedMs ?? 0).toFixed(2)} ms WASM call · ${this.metadata.limitations.join(' ')}`);
        this.renderPreview(); this.renderSurface(); return;
      }
      if (message.type === 'export' && message.bytes && message.format) { this.saveExport(message.format, message.bytes); return; }
      if (message.type === 'error') { this.status.set(message.message ?? 'Depth worker failed.'); this.busy.set(false); }
    };
    worker.onerror = event => { if (this.worker !== worker) return; this.status.set(event.message); this.busy.set(false); };
    worker.postMessage({
      type: 'run', rgba, sourceWidth: source.width, sourceHeight: source.height, width: this.width, height: this.height,
      scale: this.scale, gamma: this.gamma, normalization: this.normalization, fixedMaximum: this.fixedMaximum, smoothing: this.smoothing,
      segmentMode: this.segmentMode, mode: this.mode, heightBytes, heightType, boundaryJson: this.boundaryJson, maxBytes: 160_000_000, noiseArea: this.noiseArea
    },
      { transfer: [rgba.buffer, ...(heightBytes ? [heightBytes.buffer] : [])] });
  }
  protected cancel(): void { this.worker?.terminate(); this.worker = null; this.busy.set(false); this.status.set('Depth processing cancelled.'); }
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
  protected downloadDepth(): void { this.requestExport(this.precision === 'uint8' ? 'png8' : this.precision === 'uint16' ? 'png16' : 'f32'); }
  protected requestExport(format: 'png8' | 'png16' | 'f32' | 'validity' | 'json'): void { this.worker?.postMessage({ type: 'export', format }); }
  private saveExport(format: string, bytes: Uint8Array): void {
    const types: Record<string, [string, string]> = {
      png8: ['object-depth-8bit.png', 'image/png'],
      png16: ['object-depth-16bit.png', 'image/png'], f32: ['object-depth-f32le.bin', 'application/octet-stream'],
      validity: ['object-depth-validity.png', 'image/png'], json: ['object-depth-metadata.json', 'application/json']
    };
    const [name, type] = types[format]; const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type })); const link = document.createElement('a');
    link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  ngOnDestroy(): void { this.worker?.terminate(); this.worker = null; }
}
