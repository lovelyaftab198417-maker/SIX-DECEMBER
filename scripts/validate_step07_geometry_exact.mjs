// Validate the built Angular geometry UI in installed headless Chrome without browser libraries.
import {spawn,execFileSync} from 'node:child_process';
import {access,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

const root=await mkdtemp(path.join(tmpdir(),'object-geometry-browser-'));
const quality=process.argv[2]||'original';if(!['original','balanced','high_quality'].includes(quality))throw Error('Choose original, balanced or high_quality');
const chromePath='C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
await access(chromePath);
const server=spawn('python',['-m','http.server','4218','--bind','127.0.0.1'],
  {cwd:path.resolve('web/dist/object-engine-web/browser'),stdio:'ignore',windowsHide:true});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function chromeWorkingSet(rootPid){
  const script=`$processes=@(Get-Process -Id ${rootPid} -ErrorAction SilentlyContinue);`+
    `@{process_count=$processes.Count;working_set_sum_bytes=[long](($processes | Measure-Object WorkingSet64 -Sum).Sum)} | ConvertTo-Json -Compress`;
  try{return JSON.parse(execFileSync('powershell.exe',['-NoProfile','-Command',script],{encoding:'utf8',timeout:10000}));}
  catch(error){return {error:String(error.message)};}
}
let chrome,ws;
try{
  for(let i=0;i<100;i++){try{if((await fetch('http://127.0.0.1:4218/')).ok)break;}catch{}await sleep(100);}
  chrome=spawn(chromePath,['--headless=new','--no-sandbox','--disable-gpu','--no-first-run',
    `--user-data-dir=${path.join(root,'profile')}`,'--remote-debugging-port=0','http://127.0.0.1:4218/'],
    {stdio:'ignore',windowsHide:true});
  let port;for(let i=0;i<100;i++){try{port=Number((await readFile(path.join(root,'profile','DevToolsActivePort'),'utf8')).split('\n')[0]);break;}catch{await sleep(100);}}
  if(!port)throw Error('Chrome debugger unavailable');
  let target;for(let i=0;i<100;i++){const tabs=await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    target=tabs.find(tab=>tab.type==='page'&&tab.url.includes('4218'));if(target)break;await sleep(100);}
  if(!target)throw Error('Angular tab unavailable');
  ws=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
  let serial=0;const pending=new Map();ws.addEventListener('message',event=>{const data=JSON.parse(event.data);
    if(data.id&&pending.has(data.id)){const item=pending.get(data.id);pending.delete(data.id);
      data.error?item.reject(Error(data.error.message)):item.resolve(data.result);}});
  const call=(method,params={})=>new Promise((resolve,reject)=>{const id=++serial;pending.set(id,{resolve,reject});
    ws.send(JSON.stringify({id,method,params}));});
  const evaluate=async expression=>{const result=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if(result.exceptionDetails)throw Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text);
    return result.result.value;};
  await call('Runtime.enable');await call('DOM.enable');await call('Page.enable');await call('Performance.enable');
  for(let i=0;i<100;i++){if(await evaluate("!!document.querySelector('app-object-geometry-workbench input[type=file]')"))break;await sleep(100);}
  const chromeProcessBeforeGeometry=chromeWorkingSet(chrome.pid);
  const doc=await call('DOM.getDocument',{depth:-1});const inputs=await call('DOM.querySelectorAll',
    {nodeId:doc.root.nodeId,selector:'app-object-geometry-workbench input[type=file]'});
  if(inputs.nodeIds.length!==2)throw Error(`Expected two geometry inputs, got ${inputs.nodeIds.length}`);
  const bitsPath=path.resolve('outputs/step-06/confident-man-green-suit-bitpacked.bin');
  const metaPath=path.resolve('outputs/step-06/confident-man-green-suit-metadata.json');
  await access(bitsPath);await access(metaPath);
  await call('DOM.setFileInputFiles',{nodeId:inputs.nodeIds[0],files:[bitsPath]});
  await call('DOM.setFileInputFiles',{nodeId:inputs.nodeIds[1],files:[metaPath]});
  await evaluate("Array.from(document.querySelectorAll('app-object-geometry-workbench input[type=file]')).forEach(e=>e.dispatchEvent(new Event('change',{bubbles:true})))");
  await evaluate("(()=>{const p=document.querySelector('app-object-geometry-workbench');const input=Array.from(p.querySelectorAll('input[type=number]'))[0];input.value='512';input.dispatchEvent(new Event('input',{bubbles:true}));return input.value})()");
  await evaluate(`(()=>{const p=document.querySelector('app-object-geometry-workbench'),s=p.querySelector('select');s.value=${JSON.stringify(quality)};s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  const start=Date.now();await evaluate("Array.from(document.querySelectorAll('app-object-geometry-workbench button')).find(e=>e.textContent.includes('Generate 3D Geometry')).click()");
  let status='';for(let i=0;i<200;i++){status=await evaluate("document.querySelector('app-object-geometry-workbench [role=status]')?.textContent||''");
    if(status.includes('Mesh validation')||status.includes('Error')||status.includes('memory_limit'))break;await sleep(200);}
  if(!status.includes('PASS'))throw Error(`Browser geometry failed: ${status}`);
  const downloads=path.join(root,'downloads');await mkdir(downloads);await call('Page.setDownloadBehavior',{behavior:'allow',downloadPath:downloads});
  await evaluate("Array.from(document.querySelectorAll('app-object-geometry-workbench button')).find(b=>b.textContent.includes('Download 3D model')).click()");
  let ply;for(let i=0;i<100;i++){try{ply=await readFile(path.join(downloads,'object-step07-model.ply'));break;}catch{await sleep(100);}}
  if(!ply)throw Error('Step 07 PLY model did not download');
  const end=ply.indexOf(Buffer.from('end_header\n'))+11,header=ply.subarray(0,end).toString();
  const vertices=Number(header.match(/element vertex (\d+)/)?.[1]),faces=Number(header.match(/element face (\d+)/)?.[1]);
  if(vertices!==292482||faces!==584972||ply.length!==end+vertices*24+faces*13)throw Error('Step 07 PLY model counts or length differ');
  const modelPath=`outputs/step-07/confident-man-green-suit-${quality}-model.ply`;await writeFile(modelPath,ply);
  const result=await evaluate("(()=>{const p=document.querySelector('app-object-geometry-workbench');return {status:p.querySelector('[role=status]').textContent,summary:p.textContent.match(/\\d+ vertices[^]*?browser WASM linear memory/)?.[0],canvasPixels:p.querySelector('canvas').toDataURL().length}})()");
  const metrics=(await call('Performance.getMetrics')).metrics;
  const memory=Object.fromEntries(metrics.filter(item=>['JSHeapUsedSize','JSHeapTotalSize'].includes(item.name)).map(item=>[item.name,item.value]));
  const chromeProcessAtMesh=chromeWorkingSet(chrome.pid);
  const rect=await evaluate("(()=>{const r=document.querySelector('app-object-geometry-workbench').getBoundingClientRect();return {x:r.left,y:r.top+scrollY,width:r.width,height:r.height}})()");
  const captures={};for(const mode of ['solid','wireframe','overlay','adaptive']){
    const view=await evaluate(`(()=>{const p=document.querySelector('app-object-geometry-workbench');const s=Array.from(p.querySelectorAll('select')).find(e=>e.parentElement.textContent.includes('View'));s.value=${JSON.stringify(mode)};s.dispatchEvent(new Event('change',{bubbles:true}));return {mode:s.value,pixels:p.querySelector('canvas').toDataURL().length}})()`);
    if(view.mode!==mode||view.pixels<1000)throw Error(`${mode} preview failed`);
    const screenshot=await call('Page.captureScreenshot',{format:'png',clip:{...rect,scale:1},captureBeyondViewport:true});
    const file=`outputs/step-07/confident-man-green-suit-${quality}-${mode}.png`;await writeFile(file,Buffer.from(screenshot.data,'base64'));
    captures[mode]={...view,path:file};
  }
  await evaluate("(()=>{const p=document.querySelector('app-object-geometry-workbench'),s=Array.from(p.querySelectorAll('select')).find(e=>e.parentElement.textContent.includes('View'));s.value='solid';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  for(const direction of ['Right','Back']){
    await evaluate(`Array.from(document.querySelectorAll('app-object-geometry-workbench .view-buttons button')).find(b=>b.textContent.trim()===${JSON.stringify(direction)}).click()`);
    const shot=await call('Page.captureScreenshot',{format:'png',clip:{...rect,scale:1},captureBeyondViewport:true});
    const file=`outputs/step-07/confident-man-green-suit-${quality}-${direction.toLowerCase()}.png`;
    await writeFile(file,Buffer.from(shot.data,'base64'));captures[direction.toLowerCase()]={path:file};
  }
  await evaluate("Array.from(document.querySelectorAll('app-object-geometry-workbench .view-buttons button')).find(b=>b.textContent.trim()==='Front').click()");
  await evaluate("Array.from(document.querySelectorAll('app-object-geometry-workbench button')).find(e=>e.textContent.includes('Drag to select wireframe region')).click()");
  await evaluate("document.querySelector('app-object-geometry-workbench canvas').scrollIntoView({block:'center'})");
  const canvasRect=await evaluate("(()=>{const r=document.querySelector('app-object-geometry-workbench canvas').getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height}})()");
  const x1=canvasRect.x+canvasRect.width*.2,y1=canvasRect.y+canvasRect.height*.2;
  const x2=canvasRect.x+canvasRect.width*.7,y2=canvasRect.y+canvasRect.height*.8;
  await call('Input.dispatchMouseEvent',{type:'mousePressed',x:x1,y:y1,button:'left',clickCount:1});
  await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:x2,y:y2,button:'left',buttons:1});
  await call('Input.dispatchMouseEvent',{type:'mouseReleased',x:x2,y:y2,button:'left',clickCount:1});
  const selected=await evaluate("(()=>{const p=document.querySelector('app-object-geometry-workbench');return {mode:Array.from(p.querySelectorAll('select')).find(e=>e.parentElement.textContent.includes('View')).value,pixels:p.querySelector('canvas').toDataURL().length}})()");
  if(selected.mode!=='region'||selected.pixels<1000)throw Error('Selected-region wireframe failed');
  const regionImage=await call('Page.captureScreenshot',{format:'png',clip:{...rect,scale:1},captureBeyondViewport:true});
  const regionPath=`outputs/step-07/confident-man-green-suit-${quality}-region.png`;
  await writeFile(regionPath,Buffer.from(regionImage.data,'base64'));
  captures.region={...selected,path:regionPath};
  const chromeProcessAtPreview=chromeWorkingSet(chrome.pid);
  const report={quality,status,result,model:{path:modelPath,bytes:ply.length,vertices,faces},elapsed_wall_ms:Date.now()-start,browser_main_js_heap:memory,
    browser_wasm_linear_bytes:Number(result.summary?.match(/(\d+) B browser WASM linear memory/)?.[1]||0),
    chrome_root_pid:chrome.pid,chrome_process_working_set_before_geometry:chromeProcessBeforeGeometry,
    chrome_process_working_set_at_mesh:chromeProcessAtMesh,
    chrome_process_working_set_at_preview:chromeProcessAtPreview,captures,
    limitations:['Main JS heap excludes worker heap, GPU buffers, and Chrome process overhead.',
      'WASM linear memory is measured inside the geometry worker. Chrome process working sets are discrete snapshots, not a continuous peak trace.']};
  await writeFile(`outputs/step-07/confident-man-green-suit-${quality}-browser-report.json`,JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report,null,2));
}finally{ws?.close();chrome?.kill();server.kill();
  if(chrome)await Promise.race([new Promise(resolve=>chrome.once('exit',resolve)),sleep(3000)]);
  for(let attempt=0;attempt<10;attempt++){try{await rm(root,{recursive:true,force:true});break;}
    catch(error){if(error.code!=='EBUSY'||attempt===9)throw error;await sleep(500);}}
}
