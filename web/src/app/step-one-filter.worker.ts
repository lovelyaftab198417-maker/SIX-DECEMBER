type Mask = {
  width(): number;
  height(): number;
  status(): string;
  foreground(): number;
  background(): number;
  regions(): number;
  coverage(): number;
  bounds_json(): string;
  soft(): Uint8Array;
  binary(): Uint8Array;
  soft_png(): Uint8Array;
  binary_png(): Uint8Array;
  free(): void;
};

type MaskModule = {
  default(): Promise<unknown>;
  BrowserObjectMask: new(
    rgba: Uint8Array,
    width: number,
    height: number,
    threshold: number | undefined,
    noiseArea: number | undefined,
    erode: boolean,
    dilate: boolean,
    open: boolean,
    close: boolean,
  ) => Mask;
};

type FilterRequest = {
  type: 'filter';
  requestId: number;
  rgba: Uint8Array;
  width: number;
  height: number;
  threshold: number;
  noiseArea: number;
};

let wasm: MaskModule | null = null;
const scope = self as unknown as { postMessage(message: unknown, transfer?: Transferable[]): void; onmessage: ((event: MessageEvent<FilterRequest>) => void) | null };

async function loadWasm(): Promise<MaskModule> {
  if (wasm) return wasm;
  const moduleUrl = '/object-mask-wasm/object_mask_wasm.js';
  wasm = await import(/* @vite-ignore */ moduleUrl) as MaskModule;
  await wasm.default();
  return wasm;
}

scope.onmessage = async (event: MessageEvent<FilterRequest>) => {
  const request = event.data;
  if (!request || request.type !== 'filter') return;
  try {
    const module = await loadWasm();
    const mask = new module.BrowserObjectMask(
      request.rgba,
      request.width,
      request.height,
      request.threshold,
      request.noiseArea,
      false,
      false,
      false,
      false,
    );
    try {
      const binary = Uint8Array.from(mask.binary());
      const soft = Uint8Array.from(mask.soft());
      const binaryPng = Uint8Array.from(mask.binary_png());
      const softPng = Uint8Array.from(mask.soft_png());
      const bounds = JSON.parse(mask.bounds_json()) as { x: number; y: number; width: number; height: number } | null;
      scope.postMessage({
        type: 'result',
        requestId: request.requestId,
        width: mask.width(),
        height: mask.height(),
        status: mask.status(),
        foreground: mask.foreground(),
        background: mask.background(),
        regions: mask.regions(),
        coverage: mask.coverage(),
        bounds,
        binary,
        soft,
        binaryPng,
        softPng,
      }, [binary.buffer as ArrayBuffer, soft.buffer as ArrayBuffer, binaryPng.buffer as ArrayBuffer, softPng.buffer as ArrayBuffer]);
    } finally {
      mask.free();
    }
  } catch (error) {
    scope.postMessage({
      type: 'error',
      requestId: request.requestId,
      message: error instanceof Error ? error.message : String(error),
    });
  }
};

export {};
