/* tslint:disable */
/* eslint-disable */

export class BrowserBoundary {
    free(): void;
    [Symbol.dispose](): void;
    bezier_svg(binary: Uint8Array | number[], segment_map: Uint32Array | number[], minimum_iou: number): string | undefined;
    elapsed_ms(): number;
    json(): string;
    constructor(rgba: Uint8Array | number[], binary: Uint8Array | number[], soft: Uint8Array | number[], segment_map: Uint32Array | number[], width: number, height: number, tolerance: number, minimum_iou: number, max_bytes: number, progress?: Function | null);
    normalized_json(): string;
    object_iou(): number;
    preview_rgba(mode: number): Uint8Array;
    svg(include_segments: boolean): string;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_browserboundary_free: (a: number, b: number) => void;
    readonly browserboundary_bezier_svg: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly browserboundary_elapsed_ms: (a: number) => number;
    readonly browserboundary_json: (a: number) => [number, number];
    readonly browserboundary_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number) => [number, number, number];
    readonly browserboundary_normalized_json: (a: number) => [number, number, number, number];
    readonly browserboundary_object_iou: (a: number) => number;
    readonly browserboundary_preview_rgba: (a: number, b: number) => [number, number];
    readonly browserboundary_svg: (a: number, b: number) => [number, number];
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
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
