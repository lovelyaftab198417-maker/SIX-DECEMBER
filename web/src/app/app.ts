import { ChangeDetectorRef, Component, OnDestroy, ViewChild, afterNextRender, computed, effect, inject, signal } from '@angular/core';
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ObjectMaskWorkbench } from './object-mask-workbench';
import { ObjectSegmentationWorkbench } from './object-segmentation-workbench';
import { ObjectBoundaryWorkbench } from './object-boundary-workbench';
import { ObjectDepthWorkbench } from './object-depth-workbench';
import { ObjectVolumeWorkbench } from './object-volume-workbench';
import { ObjectGeometryWorkbench } from './object-geometry-workbench';
import { ObjectUvWorkbench } from './object-uv-workbench';
import { ObjectGlbInspector } from './object-glb-inspector';
import { ObjectVolumeState } from './object-volume-state';
import type { StepOneJob } from './step-one-job';
import type { SegmentArtifact, StepMaskArtifact, ViewArtifacts } from './reconstruction-artifacts';
import { RAM_LIMITS, RAM_PROFILE_KEYS, detectMemoryGiB, fitImageToRamProfile, resolveRamProfile, resizePngTo, type RamProfile } from './ram-profile';
import { StepOneWasmFilter, type StepOneFilterBatch } from './step-one-wasm-filter';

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
  imports: [FormsModule, NgTemplateOutlet, ObjectMaskWorkbench, ObjectSegmentationWorkbench, ObjectBoundaryWorkbench, ObjectDepthWorkbench, ObjectVolumeWorkbench, ObjectGeometryWorkbench, ObjectUvWorkbench, ObjectGlbInspector, StepOneWasmFilter],
  selector: 'app-root',
  styleUrl: './app.scss',
  templateUrl: './app.html',
})
export class App implements OnDestroy {
  @ViewChild(StepOneWasmFilter) private stepOneFilterComponent?: StepOneWasmFilter;
  private readonly changeDetector = inject(ChangeDetectorRef);
  private restoreJob?: StepOneJob;
  protected readonly pixelProfiles = Object.entries(RAM_LIMITS);
  protected readonly ramProfileRows = RAM_PROFILE_KEYS.map(key => {
    const limits = RAM_LIMITS[key];
    const [x, y, z] = limits.volume;
    const gcd = (a: number, b: number): number => b ? gcd(b, a % b) : a;
    const d = gcd(gcd(x, y), z);
    return {
      key,
      limits,
      grid: `${x}×${y}×${z}`,
      ratio: `${x / d}:${y / d}:${z / d}`,
      voxels: `${((x * y * z) / 1e6).toFixed(1)}M`,
    };
  });
  protected readonly studioSteps = [
    { title: 'Input & Calibration', tool: 'views', note: 'Assign source images to their camera views and set a reference length when available.' },
    { title: 'Alpha / Mask', tool: 'mask', note: 'Inspect alpha and prepare a foreground mask for the selected input view.' },
    { title: 'Segmentation', tool: 'segment', note: 'Load the source view and its aligned mask to segment the object.' },
    { title: 'Boundary & Seams', tool: 'boundary', note: 'Extract boundaries from the selected view and its available mask.' },
    { title: 'Depth Estimation', tool: 'depth', note: 'Load a source image and optionally the exported Step 04 boundary JSON.' },
    { title: 'Volume Construction', tool: 'volume', note: 'Load depth and evidence in the existing volume workbench.' },
    { title: 'Geometry Generation', tool: 'geometry', note: 'Use the current Step 06 volume or load a saved volume and its metadata.' },
    { title: 'UV Unwrapping', tool: 'uv', note: 'Use the validated Step 07 mesh and matching views to bake a texture atlas.' },
    { title: 'Surface Refinement', tool: 'uv', note: 'Refine the textured surface while protecting sharp folds and UV seams.' },
    { title: 'Mesh Optimization', tool: 'uv', note: 'Compact refined positions and preserve triangle order and per-corner UVs.' },
    { title: 'Texture Mapping', tool: 'finish', note: 'Reproject camera colors onto the optimized mesh. Estimated colors are stored separately.' },
    { title: 'Material & Render', tool: 'settings', note: 'Inspect the textured mesh under soft lighting and export the current view.' },
    { title: 'Final Output', tool: 'export', note: 'Generate and download the GLB using the existing local engine.' },
  ];
  private readonly sanitizer = inject(DomSanitizer);
  private static readonly stepIconPaths = [
    'M4 6h16M4 12h16M4 18h10',
    'M12 3l7 4v10l-7 4-7-4V7l7-4Zm0 0v18M5 7l7 4 7-4',
    'M4 5h16v14H4zM4 12h16M12 5v14',
    'M4 18c3-8 6 8 9 0s6 8 9 0',
    'M3 12h18M12 3v18M7 7l10 10M17 7L7 17',
    'M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3Z',
    'M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3Z M12 8l3 1.7v3.4L12 15l-3-1.9v-3.4L12 8Z',
    'M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3Z',
    'M4 6c4-3 12-3 16 0M4 12c4-3 12-3 16 0M4 18c4-3 12-3 16 0',
    'M4 4h16v16H4zM4 15l5-5 4 4 7-8',
    'M12 3l3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1 3-6Z',
    'M12 3v12m0 0l-4-4m4 4l4-4M5 21h14',
  ];
  protected readonly stepIcons: SafeHtml[] = App.stepIconPaths.map(path =>
    this.sanitizer.bypassSecurityTrustHtml(`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`));
  protected stepIcon(step: number): SafeHtml { return this.stepIcons[step - 1]; }
  protected readonly studioMode = signal<'user' | 'developer'>('user');
  protected readonly studioPage = signal<'world' | 'model' | 'input' | 'clip' | 'workbench' | 'compare' | 'metrics' | 'logs' | 'history'>('world');
  protected readonly sidebarOpen = signal(true);
  protected readonly rightOpen = signal(true);
  protected readonly rightTab = signal<'controls' | 'settings'>('controls');
  protected readonly uvReady = signal(false);
  protected readonly surfaceStage = signal(0);
  protected readonly mapped = signal(false);
  protected readonly rendered = signal(false);
  protected readonly activeStep = signal(1);
  protected readonly reconstructFailed = signal(false);
  protected readonly currentStep = computed(() => this.studioSteps[this.activeStep() - 1]);
  protected readonly activeTool = signal<string | null>('views');
  protected readonly importView = signal('front');
  protected readonly inputPreview = signal<string | null>(null);
  protected readonly promptDraft = signal('');
  protected readonly composerMessage = signal('');
  protected readonly hasInput = computed(() => !!this.files()[this.importView()]);
  protected readonly projectName = signal('Untitled project');
  protected readonly projectBusy = signal(false);
  protected readonly settingsOpen = signal(false);
  protected viewerProjection: 'perspective' | 'orthographic' = 'perspective';
  protected viewerBackground: 'neutral' | 'sunrise' | 'transparent' = 'sunrise';
  protected viewerIntensity = 1;
  protected readonly viewerRotate = signal(false);
  protected readonly clipUrl = signal<string | null>(null);
  protected readonly clipStatus = signal('');
  protected readonly toolsRevision = signal(0);
  protected readonly derivedRevision = signal(0);
  protected readonly engineState = signal<'unchecked' | 'checking' | 'online' | 'offline'>('unchecked');
  private readonly volumeState = inject(ObjectVolumeState);

  constructor() {
    afterNextRender(() => void this.checkService());
  }

  protected get projectLocked(): boolean {
    return this.busy() || this.projectBusy() || this.inputBusy() > 0 || this.profileBusy()
      || this.cutoutBusy() || this.webpageImageBusy() || this.imageBusy() || this.stepOneFilterBusy();
  }

  protected newProject(): void {
    if (this.projectLocked) return;
    if ((this.selectedCount() || this.stepOneFilterBatch() || this.imagePrompt.trim()) && !window.confirm('Start a new project? This clears the current views and any filtered batch.')) return;
    this.clearProject();
    this.status.set('New project. Import an image to get started.');
  }

  private clearProject(): void {
    this.invalidateOutput();
    this.inspectorOpen.set(false);
    this.clearClip();
    this.toolsRevision.update(value => value + 1);
    this.rawFiles.set({});
    this.originalFiles.set({});
    this.files.set({});
    this.stepOneFilterBatch.set(null);
    this.stepOneFilterBusy.set(false);
    this.stepOneFilterComponent?.clear();
    this.maskFiles.set({});
    this.rawMaskFiles.set({});
    this.stepMasks.set({});
    this.segmentArtifacts.set({});
    this.pixelCounts.set({});
    for (const view of cameraViews) {
      delete this.viewDims[view.id];
      delete this.sourceDims[view.id];
    }
    this.projectName.set('Untitled project');
    this.imagePrompt = '';
    this.volumePrompt = '';
    this.promptDraft.set('');
    this.composerMessage.set('');
    this.referenceViewId = '';
    this.referenceLengthMetres = this.referenceUncertaintyMetres = null;
    this.refreshReferencePreview();
    this.inputMode = 'multi';
    this.processingMode = 'fast';
    this.ramProfile = this.appliedRamProfile = 'auto';
    Object.assign(this, { width: 1, height: 1, depth: 1, detail: 48, roughness: 0.82, metallic: 0, opacity: 1, color: '#b7c4d1' });
    this.cutoutSource.set(null);
    this.cutoutFile = null;
    this.sourceChannels.set({});
    this.reconstructFailed.set(false);
    if (this.cutoutUrl()) URL.revokeObjectURL(this.cutoutUrl()!);
    if (this.generatedImageUrl()) URL.revokeObjectURL(this.generatedImageUrl()!);
    this.cutoutUrl.set(null);
    this.generatedImageUrl.set(null);
    this.resetReferenceTools();
    this.activeStep.set(1);
    this.importView.set('front');
    this.setStudioMode('user');
  }

  private resetReferenceTools(): void {
    this.webpageImageUrl = '';
    this.webpageImageStatus.set('Paste a direct image URL from a webpage.');
    this.imageStatus.set('Describe an object to create a reference image.');
    this.cutoutStatus.set('Choose a PNG containing a person.');
  }

  protected async saveProject(): Promise<void> {
    if (this.projectLocked) return;
    this.projectBusy.set(true);
    try {
      const { writeStudioProject } = await import('./studio-project');
      await writeStudioProject({
        name: this.projectName(), prompt: this.imagePrompt, mode: this.processingMode, inputMode: this.inputMode, ram: this.ramProfile,
        dimensions: [this.width, this.height, this.depth], detail: this.detail,
        color: this.color, roughness: this.roughness, metallic: this.metallic, opacity: this.opacity,
        reference: this.referenceViewId ? {
          size: this.viewDims[this.referenceViewId],
          view: this.referenceViewId, points: [this.referenceStartX, this.referenceStartY, this.referenceEndX, this.referenceEndY],
          length: this.referenceLengthMetres, uncertainty: this.referenceUncertaintyMetres,
        } : undefined,
      }, this.originalFiles(), this.rawMaskFiles(), this.stepOneFilterBatch()?.items.map(item => item.source));
      this.status.set('Project file prepared for download.');
    } catch (error) {
      this.status.set(error instanceof Error ? error.message : 'Project could not be saved.');
    } finally { this.projectBusy.set(false); }
  }

  protected async openProject(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || this.projectLocked) return;
    this.projectBusy.set(true);
    try {
      const { readStudioProject } = await import('./studio-project');
      const project = await readStudioProject(file);
      const loaded = await Promise.all(project.views.map(async ({ id, source, mask }) => {
        const prepared = await this.prepareStudioSource(source, project.settings.ram);
        if (!mask) return {id, source, prepared, mask, aligned: undefined};
        const maskBitmap = await createImageBitmap(mask);
        const matches = maskBitmap.width === prepared.sourceDimensions[0] && maskBitmap.height === prepared.sourceDimensions[1];
        maskBitmap.close();
        if (!matches) throw new Error(`Saved ${id} mask does not match the original image dimensions.`);
        const aligned = await resizePngTo(mask, ...prepared.dimensions);
        if (aligned.size > 4 * 1024 * 1024) throw new Error(`Saved ${id} aligned mask exceeds 4 MB.`);
        return {id, source, prepared, mask, aligned};
      }));
      // Decode and validate a saved batch before replacing the current project.
      const settings = project.settings;
      let batch: StepOneFilterBatch | null = null;
      if (project.batch) {
        const { StepOneJob } = await import('./step-one-job');
        this.restoreJob = new StepOneJob();
        batch = await this.restoreJob.run(project.batch, settings.ram);
      }
      this.clearProject();
      this.projectName.set(settings.name);
      this.imagePrompt = settings.prompt;
      this.promptDraft.set(settings.prompt);
      this.ramProfile = this.appliedRamProfile = settings.ram;
      this.processingMode = settings.mode;
      this.inputMode = settings.inputMode;
      [this.width, this.height, this.depth] = settings.dimensions;
      this.detail = settings.detail;
      this.color = settings.color;
      this.roughness = settings.roughness;
      this.metallic = settings.metallic;
      this.opacity = settings.opacity;
      this.clampDetailToProfile(this.ramProfile);
      for (const {id, source, prepared, mask, aligned} of loaded) {
        this.installStudioSource(id, source, prepared);
        if (mask && aligned) {
          this.rawMaskFiles.update(current => ({ ...current, [id]: mask }));
          this.maskFiles.update(current => ({ ...current, [id]: aligned }));
        }
      }
      if (settings.reference) {
        this.referenceViewId = settings.reference.view;
        this.refreshReferencePreview();
        this.restoreReferencePoints(settings.reference.points, settings.reference.size);
        this.referenceLengthMetres = settings.reference.length;
        this.referenceUncertaintyMetres = settings.reference.uncertainty;
      }
      if (batch) {
        this.selectStudioStep(1);
        // clearProject replaces the workbenches. Attach previews to the new instance.
        this.changeDetector.detectChanges();
        this.stepOneFilterComponent!.restoreBatch(batch);
      } else if (loaded[0]) {
        this.importView.set(loaded[0].id);
        this.openStudioPage('input');
      }
      this.status.set(`Opened ${settings.name} · ${this.inputSummary()}.`);
    } catch (error) {
      this.status.set(error instanceof Error ? error.message : 'Project could not be opened.');
    } finally { this.restoreJob = undefined; this.projectBusy.set(false); }
  }

  protected selectStudioStep(step: number): void {
    this.activeStep.set(step);
    this.activeTool.set(this.studioSteps[step - 1].tool);
    this.studioMode.set('developer');
    if (this.activeTool() === 'model') this.openStudioPage('model');
    else this.studioPage.set('workbench');
  }

  protected setStudioMode(mode: 'user' | 'developer'): void {
    this.studioMode.set(mode);
    if (mode === 'developer') this.selectStudioStep(this.activeStep());
    else this.openStudioPage('world');
  }

  protected openStudioPage(page: 'world' | 'model' | 'input' | 'clip' | 'workbench' | 'compare' | 'metrics' | 'logs' | 'history'): void {
    if (page === 'input' && !this.inputPreview() && this.stepOneFilterBatch()) {
      this.selectStudioStep(1);
      return;
    }
    this.studioPage.set(page);
    if (page === 'model') this.inspectorOpen.set(true);
  }

  protected readonly unavailablePages: Record<string, string> = {
    compare: 'Side-by-side comparison is not available in this build.',
    metrics: 'Detailed metrics are not available in this build.',
    logs: 'Run logs are not recorded in this build.',
    history: 'Project history is not stored in this build.',
  };

  protected stepStatus(step: number): 'pending' | 'done' | 'running' | 'failed' | 'active' {
    if (step === 1 && this.stepOneFilterBusy()) return 'running';
    if (this.busy() && step === 13) return 'running';
    if (this.reconstructFailed() && step === 13) return 'failed';
    const done = this.stepDone(step);
    return done ? 'done' : 'pending';
  }

  private stepDone(step: number): boolean {
    switch (step) {
      case 1: return this.selectedCount() > 0 || !!this.stepOneFilterBatch();
      case 2: return Object.keys(this.stepMasks()).length > 0
        || (['quality', 'enhanced'].includes(this.processingMode) && Object.values(this.maskFiles()).some(Boolean));
      case 3: return Object.keys(this.currentSegments()).length > 0;
      case 6: return !!this.volumeState.current();
      case 8: return this.uvReady();
      case 9:
      case 10: return this.surfaceStage()>=step;
      case 11: return this.mapped();
      case 12: return this.rendered();
      case 13: return !!this.resultUrl();
      default: return false;
    }
  }

  protected readonly pipelineProgress = computed(() => {
    const done = this.studioSteps.reduce((count, _, index) => count + (this.stepDone(index + 1) ? 1 : 0), 0);
    return { done, total: this.studioSteps.length, percent: Math.round(done / this.studioSteps.length * 100) };
  });

  protected readonly pipelineStages = computed(() => [
    { label: 'Input', detail: this.inputSummary(), thumb: this.viewThumbs()[this.importView()] ?? Object.values(this.viewThumbs()).find(Boolean) ?? this.stepOneFilterBatch()?.items[0]?.previewUrl ?? null, target: 'input' as const },
    { label: 'Mask', detail: this.maskPreview() ? 'aligned mask loaded' : 'no mask', thumb: this.maskPreview(), target: 2 },
    { label: 'Segments', detail: Object.keys(this.currentSegments()).length ? `${Object.keys(this.currentSegments()).length} view${Object.keys(this.currentSegments()).length === 1 ? '' : 's'}` : 'not run', thumb: null, target: 3 },
    { label: 'Boundary', detail: 'workbench', thumb: null, target: 4 },
    { label: 'Depth', detail: 'workbench', thumb: null, target: 5 },
    { label: 'Volume', detail: this.volumeState.current() ? 'volume loaded' : 'not run', thumb: null, target: 6 },
    { label: 'Mesh', detail: 'workbench', thumb: null, target: 7 },
    { label: 'Texture', detail: this.uvReady()?'atlas ready':'workbench', thumb: null, target: 8 },
    { label: 'Render', detail: this.resultUrl() ? 'GLB ready' : 'not run', thumb: null, target: 12 },
    { label: '3D World', detail: this.resultUrl() ? 'viewable' : 'empty', thumb: null, target: 'model' as const },
  ]);

  protected openPipelineStage(target: 'input' | 'model' | number): void {
    if (target === 'input') this.openStudioPage('input');
    else if (target === 'model') this.openStudioPage('model');
    else this.selectStudioStep(target);
  }

  protected viewportAction(kind: 'clip' | '3d' | 'world'): void {
    if (kind === 'clip') this.openStudioPage('clip');
    else if (kind === '3d') this.openStudioPage('model');
    else this.openStudioPage('world');
  }

  protected workflowStage(): 'input' | 'process' | 'model' | 'world' {
    if (this.resultUrl()) return 'world';
    if (this.busy()) return 'process';
    if (this.stepDone(1)) return 'process';
    return 'input';
  }

  protected currentFileName(): string {
    return this.originalFiles()[this.importView()]?.name ?? '';
  }

  protected currentFileType(): string {
    const name = this.currentFileName();
    const match = /\.([a-z0-9]+)$/i.exec(name);
    return match ? match[1].toUpperCase() : '';
  }

  protected statusBarStep(): string {
    return `Step ${this.activeStep().toString().padStart(2, '0')} · ${this.currentStep().title}`;
  }

  protected readonly segmentCount = computed(() => Object.keys(this.currentSegments()).length);
  protected readonly previewViewIds = ['front', 'right', 'back', 'left'];
  protected viewLabel(id: string): string {
    return cameraViews.find(view => view.id === id)?.label ?? id;
  }
  protected pageTitle(): string {
    return ({ compare: 'Compare', metrics: 'Metrics', logs: 'Logs', history: 'History' } as Record<string, string>)[this.studioPage()] ?? 'Workspace';
  }

  protected loadClip(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (!file.type.startsWith('video/') && !/\.(mp4|webm|ogv)$/i.test(file.name)) {
      this.clipStatus.set('Choose a video file supported by your browser.');
      return;
    }
    this.clearClip();
    this.clipUrl.set(URL.createObjectURL(file));
    this.clipStatus.set(`Loading ${file.name}…`);
  }

  private clearClip(): void {
    const url = this.clipUrl();
    if (url) URL.revokeObjectURL(url);
    this.clipUrl.set(null);
    this.clipStatus.set('');
  }

  protected async replayClip(video: HTMLVideoElement): Promise<void> {
    try {
      video.currentTime = 0;
      await video.play();
    } catch {
      this.clipStatus.set('The browser could not play this clip.');
    }
  }

  protected selectOutput(): void {
    this.activeStep.set(13);
    this.activeTool.set('export');
    this.studioPage.set('workbench');
  }

  protected acceptStudioInput(): void {
    this.promptDraft.set(this.imagePrompt.trim());
    this.composerMessage.set(this.promptDraft() ? 'Prompt saved for this session.' : '');
    if (this.hasInput()) this.openStudioPage('input');
  }

  protected openImageLab(): void {
    this.studioMode.set('developer');
    this.activeTool.set('image-lab');
    this.studioPage.set('workbench');
  }

  protected readonly cameraViews = cameraViews;
  protected readonly files = signal<Record<string, File | undefined>>({});
  protected readonly stepOneFilterBatch = signal<StepOneFilterBatch | null>(null);
  protected readonly stepOneFilterBusy = signal(false);
  private readonly updateInputPreview = effect(onCleanup => {
    const file = this.originalFiles()[this.importView()];
    const url = file ? URL.createObjectURL(file) : null;
    this.inputPreview.set(url);
    if (url) onCleanup(() => URL.revokeObjectURL(url));
  });
  protected readonly maskFiles = signal<Record<string, File | undefined>>({});
  protected readonly viewThumbs = signal<Record<string, string | null>>({});
  private readonly updateViewThumbs = effect(onCleanup => {
    const files = this.files();
    const urls: string[] = [];
    const thumbs: Record<string, string | null> = {};
    for (const view of cameraViews) {
      const file = files[view.id];
      if (file) { const url = URL.createObjectURL(file); urls.push(url); thumbs[view.id] = url; }
      else thumbs[view.id] = null;
    }
    this.viewThumbs.set(thumbs);
    onCleanup(() => urls.forEach(url => URL.revokeObjectURL(url)));
  });
  protected readonly maskPreview = signal<string | null>(null);
  private readonly updateMaskPreview = effect(onCleanup => {
    const file = this.maskFiles()[this.importView()];
    const url = file ? URL.createObjectURL(file) : null;
    this.maskPreview.set(url);
    if (url) onCleanup(() => URL.revokeObjectURL(url));
  });
  protected readonly sourceChannels = signal<Record<string, string>>({});
  protected readonly stepMasks = signal<ViewArtifacts<StepMaskArtifact>>({});
  // Keep the original filter results for Step 2. Later stages share the edited mask.
  protected readonly maskedBatch = computed(() => {
    const masks = this.stepMasks();
    return (this.stepOneFilterBatch()?.items ?? []).map(item => {
      const mask = masks[item.id];
      if (!mask || mask.source !== item.file) return item;
      return { ...item, status: 'ready' as const, binaryFile: mask.file, softFile: null,
        binary: mask.binary, soft: mask.soft };
    });
  });
  protected readonly segmentationMasks = computed(() => {
    const masks = { ...this.maskFiles() };
    for (const [id, artifact] of Object.entries(this.stepMasks())) {
      if (!masks[id] && artifact && artifact.source === this.files()[id]) masks[id] = artifact.file;
    }
    return masks;
  });
  private readonly segmentArtifacts = signal<ViewArtifacts<SegmentArtifact>>({});
  protected readonly currentSegments = computed(() => {
    const sources = { ...this.files() } as Record<string, File | undefined>;
    const masks = { ...this.segmentationMasks() } as Record<string, File | undefined>;
    for (const item of this.maskedBatch()) {
      sources[item.id] = item.file;
      if (item.status === 'ready' && item.binaryFile) masks[item.id] = item.binaryFile;
    }
    return Object.fromEntries(Object.entries(this.segmentArtifacts()).filter(([id, artifact]) =>
      artifact?.source === sources[id] && artifact?.maskFile === (masks[id] ?? null)));
  });
  private readonly rawFiles = signal<Record<string, File | undefined>>({});
  protected readonly originalFiles = signal<Record<string, File | undefined>>({});
  private readonly rawMaskFiles = signal<Record<string, File | undefined>>({});
  private readonly viewDims: Record<string, [number, number]> = {};
  private readonly sourceDims: Record<string, [number, number]> = {};
  protected readonly pixelCounts = signal<Record<string, number>>({});
  protected readonly inputBusy = signal(0);
  protected readonly profileBusy = signal(false);
  private appliedRamProfile: RamProfile = 'auto';

  protected onStep2MaskReady(event: { view: string; source: File; artifact: StepMaskArtifact | null }): void {
    const batch = this.stepOneFilterBatch()?.items.find(item => item.id === event.view);
    if ((this.files()[event.view] ?? batch?.file) !== event.source ||
        (this.stepMasks()[event.view] ?? null) === event.artifact) return;
    if (event.artifact && (event.artifact.source !== event.source ||
        (batch && (batch.width !== event.artifact.width || batch.height !== event.artifact.height)))) return;
    this.stepMasks.update(current => {
      const next = { ...current };
      if (event.artifact) next[event.view] = event.artifact;
      else delete next[event.view];
      return next;
    });
    this.invalidateOutput();
  }

  protected onStepOneFilterReady(batch: StepOneFilterBatch | null): void {
    const previous = this.stepOneFilterBatch();
    if (previous === batch) return;
    if (previous) {
      const masks = { ...this.stepMasks() };
      for (const item of previous.items) delete masks[item.id];
      this.stepMasks.set(masks);
    }
    this.stepOneFilterBatch.set(batch);
    this.invalidateOutput();
    if (batch) {
      const ready = batch.items.filter(item => item.status === 'ready').length;
      this.status.set(`Step 1 WASM handoff ready: ${batch.items.length}/6 same-size PNG images · ${ready} object masks ready for Step 2.`);
    } else if (previous) {
      this.status.set('Filtered batch cleared.');
    }
  }

  protected onStepOneFilterBusy(busy: boolean): void {
    this.stepOneFilterBusy.set(busy);
  }

  protected onStep3Ready(event: { view: string; source: File; artifact: SegmentArtifact | null }): void {
    const batchItem = this.maskedBatch().find(item => item.id === event.view);
    const expectedSource = this.files()[event.view] ?? batchItem?.file;
    const expectedMask = this.segmentationMasks()[event.view] ?? (batchItem?.status === 'ready' ? batchItem.binaryFile : null);
    if (expectedSource !== event.source) return;
    if (event.artifact && event.artifact.maskFile !== expectedMask) return;
    const next = { ...this.currentSegments() };
    if (event.artifact) next[event.view] = event.artifact;
    else if (next[event.view]) delete next[event.view];
    else return;
    this.segmentArtifacts.set(next);
    this.invalidateOutput();
  }
  private readonly maskRequest = new Map<string, number>();
  protected readonly selectedCount = computed(() => Object.values(this.files()).filter(Boolean).length);
  protected readonly inputSummary = computed(() => {
    const count = this.selectedCount();
    const batch = this.stepOneFilterBatch();
    const cameras = `${count} camera view${count === 1 ? '' : 's'}`;
    return batch ? `${count ? cameras + ' · ' : ''}${batch.items.length} batch images` : cameras;
  });
  protected inputMode: 'single' | 'multi' = 'multi';
  protected processingMode: 'fast' | 'quality' | 'enhanced' = 'fast';
  protected ramProfile: RamProfile = 'auto';
  protected readonly busy = signal(false);
  protected readonly status = signal('Add transparent PNG images from at least two different camera axes.');
  protected readonly serviceStatus = signal('Not checked');
  protected readonly resultUrl = signal<string | null>(null);
  private localFinal?:Blob;
  protected acceptFinal(blob:Blob|null){
    if(!blob&&(!this.localFinal||this.resultBlob()!==this.localFinal))return;
    if(this.resultUrl())URL.revokeObjectURL(this.resultUrl()!);
    this.localFinal=blob??undefined;
    this.resultBlob.set(blob);
    this.resultUrl.set(blob?URL.createObjectURL(blob):null);
    this.resultSummary.set(blob?'Step 12 textured surface · '+(blob.size/1048576).toFixed(2)+' MiB':'');
    if(blob)this.status.set('Local GLB ready. Unmapped faces use neutral gray.');
  }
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
  protected cameraLensMm = 50;
  protected studioLightIntensity = 1;
  protected exposure = 0;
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
    this.referenceImageSize.set(file ? this.viewDims[this.referenceViewId] : null);
    this.referenceStartX = this.referenceStartY = this.referenceEndX = this.referenceEndY = null;
    this.nextReferencePoint = 'start';
  }

  protected onReferenceImageLoad(event: Event): void {
    const image = event.target as HTMLImageElement;
    if (image.src !== this.referencePreviewUrl()) return;
    this.referenceImageSize.set([image.naturalWidth, image.naturalHeight]);
  }

  private restoreReferencePoints(points: (number | null)[], previous?: [number, number] | null): void {
    const next = this.viewDims[this.referenceViewId];
    [this.referenceStartX, this.referenceStartY, this.referenceEndX, this.referenceEndY] =
      points.map((p, i) => p == null || !previous || !next || previous[i%2] === next[i%2] ? p :
        Math.min(next[i%2] - 1, Math.round(10 * p * next[i%2] / previous[i%2]) / 10));
    if (this.referenceStartX != null && this.referenceEndX == null) this.nextReferencePoint = 'end';
  }

  protected markReferencePoint(event: MouseEvent): void {
    const image = (event.currentTarget as HTMLElement).querySelector('img');
    if (!image || !image.naturalWidth || !image.naturalHeight) return;
    const rect = image.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    this.invalidateCalibration();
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
    const source = this.cutoutFile;
    if (!source || this.projectLocked) return;
    this.inputBusy.update(count => count + 1);
    try {
      const rawBitmap = await createImageBitmap(source);
      const sourceDimensions: [number, number] = [rawBitmap.width, rawBitmap.height];
      rawBitmap.close();
      const fitted = await fitImageToRamProfile(source, RAM_LIMITS[resolveRamProfile(this.ramProfile)], 'person-cutout.png');
      const bitmap = await createImageBitmap(fitted);
      const dimensions: [number, number] = [bitmap.width, bitmap.height];
      bitmap.close();
      this.rawFiles.update(current => ({ ...current, front: source }));
      this.originalFiles.update(current => ({ ...current, front: source }));
      this.sourceDims['front'] = sourceDimensions;
      this.viewDims['front'] = dimensions;
      this.pixelCounts.update(current => ({ ...current, front: dimensions[0] * dimensions[1] }));
      this.files.update(current => ({ ...current, front: fitted }));
      if (this.referenceViewId === 'front') this.refreshReferencePreview();
      this.invalidateOutput();
      this.rawMaskFiles.update(current => { const next = { ...current }; delete next['front']; return next; });
      this.stepMasks.update(current => { const next = { ...current }; delete next['front']; return next; });
      this.maskFiles.update(current => { const next = { ...current }; delete next['front']; return next; });
      if (this.selectedCount() === 1) this.inputMode = 'single';
      this.status.set('Person cutout selected for Front. Pixel size follows the selected RAM profile.');
    } catch (error) { this.status.set(error instanceof Error ? error.message : 'Could not fit the person cutout to the selected RAM profile.'); }
    finally { this.inputBusy.update(count => Math.max(0, count - 1)); }
  }

  protected async onFile(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    await this.importStudioFiles(files);
  }

  protected invalidateCalibration(): void {
    this.invalidateOutput();
  }

  protected async assignBatchView(id: string, event: Event): Promise<void> {
    const select = event.target as HTMLSelectElement;
    const item = this.stepOneFilterBatch()?.items.find(image => image.id === select.value);
    select.value = '';
    if (!item || item.status === 'empty' || this.projectLocked) return;
    this.importView.set(id);
    await this.importStudioFiles([item.source], true);
  }

  protected dropStudioFiles(event: DragEvent): void {
    event.preventDefault();
    void this.importStudioFiles(Array.from(event.dataTransfer?.files ?? []));
  }

  protected originalDimensions(): string {
    const dimensions = this.sourceDims[this.importView()];
    return dimensions ? dimensions.join(' × ') : '';
  }

  private async importStudioFiles(files: File[], stayInWorkbench = false): Promise<void> {
    if (this.projectLocked || !files.length) return;
    if (files.length === 6 && this.stepOneFilterComponent) {
      this.selectStudioStep(1);
      await this.stepOneFilterComponent.processFiles(files);
      return;
    }
    const first = this.importView();
    const ids = [first, ...cameraViews.map(view => view.id).filter(id => id !== first && !this.files()[id])];
    if (files.length > ids.length) {
      this.status.set(`Choose up to ${ids.length} images for the selected and unassigned camera views.`);
      return;
    }
    this.inputBusy.set(1);
    try {
      const prepared: Awaited<ReturnType<App['prepareStudioSource']>>[] = [];
      for (const file of files) prepared.push(await this.prepareStudioSource(file, this.ramProfile));
      for (const [index, source] of files.entries()) {
        const id = ids[index];
        this.installStudioSource(id, source, prepared[index]);
        for (const masks of [this.rawMaskFiles, this.maskFiles]) {
          masks.update(current => { const next = { ...current }; delete next[id]; return next; });
        }
        this.stepMasks.update(current => { const next = { ...current }; delete next[id]; return next; });
        if (id === this.referenceViewId) this.refreshReferencePreview();
      }
      this.invalidateOutput();
      if (this.studioMode() === 'user') this.inputMode = this.selectedCount() === 1 ? 'single' : 'multi';
      if (!stayInWorkbench) this.openStudioPage('input');
      this.status.set(`${this.selectedCount()} object view(s) imported. Original images preserved.`);
    } catch (error) {
      this.status.set(error instanceof Error ? error.message : 'Image import failed.');
    } finally { this.inputBusy.set(0); }
  }

  private async prepareStudioSource(file: File, profile: RamProfile) {
    if (!['image/png', 'image/jpeg', 'image/webp', ''].includes(file.type)
      || (file.type === '' && !/\.(png|jpe?g|webp)$/i.test(file.name))) throw Error('Choose a PNG, JPEG or WebP image.');
    const { imageBlobToPng } = await import('./input-to-png');
    const png = await imageBlobToPng(file, file.name);
    const sourceBitmap = await createImageBitmap(png);
    const sourceDimensions: [number, number] = [sourceBitmap.width, sourceBitmap.height];
    sourceBitmap.close();
    const fitted = await fitImageToRamProfile(png, RAM_LIMITS[resolveRamProfile(profile)], png.name);
    if (fitted.size > 4 * 1024 * 1024) throw new Error('Converted PNG exceeds the 4 MB view limit.');
    const bitmap = await createImageBitmap(fitted);
    const dimensions: [number, number] = [bitmap.width, bitmap.height];
    bitmap.close();
    return { png, sourceDimensions, fitted, dimensions };
  }

  private async pngChannels(file: File): Promise<string> {
    try {
      const header = new Uint8Array(await file.slice(0, 26).arrayBuffer());
      if (header.length < 26 || header[0] !== 0x89 || header[1] !== 0x50) return file.type || 'unknown';
      const colorType = header[25];
      return ({ 0: 'Grayscale', 2: 'RGB', 3: 'Palette', 4: 'Grayscale + Alpha', 6: 'RGBA' } as Record<number, string>)[colorType]
        ?? `${file.type.replace('image/', '').toUpperCase()} · ${colorType} channels`;
    } catch { return file.type || 'unknown'; }
  }

  private installStudioSource(id: string, original: File, prepared: Awaited<ReturnType<App['prepareStudioSource']>>): void {
    const {png, sourceDimensions, fitted, dimensions} = prepared;
    void this.pngChannels(png).then(channels =>
      this.sourceChannels.update(current => ({ ...current, [id]: channels })));
    this.rawFiles.update(current => ({ ...current, [id]: png }));
    this.originalFiles.update(current => ({ ...current, [id]: original }));
    this.sourceDims[id] = sourceDimensions;
    this.viewDims[id] = dimensions;
    this.pixelCounts.update(current => ({ ...current, [id]: dimensions[0] * dimensions[1] }));
    this.files.update(current => ({ ...current, [id]: fitted }));
  }

  private invalidateOutput(): void {
    this.segmentArtifacts.set(this.currentSegments());
    this.reconstructFailed.set(false);
    if (this.resultUrl()) URL.revokeObjectURL(this.resultUrl()!);
    this.resultUrl.set(null);
    this.resultBlob.set(null);
    this.resultSummary.set('');
    this.uvReady.set(false);
    this.volumeState.clear();
    this.derivedRevision.update(value => value + 1);
  }

  protected ramPixelSummary(): string {
    const limits = RAM_LIMITS[resolveRamProfile(this.ramProfile)];
    const batch = this.stepOneFilterBatch();
    const currentPixels = Object.values(this.pixelCounts()).reduce((sum, value) => sum + value, 0)
      + (batch ? batch.width * batch.height * batch.items.length : 0);
    const maxDetail = Math.min((this.processingMode === 'quality' || this.processingMode === 'enhanced') ? 512 : 72, limits.maxDetail);
    const quality = this.processingMode === 'fast' ? 'Fast' : this.processingMode === 'quality' ? 'Quality' : 'Enhanced';
    return `${limits.memoryGiB} GB profile · up to ${limits.maxImagePixels.toLocaleString()} pixels per view · ${limits.maxImageSide}px longest side · ${currentPixels.toLocaleString()} fitted pixels selected · ${quality} detail cap ${maxDetail}`;
  }

  protected onProcessingModeChange(): void {
    this.clampDetailToProfile(this.ramProfile);
    this.invalidateOutput();
  }

  private clampDetailToProfile(profile: RamProfile): void {
    const limits = RAM_LIMITS[resolveRamProfile(profile)];
    const cap = Math.min((this.processingMode === 'quality' || this.processingMode === 'enhanced') ? 512 : 72, limits.maxDetail);
    this.detail = Math.max(16, Math.min(this.detail, cap));
  }

  protected async onRamProfileChange(): Promise<void> {
    if (this.projectLocked) {
      this.ramProfile = this.appliedRamProfile;
      this.status.set('Finish the current image operation before changing the RAM profile.');
      return;
    }
    const requestedProfile = this.ramProfile;
    const sources = this.rawFiles();
    const selected = cameraViews.filter(view => sources[view.id]);
    if (!selected.length) { this.appliedRamProfile = requestedProfile; this.clampDetailToProfile(requestedProfile); return; }

    this.profileBusy.set(true);
    this.status.set(`Re-fitting selected images and masks for ${requestedProfile} RAM profile.`);
    try {
      const limits = RAM_LIMITS[resolveRamProfile(requestedProfile)];
      const staged = await Promise.all(selected.map(async view => {
        const source = sources[view.id]!;
        const fitted = await fitImageToRamProfile(source, limits, source.name);
        if (fitted.size > 4 * 1024 * 1024) throw new Error(`${view.label} converted PNG exceeds the 4 MB view limit for this profile.`);
        const bitmap = await createImageBitmap(fitted);
        const dimensions: [number, number] = [bitmap.width, bitmap.height];
        bitmap.close();
        const rawMask = this.rawMaskFiles()[view.id];
        const alignedMask = rawMask ? await resizePngTo(rawMask, dimensions[0], dimensions[1]) : undefined;
        if (alignedMask && alignedMask.size > 4 * 1024 * 1024) throw new Error(`${view.label} aligned mask exceeds the 4 MB limit after resizing.`);
        return { id: view.id, fitted, dimensions, alignedMask };
      }));
      if (this.ramProfile !== requestedProfile) throw new Error('RAM profile changed during image fitting; no partial profile update was applied.');
      const nextFiles = { ...this.files() };
      const nextMasks = { ...this.maskFiles() };
      const nextCounts = { ...this.pixelCounts() };
      for (const item of staged) {
        nextFiles[item.id] = item.fitted;
        nextCounts[item.id] = item.dimensions[0] * item.dimensions[1];
        this.viewDims[item.id] = item.dimensions;
        if (item.alignedMask) nextMasks[item.id] = item.alignedMask;
        else delete nextMasks[item.id];
      }
      this.files.set(nextFiles);
      if (this.referenceViewId) {
        const previous = this.referenceImageSize();
        const points = [this.referenceStartX, this.referenceStartY, this.referenceEndX, this.referenceEndY];
        this.refreshReferencePreview();
        this.restoreReferencePoints(points, previous);
      }
      this.maskFiles.set(nextMasks);
      this.pixelCounts.set(nextCounts);
      this.stepMasks.set({});
      this.invalidateOutput();
      this.appliedRamProfile = requestedProfile;
      this.clampDetailToProfile(requestedProfile);
      this.status.set(`All selected views and masks now match the ${limits.memoryGiB} GB pixel budget.`);
    } catch (error) {
      this.ramProfile = this.appliedRamProfile;
      this.status.set(error instanceof Error ? error.message : 'Could not apply the selected RAM profile.');
    } finally { this.profileBusy.set(false); }
  }

  protected async importWebpageImage(): Promise<void> {
    const url = this.webpageImageUrl.trim();
    if (!url || this.webpageImageBusy()) return;
    if (this.projectLocked) {
      this.webpageImageStatus.set('Finish the current image operation before importing another image.');
      return;
    }
    this.webpageImageBusy.set(true);
    this.webpageImageStatus.set('Fetching and converting image to PNG…');
    try {
      const { imageUrlToPng } = await import('./input-to-png');
      const png = await imageUrlToPng(url);
      const fitted = await fitImageToRamProfile(png, RAM_LIMITS[resolveRamProfile(this.ramProfile)]);
      if (fitted.size > 4 * 1024 * 1024) throw new Error('Converted PNG exceeds the 4 MB view limit.');
      const rawBitmap = await createImageBitmap(png);
      const sourceDimensions: [number, number] = [rawBitmap.width, rawBitmap.height];
      rawBitmap.close();
      const target = cameraViews.find(view => !this.files()[view.id]) ?? cameraViews[0];
      const fittedBitmap = await createImageBitmap(fitted);
      const dimensions: [number, number] = [fittedBitmap.width, fittedBitmap.height];
      fittedBitmap.close();
      this.rawFiles.update(current => ({ ...current, [target.id]: png }));
      this.originalFiles.update(current => ({ ...current, [target.id]: png }));
      this.sourceDims[target.id] = sourceDimensions;
      this.viewDims[target.id] = dimensions;
      this.pixelCounts.update(current => ({ ...current, [target.id]: dimensions[0] * dimensions[1] }));
      this.files.update(current => ({ ...current, [target.id]: fitted }));
      this.invalidateOutput();
      this.rawMaskFiles.update(current => { const next = { ...current }; delete next[target.id]; return next; });
      this.stepMasks.update(current => { const next = { ...current }; delete next[target.id]; return next; });
      this.maskFiles.update(current => { const next = { ...current }; delete next[target.id]; return next; });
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

  protected async onMaskFile(id: string, event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    if (this.projectLocked) { this.status.set('Wait for the current operation to finish before choosing a mask.'); input.value = ''; return; }
    const source = this.rawFiles()[id];
    if (!source) { this.status.set(`Choose the ${id} source image before its aligned mask.`); input.value = ''; return; }
    if (file.type !== 'image/png' || file.size > 4 * 1024 * 1024) {
      this.status.set('Each object mask must be a PNG under 4 MB.');
      input.value = '';
      return;
    }
    const request = (this.maskRequest.get(id) ?? 0) + 1;
    this.maskRequest.set(id, request);
    this.inputBusy.update(count => count + 1);
    let bitmap: ImageBitmap | undefined;
    try {
      bitmap = await createImageBitmap(file);
      const expected = this.sourceDims[id];
      if (this.maskRequest.get(id) !== request) return;
      if (this.rawFiles()[id] !== source) throw new Error(`The ${id} source changed while its mask was loading. Choose the mask again.`);
      if (!expected || bitmap.width !== expected[0] || bitmap.height !== expected[1]) {
        throw new Error(`The ${id} mask must match original image dimensions${expected ? ` (${expected[0]} x ${expected[1]})` : ''}.`);
      }
      const fittedDimensions = this.viewDims[id];
      if (!fittedDimensions) throw new Error(`The ${id} image has no fitted pixel dimensions. Reload the source image.`);
      const aligned = await resizePngTo(file, fittedDimensions[0], fittedDimensions[1]);
      if (aligned.size > 4 * 1024 * 1024) throw new Error(`${id} aligned mask exceeds the 4 MB limit after resizing.`);
      if (this.maskRequest.get(id) !== request || this.rawFiles()[id] !== source) return;
      this.rawMaskFiles.update(current => ({ ...current, [id]: file }));
      this.maskFiles.update(current => ({ ...current, [id]: aligned }));
      this.stepMasks.update(current => { const next = { ...current }; delete next[id]; return next; });
      this.invalidateOutput();
      this.status.set(`${id} mask matches original pixels and is fitted to ${fittedDimensions[0]} x ${fittedDimensions[1]} for the selected RAM profile.`);
    } catch (error) {
      if (this.maskRequest.get(id) !== request) return;
      this.status.set(error instanceof Error ? error.message : 'Could not read the aligned mask.');
      input.value = '';
    } finally { bitmap?.close(); this.inputBusy.update(count => Math.max(0, count - 1)); }
  }

  protected async checkService(): Promise<void> {
    if (this.engineState() === 'checking') return;
    this.engineState.set('checking');
    try {
      const response = await fetch('/api/health', { signal: AbortSignal.timeout(4000) });
      const health = response.ok ? await response.json() : null;
      if (health?.status !== 'ok' || health?.engine !== 'object-reconstruction') throw new Error('Local Rust service did not respond.');
      this.engineState.set('online');
      this.serviceStatus.set('Rust engine ready');
    } catch {
      this.engineState.set('offline');
      this.serviceStatus.set('Engine unavailable');
    }
  }

  protected async reconstruct(): Promise<void> {
    if (this.projectLocked) return;
    const selected = cameraViews.filter(view => this.files()[view.id]);
    if (!selected.length && this.stepOneFilterBatch()) {
      this.selectStudioStep(1);
      this.status.set('Assign camera views from your batch to run reconstruction, or open Step 2 to inspect the masks.');
      return;
    }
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
    const detectedMemory = detectMemoryGiB();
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
    if (!Number.isFinite(this.cameraLensMm)||this.cameraLensMm<18||this.cameraLensMm>200||
        !Number.isFinite(this.studioLightIntensity)||this.studioLightIntensity<0||this.studioLightIntensity>4||
        !Number.isFinite(this.exposure)||this.exposure<-5||this.exposure>5) {
      this.status.set('Camera lens, studio light and exposure values are outside the safe range.');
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
      render: { camera: { projection: 'perspective', lens_mm: this.cameraLensMm }, studio_light_intensity: this.studioLightIntensity, exposure: this.exposure },
      observations: [],
    };
    this.busy.set(true);
    this.reconstructFailed.set(false);
    const sourceRevision = this.derivedRevision();
    this.requestAbort = new AbortController();
    const modeLabel = this.processingMode === 'quality' ? 'Quality' : this.processingMode === 'enhanced' ? 'Enhanced' : 'Fast';
    this.status.set(`Running ${modeLabel} Mode locally…`);
    try {
      const body = new FormData();
      body.append('manifest', JSON.stringify(manifest));
      for (const view of selected) body.append(`view:${view.id}`, this.files()[view.id]!, this.files()[view.id]!.name);
      if (manifest.mode === 'quality' || manifest.mode === 'enhanced') {
        for (const view of selected) {
          const mask = this.segmentationMasks()[view.id];
          if (!mask) continue;
          const dims = this.viewDims[view.id];
          const aligned = dims ? await resizePngTo(mask, dims[0], dims[1]) : mask;
          body.append(`mask:${view.id}`, aligned, aligned.name);
        }
      }
      const response = await fetch('/api/objects/reconstruct', { method: 'POST', body, signal: this.requestAbort.signal });
      if (!response.ok) {
        const error = await response.json() as { error?: string; stage?: string };
        throw new Error(error.stage ? `${error.stage}: ${error.error || 'failed'}` : error.error || 'Object reconstruction failed.');
      }
      const blob = await response.blob();
      if (this.derivedRevision() !== sourceRevision) {
        this.status.set('Source or mask changed during reconstruction. Run it again to refresh the GLB.');
        return;
      }
      if (this.resultUrl()) URL.revokeObjectURL(this.resultUrl()!);
      this.resultBlob.set(blob);
      this.resultUrl.set(URL.createObjectURL(blob));
      const faces = Number(response.headers.get('x-object-faces') || 0);
      const observed = Number(response.headers.get('x-object-observed-faces') || 0);
      const inferred = Number(response.headers.get('x-object-inferred-faces') || 0);
      this.resultSummary.set(`${faces.toLocaleString()} triangles · ${observed.toLocaleString()} observed · ${inferred.toLocaleString()} inferred · ${(blob.size / 1024 / 1024).toFixed(2)} MB`);
      const modeLabel = this.processingMode === 'quality' ? 'Quality' : this.processingMode === 'enhanced' ? 'Enhanced' : 'Fast';
      this.status.set(`${modeLabel} GLB is ready.`);
      this.openStudioPage('model');
    } catch (error) {
      const aborted = error instanceof DOMException && error.name === 'AbortError';
      if (!aborted) this.reconstructFailed.set(true);
      this.status.set(aborted ? 'Request cancelled.' :
        error instanceof Error ? error.message : 'Object reconstruction failed.');
    } finally {
      this.requestAbort = null;
      this.busy.set(false);
    }
  }
  protected cancelReconstruction(): void {
    this.requestAbort?.abort();
  }
  protected volumePrompt = '';
  protected async generateReferenceImage(description=this.imagePrompt): Promise<void> {
    const prompt = description.trim();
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
    this.restoreJob?.cancel();
    this.requestAbort?.abort();
    this.clearClip();
    if (this.resultUrl()) URL.revokeObjectURL(this.resultUrl()!);
    if (this.cutoutUrl()) URL.revokeObjectURL(this.cutoutUrl()!);
    if (this.generatedImageUrl()) URL.revokeObjectURL(this.generatedImageUrl()!);
    if (this.referencePreviewUrl()) URL.revokeObjectURL(this.referencePreviewUrl()!);
  }
}
