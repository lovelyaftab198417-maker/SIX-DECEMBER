import { Component, EventEmitter, Input, OnChanges, OnDestroy, Output, SimpleChanges, signal } from '@angular/core';
import type { StepOneJob } from './step-one-job';
import { RAM_LIMITS, resolveRamProfile, type RamProfile } from './ram-profile';

export type StepOneFilterStatus = 'ready' | 'empty' | 'segmentation_required' | 'error';

export type StepOneFilterBounds = { x: number; y: number; width: number; height: number } | null;

export type StepOneFilterResult = {
  id: string;
  index: number;
  source: File;
  file: File;
  width: number;
  height: number;
  status: StepOneFilterStatus;
  foreground: number;
  background: number;
  regions: number;
  coverage: number;
  bounds: StepOneFilterBounds;
  binary: Uint8Array | null;
  soft: Uint8Array | null;
  binaryFile: File | null;
  softFile: File | null;
  error?: string;
  previewUrl?: string;
  contentRect?: {x:number; y:number; width:number; height:number};
};

export type StepOneFilterBatch = {
  profile: Exclude<RamProfile, 'auto'>;
  width: number;
  height: number;
  items: readonly StepOneFilterResult[];
};

@Component({
  selector: 'app-step-one-wasm-filter',
  template: `
    <section class="step-one-filter" (dragover)="$event.preventDefault()" (drop)="dropFiles($event)" aria-labelledby="step-one-filter-title">
      <div class="filter-heading">
        <div>
          <p class="eyebrow">STEP 01 · LOCAL WASM</p>
          <h3 id="step-one-filter-title">Six-image input filter</h3>
        </div>
        <strong>{{ results().length }} / 6</strong>
      </div>
      <p>Choose six images for Step 2. Each view is centered on the same PNG canvas with its proportions preserved. Camera directions are assigned separately.</p>
      <label class="filter-picker">Drop or choose six PNG, JPEG or WebP images
        <input type="file" multiple accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp" (change)="onFiles($event)" [disabled]="disabled || busy()" />
      </label>
      @if (busy()) {
        <button type="button" (click)="clear()">Cancel filtering</button>
      } @else if (results().length) {
        <button type="button" [disabled]="disabled" (click)="clear()">Clear batch</button>
      }
      <p class="filter-status" role="status">{{ status() }}</p>
      @if (results().length) {
        <div class="filter-summary">
          <span>{{ readyCount() }} ready</span>
          <span>{{ opaqueCount() }} need segmentation</span>
          @if (emptyCount()) { <span>{{ emptyCount() }} empty</span> }
          <span>{{ dimensionSummary() }}</span>
        </div>
        <div class="filter-grid" data-step-one-filter-results>
          @for (item of results(); track item.id) {
            <article class="filter-item" [attr.data-filter-status]="item.status">
              @if (item.previewUrl) {
                <a [href]="item.previewUrl" [download]="item.file.name" [attr.aria-label]="'Download prepared PNG for ' + item.source.name">
                  <img [src]="item.previewUrl" [alt]="item.source.name" />
                  Download PNG
                </a>
              }
              <strong>{{ item.index }}. {{ item.source.name }}</strong>
              <span>{{ item.width }} × {{ item.height }} px
                @if (item.status !== 'segmentation_required') { · {{ item.coverage.toFixed(2) }}% foreground }
              </span>
              @if (item.contentRect; as rect) {
                @if (rect.width !== item.width || rect.height !== item.height) {
                  <small>Centered {{ rect.width }} × {{ rect.height }} px with padding</small>
                }
              }
              <span class="filter-badge" [class.ready]="item.status === 'ready'">{{ statusLabel(item.status) }}</span>
              @if (item.error) { <small>{{ item.error }}</small> }
            </article>
          }
        </div>
      }
    </section>
  `,
  styles: [`
    :host{display:block;min-width:0;overflow-wrap:anywhere}
    .filter-item a{display:grid;gap:6px;color:#135680;font-weight:600;font-size:.82rem}
    .filter-item img{display:block;width:100%;height:140px;object-fit:contain;border-radius:8px;background:repeating-conic-gradient(#e5e9ef 0 25%,#f3f6fa 0 50%) 0/16px 16px}
    .filter-item,.filter-picker input{min-width:0;max-width:100%}
    button{border:1px solid #cbd3e1;padding:7px 12px;border-radius:8px;background:white;color:#193451;cursor:pointer;margin-top:10px}
    .step-one-filter{border:1px solid #dce1ee;border-radius:18px;background:#fff;padding:clamp(10px,2vw,22px);margin:18px 0;box-shadow:0 4px 16px #2037780d;color:#172033}
    .filter-heading{display:flex;justify-content:space-between;align-items:start;gap:16px}.filter-heading h3{margin:4px 0 0}.filter-heading strong{font-size:1.2rem;color:#e65a00}
    .step-one-filter p{color:#5b6478}.filter-picker{display:flex;flex-wrap:wrap;gap:12px;align-items:center;font-weight:700}.filter-picker input{font-weight:400}
    .filter-status{min-height:1.4em}.filter-summary{display:flex;flex-wrap:wrap;gap:10px;margin:14px 0;color:#5b6478;font-size:.9rem}.filter-summary span{border:1px solid #dce1ee;border-radius:999px;padding:5px 10px;background:#f7f8fc}
    .filter-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,205px),1fr));gap:10px}.filter-item{display:grid;gap:5px;border:1px solid #e1e5f0;border-radius:12px;padding:12px;background:#fbfcff}.filter-item span,.filter-item small{color:#5b6478;font-size:.86rem}.filter-badge{font-weight:700;color:#a34a00!important}.filter-badge.ready{color:#177245!important}
  `]
})
export class StepOneWasmFilter implements OnChanges, OnDestroy {
  @Input() ramProfile: RamProfile = 'auto';
  @Input() disabled = false;
  @Output() batchReady = new EventEmitter<StepOneFilterBatch | null>();
  @Output() busyChange = new EventEmitter<boolean>();

  protected readonly results = signal<StepOneFilterResult[]>([]);
  protected readonly status = signal('Choose exactly six images to start the Step 1 WASM filter.');
  protected readonly busy = signal(false);
  protected readonly readyCount = () => this.results().filter(item => item.status === 'ready').length;
  protected readonly opaqueCount = () => this.results().filter(item => item.status === 'segmentation_required').length;
  protected readonly emptyCount = () => this.results().filter(item => item.status === 'empty').length;
  private selectedFiles: File[] = [];
  private job?: StepOneJob;
  private revision = 0;

  private stopRun(): void {
    ++this.revision;
    this.job?.cancel();
    this.job = undefined;
    this.releaseResults();
  }

  private releaseResults(): void {
    for (const item of this.results()) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    this.results.set([]);
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['ramProfile'] && !changes['ramProfile'].firstChange && this.selectedFiles.length === 6) {
      void this.processFiles(this.selectedFiles);
    }
  }

  /** Used by the main Step 1 importer when exactly six files are selected there. */
  public async processFiles(files: File[]): Promise<void> {
    this.stopRun();
    this.batchReady.emit(null);
    this.selectedFiles = [...files];
    const revision = this.revision;
    this.setBusy(true);
    const profile = resolveRamProfile(this.ramProfile);
    this.status.set(`Preparing six images for the ${RAM_LIMITS[profile].memoryGiB} GB profile…`);
    try {
      const { StepOneJob } = await import('./step-one-job');
      if (revision !== this.revision) return;
      const job = this.job = new StepOneJob();
      const batch = await job.run(files, profile, item => {
        this.addPreview(item);
        this.status.set(`WASM filtered ${item.index} of 6 images…`);
      });
      if (revision === this.revision) this.publish(batch);
    } catch (error) {
      if (revision !== this.revision) return;
      this.releaseResults();
      this.status.set(error instanceof Error ? error.message : 'Step 1 WASM filter failed.');
    } finally {
      if (revision === this.revision) {
        this.job = undefined;
        this.setBusy(false);
      }
    }
  }

  public restoreBatch(batch: StepOneFilterBatch): void {
    this.stopRun();
    this.selectedFiles = batch.items.map(item => item.source);
    for (const item of batch.items) this.addPreview(item);
    this.setBusy(false);
    this.publish(batch);
  }

  private addPreview(item: StepOneFilterResult): void {
    item.previewUrl = URL.createObjectURL(item.file);
    this.results.update(items => [...items, item]);
  }

  private publish(batch: StepOneFilterBatch): void {
    this.batchReady.emit(batch);
    const { items } = batch;
    const ready = items.filter(item => item.status === 'ready').length;
    const opaque = items.filter(item => item.status === 'segmentation_required').length;
    const empty = items.filter(item => item.status === 'empty').length;
    this.status.set(`Step 1 complete: 6/6 PNG images filtered by Rust/WASM · ${ready} masks ready${opaque ? ` · ${opaque} need aligned segmentation` : ''}${empty ? ` · ${empty} empty foreground` : ''}.`);
  }

  public clear(): void {
    this.stopRun();
    this.selectedFiles = [];
    this.setBusy(false);
    this.status.set('Choose exactly six images to start the Step 1 WASM filter.');
    this.batchReady.emit(null);
  }

  protected dropFiles(event: DragEvent): void {
    event.preventDefault();
    if (this.disabled || this.busy()) return;
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length) void this.processFiles(files);
  }

  protected onFiles(event: Event): void {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length) void this.processFiles(files);
  }

  protected statusLabel(status: StepOneFilterStatus): string {
    return status === 'ready' ? 'Mask ready' : status === 'empty' ? 'Empty foreground' : status === 'segmentation_required' ? 'Needs segmentation' : 'Filter error';
  }

  protected dimensionSummary(): string {
    const first = this.results()[0];
    return first ? `${first.width} × ${first.height} px each` : '';
  }

  private setBusy(value: boolean): void {
    if (this.busy() === value) return;
    this.busy.set(value);
    this.busyChange.emit(value);
  }

  ngOnDestroy(): void {
    this.stopRun();
  }
}
