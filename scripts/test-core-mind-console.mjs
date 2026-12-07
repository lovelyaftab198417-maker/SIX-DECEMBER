import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../web/package.json', import.meta.url));
const { JSDOM } = require('jsdom');
const folder = new URL('../core-mind/console/', import.meta.url);
const dom = new JSDOM(await readFile(new URL('core-mind.html', folder), 'utf8'), {
  url: 'http://127.0.0.1:8792/', runScripts: 'outside-only',
});
const { window } = dom;
const requests = [];
let rejectMaps = false;
let promptEnabled = false;
window.URL.createObjectURL = () => `blob:test-${Math.random()}`;
window.URL.revokeObjectURL = () => {};
window.fetch = async (url, options = {}) => {
  requests.push({ url, options });
  let data;
  if (url.endsWith('/health')) data = { engine: true, blender: true, prompt: promptEnabled };
  else if (url.endsWith('/materials')) {
    if (rejectMaps) return { ok: false, json: async () => ({ error: 'Atlas dimensions do not match.' }) };
    data = { id: '2'.repeat(32), status: 'done' };
  } else if (url.endsWith('/jobs')) {
    const submitted = JSON.parse(options.body);
    data = { id: '1'.repeat(32), status: 'done' };
    if (submitted.rig) data.artifacts = ['model.glb', 'rigged.glb', 'render.png', 'reference.png'];
  }
  return { ok: true, json: async () => data, blob: async () => new window.Blob(['test']) };
};
async function until(test) {
  for (let i = 0; i < 100; i++) {
    if (test()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw Error('Console test timed out');
}
function select(id, name) {
  const input = window.document.getElementById(id);
  Object.defineProperty(input, 'files', { configurable: true, value: [new window.File(['test-png'], name, { type: 'image/png' })] });
}
try {
  window.eval(await readFile(new URL('core-mind.js', folder), 'utf8'));
  const get = id => window.document.getElementById(id);
  await until(() => !get('generate').disabled);
  assert.equal(window.document.querySelectorAll('#views input').length, 6);
  assert.equal(window.document.querySelectorAll('video').length, 1);
  assert.equal(window.document.querySelector('video source').getAttribute('src'), '/demo.mp4');
  assert.equal(get('generate-prompt').disabled, true);
  for (const input of window.document.querySelectorAll('#views input[required]')) {
    Object.defineProperty(input, 'files', { value: [new window.File(['reference'], 'view.png', { type: 'image/png' })] });
  }
  get('reconstruct').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await until(() => !get('apply-materials').disabled);
  const reconstruction = requests.find(item => item.url.endsWith('/jobs'));
  assert.deepEqual(Object.keys(JSON.parse(reconstruction.options.body).views), ['front', 'back']);
  assert.equal(get('downloads').children.length, 6);
  select('normal-map', 'normal.png');
  select('roughness-map', 'roughness.png');
  get('normal-strength').value = '.7';
  get('materials').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await until(() => !get('apply-materials').disabled);
  const materialRequest = requests.find(item => item.url.endsWith('/materials'));
  assert.equal(materialRequest.url, `/api/core-mind/jobs/${'1'.repeat(32)}/materials`);
  assert.equal(materialRequest.options.headers['X-Core-Mind'], '1');
  const maps = JSON.parse(materialRequest.options.body);
  assert.equal(maps.normalStrength, .7);
  assert.equal(Buffer.from(maps.normal, 'base64').toString(), 'test-png');
  assert.equal(Buffer.from(maps.roughness, 'base64').toString(), 'test-png');
  rejectMaps = true;
  get('materials').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await until(() => !get('apply-materials').disabled);
  assert.equal(get('status').textContent, 'Atlas dimensions do not match.');
  assert.equal(get('downloads').children.length, 6);
  select('single-image', 'object.png');
  get('rig-single').checked = true;
  get('render-size').value = '1536';
  get('single-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await until(() => !get('generate-single').disabled);
  const single = JSON.parse(requests.findLast(item => item.url.endsWith('/jobs')).options.body);
  assert.equal(Buffer.from(single.image, 'base64').toString(), 'test-png');
  assert.equal(single.rig, true);
  assert.equal(single.renderSize, 1536);
  assert.equal(get('reference-preview').hidden, false);
  assert.match(get('downloads').textContent, /Download rigged GLB/);
  promptEnabled = true;
  get('refresh-health').click();
  await until(() => !get('generate-prompt').disabled);
  get('prompt-text').value = 'A ceramic vase';
  get('prompt-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await until(() => !get('generate-prompt').disabled);
  assert.equal(JSON.parse(requests.findLast(item => item.url.endsWith('/jobs')).options.body).prompt, 'A ceramic vase');
  console.log('PASS: console clip, reference previews, multi-view and single uploads, prompt availability, rig downloads and PBR error recovery.');
} finally {
  window.close();
}
