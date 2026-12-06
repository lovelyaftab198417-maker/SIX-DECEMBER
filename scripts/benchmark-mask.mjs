import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const directory = path.resolve('web/public/object-mask-wasm');
const wasm = await import(pathToFileURL(path.join(directory, 'object_mask_wasm.js')).href);
await wasm.default(await readFile(path.join(directory, 'object_mask_wasm_bg.wasm')));
const cases = [[1024, 1024], [2048, 2048]];
for (const [width, height] of cases) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)for (let x = 0; x < width; x++) rgba[(y * width + x) * 4 + 3] = (x > width / 4 && x < width * 3 / 4 && y > height / 4 && y < height * 3 / 4) ? 200 : 0;
  const before = process.memoryUsage();
  const start = performance.now();
  const mask = new wasm.BrowserObjectMask(rgba, width, height, 128, 1, false, false, false, false);
  const elapsed = performance.now() - start;
  assert.equal(mask.status(), 'ready');
  assert.equal(mask.soft().length, width * height);
  assert.equal(mask.binary().length, width * height);
  const png = mask.binary_png();
  assert.equal(png[0], 137);
  const after = process.memoryUsage();
  console.log(JSON.stringify({
    width, height, rgbaBytes: rgba.byteLength, maskBufferBytes: width * height * 2,
    arrayBufferDeltaBytes: after.arrayBuffers - before.arrayBuffers, rssBeforeBytes: before.rss,
    rssAfterBytes: after.rss, rssDeltaBytes: after.rss - before.rss,
    processMs: Number(elapsed.toFixed(2)), foreground: mask.foreground(), regions: mask.regions(), pngBytes: png.byteLength
  }));
  mask.free();
}
