/* tslint:disable */
/* eslint-disable */

export class BrowserObjectMask {
    free(): void;
    [Symbol.dispose](): void;
    background(): number;
    binary(): Uint8Array;
    binary_png(): Uint8Array;
    bounds_json(): string;
    correct(x: number, y: number, radius: number, foreground: boolean): void;
    coverage(): number;
    foreground(): number;
    height(): number;
    constructor(rgba: Uint8Array | number[], width: number, height: number, threshold: number | null | undefined, noise_area: number | null | undefined, erode: boolean, dilate: boolean, open: boolean, close: boolean);
    regions(): number;
    soft(): Uint8Array;
    soft_png(): Uint8Array;
    status(): string;
    width(): number;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_browserobjectmask_free: (a: number, b: number) => void;
    readonly browserobjectmask_background: (a: number) => number;
    readonly browserobjectmask_binary: (a: number) => [number, number];
    readonly browserobjectmask_binary_png: (a: number) => [number, number, number, number];
    readonly browserobjectmask_bounds_json: (a: number) => [number, number];
    readonly browserobjectmask_correct: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly browserobjectmask_coverage: (a: number) => number;
    readonly browserobjectmask_foreground: (a: number) => number;
    readonly browserobjectmask_height: (a: number) => number;
    readonly browserobjectmask_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number, number];
    readonly browserobjectmask_regions: (a: number) => number;
    readonly browserobjectmask_soft: (a: number) => [number, number];
    readonly browserobjectmask_soft_png: (a: number) => [number, number, number, number];
    readonly browserobjectmask_status: (a: number) => [number, number];
    readonly browserobjectmask_width: (a: number) => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
