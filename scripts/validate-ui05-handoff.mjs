import {spawn} from 'node:child_process';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
// Run from the repository root with the Angular and Rust loopback services started.
const folder = path.resolve('outputs/ui-05');
await mkdir(folder,{recursive:true});
const tempRoot = path.resolve(tmpdir());
const profile = await mkdtemp(path.join(tempRoot,'wings-ui05-'));
const browser = spawn('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ['--headless=new','--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader','--no-first-run',
   '--disable-background-networking','--disable-component-update','--no-default-browser-check',
   '--user-data-dir='+profile,'--remote-debugging-port=0','http://localhost:4200/'],{stdio:'ignore',windowsHide:true});
const pause = ms => new Promise(r => setTimeout(r,ms));
const wait = async (check,label,tries=90) => {
  for(let i=0;i<tries;i++) {
    const value=await check().catch(()=>false);
    if(value) return value;
    await pause(200);
  }
  throw Error('Timed out: '+label);
};
let ws;
try {
  const port=await wait(async()=>Number((await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]),'CDP endpoint');
  const page=await wait(async()=>(await(await fetch('http://127.0.0.1:'+port+'/json/list')).json()).find(p=>p.type==='page'&&p.url.includes('4200')),'Studio tab');
  ws=new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok,fail)=>{ws.addEventListener('open',ok,{once:true}); ws.addEventListener('error',fail,{once:true});});
  let seq=0;
  const pending=new Map(), runtimeErrors=[], requests=[];
  ws.addEventListener('message',event=>{
    const m=JSON.parse(event.data);
    if(m.method==='Runtime.exceptionThrown') runtimeErrors.push(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text);
    if(m.method==='Network.requestWillBeSent') requests.push(m.params.request.url);
    const p=pending.get(m.id);
    if(p){pending.delete(m.id);m.error?p.reject(Error(m.error.message)):p.resolve(m.result);}
  });
  const call=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});
  const run=async expression=>{const r=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,userGesture:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value;};
  const check=async(expression,label)=>{if(!await run(expression))throw Error('Failed: '+label); console.log('PASS '+label);};
  const ready=(expression,label,tries)=>wait(()=>run(expression),label,tries);
  const click=(selector)=>run('document.querySelector('+JSON.stringify(selector)+').click()');
  const textClick=(selector,text)=>run('Array.from(document.querySelectorAll('+JSON.stringify(selector)+')).find(e=>e.textContent.trim() === '+JSON.stringify(text)+').click()');
  const size=async(width,height)=>{await call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});await pause(350);};
  const shot=async name=>{await pause(450);const p=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await writeFile(path.join(folder,name+'.png'),Buffer.from(p.data,'base64'));console.log('SCREENSHOT '+name);};
  const upload=async(selector,...files)=>{
    const {root}=await call('DOM.getDocument');
    const {nodeId}=await call('DOM.querySelector',{nodeId:root.nodeId,selector});
    if(!nodeId)throw Error('File input missing: '+selector);
    await call('DOM.setFileInputFiles',{nodeId,files:files.map(f=>path.resolve(f))});
  };
  await call('Runtime.enable'); await call('Network.enable'); await call('Page.enable'); await call('DOM.enable');
  await call('Page.setDownloadBehavior',{behavior:'allow',downloadPath:profile});
  await size(1440,900);
  await ready("document.querySelector('h1')?.textContent.includes('Reconstruction Studio')",'Studio');
  await ready("document.querySelector('app-object-boundary-workbench')?.textContent.includes('validated Step 3 map')",'UI-05 dev build');
  const engine=await fetch('http://localhost:4200/api/health');
  console.log('PORTS 4200/8789: '+engine.status+' '+await engine.text());
  const form=new FormData();
  form.append('segment:front',new Blob([new Uint32Array([1])]),'segment-u32le.bin');
  const gate=await fetch('http://localhost:4200/api/objects/reconstruct',{method:'POST',body:form});
  const body=await gate.text();
  if(gate.status!==400||!body.includes('Unknown object request field')) throw Error('Unexpected Rust contract response: '+gate.status+' '+body);
  console.log('BLOCKED Integrated edited-artifact export: POST 400 '+body);
  const step=async n=>await click('#studio-pipeline nav button:nth-child('+n+')');
  const selectButton=(key,name)=>textClick('app-object-'+key+'-workbench button',name);
  const status=key=>'document.querySelector("app-object-'+key+'-workbench [role=status]").textContent';
  const download=async(name)=>await wait(async()=>readFile(path.join(profile,name)),'download '+name,120);
  const replay=async() => {
    await selectButton('boundary','Extract boundaries');
    await ready(status('boundary')+'.includes("complete using the current Step 3 map")','boundary output',260);
  };
  await upload('.studio-composer input[type=file]','outputs/step-01/green-suit-768-browser-cutout.png');
  await ready("document.querySelector('.studio-source img')?.naturalWidth===512 && document.querySelector('.studio-source img')?.naturalHeight===768",'original green-suit source');
  await check("(()=>{const i=document.querySelector('.studio-source img');const c=document.createElement('canvas');c.width=i.naturalWidth;c.height=i.naturalHeight;const x=c.getContext('2d');x.drawImage(i,0,0);const p=x.getImageData(0,0,c.width,c.height).data;return p.some((v,i)=>i%4===3&&v===0)&&p.some((v,i)=>i%4===3&&v===255);})()",'original 512 × 768 alpha preserved');
  await textClick('.studio-mode button','Developer Mode');
  await step(2);
  await selectButton('mask','Load selected view');
  await ready(status('mask')+'.includes("foreground")','Step 2 WASM mask');
  console.log('STEP 2 '+await run(status('mask')));
  await step(4);
  await selectButton('boundary','Load selected view');
  await ready(status('boundary')+'.includes("ready with aligned mask")','Step 4 aligned mask');
  await selectButton('boundary','Extract boundaries');
  await ready(status('boundary')+'.includes("validated Step 3 segment map")','reject missing Step 3 artifact');
  console.log('PASS Step 4 blocks missing Step 3 artifact');
  await step(3);
  await selectButton('segmentation','Load selected view');
  await ready(status('segmentation')+'.includes("Aligned mask loaded")','Step 3 aligned mask');
  await selectButton('segmentation','Segment object');
  await ready(status('segmentation')+'.includes("segments · local")','Step 3 WASM run',220);
  console.log('STEP 3 '+await run(status('segmentation')));
  await selectButton('segmentation','Download raw u32 map');
  const raw=await download('object-segments-u32le.bin');
  if(raw.length!==512*768*4) throw Error('Invalid raw map dimensions');
  const maxAndCounts=new Map();
  let oldMax=0;
  for(let i=0;i<raw.length;i+=4){
    const id=raw.readUInt32LE(i);
    if(id){oldMax=Math.max(oldMax,id);const info=maxAndCounts.get(id);if(info)info.count++;else maxAndCounts.set(id,{count:1,index:i/4});}
  }
  const entry=[...maxAndCounts.values()].find(value=>value.count>=12);
  if(!entry)throw Error('No editable segment found');
  await run("(()=>{const c=document.querySelector('app-object-segmentation-workbench canvas');c.scrollIntoView({block:'center'});const r=c.getBoundingClientRect();const i="+entry.index+";c.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,clientX:r.left+(i%c.width+.5)*r.width/c.width,clientY:r.top+(Math.floor(i/c.width)+.5)*r.height/c.height}));})()");
  await selectButton('segmentation','Split selected pixel');
  await ready("document.querySelector('app-object-segmentation-workbench').textContent.includes('Selected segment: "+(oldMax+1)+"')",'manual segment split',150);
  console.log('PASS Manual split produced new segment ID '+(oldMax+1));
  await step(4);
  await selectButton('boundary','Load selected view');
  await ready(status('boundary')+'.includes("ready with aligned mask")','Step 4 reloaded view and mask');
  await replay();
  console.log('STEP 4 '+await run("document.querySelector('app-object-boundary-workbench [role=status]').nextElementSibling.textContent"));
  await selectButton('boundary','Download JSON');
  const boundary=JSON.parse(await download('object-boundaries.json'));
  if(boundary.width!==512||boundary.height!==768||!boundary.boundaries.some(b=>b.segment_id===oldMax+1))throw Error('Edited ID missing from actual boundary JSON');
  console.log('PASS Exported Step 4 boundary JSON preserves edited ID '+(oldMax+1));
  await run("scrollTo(0,0)");
  await shot('green-suit-edited-boundary');
  await step(3);
  await run("(()=>{const c=document.querySelector('app-object-segmentation-workbench canvas');const r=c.getBoundingClientRect();const i="+entry.index+";c.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,clientX:r.left+(i%c.width+.5)*r.width/c.width,clientY:r.top+(Math.floor(i/c.width)+.5)*r.height/c.height}));})()");
  await selectButton('segmentation','Lock selected');
  await ready("Array.from(document.querySelectorAll('app-object-segmentation-workbench button')).some(b=>!b.disabled&&b.textContent.trim()==='Unlock selected')",'edit snapshot updated');
  await step(4);
  await check("Array.from(document.querySelectorAll('app-object-boundary-workbench button')).some(b=>b.textContent.trim()==='Download JSON'&&b.disabled)",'Step 3 update invalidates prior boundary');
  await selectButton('boundary','Extract boundaries');
  await selectButton('boundary','Cancel');
  await ready(status('boundary')+'.includes("cancelled")','real worker cancellation');
  console.log('PASS Step 4 worker cancellation');
  await textClick('.studio-mode button','User Mode');
  await run("(async()=>{const c=document.createElement('canvas');c.width=64;c.height=64;const ctx=c.getContext('2d');ctx.fillStyle='#b4512b';ctx.fillRect(12,10,41,43);ctx.clearRect(22,22,7,7);const b=await new Promise(r=>c.toBlob(r));const d=new DataTransfer();d.items.add(new File([b],'non-human-fixture.png',{type:'image/png'}));document.querySelector('.studio-composer').dispatchEvent(new DragEvent('drop',{dataTransfer:d,bubbles:true,cancelable:true}));})()");
  await ready("document.querySelector('.studio-source img')?.naturalWidth===64",'source replacement');
  await textClick('.studio-mode button','Developer Mode');
  await step(4);
  await check(status('boundary')+'.includes("changed")','source replacement invalidates Step 4 inputs');
  await step(3);
  await selectButton('segmentation','Load selected view');
  await ready(status('segmentation')+'.includes("64 × 64")','non-human source is loaded');
  await selectButton('segmentation','Segment object');
  await ready(status('segmentation')+'.includes("segments · local")','non-human segmentation');
  await step(4);
  await selectButton('boundary','Load selected view');
  await ready(status('boundary')+'.includes("selected view ready")','non-human boundary input');
  await replay();
  console.log('PASS Non-human transparent PNG complete through Step 4');
  if (runtimeErrors.length) throw Error(JSON.stringify(runtimeErrors));
  if(requests.some(url=>url.includes('/api/lab/generate-image')))throw Error('Unexpected paid request');
  console.log('PASS No JavaScript exceptions or paid generation calls');
} finally {
  ws?.close();
  browser.kill();
  if (path.dirname(path.resolve(profile)) === tempRoot && path.basename(profile).startsWith('wings-ui05-')) {
    await rm(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 200}).catch(() => {});
  }
}
