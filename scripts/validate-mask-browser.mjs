import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {access,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

const root=await mkdtemp(path.join(tmpdir(),'object-mask-browser-'));
const chromePath='C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
await access(chromePath);
const externalServer = process.env.OBJECT_ENGINE_BROWSER_SERVER === '1';
const server = externalServer ? null : spawn('python',['-m','http.server','4217','--bind','127.0.0.1'],{cwd:path.resolve('web/dist/object-engine-web/browser'),stdio:'ignore',windowsHide:true});
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let chrome,ws;
try {
  for(let i=0;i<100;i++){try{if((await fetch('http://127.0.0.1:4217/')).ok)break;}catch{}await sleep(100);}
  chrome=spawn(chromePath,['--headless=new','--no-sandbox','--disable-gpu','--no-first-run',`--user-data-dir=${path.join(root,'profile')}`,'--remote-debugging-port=0','http://127.0.0.1:4217/'],{stdio:'ignore',windowsHide:true});
  let port;
  for(let i=0;i<100;i++){try{port=Number((await readFile(path.join(root,'profile','DevToolsActivePort'),'utf8')).split('\n')[0]);break;}catch{await sleep(100);}}
  assert(port,'Chrome debug port unavailable');
  let target;
  for(let i=0;i<100;i++){const list=await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();target=list.find(item=>item.type==='page'&&item.url.includes('4217'));if(target)break;await sleep(100);}
  assert(target,'Angular tab unavailable');
  ws=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
  let seq=0;const pending=new Map();
  ws.addEventListener('message',event=>{const data=JSON.parse(event.data);if(data.id&&pending.has(data.id)){const item=pending.get(data.id);pending.delete(data.id);data.error?item.reject(Error(data.error.message)):item.resolve(data.result);}});
  const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});
  const evaluate=async expression=>{const answer=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(answer.exceptionDetails)throw Error(answer.exceptionDetails.exception?.description||answer.exceptionDetails.text);return answer.result.value;};
  for(let i=0;i<100;i++){if(await evaluate("!!document.querySelector('app-object-mask-workbench input[type=file]')"))break;await sleep(100);}
  const boundaryConfig=await evaluate(`(async()=>{const config=await (await fetch('/object-boundary.config.json')).json();const panel=document.querySelector('app-object-boundary-workbench');return {config,view:panel.querySelector('select').value,enabled:[...panel.querySelectorAll('.controls input[type=checkbox]')].slice(2).map(input=>input.checked)}})()`);
  assert.equal(boundaryConfig.config.epsilon_px,1);assert.equal(boundaryConfig.config.curve_smoothing,false);
  assert.equal(boundaryConfig.view,'all');assert.deepEqual(boundaryConfig.enabled,[true,true,true,true]);
  const loaded=await evaluate(`(async()=>{const c=document.createElement('canvas');c.width=16;c.height=16;const x=c.getContext('2d');x.clearRect(0,0,16,16);x.fillStyle='rgba(255,0,0,1)';x.fillRect(3,3,9,9);x.fillStyle='rgba(0,0,255,0.6)';x.fillRect(13,13,2,2);const blob=await new Promise(r=>c.toBlob(r,'image/png'));const file=new File([blob],'object.png',{type:'image/png'});const dt=new DataTransfer();dt.items.add(file);const input=document.querySelector('app-object-mask-workbench input[type=file]');input.files=dt.files;input.dispatchEvent(new Event('change',{bubbles:true}));return file.size})()`);
  assert(loaded>0);
  let state;
  for(let i=0;i<100;i++){state=await evaluate("document.querySelector('app-object-mask-workbench [role=status]')?.textContent||''");if(state.includes('foreground')||state.includes('Error'))break;await sleep(100);}
  assert.match(state,/foreground/);
  const result=await evaluate(`(()=>{const panel=document.querySelector('app-object-mask-workbench');const canvas=panel.querySelector('canvas');const before=panel.querySelector('[role=status]').textContent;const rect=canvas.getBoundingClientRect();canvas.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,clientX:rect.left+rect.width/16,clientY:rect.top+rect.height/16}));return {before,after:panel.querySelector('[role=status]').textContent,width:canvas.width,height:canvas.height,buttons:panel.querySelectorAll('.mask-actions button').length}})()`);
  assert.equal(result.width,16);assert.equal(result.height,16);assert.equal(result.buttons,2);
  for(let i=0;i<30;i++) {result.after=await evaluate("document.querySelector('app-object-mask-workbench [role=status]')?.textContent||''");if(result.after!==result.before)break;await sleep(50);}
  assert.notEqual(result.before,result.after,'manual correction must change foreground statistics');
  const thresholdBefore=await evaluate("document.querySelector('app-object-mask-workbench [role=status]').textContent");
  await evaluate(`(()=>{const slider=document.querySelector('app-object-mask-workbench input[type=range]');slider.value='200';slider.dispatchEvent(new Event('input',{bubbles:true}));slider.dispatchEvent(new Event('change',{bubbles:true}));return slider.value})()`);
  let thresholdAfter=thresholdBefore;
  for(let i=0;i<30;i++){thresholdAfter=await evaluate("document.querySelector('app-object-mask-workbench [role=status]').textContent");if(thresholdAfter!==thresholdBefore)break;await sleep(50);}
  assert.notEqual(thresholdBefore,thresholdAfter,'threshold change must recompute the mask');
  const segmented=await evaluate(`(async()=>{const p=document.querySelector('app-object-segmentation-workbench');const c=document.createElement('canvas');c.width=16;c.height=16;const x=c.getContext('2d');x.fillStyle='#f00';x.fillRect(2,2,5,5);x.fillStyle='#00f';x.fillRect(10,10,4,4);const blob=await new Promise(r=>c.toBlob(r,'image/png'));const dt=new DataTransfer();dt.items.add(new File([blob],'segments.png',{type:'image/png'}));const input=p.querySelector('input[type=file]');input.files=dt.files;input.dispatchEvent(new Event('change',{bubbles:true}));await new Promise(r=>setTimeout(r,100));p.querySelector('button').click();for(let i=0;i<100;i++){await new Promise(r=>setTimeout(r,50));if(p.querySelector('[role=status]').textContent.includes('segments'))break;}const canvas=p.querySelector('canvas');return {status:p.querySelector('[role=status]').textContent,summary:p.querySelector('p:last-child').textContent,width:canvas.width,height:canvas.height}})()`);
  assert.match(segmented.status,/segments/);
  assert.equal(segmented.width,16);assert.equal(segmented.height,16);
  assert.match(segmented.summary,/foreground pixels/);
  const bounded=await evaluate(`(async()=>{const p=document.querySelector('app-object-boundary-workbench');const c=document.createElement('canvas');c.width=32;c.height=32;const x=c.getContext('2d');x.fillStyle='#f00';x.fillRect(2,2,20,20);x.clearRect(8,8,6,6);x.fillStyle='#00f';x.fillRect(25,25,4,4);const blob=await new Promise(r=>c.toBlob(r,'image/png'));const dt=new DataTransfer();dt.items.add(new File([blob],'boundaries.png',{type:'image/png'}));const input=p.querySelector('input[type=file]');input.files=dt.files;input.dispatchEvent(new Event('change',{bubbles:true}));await new Promise(r=>setTimeout(r,100));const smooth=p.querySelectorAll('input[type=checkbox]')[1];smooth.checked=true;smooth.dispatchEvent(new Event('change',{bubbles:true}));p.querySelector('button').click();for(let i=0;i<100;i++){await new Promise(r=>setTimeout(r,50));if(p.querySelector('[role=status]').textContent.includes('complete')||p.querySelector('[role=status]').textContent.includes('Error'))break;}return {status:p.querySelector('[role=status]').textContent,metrics:p.querySelector('[role=status]').nextElementSibling.textContent,width:p.querySelector('canvas').width,height:p.querySelector('canvas').height}})()`);
  assert.match(bounded.status,/complete/);
  assert.match(bounded.metrics,/IoU/);
  assert.match(bounded.metrics,/Bézier/);
  assert.equal(bounded.width,32);assert.equal(bounded.height,32);
  const boundaryPreview=await evaluate("document.querySelector('app-object-boundary-workbench canvas').toDataURL('image/png')");
  await writeFile(path.resolve('outputs/step04-browser-preview.png'),Buffer.from(boundaryPreview.split(',')[1],'base64'));
  const boundaryControls=await evaluate(`(async()=>{const p=document.querySelector('app-object-boundary-workbench');const buttons=[...p.querySelectorAll('button')];const ready=buttons.slice(2).every(b=>!b.disabled);p.querySelector('select').value='holes';p.querySelector('select').dispatchEvent(new Event('change',{bubbles:true}));const c=document.createElement('canvas');c.width=1024;c.height=1024;const x=c.getContext('2d');x.fillStyle='#f00';x.fillRect(100,100,800,800);x.clearRect(300,300,300,300);const blob=await new Promise(r=>c.toBlob(r,'image/png'));const dt=new DataTransfer();dt.items.add(new File([blob],'large.png',{type:'image/png'}));const input=p.querySelector('input[type=file]');input.files=dt.files;input.dispatchEvent(new Event('change',{bubbles:true}));await new Promise(r=>setTimeout(r,150));buttons[0].click();return {ready,view:p.querySelector('select').value}})()`);
  await sleep(10);
  await evaluate("document.querySelectorAll('app-object-boundary-workbench button')[1].click()");
  for(let i=0;i<30;i++){boundaryControls.cancelStatus=await evaluate("document.querySelector('app-object-boundary-workbench [role=status]').textContent");if(boundaryControls.cancelStatus.includes('cancelled'))break;await sleep(50);}
  assert.equal(boundaryControls.ready,true);assert.equal(boundaryControls.view,'holes');assert.match(boundaryControls.cancelStatus,/cancelled/);
  const depth=await evaluate(`(async()=>{const p=document.querySelector('app-object-depth-workbench');const c=document.createElement('canvas');c.width=24;c.height=24;const x=c.getContext('2d');x.fillStyle='#f00';x.fillRect(3,3,18,18);x.clearRect(9,9,5,5);const blob=await new Promise(r=>c.toBlob(r,'image/png'));const dt=new DataTransfer();dt.items.add(new File([blob],'depth.png',{type:'image/png'}));const file=p.querySelector('input[type=file]');file.files=dt.files;file.dispatchEvent(new Event('change',{bubbles:true}));await new Promise(r=>setTimeout(r,100));const numbers=p.querySelectorAll('input[type=number]');for(const [index,value] of [[0,'48'],[1,'48']]){numbers[index].value=value;numbers[index].dispatchEvent(new Event('input',{bubbles:true}));}await new Promise(r=>setTimeout(r,50));p.querySelector('button').click();for(let i=0;i<150;i++){await new Promise(r=>setTimeout(r,50));if(p.querySelector('[role=status]').textContent.includes('complete')||p.querySelector('[role=status]').textContent.includes('Error'))break;}return {status:p.querySelector('[role=status]').textContent,summary:p.querySelector('[role=status]').nextElementSibling.textContent,preview:[p.querySelector('canvas').width,p.querySelector('canvas').height],surface:[p.querySelectorAll('canvas')[1].width,p.querySelectorAll('canvas')[1].height]}})()`);
  assert.match(depth.status,/complete/);assert.match(depth.summary,/relative_proxy/);assert.deepEqual(depth.preview,[48,48]);
  const depthPreview=await evaluate("document.querySelector('app-object-depth-workbench canvas').toDataURL('image/png')");
  await writeFile(path.resolve('outputs/step05-browser-preview.png'),Buffer.from(depthPreview.split(',')[1],'base64'));
  const heightMode=await evaluate(`(async()=>{const p=document.querySelector('app-object-depth-workbench');const mode=p.querySelector('select');mode.value='height_map';mode.dispatchEvent(new Event('change',{bubbles:true}));const blob=await (await fetch('/object-height-fixture-24.png')).blob();const dt=new DataTransfer();dt.items.add(new File([blob],'height.png',{type:'image/png'}));const input=p.querySelectorAll('input[type=file]')[1];input.files=dt.files;input.dispatchEvent(new Event('change',{bubbles:true}));await new Promise(r=>setTimeout(r,30));p.querySelector('button').click();for(let i=0;i<100;i++){await new Promise(r=>setTimeout(r,50));if(p.querySelector('[role=status]').textContent.includes('complete')||p.querySelector('[role=status]').textContent.includes('Error'))break;}return {status:p.querySelector('[role=status]').textContent,summary:p.querySelector('[role=status]').nextElementSibling.textContent}})()`);
  assert.match(heightMode.status,/complete/);assert.match(heightMode.summary,/height_map_u8/);
  const depthControls=await evaluate(`(()=>{const p=document.querySelector('app-object-depth-workbench');const selects=p.querySelectorAll('select');const preview=selects[4];preview.value='color';preview.dispatchEvent(new Event('change',{bubbles:true}));const canvas=p.querySelector('canvas');const pixel=canvas.getContext('2d').getImageData(8,8,1,1).data;return {color:[...pixel],exports:[...p.querySelectorAll('button')].slice(-3).map(b=>!b.disabled)}})()`);
  assert.equal(depthControls.exports.every(Boolean),true);assert.equal(depthControls.color[3],255);
  assert.notEqual(depthControls.color[0],depthControls.color[2]);
  await send('Page.setDownloadBehavior',{behavior:'allow',downloadPath:root});
  await evaluate(`(()=>{const p=document.querySelector('app-object-depth-workbench');const precision=p.querySelectorAll('select')[2];precision.value='uint16';precision.dispatchEvent(new Event('change',{bubbles:true}));for(const button of [...p.querySelectorAll('button')].slice(-3))button.click();})()`);
  const expectedDownloads=['object-depth-16bit.png','object-depth-validity.png','object-depth-metadata.json'];
  let downloaded=false;for(let i=0;i<100;i++){try{await Promise.all(expectedDownloads.map(name=>readFile(path.join(root,name))));downloaded=true;break;}catch{await sleep(50);}}
  assert(downloaded,'Step 05 browser exports did not download');
  const exportedDepth=await readFile(path.join(root,expectedDownloads[0]));
  assert.equal(exportedDepth[24],16);assert.equal(exportedDepth.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  const exportedMetadata=JSON.parse(await readFile(path.join(root,expectedDownloads[2]),'utf8'));
  assert.equal(exportedMetadata.method,'height_map_u8');assert.equal(exportedMetadata.units,'relative_proxy');
  const depthCancel=await evaluate(`(async()=>{const p=document.querySelector('app-object-depth-workbench');const mode=p.querySelector('select');mode.value='mathematical';mode.dispatchEvent(new Event('change',{bubbles:true}));const c=document.createElement('canvas');c.width=1024;c.height=1024;const x=c.getContext('2d');x.fillStyle='#f00';x.fillRect(100,100,800,800);const blob=await new Promise(r=>c.toBlob(r,'image/png'));const dt=new DataTransfer();dt.items.add(new File([blob],'large-depth.png',{type:'image/png'}));const input=p.querySelector('input[type=file]');input.files=dt.files;input.dispatchEvent(new Event('change',{bubbles:true}));await new Promise(r=>setTimeout(r,100));p.querySelector('button').click();return {started:true}})()`);
  await sleep(10);await evaluate("document.querySelectorAll('app-object-depth-workbench button')[1].click()");
  let depthCancelStatus='';for(let i=0;i<30;i++){depthCancelStatus=await evaluate("document.querySelector('app-object-depth-workbench [role=status]').textContent");if(depthCancelStatus.includes('cancelled'))break;await sleep(50);}
  assert.match(depthCancelStatus,/cancelled/);
  console.log('PASS: Angular loaded local PNG through WASM, rendered preview, and ran manual correction.');
  console.log('PASS: Angular Step 03 loaded local PNG, ran segmentation WASM, and rendered pixel-aligned preview.');
  console.log('PASS: Angular Step 04 extracted local boundaries and rendered a pixel-aligned preview.');
  console.log(JSON.stringify(bounded));
  console.log(JSON.stringify(boundaryControls));
  console.log('PASS: Angular Step 05 processed a local hollow mask through depth WASM and rendered depth and surface previews.');
  console.log(JSON.stringify(depth));
  console.log('PASS: Angular Step 05 imported a local grayscale height PNG through Rust WASM.');
  console.log(JSON.stringify(heightMode));
  console.log('PASS: Step 05 color preview, export controls, and live worker cancellation.');
  console.log(JSON.stringify({depthControls,depthCancel,depthCancelStatus}));
  console.log(JSON.stringify(segmented));
  console.log(JSON.stringify(result));
} finally {try{ws?.close();}catch{}chrome?.kill();server?.kill();await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
