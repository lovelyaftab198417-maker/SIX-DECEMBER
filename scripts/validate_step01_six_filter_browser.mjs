import assert from 'node:assert/strict';
import { mkdir, writeFile, access, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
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

const profile = await mkdtemp(path.join(tmpdir(), 'object-step01-six-filter-'));
const chrome = spawn(chromePath, [
  '--headless=new', '--disable-gpu', '--no-first-run',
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
    if (await evaluate("!!document.querySelector('.step-one-filter input[type=file]')")) break;
    await pause(100);
  }
  // Pass an output directory as argument 4 to run extra UI and project round-trip checks.
  const out=process.argv[4] ? path.resolve(process.argv[4]) : profile;
  await mkdir(out,{recursive:true});
  await send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:profile});
  const query=selector=>'document.querySelector('+JSON.stringify(selector)+')';
  const waitFor=async (expr,label)=>{
    for(let n=0;n<300;n++){if(await evaluate(expr))return;await pause(150)}
    throw Error(label+' '+await evaluate("document.querySelector('.input-feedback')?.innerText + document.querySelector('.filter-status')?.innerText"));
  };
  const click=async selector=>{await evaluate(query(selector)+'.click()');await pause(150);};
  const choose=async(selector,value)=>{
    await evaluate('(()=>{const el='+query(selector)+';el.value='+JSON.stringify(value)+';el.dispatchEvent(new Event("change",{bubbles:true}))})()');await pause(160);
  };
  const capture=async name=>{
    const png=await send('Page.captureScreenshot',{format:'png'});
    await writeFile(path.join(out,name+'.png'),Buffer.from(png.data,'base64'));
  };
  const resize=async(width,height)=>{await send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:1});await pause(280)};
  const scroll=async selector=>{await evaluate(query(selector)+".scrollIntoView({block:'center',behavior:'instant'})");await pause(230)};
  const state="document.querySelector('.studio-step-state').dataset.state";
  const handoff="document.querySelector('[data-step-two-handoff]')";
  const loaded="document.querySelectorAll('.filter-item img').length===6 && [...document.querySelectorAll('.filter-item img')].every(i=>i.naturalWidth>0) && "+handoff+" && "+state+"==='done'";
  await resize(1460,1040);
  await click('.studio-step');
  await choose('.studio-top-select','8gb');
  const document = await send('DOM.getDocument');
  const input = await send('DOM.querySelector', { nodeId: document.root.nodeId, selector: '.step-one-filter input[type=file]' });
  assert(input.nodeId, 'Step 01 six-image input missing');
  await send('DOM.setFileInputFiles', { nodeId: input.nodeId, files });
  let status = '';
  for (let i = 0; i < 180; i++) {
    status = await evaluate("document.querySelector('.step-one-filter [role=status]')?.textContent?.trim() || ''");
    if (status.includes('Step 1 complete') || /failed|error/i.test(status)) break;
    await pause(500);
  }
  const result = await evaluate(`(()=>{
    const panel=document.querySelector('.step-one-filter');
    const items=[...panel.querySelectorAll('[data-step-one-filter-results] .filter-item')];
    const handoff=document.querySelector('[data-step-two-handoff]');
    return {
      status:panel.querySelector('[role=status]')?.textContent?.trim()||'',
      count:items.length,
      ready:items.filter(item=>item.dataset.filterStatus==='ready').length,
      dimensions:[...items].map(item=>item.querySelector('span')?.textContent?.match(/(\\d+) × (\\d+) px/)?.slice(1).join('x')||''),
      handoff:handoff?.textContent?.trim()||''
    };
  })()`);
  assert.match(result.status, /Step 1 complete/);
  assert.equal(result.count, 6, 'Step 01 did not render six filter results');
  assert.equal(result.ready, 6, 'Not all six transparent PNGs received a ready WASM mask');
  assert.equal(new Set(result.dimensions).size, 1, 'Six filter outputs do not share one pixel size');
  assert.match(result.handoff, /6 filtered images/);
  await evaluate("document.querySelectorAll('.studio-step')[1].click()");
  await pause(100);
  const selection = await evaluate(`(()=>{
    const panel=document.querySelector('.mask-panel');
    const select=panel.querySelector('select');
    const setValue=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set;
    setValue.call(select,'batch-1');
    select.dispatchEvent(new Event('input',{bubbles:true}));
    select.dispatchEvent(new Event('change',{bubbles:true}));
    return {value:select.value,disabled:panel.querySelector('button').disabled};
  })()`);
  assert.equal(selection.value, 'batch-1', 'Step 02 batch option was not selected');
  await pause(200);
  await evaluate("document.querySelector('.mask-panel button').click()");
  let step2Status = '';
  for (let i = 0; i < 120; i++) {
    step2Status = await evaluate("document.querySelector('.mask-panel [role=status]')?.textContent?.trim() || ''");
    if (/foreground|segmentation|required|error/i.test(step2Status) && !/Starting|Loading/i.test(step2Status)) break;
    await pause(250);
  }
  assert.match(step2Status, /512 × 768|foreground|coverage/);
  if (process.argv.includes('--mask-review')) {
    const readMask = "document.querySelector('.mask-panel [role=status]').textContent";
    const switchMask = async index => {
      await evaluate(`(()=>{
        const select=document.querySelector('.mask-panel select');
        select.value='batch-${index}';
        select.dispatchEvent(new Event('change',{bubbles:true}));
      })()`);
      await waitFor("document.querySelector('.mask-panel canvas').width===0",'Clear previous preview');
      await evaluate("document.querySelector('.mask-panel button').click()");
      await waitFor(readMask+".includes('foreground')",'Load mask '+index);
      return await evaluate(readMask);
    };
    await evaluate(`(()=>{
      const canvas=document.querySelector('.mask-panel canvas'), rect=canvas.getBoundingClientRect();
      if(!rect.width) throw Error('Mask preview hidden');
      canvas.dispatchEvent(new PointerEvent('pointerdown',{clientX:rect.left+rect.width*.05,clientY:rect.top+rect.height*.05}));
    })()`);
    await waitFor(readMask+'!=='+JSON.stringify(step2Status),'Brush edit');
    const edited=await evaluate(readMask);
    for(let i=2;i<=6;i++) console.log(i,await switchMask(i));
    assert.equal(await switchMask(1),edited);
    await evaluate("[...document.querySelectorAll('.mask-panel button')].find(b=>b.textContent.includes('Undo brush')).click()");
    await waitFor(readMask+'==='+JSON.stringify(step2Status),'Restore original mask');
    console.log('PASS six masks, preview clearing, edit restoration and undo');
  }
  console.log(JSON.stringify({ sourceDir, files, ...result, step2Status }));
  if (process.argv[4]) {
    await click('.studio-step');
    await waitFor(loaded,'Batch preview');
    await scroll('.filter-grid');await capture('desktop');
    await resize(390,844);await scroll('.filter-item');await capture('mobile');
    const widths=await evaluate(`(()=>{const p=document.querySelector('[aria-labelledby=views-title]');return [innerWidth,document.documentElement.scrollWidth,p.clientWidth,p.scrollWidth,document.querySelector('.step-one-filter').scrollWidth]})()`);
    console.log('Mobile widths',widths);
    await resize(1460,1040);
    await choose('.view-card select','batch-2');
    await waitFor("document.querySelector('.view-card img')?.naturalWidth>0",'Camera assignment');
    await choose('.reference-measurement select','front');
    await waitFor("document.querySelector('.reference-image-button img')?.naturalWidth>0",'Reference image');
    await scroll('.reference-measurement');
    await evaluate(`(()=>{const im=document.querySelector('.reference-image-button img'),r=im.getBoundingClientRect();for(const y of [.2,.7])im.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:r.left+r.width/2,clientY:r.top+r.height*y}))})()`);
    await pause(220);
    assert.equal(await evaluate("document.querySelectorAll('.reference-overlay circle').length"),2);
    await capture('calibration');
    await choose('.studio-top-select','2gb');
    await waitFor(loaded+" && document.querySelector('.filter-item img').naturalHeight<=640",'RAM refit');
    await waitFor("document.querySelector('.reference-image-button img')?.naturalHeight<=640","Calibration profile size");
    const ref=await evaluate("[...document.querySelectorAll('.reference-measurement input')].map(input=>input.value)");
    console.log('2 GB reference',ref);
    assert.equal(await evaluate("document.querySelectorAll('.reference-overlay circle').length"),2);
    await click('.input-save button');
    const saved=path.join(profile,'wings-project.json');
    for(let i=0;i<150;i++){try{await access(saved);break}catch{await pause(100)}}
    const savedProject=JSON.parse(await readFile(saved,'utf8'));
    assert.equal(savedProject.batch.length,6);
    assert.equal(savedProject.views[0].id,'front');
    await click('.step-one-filter button');
    assert.equal(await evaluate('!!'+handoff),false);
    const projectInput=await send('DOM.querySelector',{nodeId:document.root.nodeId,selector:'.studio-navbar-links input[type=file]'});
    await send('DOM.setFileInputFiles',{nodeId:projectInput.nodeId,files:[saved]});
    await waitFor(loaded,'Project batch reload');
    assert.deepEqual(await evaluate("[...document.querySelectorAll('.reference-measurement input')].map(input=>input.value)"),ref);
    console.log('PASS project reopened with six originals and reference');
    await evaluate(`(async()=>{
      const dt=new DataTransfer();
      for(let i=0;i<6;i++){
        const c=document.createElement('canvas');c.width=i%2?40:80;c.height=i%2?80:40;
        const ctx=c.getContext('2d');
        if(i!==5)ctx.fillRect(5,5,c.width-10,c.height-10);
        const mime=i===1?'image/jpeg':i===2?'image/webp':'image/png';
        const blob=await new Promise(r=>c.toBlob(r,mime));
        dt.items.add(new File([blob],'Sample-'+i+'.'+mime.split('/')[1],{type:mime}));
      }
      document.querySelector('.studio-composer').dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:dt}));
    })()`);
    await waitFor(loaded+" && document.querySelector('.filter-item img').naturalWidth===80",'Drop mixed batch');
    const mixed=await evaluate(`[...document.querySelectorAll('.filter-item')].map(x=>[x.dataset.filterStatus,x.querySelector('img').naturalWidth,x.querySelector('img').naturalHeight,x.querySelector('small')?.textContent])`);
    console.log(mixed);
    assert.deepEqual(mixed.map(x=>x[0]),['ready','segmentation_required','ready','ready','ready','empty']);
    assert(mixed.every(x=>x[1]===80&&x[2]===80));
    const box=await evaluate(`(async()=>{
      const img=document.querySelector('.filter-item img'),c=document.createElement('canvas');c.width=c.height=80;
      const ctx=c.getContext('2d');ctx.drawImage(img,0,0);
      const rgba=ctx.getImageData(0,0,80,80).data;
      let x=[],y=[];
      for(let i=0;i<6400;i++)if(rgba[i*4+3]){x.push(i%80);y.push(Math.floor(i/80))}
      return [Math.min(...x),Math.min(...y),Math.max(...x),Math.max(...y)];
    })()`);
    assert.deepEqual(box,[5,25,74,54]);
    await scroll('.filter-grid');await capture('mixed');
    await click('.step-one-filter button');
    await waitFor("!"+handoff,"Clear");
    console.log('PASS drop, opacity, empty image, aspect ratio, centering, clear');
    const currentInput = async (selector, paths)=>{
      const root=await send('DOM.getDocument');
      const node=await send('DOM.querySelector',{nodeId:root.root.nodeId,selector});
      await send('DOM.setFileInputFiles',{nodeId:node.nodeId,files:paths});
    };
    const filterInput='.step-one-filter input[type=file]';
    await currentInput(filterInput,files.slice(0,5));
    await waitFor("document.querySelector('.filter-status').textContent.includes('exactly six') && !"+handoff,'Reject five files');
    const bad=path.join(profile,'invalid.png');
    await writeFile(bad,'invalid');
    await currentInput(filterInput,[bad,...files.slice(1)]);
    await waitFor("document.querySelector('.filter-status').textContent.includes('invalid.png') && !"+handoff,'Reject bad image');
    await currentInput('.studio-composer input[type=file]',files);
    await waitFor("document.querySelector('.step-one-filter button')?.textContent.includes('Cancel')",'Find cancel');
    await click('.step-one-filter button');
    await pause(450);
    assert(!await evaluate('!!'+handoff));
    assert.equal(await evaluate("document.querySelectorAll('.filter-item').length"),0);
    assert.equal(await evaluate("document.querySelector('.step-one-filter input').disabled"),false);
    console.log('PASS invalid count, failed decode, cancellation without stale masks');
    assert(widths[1]<=widths[0]+1 && widths[3]<=widths[2]+1,'Mobile overflow');
  }
} finally {
  ws?.close();
  chrome.kill();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
