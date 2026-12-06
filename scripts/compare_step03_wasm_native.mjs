import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const root = path.resolve('outputs/step-03');
const folder = path.resolve(process.argv[2] || 'web/public/object-segment-wasm');
const wasm = await import(pathToFileURL(path.join(folder, 'object_segment_wasm.js')).href);
await wasm.default(await readFile(path.join(folder, 'object_segment_wasm_bg.wasm')));
const rgba = await readFile(path.join(root, 'source-rgba.raw'));
const binary = await readFile(path.join(root, 'source-binary.raw'));
const soft = await readFile(path.join(root, 'source-soft.raw'));
const started = performance.now();
const result = new wasm.BrowserSegmentation(rgba, binary, soft, 1024, 1536, true, 4, 6, 8, true, 1, 0n, 160_000_000, () => true);
result.validate();
console.log(JSON.stringify({ segments: result.segment_count(), elapsedMs: Math.round(performance.now() - started) }));
result.free();
