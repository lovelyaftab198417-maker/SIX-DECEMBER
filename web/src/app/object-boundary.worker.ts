import type { MaskRaster } from './reconstruction-artifacts';

type Boundary = {
  json(): string;
  normalized_json(): string;
  svg(segments: boolean): string;
  bezier_svg(binary: Uint8Array, segmentMap: Uint32Array, minimumIou: number): string | undefined;
  preview_rgba(mode: number): Uint8Array;
  free(): void;
};
type BoundaryModule = {
  default(input: string): Promise<unknown>;
  BrowserBoundary: new (
    rgba: Uint8Array, binary: Uint8Array, soft: Uint8Array, segmentMap: Uint32Array,
    width: number, height: number, tolerance: number, minimumIou: number, maxBytes: number,
    progress: (percent: number) => boolean,
  ) => Boundary;
};
type Request = MaskRaster & {
  rgba: Uint8Array;
  segmentMap: Uint32Array;
  tolerance: number;
  minimumIou: number;
  smooth: boolean;
};

self.onmessage = async (event: MessageEvent<Request>) => {
  const { rgba, binary, soft, segmentMap, width, height, tolerance, minimumIou, smooth } = event.data;
  let boundary: Boundary | undefined;
  try {
    const pixels = width * height;
    if (!Number.isSafeInteger(pixels) || pixels <= 0 || rgba.length !== pixels * 4
      || binary.length !== pixels || soft.length !== pixels || segmentMap.length !== pixels) {
      throw Error('Step 3 masks and segment IDs must align with the selected source.');
    }
    const url = '/object-boundary-wasm/object_boundary_wasm.js';
    const module = await import(/* @vite-ignore */ url) as BoundaryModule;
    await module.default('/object-boundary-wasm/object_boundary_wasm_bg.wasm');
    const start = performance.now();
    // The WASM contract validates matching foreground and extracts rings from the exact IDs.
    boundary = new module.BrowserBoundary(rgba, binary, soft, segmentMap, width, height,
      tolerance, minimumIou, 160_000_000, percent => {
        self.postMessage({ type: 'progress', percent });
        return true;
      });
    const elapsedMs = performance.now() - start;
    const smoothed = smooth ? boundary.bezier_svg(binary, segmentMap, minimumIou) : undefined;
    const previews = [boundary.preview_rgba(0), boundary.preview_rgba(1), boundary.preview_rgba(2)];
    self.postMessage({
      type: 'result',
      data: { json: boundary.json(), normalizedJson: boundary.normalized_json(),
        svg: smoothed ?? boundary.svg(false), smoothingApplied: !!smoothed, binary, previews, elapsedMs },
    }, { transfer: [binary.buffer as ArrayBuffer, ...previews.map(item => item.buffer)] });
  } catch (error) {
    self.postMessage({ type: 'error', message: String(error) });
  } finally {
    boundary?.free();
  }
};
