import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const sourcePath = process.argv[2];
if (!sourcePath) throw Error('Usage: node scripts/validate_step03_segmentation_edge.mjs <image.png>');
await access(sourcePath);
const port = 4223;
const base = `http://127.0.0.1:${port}`;
const profile = await mkdtemp(path.join(tmpdir(), 'object-step03-edge-'));
const server = spawn('python', ['-m', 'http.server', String(port), '--bind', '127.0.0.1', '--directory', 'web/dist/object-engine-web/browser'], { stdio: 'ignore', windowsHide: true });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let edge, ws;
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { ready = (await fetch(base)).ok; if (ready) break; } catch { await pause(100); }
  }
  assert(ready, 'Local Angular build unavailable');
  edge = spawn('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', `--user-data-dir=${profile}`,
    '--remote-debugging-port=0', base,
  ], { stdio: 'ignore', windowsHide: true });
  let debugPort;
  for (let i = 0; i < 100; i++) {
    try { debugPort = Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); break; }
    catch { await pause(100); }
  }
  assert(debugPort, 'Edge debug port unavailable');
  const target = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json())
    .find(item => item.type === 'page' && item.url.includes(String(port)));
  assert(target, 'Step 03 page unavailable');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true });
  });
  let sequence = 0;
  const pending = new Map();
  ws.addEventListener('message', event => {
    const response = JSON.parse(event.data);
    if (!pending.has(response.id)) return;
    const item = pending.get(response.id); pending.delete(response.id);
    response.error ? item.reject(Error(response.error.message)) : item.resolve(response.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const answer = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (answer.exceptionDetails) throw Error(answer.exceptionDetails.exception?.description || answer.exceptionDetails.text);
    return answer.result.value;
  };
  for (let i = 0; i < 100; i++) {
    if (await evaluate("!!document.querySelector('app-object-segmentation-workbench input[type=file]')")) break;
    await pause(100);
  }
  const document = await send('DOM.getDocument');
  const input = await send('DOM.querySelector', { nodeId: document.root.nodeId, selector: 'app-object-segmentation-workbench input[type=file]' });
  assert(input.nodeId, 'Step 03 file input missing');
  await send('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [sourcePath] });
  const panel = "document.querySelector('app-object-segmentation-workbench')";
  for (let i = 0; i < 100; i++) {
    if ((await evaluate(`${panel}.querySelector('[role=status]').textContent`)).includes('local image ready')) break;
    await pause(100);
  }
  const results = {};
  for (const mode of ['basic', 'advanced']) {
    await evaluate(`(()=>{
      const p=${panel}; const mode=p.querySelectorAll('select')[0];mode.value='${mode}';mode.dispatchEvent(new Event('change',{bubbles:true}));
      const noise=p.querySelectorAll('.controls input[type=number]')[1];noise.value='3';noise.dispatchEvent(new Event('input',{bubbles:true}));noise.dispatchEvent(new Event('change',{bubbles:true}));
      p.querySelector('button').click();
    })()`);
    let status = '';
    for (let i = 0; i < 180; i++) {
      status = await evaluate(`${panel}.querySelector('[role=status]').textContent`);
      if (status.includes(`local ${mode} mode`) || status.includes('Error') || status.includes('invalid')) break;
      await pause(250);
    }
    assert.match(status, new RegExp(`segments · local ${mode} mode`));
    const result = await evaluate(`(()=>{
      const p=${panel},c=p.querySelector('canvas'),ctx=c.getContext('2d');
      const at=(x,y)=>[...ctx.getImageData(x,y,1,1).data];
      return {status:p.querySelector('[role=status]').textContent,summary:p.querySelector('p:last-child').textContent,
        size:[c.width,c.height],blackShoe:at(390,1460),grayShoe:at(700,1460),beltBlack:at(460,645),whiteShirt:at(500,300),background:at(100,100),image:c.toDataURL('image/png')};
    })()`);
    assert.deepEqual(result.size, [1024, 1536]);
    assert.equal(result.blackShoe[3], 255);
    assert.equal(result.grayShoe[3], 255);
    assert.equal(result.beltBlack[3], 255);
    assert.equal(result.whiteShirt[3], 255);
    assert.equal(result.background[3], 0);
    const output = path.resolve(`outputs/step-03/confident-man-green-suit-edge-${mode}.png`);
    await writeFile(output, Buffer.from(result.image.split(',')[1], 'base64'));
    delete result.image;
    result.preview = output;
    results[mode] = result;
    if (mode === 'basic') {
      const selected = await evaluate(`(()=>{
        const p=${panel},c=p.querySelector('canvas'),r=c.getBoundingClientRect();
        c.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,clientX:r.left+390.5*r.width/1024,clientY:r.top+1460.5*r.height/1536}));
        return true;
      })()`);
      assert(selected);
      let selectedText = '';
      for (let i=0;i<30;i++) { selectedText=await evaluate(`${panel}.textContent`); if(selectedText.includes('Selected segment: 1'))break; await pause(100); }
      assert(selectedText.includes('Selected segment: 1'), `Clicking black shoe did not select foreground segment: ${selectedText.slice(-500)}`);
      await evaluate(`(()=>{const p=${panel};[...p.querySelectorAll('button')].find(b=>b.textContent.includes('Lock selected')).click();})()`);
      assert(await evaluate(`${panel}.textContent.includes('Unlock selected')`), 'Lock control did not activate');
      await evaluate(`(()=>{const p=${panel};[...p.querySelectorAll('button')].find(b=>b.textContent.includes('Unlock selected')).click();})()`);
      await evaluate(`(()=>{const p=${panel};[...p.querySelectorAll('button')].find(b=>b.textContent.includes('Split selected pixel')).click();})()`);
      let splitSummary='';for(let i=0;i<50;i++){splitSummary=await evaluate(`${panel}.querySelector('p:last-child').textContent`);if(/2 segment metadata entries/.test(splitSummary))break;await pause(100);}
      assert.match(splitSummary, /2 segment metadata entries/);
      await evaluate(`(()=>{const p=${panel};[...p.querySelectorAll('button')].find(b=>b.textContent.includes('Merge selected')).click();})()`);
      let mergeSummary='';for(let i=0;i<50;i++){mergeSummary=await evaluate(`${panel}.querySelector('p:last-child').textContent`);if(/1 segment metadata entries/.test(mergeSummary))break;await pause(100);}
      assert.match(mergeSummary, /1 segment metadata entries/);
      results.basic.controls = 'select, lock, unlock, split, merge passed';
      const downloads = path.join(profile, 'downloads');
      await mkdir(downloads);
      await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
      await evaluate(`(()=>{
        const p=${panel};for(const label of ['Download raw u32 map','Download lossless ID PNG','Download JSON metadata','Download preview PNG']){
          [...p.querySelectorAll('button')].find(b=>b.textContent.includes(label)).click();
        }
      })()`);
      const names = ['object-segments-u32le.bin','object-segments-id-rgba.png','object-segments.json','object-segments-preview.png'];
      let files;
      for (let i = 0; i < 100; i++) {
        try { files = await Promise.all(names.map(name => readFile(path.join(downloads, name)))); break; }
        catch { await pause(100); }
      }
      assert(files, 'Step 03 exports did not download');
      assert.equal(files[0].length, 1024 * 1536 * 4);
      assert.equal(files[1].subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      const metadata = JSON.parse(files[2].toString());
      assert.equal(metadata.segments.length, 1);
      results.basic.downloads = names.map((name, i) => ({ name, bytes: files[i].length }));
    }
  }
  await evaluate(`(()=>{const p=${panel},s=p.querySelectorAll('select')[2];s.value='source';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  const removedPixels=await evaluate(`(()=>{const c=${panel}.querySelector('canvas'),x=c.getContext('2d');return [x.getImageData(577,34,1,1).data[3],x.getImageData(578,34,1,1).data[3]];})()`);
  assert.deepEqual(removedPixels,[0,0],'The detached two-pixel region remained in source-color preview');
  const sourcePreview = await evaluate(`${panel}.querySelector('canvas').toDataURL('image/png')`);
  const sourceOutput = path.resolve('outputs/step-03/confident-man-green-suit-edge-source-colors.png');
  await writeFile(sourceOutput, Buffer.from(sourcePreview.split(',')[1], 'base64'));
  results.sourcePreview = sourceOutput;
  await evaluate(`(()=>{const p=${panel};p.querySelectorAll('select')[0].value='advanced';p.querySelectorAll('select')[0].dispatchEvent(new Event('change',{bubbles:true}));p.querySelector('button').click();})()`);
  const cancelEnabled=await evaluate(`!${panel}.querySelectorAll('button')[1].disabled`);
  assert(cancelEnabled,'Cancel was not available while Step 03 was running');
  await evaluate(`${panel}.querySelectorAll('button')[1].click()`);
  assert.match(await evaluate(`${panel}.querySelector('[role=status]').textContent`),/Segmentation cancelled/);
  assert(await evaluate(`${panel}.querySelector('canvas').width===0`),'Cancelled run left stale preview');
  results.cancellation='Worker terminated; UI responsive and stale preview cleared';
  await evaluate(`(()=>{const p=${panel};p.querySelectorAll('select')[0].value='basic';p.querySelectorAll('select')[0].dispatchEvent(new Event('change',{bubbles:true}));p.querySelector('button').click();})()`);
  let restarted='';for(let i=0;i<120;i++){restarted=await evaluate(`${panel}.querySelector('[role=status]').textContent`);if(restarted.includes('local basic mode'))break;await pause(100);}
  assert.match(restarted,/1 segments · local basic mode/);
  results.cancellation+='; rerun passed';
  console.log(JSON.stringify(results));
} finally {
  ws?.close(); edge?.kill(); server.kill();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
process.exit(0);
