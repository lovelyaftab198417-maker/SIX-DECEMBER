/* tslint:disable */
/* eslint-disable */

export class BrowserSegmentation {
    free(): void;
    [Symbol.dispose](): void;
    height(): number;
    lock(id: number): void;
    merge(from: number, into: number): void;
    metadata_json(): string;
    constructor(rgba: Uint8Array | number[], binary: Uint8Array | number[], soft: Uint8Array | number[], width: number, height: number, advanced: boolean, connectivity: number, color_clusters: number, superpixel_size: number, edge_aware: boolean, minimum_region_area: number, seed: bigint, max_bytes: number, progress?: Function | null);
    paint(indices: Uint32Array | number[], id: number): void;
    preview_rgba(): Uint8Array;
    segment_count(): number;
    segment_map_png(): Uint8Array;
    segment_map_u16(): Uint16Array;
    segment_map_u32(): Uint32Array;
    segment_map_u8(): Uint8Array;
    split(id: number, selection: Uint8Array | number[]): number;
    unlock(id: number): void;
    validate(): void;
    width(): number;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_browsersegmentation_free: (a: number, b: number) => void;
    readonly browsersegmentation_height: (a: number) => number;
    readonly browsersegmentation_lock: (a: number, b: number) => [number, number];
    readonly browsersegmentation_merge: (a: number, b: number, c: number) => [number, number];
    readonly browsersegmentation_metadata_json: (a: number) => [number, number];
    readonly browsersegmentation_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: bigint, p: number, q: number) => [number, number, number];
    readonly browsersegmentation_paint: (a: number, b: number, c: number, d: number) => [number, number];
    readonly browsersegmentation_preview_rgba: (a: number) => [number, number];
    readonly browsersegmentation_segment_count: (a: number) => number;
    readonly browsersegmentation_segment_map_png: (a: number) => [number, number, number, number];
    readonly browsersegmentation_segment_map_u16: (a: number) => [number, number, number, number];
    readonly browsersegmentation_segment_map_u32: (a: number) => [number, number];
    readonly browsersegmentation_segment_map_u8: (a: number) => [number, number, number, number];
    readonly browsersegmentation_split: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly browsersegmentation_unlock: (a: number, b: number) => void;
    readonly browsersegmentation_validate: (a: number) => [number, number];
    readonly browsersegmentation_width: (a: number) => number;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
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
