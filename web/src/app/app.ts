import { Component, OnDestroy, computed, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ObjectMaskWorkbench } from './object-mask-workbench';
import { ObjectSegmentationWorkbench } from './object-segmentation-workbench';
import { ObjectBoundaryWorkbench } from './object-boundary-workbench';
import { ObjectDepthWorkbench } from './object-depth-workbench';
import { ObjectVolumeWorkbench } from './object-volume-workbench';
import { ObjectGeometryWorkbench } from './object-geometry-workbench';
import { ObjectUvWorkbench } from './object-uv-workbench';
import { ObjectGlbInspector } from './object-glb-inspector';
import { RAM_LIMITS, fitImageToRamProfile, resolveRamProfile, resizePngTo, type RamProfile } from './ram-profile';

type Axis = [number, number, number];
type ObjectCamera = { id: string; label: string; axis: number; horizontal: Axis; vertical: Axis; outward: Axis };

const cameraViews: ObjectCamera[] = [
  { id: 'front', label: 'Front', axis: 2, horizontal: [1, 0, 0], vertical: [0, 1, 0], outward: [0, 0, 1] },
  { id: 'back', label: 'Back', axis: 2, horizontal: [-1, 0, 0], vertical: [0, 1, 0], outward: [0, 0, -1] },
  { id: 'left', label: 'Left', axis: 0, horizontal: [0, 0, -1], vertical: [0, 1, 0], outward: [1, 0, 0] },
  { id: 'right', label: 'Right', axis: 0, horizontal: [0, 0, 1], vertical: [0, 1, 0], outward: [-1, 0, 0] },
];
function projectionRange(axis: Axis, bounds: { min: Axis; max: Axis }): [number, number] {
  const values: number[] = [];
  for (const x of [bounds.min[0], bounds.max[0]])
    for (const y of [bounds.min[1], bounds.max[1]])
      for (const z of [bounds.min[2], bounds.max[2]])
        values.push(x * axis[0] + y * axis[1] + z * axis[2]);
  return [Math.min(...values), Math.max(...values)];
}

@Component({
  imports: [FormsModule, ObjectMaskWorkbench, ObjectSegmentationWorkbench, ObjectBoundaryWorkbench, ObjectDepthWorkbench, ObjectVolumeWorkbench, ObjectGeometryWorkbench, ObjectUvWorkbench, ObjectGlbInspector],
  selector: 'app-root',
  styleUrl: './app.scss',
  templateUrl: './app.html',
})
export class App implements OnDestroy {
  protected readonly cameraViews = cameraViews;
  protected readonly files = signal<Record<string, File | undefined>>({});
  protected readonly maskFiles = signal<Record<string, File | undefined>>({});
  private readonly viewDims: Record<string, [number, number]> = {};
  protected readonly selectedCount = computed(() => Object.values(this.files()).filter(Boolean).length);
  protected inputMode: 'single' | 'multi' = 'multi';
  protected processingMode: 'fast' | 'quality' | 'enhanced' = 'fast';
  protected ramProfile: RamProfile = 'auto';
  protected readonly busy = signal(false);
  protected readonly status = signal('Add transparent PNG images from at least two different camera axes.');
  protected readonly serviceStatus = signal('Not checked');
  protected readonly resultUrl = signal<string | null>(null);
  protected readonly resultBlob = signal<Blob | null>(null);
  protected readonly inspectorOpen = signal(false);
  protected readonly resultSummary = signal('');
  protected imagePrompt = '';
  protected readonly imageBusy = signal(false);
  protected readonly imageStatus = signal('Describe an object to create a reference image.');
  protected readonly generatedImageUrl = signal<string | null>(null);
  protected webpageImageUrl = '';
  protected readonly webpageImageBusy = signal(false);
  protected readonly webpageImageStatus = signal('Paste a direct image URL from a webpage.');
  protected readonly cutoutStatus = signal('Choose a PNG containing a person.');
  protected readonly cutoutBusy = signal(false);
  protected readonly cutoutUrl = signal<string | null>(null);
  protected readonly cutoutSource = signal<File | null>(null);
  private cutoutFile: File | null = null;
  private requestAbort: AbortController | null = null;
  protected width = 1;
  protected height = 1;
  protected depth = 1;
  protected detail = 48;
  protected color = '#b7c4d1';
  protected roughness = 0.82;
  protected metallic = 0;
  protected opacity = 1;
  protected referenceViewId = '';
  protected readonly referencePreviewUrl = signal<string | null>(null);
  protected readonly referenceImageSize = signal<[number, number] | null>(null);
  protected referenceStartX: number | null = null;
  protected referenceStartY: number | null = null;
  protected referenceEndX: number | null = null;
  protected referenceEndY: number | null = null;
  protected referenceLengthMetres: number | null = null;
  protected referenceUncertaintyMetres: number | null = null;
  private nextReferencePoint: 'start' | 'end' = 'start';

  protected refreshReferencePreview(): void {
    if (this.referencePreviewUrl()) URL.revokeObjectURL(this.referencePreviewUrl()!);
    const file = this.files()[this.referenceViewId];
    this.referencePreviewUrl.set(file ? URL.createObjectURL(file) : null);
    this.referenceImageSize.set(null);
    this.referenceStartX = this.referenceStartY = this.referenceEndX = this.referenceEndY = null;
    this.nextReferencePoint = 'start';
  }

  protected onReferenceImageLoad(event: Event): void {
    const image = event.target as HTMLImageElement;
    this.referenceImageSize.set([image.naturalWidth, image.naturalHeight]);
  }

  protected markReferencePoint(event: MouseEvent): void {
    const image = (event.currentTarget as HTMLElement).querySelector('img');
    if (!image || !image.naturalWidth || !image.naturalHeight) return;
    const rect = image.getBoundingClientRect();
    const x = Math.max(0, Math.min(image.naturalWidth - 1, (event.clientX - rect.left) / rect.width * image.naturalWidth));
    const y = Math.max(0, Math.min(image.naturalHeight - 1, (event.clientY - rect.top) / rect.height * image.naturalHeight));
    if (this.nextReferencePoint === 'start') {
      this.referenceStartX = Number(x.toFixed(1)); this.referenceStartY = Number(y.toFixed(1));
      this.referenceEndX = this.referenceEndY = null;
      this.nextReferencePoint = 'end';
    } else {
      this.referenceEndX = Number(x.toFixed(1)); this.referenceEndY = Number(y.toFixed(1));
      this.nextReferencePoint = 'start';
    }
  }

  protected onCutoutSource(event: Event): void {
    this.cutoutSource.set((event.target as HTMLInputElement).files?.[0] ?? null);
    this.cutoutFile = null;
    if (this.cutoutUrl()) URL.revokeObjectURL(this.cutoutUrl()!);
    this.cutoutUrl.set(null);
    this.cutoutStatus.set(this.cutoutSource() ? 'Ready to prepare a person cutout.' : 'Choose a PNG containing a person.');
  }

  protected async prepareCutout(): Promise<void> {
    const source = this.cutoutSource();
    if (!source || this.cutoutBusy()) return;
    this.cutoutBusy.set(true);
    this.cutoutFile = null;
    if (this.cutoutUrl()) URL.revokeObjectURL(this.cutoutUrl()!);
    this.cutoutUrl.set(null);
    this.cutoutStatus.set('Loading the person model and preparing the image...');
    try {
      const { preparePersonCutout } = await import('./person-cutout');
      const result = await preparePersonCutout(source);
      this.cutoutFile = result;
      this.cutoutUrl.set(URL.createObjectURL(result));
      this.cutoutStatus.set('Cutout ready. Check the preview before using it.');
    } catch (error) {
      this.cutoutStatus.set(error instanceof Error ? error.message : 'Person cutout failed.');
    } finally {
      this.cutoutBusy.set(false);
    }
  }

  protected async useCutout(): Promise<void> {
    if (!this.cutoutFile) return;
    const fitted = await fitImageToRamProfile(this.cutoutFile, RAM_LIMITS[resolveRamProfile(this.ramProfile)], 'person-cutout.png');
    this.files.update(current => ({ ...current, front: fitted }));
    const bitmap = await createImageBitmap(fitted);
    try { this.viewDims['front'] = [bitmap.width, bitmap.height]; } finally { bitmap.close(); }
    if (this.selectedCount() === 1) this.inputMode = 'single';
    this.status.set('Person cutout selected for Front. Check the preview and reconstruction mode before generating.');
  }

  protected onFile(id: string, event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    void this.normalizeViewFile(id, file, input);
  }

  private async normalizeViewFile(id: string, file: File, input: HTMLInputElement): Promise<void> {
    try {
      const { imageBlobToPng } = await import('./input-to-png');
      const png = await imageBlobToPng(file, file.name);
      const fitted = await fitImageToRamProfile(png, RAM_LIMITS[resolveRamProfile(this.ramProfile)]);
      if (fitted.size > 4 * 1024 * 1024) throw new Error('Converted PNG exceeds the 4 MB view limit.');
      this.files.update(current => ({ ...current, [id]: fitted }));
      const bitmap = await createImageBitmap(fitted);
      try { this.viewDims[id] = [bitmap.width, bitmap.height]; } finally { bitmap.close(); }
      if (id === this.referenceViewId) this.refreshReferencePreview();
      this.status.set(`${this.selectedCount()} object views selected. Input converted to PNG.`);
    } catch (error) {
      this.status.set(error instanceof Error ? error.message : 'Image to PNG conversion failed.');
      input.value = '';
    }
  }

  protected async importWebpageImage(): Promise<void> {
    const url = this.webpageImageUrl.trim();
    if (!url || this.webpageImageBusy()) return;
    this.webpageImageBusy.set(true);
    this.webpageImageStatus.set('Fetching and converting image to PNG…');
    try {
      const { imageUrlToPng } = await import('./input-to-png');
      const png = await imageUrlToPng(url);
      const fitted = await fitImageToRamProfile(png, RAM_LIMITS[resolveRamProfile(this.ramProfile)]);
      if (fitted.size > 4 * 1024 * 1024) throw new Error('Converted PNG exceeds the 4 MB view limit.');
      const target = cameraViews.find(view => !this.files()[view.id]) ?? cameraViews[0];
      this.files.update(current => ({ ...current, [target.id]: fitted }));
      const bitmap = await createImageBitmap(fitted);
      try { this.viewDims[target.id] = [bitmap.width, bitmap.height]; } finally { bitmap.close(); }
      if (target.id === this.referenceViewId) this.refreshReferencePreview();
      if (this.selectedCount() === 1) this.inputMode = 'single';
      this.webpageImageStatus.set(`PNG ready for ${target.label}: ${png.name}`);
      this.status.set('Web image converted to PNG and added as an object view.');
    } catch (error) {
      this.webpageImageStatus.set(error instanceof Error ? error.message : 'Web image conversion failed.');
    } finally {
      this.webpageImageBusy.set(false);
    }
  }

  protected onMaskFile(id: string, event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (file && (file.type !== 'image/png' || file.size > 4 * 1024 * 1024)) {
      this.status.set('Each object mask must be a PNG under 4 MB.');
      input.value = '';
      return;
    }
    this.maskFiles.update(current => ({ ...current, [id]: file }));
  }

  protected async checkService(): Promise<void> {
    try {
      const response = await fetch('/api/health');
      if (!response.ok) throw new Error('Local Rust service did not respond.');
      this.serviceStatus.set('Rust engine ready');
    } catch {
      this.serviceStatus.set('Start the Rust service on 127.0.0.1:8789.');
    }
  }

  protected async reconstruct(): Promise<void> {
    if (this.busy()) return;
    const selected = cameraViews.filter(view => this.files()[view.id]);
    if ((this.processingMode === 'quality' || this.processingMode === 'enhanced') && this.inputMode === 'multi'
      && (!this.files()['front'] || !this.files()['back'])) {
      this.status.set('Quality/Enhanced Mode needs both front and back images for a complete body texture.');
      return;
    }
    if (this.inputMode === 'single' ? selected.length !== 1 : selected.length < 2 || new Set(selected.map(view => view.axis)).size < 2) {
      this.status.set(this.inputMode === 'single' ? 'Choose exactly one calibrated view.' : 'Choose at least two views on different camera axes.');
      return;
    }
    const dimensions = [Number(this.width), Number(this.height), Number(this.depth)] as Axis;
    if (dimensions.some(value => !Number.isFinite(value) || value <= 0 || value > 1000)) {
      this.status.set('Object dimensions must be positive numbers up to 1000.');
      return;
    }
    const detectedMemory = Math.max(2, Math.round(Number((navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8)));
    const selectedProfile = resolveRamProfile(this.ramProfile, detectedMemory);
    const ram = RAM_LIMITS[selectedProfile];
    const maxDetail = Math.min((this.processingMode === 'quality' || this.processingMode === 'enhanced') ? 512 : 72, ram.maxDetail);
    if (!Number.isInteger(this.detail) || this.detail < 16 || this.detail > maxDetail) {
      this.status.set(`Detail must be between 16 and ${maxDetail}.`);
      return;
    }
    const longest = Math.max(...dimensions);
    const resolution = dimensions.map(value => Math.max(8, Math.round(this.detail * value / longest))) as Axis;
    const maxCells = (this.processingMode === 'quality' || this.processingMode === 'enhanced') ? 16_777_216 : 350_000;
    if (resolution.reduce((product, value) => product * value, 1) > maxCells || resolution[0] * resolution[1] > ram.maxPixels) {
      this.status.set('Object grid exceeds the selected mode limit. Choose a smaller explicit detail value.');
      return;
    }
    if (![this.roughness,this.metallic,this.opacity].every(value=>Number.isFinite(value)&&value>=0&&value<=1)){
      this.status.set('Material roughness, metallic and opacity must be between 0 and 1.');
      return;
    }
    const bounds = {
      min: dimensions.map(value => -value / 2) as Axis,
      max: dimensions.map(value => value / 2) as Axis,
    };
    const hex = this.color.replace('#', '');
    const baseColor = [0, 2, 4].map(start => parseInt(hex.slice(start, start + 2), 16) / 255);
    let referenceMeasurement: {start_px:[number,number];end_px:[number,number];length_metres:number;uncertainty_metres?:number} | undefined;
    if (this.referenceViewId) {
      const points = [this.referenceStartX, this.referenceStartY, this.referenceEndX, this.referenceEndY];
      const size = this.referenceImageSize();
      const length = Number(this.referenceLengthMetres);
      const uncertainty = this.referenceUncertaintyMetres == null ? undefined : Number(this.referenceUncertaintyMetres);
      if (!selected.some(view => view.id === this.referenceViewId) || !size ||
          points.some(value => value == null || !Number.isFinite(value)) ||
          points[0]! < 0 || points[2]! < 0 || points[1]! < 0 || points[3]! < 0 ||
          points[0]! >= size[0] || points[2]! >= size[0] || points[1]! >= size[1] || points[3]! >= size[1] ||
          (points[0] === points[2] && points[1] === points[3]) || !Number.isFinite(length) || length <= 0 ||
          (uncertainty !== undefined && (!Number.isFinite(uncertainty) || uncertainty < 0 || uncertainty >= length))) {
        this.status.set('Mark two distinct points on the selected image and enter a positive known length in metres.');
        return;
      }
      referenceMeasurement = {start_px:[points[0]!,points[1]!],end_px:[points[2]!,points[3]!],length_metres:length};
      if (uncertainty !== undefined) referenceMeasurement.uncertainty_metres = uncertainty;
    }
    const manifest = {
      mode: this.processingMode,
      resource_profile: { requested: this.ramProfile, selected: selectedProfile, detected_memory_gib: detectedMemory, max_pixels: ram.maxPixels, max_image_pixels: ram.maxImagePixels, max_image_side: ram.maxImageSide },
      bounds, resolution,
      views: selected.map(view => ({
        id: view.id,
        projection: {
          horizontal: view.horizontal, vertical: view.vertical, outward: view.outward,
          horizontal_range: projectionRange(view.horizontal, bounds),
          vertical_range: projectionRange(view.vertical, bounds),
        },
        ...(view.id === this.referenceViewId && referenceMeasurement ? { reference_measurement: referenceMeasurement } : {}),
      })),
      material: { base_color: [...baseColor, this.opacity], roughness: this.roughness, metallic: this.metallic },
      observations: [],
    };
    const body = new FormData();
    body.append('manifest', JSON.stringify(manifest));
    for (const view of selected) body.append(`view:${view.id}`, this.files()[view.id]!, this.files()[view.id]!.name);
    if (this.processingMode === 'quality' || this.processingMode === 'enhanced') {
      for (const view of selected) {
        const mask = this.maskFiles()[view.id];
        if (mask) {
          const dims = this.viewDims[view.id];
          const aligned = dims ? await resizePngTo(mask, dims[0], dims[1]) : mask;
          body.append(`mask:${view.id}`, aligned, aligned.name);
        }
      }
    }
    this.busy.set(true);
    this.requestAbort = new AbortController();
    const modeLabel = this.processingMode === 'quality' ? 'Quality' : this.processingMode === 'enhanced' ? 'Enhanced' : 'Fast';
    this.status.set(`Running ${modeLabel} Mode locally…`);
    try {
      const response = await fetch('/api/objects/reconstruct', { method: 'POST', body, signal: this.requestAbort.signal });
      if (!response.ok) {
        const error = await response.json() as { error?: string; stage?: string };
        throw new Error(error.stage ? `${error.stage}: ${error.error || 'failed'}` : error.error || 'Object reconstruction failed.');
      }
      const blob = await response.blob();
      if (this.resultUrl()) URL.revokeObjectURL(this.resultUrl()!);
      this.resultBlob.set(blob);
      this.resultUrl.set(URL.createObjectURL(blob));
      const faces = Number(response.headers.get('x-object-faces') || 0);
      const observed = Number(response.headers.get('x-object-observed-faces') || 0);
      const inferred = Number(response.headers.get('x-object-inferred-faces') || 0);
      this.resultSummary.set(`${faces.toLocaleString()} triangles · ${observed.toLocaleString()} observed · ${inferred.toLocaleString()} inferred · ${(blob.size / 1024 / 1024).toFixed(2)} MB`);
      const modeLabel = this.processingMode === 'quality' ? 'Quality' : this.processingMode === 'enhanced' ? 'Enhanced' : 'Fast';
      this.status.set(`${modeLabel} GLB is ready. Preview opened below.`);
      this.inspectorOpen.set(true);
    } catch (error) {
      this.status.set(error instanceof DOMException && error.name === 'AbortError' ? 'Request cancelled.' :
        error instanceof Error ? error.message : 'Object reconstruction failed.');
    } finally {
      this.requestAbort = null;
      this.busy.set(false);
    }
  }
  protected cancelReconstruction(): void {
    this.requestAbort?.abort();
  }
  protected async generateReferenceImage(): Promise<void> {
    const prompt = this.imagePrompt.trim();
    if (prompt.length < 3 || this.imageBusy()) return;
    this.imageBusy.set(true);
    this.imageStatus.set('Generating reference image...');
    try {
      const response = await fetch('/api/lab/generate-image', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, size: '1024x1024' }),
      });
      if (!response.ok) throw new Error(`Image service returned ${response.status}`);
      const result = await response.json() as { b64_png?: string; generated?: boolean };
      if (!result.generated || !result.b64_png) throw new Error('Image service returned no generated PNG');
      const binary = atob(result.b64_png);
      const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
      const { imageBlobToPng } = await import('./input-to-png');
      const png = await imageBlobToPng(new Blob([bytes], { type: 'image/png' }), 'prompt-reference.png');
      if (this.generatedImageUrl()) URL.revokeObjectURL(this.generatedImageUrl()!);
      this.generatedImageUrl.set(URL.createObjectURL(png));
      this.imageStatus.set(`Reference PNG ready (${png.size} bytes). Generated imagery is synthetic, not a measured view.`);
    } catch (error) {
      this.imageStatus.set(error instanceof Error ? error.message : 'Image generation failed.');
    } finally {
      this.imageBusy.set(false);
    }
  }
  ngOnDestroy(): void {
    this.requestAbort?.abort();
    if (this.resultUrl()) URL.revokeObjectURL(this.resultUrl()!);
    if (this.cutoutUrl()) URL.revokeObjectURL(this.cutoutUrl()!);
    if (this.generatedImageUrl()) URL.revokeObjectURL(this.generatedImageUrl()!);
    if (this.referencePreviewUrl()) URL.revokeObjectURL(this.referencePreviewUrl()!);
  }
}
