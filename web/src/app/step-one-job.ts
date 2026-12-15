import { batchFrame, frameImage, sourceSize } from './step-one-frame';
import { RAM_LIMITS, resolveRamProfile, type RamProfile } from './ram-profile';
import type { StepOneFilterStatus, StepOneFilterBounds, StepOneFilterBatch, StepOneFilterResult } from './step-one-wasm-filter';

type WorkerResult = {
  type: 'result';
  requestId: number;
  width: number;
  height: number;
  status: StepOneFilterStatus;
  foreground: number;
  background: number;
  regions: number;
  coverage: number;
  bounds: StepOneFilterBounds;
  binary: Uint8Array;
  soft: Uint8Array;
  binaryPng: Uint8Array;
  softPng: Uint8Array;
};

type WorkerError = { type: 'error'; requestId: number; message: string };

export class StepOneJob {
  private worker?: Worker;
  private cancelRequest?: () => void;
  private cancelled = false;
  private requestId = 0;

  cancel(): void {
    this.cancelled = true;
    this.cancelRequest?.();
    this.worker?.terminate();
  }

  async run(files: File[], requested: RamProfile, progress?: (item: StepOneFilterResult) => void): Promise<StepOneFilterBatch> {
    if (files.length !== 6) throw new Error('Choose exactly six images for the batch filter.');
    const profile = resolveRamProfile(requested);
    let index = 0;
    try {
      const sizes = [];
      for (index = 0; index < files.length; index++) {
        if (this.cancelled) throw new Error('Filter cancelled.');
        if (!this.isImage(files[index])) throw new Error('Choose a PNG, JPEG or WebP image.');
        sizes.push(await sourceSize(files[index]));
      }
      const frame = batchFrame(sizes, RAM_LIMITS[profile]);
      if (this.cancelled) throw new Error('Filter cancelled.');
      this.worker = new Worker(new URL('./step-one-filter.worker', import.meta.url), { type: 'module' });
      const items: StepOneFilterResult[] = [];
      for (index = 0; index < files.length; index++) {
        if (this.cancelled) throw new Error('Filter cancelled.');
        const input = await frameImage(files[index], frame, this.normalizedName(files[index].name, index));
        if (this.cancelled) throw new Error('Filter cancelled.');
        const item = await this.filterOne(this.worker, input, index);
        if (this.cancelled) throw new Error('Filter cancelled.');
        item.contentRect = input.rect;
        items.push(item);
        progress?.(item);
      }
      return { profile, ...frame, items };
    } catch (error) {
      const file = files[index];
      const label = file ? `Image ${index + 1} (${file.name}) · ` : '';
      throw new Error(label + (error instanceof Error ? error.message : 'Step 1 WASM filter failed.'));
    } finally {
      this.worker?.terminate();
    }
  }

  private isImage(file: File): boolean {
    return ['image/png', 'image/jpeg', 'image/webp', ''].includes(file.type)
      && (file.type !== '' || /\.(png|jpe?g|webp)$/i.test(file.name));
  }

  private async filterOne(worker: Worker, item: Awaited<ReturnType<typeof frameImage>>, index: number): Promise<StepOneFilterResult> {
    const {rgba, width, height} = item;
    const output = await new Promise<WorkerResult>((resolve, reject) => {
      const requestId = ++this.requestId;
      const cleanup = () => {
        worker.removeEventListener('message', onMessage);
        worker.removeEventListener('error', onError);
        this.cancelRequest = undefined;
      };
      const onMessage = (event: MessageEvent<WorkerResult | WorkerError>) => {
        if (event.data.requestId !== requestId) return;
        cleanup();
        if (event.data.type === 'error') reject(new Error(event.data.message));
        else resolve(event.data);
      };
      const onError = (event: ErrorEvent) => {
        cleanup();
        reject(new Error(event.message || 'Step 1 WASM worker failed.'));
      };
      this.cancelRequest = () => { cleanup(); reject(new Error('Filter cancelled.')); };
      worker.addEventListener('message', onMessage);
      worker.addEventListener('error', onError);
      try {
        worker.postMessage({ type: 'filter', requestId, rgba, width, height, threshold: 128, noiseArea: 1 }, [rgba.buffer]);
      } catch (error) { cleanup(); reject(error); }
    });
    const stem = this.normalizedStem(item.source.name, index);
    const binaryFile = output.status === 'ready' || output.status === 'empty'
      ? new File([output.binaryPng.buffer as ArrayBuffer], `${stem}-step-02-mask.png`, { type: 'image/png' }) : null;
    const softFile = output.status === 'ready' || output.status === 'empty'
      ? new File([output.softPng.buffer as ArrayBuffer], `${stem}-step-02-soft-mask.png`, { type: 'image/png' }) : null;
    return {
      id: `batch-${index + 1}`,
      index: index + 1,
      source: item.source,
      file: item.file,
      width: output.width,
      height: output.height,
      status: output.status,
      foreground: output.foreground,
      background: output.background,
      regions: output.regions,
      coverage: output.coverage,
      bounds: output.bounds,
      binary: output.status === 'ready' || output.status === 'empty' ? output.binary : null,
      soft: output.status === 'ready' || output.status === 'empty' ? output.soft : null,
      binaryFile,
      softFile,
    };
  }

  private normalizedName(name: string, index: number): string {
    return `${this.normalizedStem(name, index)}.png`;
  }

  private normalizedStem(name: string, index: number): string {
    const stem = name.replace(/\.[^.]+$/, '').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || `image-${index + 1}`;
    return `step-01-${index + 1}-${stem}`;
  }
}
