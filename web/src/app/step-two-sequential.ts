import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ObjectVolumeState } from './object-volume-state';
import { RAM_LIMITS, imageFitScale, resolveRamProfile, type RamLimits, type RamProfile } from './ram-profile';

type ViewName = 'front' | 'back' | 'right' | 'left';
type Mask = { status(): string; foreground(): number; binary_png(): Uint8Array; free(): void };
type MaskModule = { default(input: string): Promise<unknown>; BrowserObjectMask: new(
  rgba: Uint8Array, width: number, height: number, threshold: number, noise: number,
  erode: boolean, dilate: boolean, open: boolean, close: boolean) => Mask };
type Result = { view: ViewName; pixels: number; colors: number; texture: number; maskUrl: string; imageUrl: string; width: number; height: number };
type Analysis = { view: ViewName; pixels: number; colors: number; texture: number; width: number; height: number };
type BoundaryResult = { view: ViewName; count: number; iou: number; jsonUrl: string };
type BoundaryWorkerData = { json: string };
type DepthResult = { view: ViewName; valid: number; pngUrl: string; f32Url: string };
type VolumeReport = { dimensions: number[]; occupied: number; reprojection: { view_id: string; iou: number }[]; inferred_geometry: boolean };
type VolumeOutput = { metadata: string; bits: Uint8Array };

@Component({
  selector: 'app-step-two-sequential',
  imports: [FormsModule],
  template: `<section class="panel">
    <p>STEP 02 · COLOUR AND TEXTURE</p><h2>Analyse views in order</h2>
    <p>Images fit within the selected RAM profile budget. Colour count and texture contrast are estimates based on visible image pixels.</p>
    <label>RAM profile <select [(ngModel)]="ramProfile"><option value="auto">Auto</option><option value="2gb">2 GB</option><option value="4gb">4 GB</option><option value="8gb">8 GB</option><option value="16gb">16 GB</option><option value="32gb">32 GB</option></select></label>
    @for (view of views; track view) {
      <label>{{view}} <input type="file" accept="image/png,.png" (change)="choose(view, $event)" [disabled]="busy()" /></label>
    }
    <button type="button" (click)="run('analysis')" [disabled]="busy()">Analyse colour and texture</button>
    <p role="status">{{status()}}</p>
    @for (result of analysis(); track result.view) {
      <p>{{result.view}} · {{result.width}} × {{result.height}} · {{result.pixels}} visible pixels · {{result.colors}} RGB colours · texture contrast {{result.texture.toFixed(2)}}</p>
    }
  </section>
  <section class="panel">
    <p>STEP 03 · MASK AND BACKGROUND</p><h2>Create masks in order</h2>
    <p>Uses the Step 2 images. For an opaque image, provide an aligned foreground mask; transparent images use their existing alpha.</p>
    @for (view of views; track view) {
      <label>{{view}} foreground mask (optional) <input type="file" accept="image/png,.png" (change)="chooseMask(view, $event)" [disabled]="busy()" /></label>
      <label><input type="checkbox" (change)="choosePersonAi(view, $event)" [disabled]="busy()" /> {{view}}: use person-only AI if needed</label>
    }
    <button type="button" (click)="run('mask')" [disabled]="busy()">Create masks in order</button>
    <p role="status">{{status()}}</p>
    @for (result of results(); track result.view) {
      <p>{{result.view}} · {{result.width}} × {{result.height}} · {{result.pixels}} foreground pixels
        <a [href]="result.maskUrl" [download]="result.view + '-mask.png'">Download mask PNG</a>
        <a [href]="result.imageUrl" [download]="result.view + '-transparent.png'">Download transparent PNG</a></p>
    }
  </section>
  <section class="panel">
    <p>STEP 04 · BOUNDARY</p><h2>Trace object boundaries</h2>
    <p>Uses the completed Step 3 transparent images, one view at a time.</p>
    <button type="button" (click)="runBoundaries()" [disabled]="busy()">Trace boundaries in order</button>
    <p role="status">{{status()}}</p>
    @for (result of boundaries(); track result.view) {
      <p>{{result.view}} · {{result.count}} boundaries · mask IoU {{(result.iou * 100).toFixed(2)}}%
        <a [href]="result.jsonUrl" [download]="result.view + '-boundaries.json'">Download boundary JSON</a></p>
    }
  </section>
  <section class="panel">
    <p>STEP 05 · DEPTH</p><h2>Prepare relative depth</h2>
    <p>Uses Step 3 images and Step 4 boundaries, one view at a time. Depth is a relative silhouette-derived estimate.</p>
    <button type="button" (click)="runDepth()" [disabled]="busy()">Generate depth in order</button>
    <p role="status">{{status()}}</p>
    @for (result of depths(); track result.view) {
      <p>{{result.view}} · {{result.valid}} valid pixels
        <a [href]="result.pngUrl" [download]="result.view + '-depth.png'">Download depth PNG</a>
        <a [href]="result.f32Url" [download]="result.view + '-depth-f32le.bin'">Download Float32 depth</a></p>
    }
  </section>
  <section class="panel">
    <p>STEP 06 · FOUR-VIEW VOLUME</p><h2>Build 3D volume</h2>
    <p>Uses Front, Back, Right and Left masks as a visual hull; relative depth is not fused. Camera alignment is assumed; review each view's silhouette match.</p>
    <button type="button" (click)="runVolume()" [disabled]="busy()">Build four-view volume</button>
    <p role="status">{{status()}}</p>
    @if (volume(); as result) {
      <p>{{result.occupied}} occupied voxels · {{result.dimensions.join(' × ')}} · inferred shape</p>
      @for (item of result.reprojection; track item.view_id) { <p>{{item.view_id}} mask IoU {{(item.iou * 100).toFixed(2)}}%</p> }
      <a [href]="volumeBitsUrl()" download="four-view-volume.bin">Download volume</a>
      <a [href]="volumeMetaUrl()" download="four-view-volume.json">Download metadata</a>
    }
  </section>`,
})
export class StepTwoSequential {
  protected readonly views: ViewName[] = ['front', 'back', 'right', 'left'];
  protected readonly status = signal('Choose one or more views.');
  protected readonly busy = signal(false);
  protected readonly results = signal<Result[]>([]);
  protected readonly analysis = signal<Analysis[]>([]);
  protected readonly boundaries = signal<BoundaryResult[]>([]);
  protected readonly depths = signal<DepthResult[]>([]);
  protected readonly volume = signal<VolumeReport | null>(null);
  protected readonly volumeBitsUrl = signal('');
  protected readonly volumeMetaUrl = signal('');
  protected ramProfile: RamProfile = 'auto';
  private readonly volumeState = inject(ObjectVolumeState);
  private limits(): RamLimits { return RAM_LIMITS[resolveRamProfile(this.ramProfile)]; }
  private readonly files: Partial<Record<ViewName, File>> = {};
  private readonly masks: Partial<Record<ViewName, File>> = {};
  private readonly personAi: Partial<Record<ViewName, boolean>> = {};
  private module?: MaskModule;

  protected choose(view: ViewName, event: Event): void {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (file) this.files[view] = file; else delete this.files[view];
    this.analysis.set([]);
    this.clearMasks();
  }
  protected chooseMask(view: ViewName, event: Event): void {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (file) this.masks[view] = file; else delete this.masks[view];
    this.clearMasks();
  }
  protected choosePersonAi(view: ViewName, event: Event): void {
    this.personAi[view] = (event.target as HTMLInputElement).checked;
    this.clearMasks();
  }

  protected async run(phase: 'analysis' | 'mask'): Promise<void> {
    if (this.busy()) return;
    if (!this.views.some(view => this.files[view])) { this.status.set('Choose at least one PNG view.'); return; }
    if (phase === 'mask' && !this.analysis().length) { this.status.set('Complete Step 2 colour and texture analysis first.'); return; }
    this.busy.set(true);
    if (phase === 'mask') {
      this.clearMasks();
    } else this.analysis.set([]);
    try {
      if (phase === 'mask' && !this.module) {
        const url = '/object-mask-wasm/object_mask_wasm.js';
        const loaded = await import(/* @vite-ignore */ url) as MaskModule;
        await loaded.default('/object-mask-wasm/object_mask_wasm_bg.wasm');
        this.module = loaded;
      }
      for (const view of this.views) {
        const file = this.files[view]; if (!file) continue;
        this.status.set(`${view}: analysing colour and texture…`);
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        const bitmap = await createImageBitmap(file);
        try {
          const scale = imageFitScale(bitmap.width, bitmap.height, this.limits());
          const canvas = document.createElement('canvas'); canvas.width = Math.max(1, Math.round(bitmap.width * scale)); canvas.height = Math.max(1, Math.round(bitmap.height * scale));
          const ctx = canvas.getContext('2d', { willReadFrequently: true }); if (!ctx) throw new Error('Canvas unavailable.');
          ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
          let image = ctx.getImageData(0, 0, canvas.width, canvas.height); let rgba = image.data;
          const supplied = phase === 'mask' ? this.masks[view] : undefined;
          if (phase === 'mask' && !supplied && this.personAi[view]) {
            this.status.set(`${view}: running person-only AI…`);
            try {
              const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('PNG encoding failed.')), 'image/png'));
              const { preparePersonCutout } = await import('./person-cutout');
              const cutout = await preparePersonCutout(new File([blob], `${view}.png`, { type: 'image/png' }));
              const cutoutBitmap = await createImageBitmap(cutout);
              try { ctx.clearRect(0, 0, canvas.width, canvas.height); ctx.drawImage(cutoutBitmap, 0, 0); }
              finally { cutoutBitmap.close(); }
              image = ctx.getImageData(0, 0, canvas.width, canvas.height); rgba = image.data;
            } catch (error) {
              throw new Error(`${view}: person AI failed. Supply an aligned mask and retry. ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          if (supplied) {
            const maskBitmap = await createImageBitmap(supplied);
            try {
              if (maskBitmap.width !== bitmap.width || maskBitmap.height !== bitmap.height) throw new Error(`${view}: mask dimensions must match the original image.`);
              const mc = document.createElement('canvas'); mc.width = canvas.width; mc.height = canvas.height;
              const mctx = mc.getContext('2d', { willReadFrequently: true }); if (!mctx) throw new Error('Mask canvas unavailable.');
              mctx.imageSmoothingEnabled = false; mctx.drawImage(maskBitmap, 0, 0, mc.width, mc.height);
              const m = mctx.getImageData(0, 0, mc.width, mc.height).data;
              let hasTransparency = false; for (let i = 3; i < m.length; i += 4) if (m[i] !== 255) { hasTransparency = true; break; }
              for (let i = 0; i < rgba.length; i += 4) {
                const value = hasTransparency ? m[i + 3] : Math.round((m[i] + m[i + 1] + m[i + 2]) / 3);
                rgba[i + 3] = Math.min(rgba[i + 3], value);
              }
            } finally { maskBitmap.close(); }
          }
          const colors = new Set<number>(); let pixels = 0, contrast = 0, pairs = 0;
          if (phase === 'analysis') for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
            const i = (y * canvas.width + x) * 4; if (rgba[i + 3] < 128) continue;
            pixels++; colors.add((rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2]);
            if (x > 0 && rgba[i - 1] >= 128) {
              contrast += (Math.abs(rgba[i] - rgba[i - 4]) + Math.abs(rgba[i + 1] - rgba[i - 3]) + Math.abs(rgba[i + 2] - rgba[i - 2])) / 3;
              pairs++;
            }
          }
          if (phase === 'analysis') {
            this.analysis.update(items => [...items, { view, width: canvas.width, height: canvas.height, pixels, colors: colors.size, texture: pairs ? contrast / pairs : 0 }]);
            continue;
          }
          this.status.set(`${view}: creating mask…`);
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          const mask = new this.module!.BrowserObjectMask(new Uint8Array(rgba), canvas.width, canvas.height, 128, 1, false, false, false, false);
          try {
            if (mask.status() !== 'ready') throw new Error(`${view}: transparent object mask required; background separation is needed.`);
            const png = Uint8Array.from(mask.binary_png());
            const maskUrl = URL.createObjectURL(new Blob([png], { type: 'image/png' }));
            ctx.putImageData(image, 0, 0);
            const imageBlob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('PNG encoding failed.')), 'image/png'));
            const imageUrl = URL.createObjectURL(imageBlob);
            this.results.update(items => [...items, { view, width: canvas.width, height: canvas.height, pixels: mask.foreground(), colors: colors.size, texture: pairs ? contrast / pairs : 0, maskUrl, imageUrl }]);
          } finally { mask.free(); }
        } finally { bitmap.close(); }
      }
      this.status.set('Selected views processed in order.');
    } catch (error) { this.status.set(error instanceof Error ? error.message : String(error)); }
    finally { this.busy.set(false); }
  }
  private clearBoundaries(): void {
    this.clearDepths();
    for (const item of this.boundaries()) URL.revokeObjectURL(item.jsonUrl);
    this.boundaries.set([]);
  }
  private clearDepths(): void {
    this.clearVolume();
    for (const item of this.depths()) { URL.revokeObjectURL(item.pngUrl); URL.revokeObjectURL(item.f32Url); }
    this.depths.set([]);
  }
  private clearVolume(): void {
    if (this.volumeBitsUrl()) URL.revokeObjectURL(this.volumeBitsUrl());
    if (this.volumeMetaUrl()) URL.revokeObjectURL(this.volumeMetaUrl());
    this.volumeBitsUrl.set(''); this.volumeMetaUrl.set(''); this.volume.set(null); this.volumeState.clear();
  }
  private clearMasks(): void {
    this.clearBoundaries();
    for (const item of this.results()) { URL.revokeObjectURL(item.maskUrl); URL.revokeObjectURL(item.imageUrl); }
    this.results.set([]);
  }
  protected async runBoundaries(): Promise<void> {
    if (this.busy()) return;
    const completed = this.results();
    const selected = this.views.filter(view => this.files[view]);
    if (!selected.length || selected.some(view => !completed.some(item => item.view === view))) {
      this.status.set('Complete Step 3 masks for every selected view first.'); return;
    }
    this.busy.set(true); this.clearBoundaries();
    try {
      for (const view of this.views) {
        const item = completed.find(result => result.view === view); if (!item) continue;
        this.status.set(`${view}: tracing boundaries…`);
        const response = await fetch(item.imageUrl); if (!response.ok) throw new Error(`${view}: prepared image unavailable.`);
        const bitmap = await createImageBitmap(await response.blob());
        try {
          const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
          const ctx = canvas.getContext('2d', { willReadFrequently: true }); if (!ctx) throw new Error('Canvas unavailable.');
          ctx.drawImage(bitmap, 0, 0);
          const rgba = new Uint8Array(ctx.getImageData(0, 0, canvas.width, canvas.height).data);
          const data = await new Promise<BoundaryWorkerData>((resolve, reject) => {
            const worker = new Worker(new URL('./object-boundary.worker', import.meta.url), { type: 'module' });
            worker.onmessage = (event: MessageEvent<{ type: string; message?: string; data?: BoundaryWorkerData }>) => {
              if (event.data.type === 'progress') return;
              worker.terminate();
              if (event.data.type === 'result' && event.data.data) resolve(event.data.data);
              else reject(new Error(event.data.message || 'Boundary worker failed.'));
            };
            worker.onerror = event => { worker.terminate(); reject(new Error(event.message)); };
            worker.postMessage({ rgba, width: canvas.width, height: canvas.height, tolerance: 1, minimumIou: 0.99, smooth: false, noiseArea: 1 }, [rgba.buffer]);
          });
          const report = JSON.parse(data.json) as { boundaries: unknown[]; object_iou: number };
          if (!Array.isArray(report.boundaries) || !Number.isFinite(report.object_iou) || report.object_iou < 0.99) throw new Error(`${view}: boundary IoU is below 99%.`);
          const jsonUrl = URL.createObjectURL(new Blob([data.json], { type: 'application/json' }));
          this.boundaries.update(items => [...items, { view, count: report.boundaries.length, iou: report.object_iou, jsonUrl }]);
        } finally { bitmap.close(); }
      }
      this.status.set('Step 4 boundaries complete in order.');
    } catch (error) { this.status.set(error instanceof Error ? error.message : String(error)); }
    finally { this.busy.set(false); }
  }
  protected async runDepth(): Promise<void> {
    if (this.busy()) return;
    const selected = this.views.filter(view => this.files[view]);
    if (!selected.length || selected.some(view => !this.boundaries().some(item => item.view === view) || !this.results().some(item => item.view === view))) {
      this.status.set('Complete Step 4 boundaries for every selected view first.'); return;
    }
    this.busy.set(true); this.clearDepths();
    try {
      for (const view of this.views) {
        const item = this.results().find(result => result.view === view);
        const boundary = this.boundaries().find(result => result.view === view);
        if (!item || !boundary) continue;
        this.status.set(`${view}: generating relative depth…`);
        const [imageResponse, boundaryResponse] = await Promise.all([fetch(item.imageUrl), fetch(boundary.jsonUrl)]);
        if (!imageResponse.ok || !boundaryResponse.ok) throw new Error(`${view}: input unavailable.`);
        const boundaryJson = await boundaryResponse.text();
        const bitmap = await createImageBitmap(await imageResponse.blob());
        try {
          const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
          const ctx = canvas.getContext('2d', { willReadFrequently: true }); if (!ctx) throw new Error('Canvas unavailable.');
          ctx.drawImage(bitmap, 0, 0);
          const rgba = new Uint8Array(ctx.getImageData(0, 0, canvas.width, canvas.height).data);
          const result = await new Promise<{ valid: number; png: Uint8Array; f32: Uint8Array }>((resolve, reject) => {
            const worker = new Worker(new URL('./object-depth.worker', import.meta.url), { type: 'module' });
            let valid = 0; let png: Uint8Array | undefined;
            worker.onmessage = (event: MessageEvent<{ type: string; message?: string; metadata?: string; format?: string; bytes?: Uint8Array }>) => {
              const data = event.data;
              if (data.type === 'progress') return;
              if (data.type === 'error') { worker.terminate(); reject(new Error(data.message || 'Depth worker failed.')); return; }
              if (data.type === 'result' && data.metadata) {
                const meta = JSON.parse(data.metadata) as { valid_pixels: number; units: string };
                if (meta.units !== 'relative_proxy' || meta.valid_pixels !== item.pixels) { worker.terminate(); reject(new Error(`${view}: depth validity differs from Step 3 mask.`)); return; }
                valid = meta.valid_pixels; worker.postMessage({ type: 'export', format: 'png8' }); return;
              }
              if (data.type === 'export' && data.format === 'png8' && data.bytes) { png = data.bytes; worker.postMessage({ type: 'export', format: 'f32' }); return; }
              if (data.type === 'export' && data.format === 'f32' && data.bytes && png) { worker.terminate(); resolve({ valid, png, f32: data.bytes }); }
            };
            worker.onerror = event => { worker.terminate(); reject(new Error(event.message)); };
            worker.postMessage({ type: 'run', rgba, sourceWidth: canvas.width, sourceHeight: canvas.height, width: canvas.width, height: canvas.height,
              scale: 0.5, gamma: 0.8, normalization: 0, fixedMaximum: 100, smoothing: this.limits().memoryGiB >= 8, segmentMode: this.limits().memoryGiB >= 16 ? 'advanced' : 'basic', mode: 'mathematical', boundaryJson, maxBytes: this.limits().depthMaxBytes, noiseArea: 1 }, [rgba.buffer]);
          });
          const pngUrl = URL.createObjectURL(new Blob([Uint8Array.from(result.png)], { type: 'image/png' }));
          const f32Url = URL.createObjectURL(new Blob([Uint8Array.from(result.f32)], { type: 'application/octet-stream' }));
          this.depths.update(items => [...items, { view, valid: result.valid, pngUrl, f32Url }]);
        } finally { bitmap.close(); }
      }
      this.status.set('Step 5 relative depth complete in order.');
    } catch (error) { this.status.set(error instanceof Error ? error.message : String(error)); }
    finally { this.busy.set(false); }
  }
  protected async runVolume(): Promise<void> {
    if (this.busy()) return;
    if (this.views.some(view => !this.results().some(item => item.view === view) || !this.depths().some(item => item.view === view))) {
      this.status.set('Complete Steps 3–5 for Front, Back, Right and Left first.'); return;
    }
    this.busy.set(true); this.clearVolume();
    try {
      const axes = {
        front: { origin: [0,0,2], right: [1,0,0], up: [0,1,0], forward: [0,0,-1] },
        back: { origin: [0,0,-2], right: [-1,0,0], up: [0,1,0], forward: [0,0,1] },
        right: { origin: [2,0,0], right: [0,0,-1], up: [0,1,0], forward: [-1,0,0] },
        left: { origin: [-2,0,0], right: [0,0,1], up: [0,1,0], forward: [1,0,0] },
      };
      const views: unknown[] = [];
      for (const view of this.views) {
        this.status.set(`${view}: preparing volume mask…`);
        const source = this.results().find(item => item.view === view)!;
        const response = await fetch(source.maskUrl); if (!response.ok) throw new Error(`${view}: mask unavailable.`);
        const bitmap = await createImageBitmap(await response.blob());
        try {
          const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
          const ctx = canvas.getContext('2d', { willReadFrequently: true }); if (!ctx) throw new Error('Canvas unavailable.');
          ctx.drawImage(bitmap, 0, 0); const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          const mask = new Array<number>(canvas.width * canvas.height);
          for (let i = 0; i < mask.length; i++) mask[i] = pixels[i * 4] >= 128 ? 255 : 0;
          views.push({ id: view, width: canvas.width, height: canvas.height, mask,
            camera: { ...axes[view], projection: 'orthographic', scale_or_focal: [2,2], principal: [0,0] } });
        } finally { bitmap.close(); }
      }
      const config = { dimensions: [...this.limits().volume], bounds_min: [-1,-1,-1], bounds_max: [1,1,1], max_bytes: this.limits().volumeBudgetMiB * 1048576, chunk_voxels: 65536, thickness: 0.92, front_adjust: 0, back_adjust: 0 };
      this.status.set('Building four-view volume…');
      const output = await new Promise<VolumeOutput>((resolve, reject) => {
        const worker = new Worker(new URL('./object-volume.worker', import.meta.url), { type: 'module' });
        worker.onmessage = (event: MessageEvent<{ type: string; message?: string; metadata?: string; bits?: Uint8Array }>) => {
          if (event.data.type === 'progress') return;
          worker.terminate();
          if (event.data.type === 'result' && event.data.metadata && event.data.bits) resolve({ metadata: event.data.metadata, bits: event.data.bits });
          else reject(new Error(event.data.message || 'Volume worker failed.'));
        };
        worker.onerror = event => { worker.terminate(); reject(new Error(event.message)); };
        worker.postMessage({ type: 'run', views: JSON.stringify(views), config: JSON.stringify(config) });
      });
      const report = JSON.parse(output.metadata) as VolumeReport;
      if (report.reprojection.length !== 4) throw new Error('Expected four volume projections.');
      this.volume.set(report);
      if (report.reprojection.every(item => item.iou >= 0.99)) this.volumeState.set(output.bits, output.metadata);
      this.volumeBitsUrl.set(URL.createObjectURL(new Blob([Uint8Array.from(output.bits)], { type: 'application/octet-stream' })));
      this.volumeMetaUrl.set(URL.createObjectURL(new Blob([output.metadata], { type: 'application/json' })));
      this.status.set(report.reprojection.every(item => item.iou >= 0.99) ? 'Step 6 volume ready; all views meet 99%.' : 'Step 6 volume generated; one or more views are below 99% and need alignment review.');
    } catch (error) { this.status.set(error instanceof Error ? error.message : String(error)); }
    finally { this.busy.set(false); }
  }
  ngOnDestroy(): void { this.clearBoundaries(); for (const item of this.results()) { URL.revokeObjectURL(item.maskUrl); URL.revokeObjectURL(item.imageUrl); } }
}
