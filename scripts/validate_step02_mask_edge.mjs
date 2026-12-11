import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const edgePath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sourcePath = process.argv[2];
if (!sourcePath) throw new Error('Usage: node scripts/validate_step02_mask_edge.mjs <image.png>');
await access(sourcePath);
const profile = await mkdtemp(path.join(tmpdir(), 'object-step02-edge-'));
const server = spawn('python', ['-m', 'http.server', '4217', '--bind', '127.0.0.1', '--directory', 'web/dist/object-engine-web/browser'], { stdio: 'ignore', windowsHide: true });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let edge, ws;
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { ready = (await fetch('http://127.0.0.1:4217/')).ok; if (ready) break; }
    catch { await pause(100); }
  }
  assert(ready, 'Local Angular build server unavailable');
  edge = spawn(edgePath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
    `--user-data-dir=${profile}`, '--remote-debugging-port=0', 'http://127.0.0.1:4217/',
  ], { stdio: 'ignore', windowsHide: true });
  let port;
  for (let i = 0; i < 100; i++) {
    try { port = Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); break; }
    catch { await pause(100); }
  }
  assert(port, 'Edge debug port unavailable');
  const target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
    .find(item => item.type === 'page' && item.url.includes('4217'));
  assert(target, 'Step 02 page unavailable in Edge');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let sequence = 0;
  const pending = new Map();
  ws.addEventListener('message', event => {
    const response = JSON.parse(event.data);
    if (!pending.has(response.id)) return;
    const item = pending.get(response.id);
    pending.delete(response.id);
    response.error ? item.reject(Error(response.error.message)) : item.resolve(response.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  for (let i = 0; i < 100; i++) {
    if (await evaluate("!!document.querySelector('app-object-mask-workbench button')")) break;
    await pause(100);
  }
  const document = await send('DOM.getDocument');
  const input = await send('DOM.querySelector', { nodeId: document.root.nodeId, selector: 'input[aria-label="Front object image (PNG, JPG or WebP)"]' });
  assert(input.nodeId, 'Step 1 front image input missing');
  await send('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [sourcePath] });
  for (let i = 0; i < 120; i++) {
    const name = await evaluate("document.querySelector('app-object-mask-workbench .mask-settings span')?.textContent || ''");
    if (name.includes(sourcePath.split(/[\\\\/]/).pop())) break;
    await pause(250);
  }
  await evaluate("[...document.querySelectorAll('app-object-mask-workbench button')].find(button=>button.textContent.includes('Load selected view')).click()");
  let baseline = '';
  for (let i = 0; i < 120; i++) {
    baseline = await evaluate("document.querySelector('app-object-mask-workbench [role=status]').textContent");
    if (baseline.includes('foreground') || baseline.includes('Error')) break;
    await pause(250);
  }
  assert.match(baseline, /foreground/);
  assert.match(baseline, /regions/);
  assert.match(baseline, /bbox/);
  assert(!baseline.includes('Error'), baseline);
  const metrics = baseline.match(/(\d+) x (\d+) .*? (\d+) foreground .*? (\d+) background .*? (\d+) regions/);
  assert(metrics, `Could not parse Step 2 metrics: ${baseline}`);
  assert.equal(Number(metrics[1]) * Number(metrics[2]), 699392);
  assert.equal(Number(metrics[3]), 189189);
  assert.equal(Number(metrics[4]), 699392 - 189189);
  assert.equal(Number(metrics[5]), 1);
  const dataUrl = await evaluate(`(()=>{
    const panel=document.querySelector('app-object-mask-workbench');
    const select=panel.querySelector('select');select.value='binary';select.dispatchEvent(new Event('change',{bubbles:true}));
    return panel.querySelector('canvas').toDataURL('image/png');
  })()`);
  const output = path.resolve('outputs/step-02/confident-man-green-suit-edge-wasm-binary.png');
  await writeFile(output, Buffer.from(dataUrl.split(',')[1], 'base64'));
  console.log(JSON.stringify({ browser: 'Edge', source: sourcePath, baseline, wasmBinaryPreview: output }));
} finally {
  ws?.close();
  edge?.kill();
  server.kill();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
process.exit(0);
