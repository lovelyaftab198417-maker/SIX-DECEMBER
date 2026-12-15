import assert from 'node:assert/strict';
import { access, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const sourceArgument = process.argv[2] || 'outputs/step-01/green-suit-8gb-six-png';
const pageUrl = process.argv[3] || 'http://localhost:4200/';
const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sourceDir = path.resolve(sourceArgument);
await access(sourceDir);
const files = (await readdir(sourceDir)).filter(name => /\.png$/i.test(name)).sort().map(name => path.join(sourceDir, name));
assert.equal(files.length, 6, `Expected exactly six PNG files in ${sourceDir}`);

const profile = await mkdtemp(path.join(tmpdir(), 'object-step01-step02-batch-'));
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
  let target;
  for (let i = 0; i < 100; i++) {
    target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
      .find(item => item.type === 'page' && item.url.startsWith(pageUrl));
    if (target) break;
    await pause(100);
  }
  assert(target, 'Local page unavailable');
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
    if (await evaluate("!!document.querySelector('.step-one-filter input[type=file]')")) break;
    await pause(100);
  }
  const document = await send('DOM.getDocument');
  const input = await send('DOM.querySelector', { nodeId: document.root.nodeId, selector: '.step-one-filter input[type=file]' });
  assert(input.nodeId, 'Step 01 six-image input missing');
  await send('DOM.setFileInputFiles', { nodeId: input.nodeId, files });
  for (let i = 0; i < 180; i++) {
    const status = await evaluate("document.querySelector('.step-one-filter [role=status]')?.textContent?.trim() || ''");
    if (status.includes('Step 1 complete') || /failed|error/i.test(status)) break;
    await pause(500);
  }
  const step1 = await evaluate(`(()=>{
    const panel=document.querySelector('.step-one-filter');
    const items=[...panel.querySelectorAll('[data-step-one-filter-results] .filter-item')];
    return {status:panel.querySelector('[role=status]')?.textContent?.trim()||'',count:items.length,ready:items.filter(item=>item.dataset.filterStatus==='ready').length};
  })()`);
  assert.match(step1.status, /Step 1 complete/);
  assert.equal(step1.count, 6);
  assert.equal(step1.ready, 6);

  await evaluate("document.querySelectorAll('.studio-step')[1].click()");
  await pause(100);
  const step2 = [];
  for (let index = 1; index <= 6; index++) {
    const result = await evaluate(`(()=>{
      const panel=document.querySelector('.mask-panel');
      const select=panel.querySelector('select');
      const setValue=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set;
      setValue.call(select,'batch-${index}');
      select.dispatchEvent(new Event('input',{bubbles:true}));
      select.dispatchEvent(new Event('change',{bubbles:true}));
      return {selected:select.value,disabled:panel.querySelector('button').disabled};
    })()`);
    assert.equal(result.selected, `batch-${index}`, `Step 02 Image ${index} option was not selected`);
    await pause(150);
    await evaluate("document.querySelector('.mask-panel button').click()");
    let status = '';
    for (let attempt = 0; attempt < 100; attempt++) {
      status = await evaluate("document.querySelector('.mask-panel [role=status]')?.textContent?.trim() || ''");
      if (/foreground|segmentation|required|error/i.test(status) && !/Starting|Loading/i.test(status)) break;
      await pause(100);
    }
    assert.match(status, /512 × 768/);
    const values = status.match(/(\d+) foreground · (\d+) background · ([\d.]+)% coverage/);
    assert(values, `Step 02 Image ${index} did not report mask statistics: ${status}`);
    step2.push({ index, status, foreground: Number(values[1]), background: Number(values[2]), coverage: Number(values[3]) });
  }

  await evaluate("document.querySelectorAll('.studio-step')[2].click()");
  await pause(100);
  const step3 = await evaluate(`(()=>{
    const panel=document.querySelector('app-object-segmentation-workbench');
    const select=panel?.querySelector('select');
    return {
      options:[...(select?.options||[])].map(option=>option.value),
      status:panel?.querySelector('[role=status]')?.textContent?.trim()||''
    };
  })()`);
  assert.equal(step3.options.filter(value => value.startsWith('batch-')).length, 6, 'Step 03 did not receive all six batch IDs');
  const segmented = [];
  for (let index = 1; index <= 6; index++) {
    const selection = await evaluate(`(()=>{
      const panel=document.querySelector('app-object-segmentation-workbench');
      const select=panel.querySelector('select');
      const setValue=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set;
      setValue.call(select,'batch-${index}');
      select.dispatchEvent(new Event('input',{bubbles:true}));
      select.dispatchEvent(new Event('change',{bubbles:true}));
      return {selected:select.value};
    })()`);
    assert.equal(selection.selected, `batch-${index}`, `Step 03 Image ${index} option was not selected`);
    await pause(150);
    await evaluate("document.querySelector('app-object-segmentation-workbench button').click()");
    let loadStatus = '';
    for (let attempt = 0; attempt < 100; attempt++) {
      loadStatus = await evaluate("document.querySelector('app-object-segmentation-workbench [role=status]')?.textContent?.trim() || ''");
      if (/image ready with its Step 2 WASM mask|error/i.test(loadStatus)) break;
      await pause(100);
    }
    assert.match(loadStatus, /image ready with its Step 2 WASM mask/);
    await evaluate(`(()=>{
      const panel=document.querySelector('app-object-segmentation-workbench');
      const button=[...panel.querySelectorAll('button')].find(item=>item.textContent.includes('Segment object'));
      button.click();
    })()`);
    let status = '';
    for (let attempt = 0; attempt < 240; attempt++) {
      status = await evaluate("document.querySelector('app-object-segmentation-workbench [role=status]')?.textContent?.trim() || ''");
      if (/segments · local advanced mode|error|failed|required/i.test(status) && !/Starting|Segmenting/i.test(status)) break;
      await pause(250);
    }
    assert.match(status, /segments · local advanced mode/, `Step 03 Image ${index} segmentation failed: ${status}`);
    const count = Number(status.match(/^(\d+) segments/)?.[1] || 0);
    assert(count > 0, `Step 03 Image ${index} returned no segments`);
    segmented.push({ index, status, count });
  }

  await evaluate("document.querySelectorAll('.studio-step')[3].click()");
  await pause(100);
  const step4 = await evaluate(`(()=>{
    const panel=document.querySelector('app-object-boundary-workbench');
    const select=panel?.querySelector('select');
    return {
      options:[...(select?.options||[])].map(option=>option.value),
      handoff:panel?.querySelector('[data-step-four-handoff]')?.textContent?.trim()||''
    };
  })()`);
  assert.equal(step4.options.filter(value => value.startsWith('batch-')).length, 6, 'Step 04 did not receive all six batch IDs');
  assert.match(step4.handoff, /6 segmented images/);
  const boundaries = [];
  for (let index = 1; index <= 6; index++) {
    const selection = await evaluate(`(()=>{
      const panel=document.querySelector('app-object-boundary-workbench');
      const select=panel.querySelector('select');
      const setValue=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set;
      setValue.call(select,'batch-${index}');
      select.dispatchEvent(new Event('input',{bubbles:true}));
      select.dispatchEvent(new Event('change',{bubbles:true}));
      return {selected:select.value};
    })()`);
    assert.equal(selection.selected, `batch-${index}`, `Step 04 Image ${index} option was not selected`);
    await pause(150);
    await evaluate("document.querySelector('app-object-boundary-workbench button').click()");
    let loadStatus = '';
    for (let attempt = 0; attempt < 100; attempt++) {
      loadStatus = await evaluate("document.querySelector('app-object-boundary-workbench [role=status]')?.textContent?.trim() || ''");
      if (/selected view ready|error/i.test(loadStatus)) break;
      await pause(100);
    }
    assert.match(loadStatus, /selected view ready/);
    await evaluate(`(()=>{
      const panel=document.querySelector('app-object-boundary-workbench');
      const button=[...panel.querySelectorAll('button')].find(item=>item.textContent.includes('Extract boundaries'));
      button.click();
    })()`);
    let status = '';
    for (let attempt = 0; attempt < 160; attempt++) {
      status = await evaluate("document.querySelector('app-object-boundary-workbench [role=status]')?.textContent?.trim() || ''");
      if (/Boundary extraction complete|failed|error|required/i.test(status) && !/Tracing/i.test(status)) break;
      await pause(250);
    }
    assert.match(status, /Boundary extraction complete/, `Step 04 Image ${index} boundary failed: ${status}`);
    const metrics = await evaluate("[...document.querySelector('app-object-boundary-workbench').querySelectorAll('p')].find(item=>item.textContent.includes('IoU'))?.textContent?.trim() || ''");
    assert.match(metrics, /IoU .*WASM boundary call/);
    boundaries.push({ index, status, metrics });
  }

  await evaluate("document.querySelectorAll('.studio-step')[4].click()");
  await pause(100);
  const step5 = await evaluate(`(()=>{
    const panel=document.querySelector('app-object-depth-workbench');
    return {
      options:[...(panel?.querySelector('[data-step-five-handoff] select')?.options||[])].map(option=>option.value),
      handoff:panel?.querySelector('[data-step-five-handoff]')?.textContent?.trim()||''
    };
  })()`);
  assert.equal(step5.options.length, 6, 'Step 05 did not receive all six batch IDs');
  assert.match(step5.handoff, /6 boundary-ready images/);
  const depths = [];
  for (let index = 1; index <= 6; index++) {
    const selection = await evaluate(`(()=>{
      const panel=document.querySelector('app-object-depth-workbench');
      const select=panel.querySelector('[data-step-five-handoff] select');
      const setValue=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set;
      setValue.call(select,'batch-${index}');
      select.dispatchEvent(new Event('input',{bubbles:true}));
      select.dispatchEvent(new Event('change',{bubbles:true}));
      return {selected:select.value};
    })()`);
    assert.equal(selection.selected, `batch-${index}`, `Step 05 Image ${index} option was not selected`);
    await pause(150);
    await evaluate("document.querySelector('app-object-depth-workbench [data-step-five-handoff] button').click()");
    let loadStatus = '';
    for (let attempt = 0; attempt < 100; attempt++) {
      loadStatus = await evaluate("document.querySelector('app-object-depth-workbench [role=status]')?.textContent?.trim() || ''");
      if (/Step 4 batch source with mask\/segments ready|error/i.test(loadStatus)) break;
      await pause(100);
    }
    assert.match(loadStatus, /Step 4 batch source with mask\/segments ready/);
    await evaluate(`(()=>{
      const panel=document.querySelector('app-object-depth-workbench');
      const button=[...panel.querySelectorAll('button')].find(item=>item.textContent.includes('Process depth'));
      button.click();
    })()`);
    let status = '';
    for (let attempt = 0; attempt < 240; attempt++) {
      status = await evaluate("document.querySelector('app-object-depth-workbench [role=status]')?.textContent?.trim() || ''");
      if (/Depth processing complete|error|failed|required/i.test(status) && !/Starting|depth:|segments:|onnx/i.test(status)) break;
      await pause(250);
    }
    assert.equal(status, 'Depth processing complete.', `Step 05 Image ${index} depth failed: ${status}`);
    const summary = await evaluate("[...document.querySelector('app-object-depth-workbench').querySelectorAll('p')].find(item=>item.textContent.includes('valid pixels'))?.textContent?.trim() || ''");
    assert.match(summary, /valid pixels|WASM call/);
    const depthStats = await evaluate(`(()=>{
      const component=globalThis.ng?.getComponent(document.querySelector('app-object-depth-workbench'));
      const values=component?.normalized,validity=component?.validity;
      if(!(values instanceof Float32Array)||!(validity instanceof Uint8Array)) return {available:false};
      let validCount=0,min=Infinity,max=-Infinity,sum=0,square=0;
      for(let i=0;i<values.length;i++) if(validity[i]){const value=values[i];validCount++;min=Math.min(min,value);max=Math.max(max,value);sum+=value;square+=value*value;}
      const previous=globalThis.__depthPrevious;
      let compared=0,absDelta=0,maxDelta=0,changed=0;
      if(previous&&previous.values.length===values.length){for(let i=0;i<values.length;i++) if(validity[i]&&previous.validity[i]){const delta=Math.abs(values[i]-previous.values[i]);compared++;absDelta+=delta;maxDelta=Math.max(maxDelta,delta);if(delta>0.0001)changed++;}}
      globalThis.__depthPrevious={values:new Float32Array(values),validity:new Uint8Array(validity)};
      return {available:true,validCount,min,max,mean:sum/Math.max(1,validCount),stddev:Math.sqrt(Math.max(0,square/Math.max(1,validCount)-Math.pow(sum/Math.max(1,validCount),2))),compared,meanAbsDelta:absDelta/Math.max(1,compared),maxAbsDelta:maxDelta,changedPixels:changed};
    })()`);
    assert.equal(depthStats.available, true, 'Depth normalized array was not exposed for comparison');
    depths.push({ index, status, summary, depthStats });
  }
  console.log(JSON.stringify({ sourceDir, files, step1, step2, step3, segmented, step4, boundaries, step5, depths }));
} finally {
  ws?.close();
  chrome.kill();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}

