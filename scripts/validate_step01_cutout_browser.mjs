import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sourceArgument = process.argv[2];
const pageUrl = process.argv[3] || 'http://localhost:4200/';
const outputArgument = process.argv[4];
if (!sourceArgument) throw new Error('Usage: node scripts/validate_step01_cutout_browser.mjs <image.png> [pageUrl] [output.png]');
const sourcePath = path.resolve(sourceArgument);
await access(sourcePath);
const profile = await mkdtemp(path.join(tmpdir(), 'object-step01-cutout-'));
const chrome = spawn(chromePath, [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
  `--user-data-dir=${profile}`, '--remote-debugging-port=0', pageUrl,
], { stdio: 'ignore', windowsHide: true });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let ws;
try {
  let port;
  for (let i = 0; i < 100; i++) {
    try { port = Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); break; }
    catch { await pause(100); }
  }
  assert(port, 'Chrome debug port unavailable');
  const target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
    .find(item => item.type === 'page' && item.url.startsWith(pageUrl));
  assert(target, 'Local Step 01 page unavailable');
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
    if (await evaluate("!!document.querySelector('.person-cutout input[type=file]')")) break;
    await pause(100);
  }
  const document = await send('DOM.getDocument');
  const input = await send('DOM.querySelector', { nodeId: document.root.nodeId, selector: '.person-cutout input[type=file]' });
  assert(input.nodeId, 'Step 01 person PNG input missing');
  await send('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [sourcePath] });
  const ready = await evaluate("document.querySelector('.person-cutout [role=status]').textContent");
  assert.match(ready, /Ready to prepare/);
  await evaluate("document.querySelector('.person-cutout button').click()");
  let status = '';
  for (let i = 0; i < 120; i++) {
    status = await evaluate("document.querySelector('.person-cutout [role=status]').textContent");
    if (status.includes('Cutout ready') || (!status.includes('Loading the person model') && !status.includes('Ready to prepare'))) break;
    await pause(1000);
  }
  const result = await evaluate(`(async()=>{
    const panel=document.querySelector('.person-cutout');
    const image=panel.querySelector('img');
    if(!image)return {preview:false};
    await image.decode();
    const canvas=document.createElement('canvas');canvas.width=image.naturalWidth;canvas.height=image.naturalHeight;
    const context=canvas.getContext('2d');context.drawImage(image,0,0);
    const rgba=context.getImageData(0,0,canvas.width,canvas.height).data;
    let foreground=0,background=0;
    for(let i=3;i<rgba.length;i+=4){if(rgba[i]>=128)foreground++;else background++;}
    return {preview:true,width:canvas.width,height:canvas.height,foreground,background};
  })()`);
  if (result.preview) {
    const dataUrl = await evaluate(`(async()=>{
      const url=document.querySelector('.person-cutout img').src;
      const blob=await (await fetch(url)).blob();
      return await new Promise((resolve,reject)=>{
        const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(reader.error);reader.readAsDataURL(blob);
      });
    })()`);
    if (outputArgument) {
      const output = path.resolve(outputArgument);
      await writeFile(output, Buffer.from(dataUrl.split(',')[1], 'base64'));
      result.cutout = output;
    }
    await evaluate(`(()=>{
      const button=[...document.querySelectorAll('.person-cutout button')].find(item=>item.textContent.includes('Use cutout'));
      button.click();
    })()`);
    for (let i = 0; i < 20; i++) {
      result.useCutout = await evaluate(`(()=>({
        selected:document.querySelector('.view-grid .file-name')?.textContent?.trim(),
        status:document.querySelector('.studio-footer-status[role=status]')?.textContent?.trim()
      }))()`);
      if (result.useCutout.selected?.startsWith('person-cutout.png')) break;
      await pause(100);
    }
    assert.match(result.useCutout.selected || '', /^person-cutout\.png(?:\s·\s[\d,]+\s+px)?$/, 'Use cutout did not select Front');
    assert.match(result.useCutout.status, /Person cutout selected for Front/);
  }
  console.log(JSON.stringify({ source: sourcePath, status, ...result }));
  if (!status.includes('Cutout ready')) process.exitCode = 1;
} finally {
  ws?.close();
  chrome.kill();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
