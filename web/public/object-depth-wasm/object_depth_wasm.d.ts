/* tslint:disable */
/* eslint-disable */

export class BrowserDepth {
    free(): void;
    [Symbol.dispose](): void;
    adjust_segment(id: number, offset: number, blend_radius: number): void;
    correct(x: number, y: number, value: number): void;
    static fromHeightF32(rgba: Uint8Array | number[], binary: Uint8Array | number[], soft: Uint8Array | number[], segments: Uint32Array | number[], samples: Float32Array | number[], sample_validity: Uint8Array | number[] | null | undefined, source_width: number, source_height: number, width: number, height: number, scale: number, smooth: boolean, max_bytes: number): BrowserDepth;
    static fromHeightPng(rgba: Uint8Array | number[], binary: Uint8Array | number[], soft: Uint8Array | number[], segments: Uint32Array | number[], png_bytes: Uint8Array | number[], source_width: number, source_height: number, width: number, height: number, scale: number, smooth: boolean, max_bytes: number): BrowserDepth;
    static fromHeightU16(rgba: Uint8Array | number[], binary: Uint8Array | number[], soft: Uint8Array | number[], segments: Uint32Array | number[], samples: Uint16Array | number[], sample_validity: Uint8Array | number[] | null | undefined, source_width: number, source_height: number, width: number, height: number, scale: number, smooth: boolean, max_bytes: number): BrowserDepth;
    static fromHeightU8(rgba: Uint8Array | number[], binary: Uint8Array | number[], soft: Uint8Array | number[], segments: Uint32Array | number[], samples: Uint8Array | number[], sample_validity: Uint8Array | number[] | null | undefined, source_width: number, source_height: number, width: number, height: number, scale: number, smooth: boolean, max_bytes: number): BrowserDepth;
    height(): number;
    metadata_json(): string;
    constructor(rgba: Uint8Array | number[], binary: Uint8Array | number[], soft: Uint8Array | number[], segments: Uint32Array | number[], source_width: number, source_height: number, width: number, height: number, scale: number, gamma: number, normalization_kind: number, fixed_maximum: number, smooth: boolean, max_bytes: number, boundary_json?: string | null, progress?: Function | null);
    normalized_f32(): Float32Array;
    png16(): Uint8Array;
    png8(): Uint8Array;
    preview_color_rgba(): Uint8Array;
    preview_u8(): Uint8Array;
    scaled_f32(): Float32Array;
    scaled_f32_le_bytes(): Uint8Array;
    validity_png(): Uint8Array;
    validity_u8(): Uint8Array;
    width(): number;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_browserdepth_free: (a: number, b: number) => void;
    readonly browserdepth_adjust_segment: (a: number, b: number, c: number, d: number) => [number, number];
    readonly browserdepth_correct: (a: number, b: number, c: number, d: number) => [number, number];
    readonly browserdepth_fromHeightF32: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number) => [number, number, number];
    readonly browserdepth_fromHeightPng: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number) => [number, number, number];
    readonly browserdepth_fromHeightU16: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number) => [number, number, number];
    readonly browserdepth_fromHeightU8: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number) => [number, number, number];
    readonly browserdepth_height: (a: number) => number;
    readonly browserdepth_metadata_json: (a: number) => [number, number];
    readonly browserdepth_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number, t: number, u: number) => [number, number, number];
    readonly browserdepth_normalized_f32: (a: number) => [number, number];
    readonly browserdepth_png16: (a: number) => [number, number, number, number];
    readonly browserdepth_png8: (a: number) => [number, number, number, number];
    readonly browserdepth_preview_color_rgba: (a: number) => [number, number];
    readonly browserdepth_preview_u8: (a: number) => [number, number];
    readonly browserdepth_scaled_f32: (a: number) => [number, number];
    readonly browserdepth_scaled_f32_le_bytes: (a: number) => [number, number];
    readonly browserdepth_validity_png: (a: number) => [number, number, number, number];
    readonly browserdepth_validity_u8: (a: number) => [number, number];
    readonly browserdepth_width: (a: number) => number;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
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
