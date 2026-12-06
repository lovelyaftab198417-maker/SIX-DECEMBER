// Local Chrome DevTools fixture runner. Uses built-in Node WebSocket; no browser package.
import {statSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';

const origin='http://127.0.0.1:4200/';
const output=resolve('outputs/step-13');
const target=await (await fetch(`http://127.0.0.1:9223/json/new?${encodeURIComponent(origin)}`,{method:'PUT'})).json();
const socket=new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolveOpen,reject)=>{socket.onopen=resolveOpen;socket.onerror=reject;});
let nextId=0;const pending=new Map();const errors=[];
socket.onmessage=event=>{const message=JSON.parse(event.data);
  if(message.id){const item=pending.get(message.id);if(item){pending.delete(message.id);message.error?item.reject(Error(message.error.message)):item.resolve(message.result);}}
  if(message.method==='Runtime.exceptionThrown')errors.push(message.params.exceptionDetails.text);
};
function call(method,params={}){const id=++nextId;return new Promise((resolveCall,reject)=>{
  pending.set(id,{resolve:resolveCall,reject});socket.send(JSON.stringify({id,method,params}));
  setTimeout(()=>{if(pending.delete(id))reject(Error(`${method} timed out`));},60000);
});}
async function evaluate(expression){const result=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
  if(result.exceptionDetails)throw Error(result.exceptionDetails.text);
  return result.result.value;}
const sleep=ms=>new Promise(resolveSleep=>setTimeout(resolveSleep,ms));
async function until(expression,label,timeout=45000){const began=Date.now();while(Date.now()-began<timeout){const value=await evaluate(expression);if(value)return value;await sleep(350);}throw Error(`Timed out: ${label}`);}
async function screenshot(name){const result=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});writeFileSync(resolve(output,name),Buffer.from(result.data,'base64'));}
async function stats(){return evaluate(`(()=>({status:document.querySelector('app-object-glb-inspector [role=status]')?.textContent,
  stats:document.querySelector('app-object-glb-inspector .stats')?.textContent,
  canvas:document.querySelector('app-object-glb-inspector canvas')?.getBoundingClientRect().toJSON()}))()`);}
await call('Page.enable');await call('Runtime.enable');await call('Performance.enable');
await call('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
await until(`document.querySelector('button.inspector-toggle')!==null`,'Angular app');
const result={fixture:'synthetic local RGBA circular PNG',steps:[],experimentalAssets:[],errors};
const memoryBefore=await call('Performance.getMetrics');
const metric=(snapshot,name)=>snapshot.metrics.find(item=>item.name===name)?.value??null;
await evaluate(`(async()=>{const c=document.createElement('canvas');c.width=32;c.height=32;const x=c.getContext('2d');
  x.clearRect(0,0,32,32);x.fillStyle='rgb(80,140,210)';x.beginPath();x.arc(16,16,12,0,Math.PI*2);x.fill();
  const blob=await new Promise(resolve=>c.toBlob(resolve,'image/png'));
  const input=document.querySelector('input[aria-label="+Z camera object PNG"]');
  const transfer=new DataTransfer();transfer.items.add(new File([blob],'synthetic-object.png',{type:'image/png'}));
  input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));
  const mode=document.querySelector('section[aria-labelledby="views-title"] select');mode.value='single';mode.dispatchEvent(new Event('change',{bubbles:true}));
  document.querySelector('button.primary').click();return true;})()`);
await until(`document.querySelector('a.download')?.href?.startsWith('blob:')`,'Generate GLB',60000);
result.steps.push({action:'generate',summary:await evaluate(`document.querySelector('.result-summary')?.textContent`)});
await evaluate(`document.querySelector('button.inspector-toggle').click()`);
await until(`document.querySelector('app-object-glb-inspector canvas')!==null`,'lazy GLB viewer');
await until(`document.querySelector('app-object-glb-inspector [role=status]')?.textContent?.includes('GLB loaded')`,'generated GLB render',60000);
await evaluate(`document.querySelector('app-object-glb-inspector canvas').scrollIntoView({block:'center'})`);
await sleep(200);
result.steps.push({action:'load',...(await stats())});await screenshot('step13f-generated-glb.png');
await evaluate(`(()=>{window.__step13fRafCalls=0;const original=requestAnimationFrame;window.requestAnimationFrame=(callback)=>{window.__step13fRafCalls++;return original(callback)};return true})()`);
const idleBefore=await call('Performance.getMetrics');await sleep(2200);const idleAfter=await call('Performance.getMetrics');
result.idle={durationMs:2200,rafCalls:await evaluate(`window.__step13fRafCalls`),taskDurationDelta:(metric(idleAfter,'TaskDuration')??0)-(metric(idleBefore,'TaskDuration')??0)};
const canvas=await evaluate(`document.querySelector('app-object-glb-inspector canvas').getBoundingClientRect().toJSON()`);
const x=canvas.x+canvas.width/2,y=canvas.y+canvas.height/2;
await call('Input.dispatchMouseEvent',{type:'mousePressed',x,y,button:'left',buttons:1,clickCount:1});
await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:x+90,y:y+30,button:'left',buttons:1});
await call('Input.dispatchMouseEvent',{type:'mouseReleased',x:x+90,y:y+30,button:'left',buttons:0,clickCount:1});
await call('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,deltaX:0,deltaY:-170});
await sleep(500);result.steps.push({action:'rotate_zoom',status:(await stats()).status});await screenshot('step13f-generated-rotated-zoomed.png');
await evaluate(`Array.from(document.querySelectorAll('app-object-glb-inspector button')).find(button=>button.textContent.trim()==='Wireframe').click()`);
await sleep(150);result.steps.push({action:'wireframe'});await screenshot('step13f-generated-wireframe.png');
await evaluate(`Array.from(document.querySelectorAll('app-object-glb-inspector button')).find(button=>button.textContent.trim()==='Solid').click()`);
await call('Input.dispatchMouseEvent',{type:'mousePressed',x,y,button:'right',buttons:2,clickCount:1});
await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:x+45,y:y+20,button:'right',buttons:2});
await call('Input.dispatchMouseEvent',{type:'mouseReleased',x:x+45,y:y+20,button:'right',buttons:0,clickCount:1});
await evaluate(`Array.from(document.querySelectorAll('app-object-glb-inspector button')).find(button=>button.textContent.trim()==='Reset camera').click()`);
result.steps.push({action:'solid_pan_reset'});
const beforeDuplicate=(await stats()).stats;
await evaluate(`Array.from(document.querySelectorAll('app-object-glb-inspector button')).find(button=>button.textContent.trim()==='Load generated GLB').click()`);
await sleep(200);result.steps.push({action:'duplicate_load',skipped:(await stats()).stats===beforeDuplicate});
await evaluate(`document.querySelector('app-object-glb-inspector button').click()`);
await until(`document.querySelector('app-object-glb-inspector')===null`,'close viewer');result.steps.push({action:'close'});
await evaluate(`document.querySelector('button.inspector-toggle').click()`);
await until(`document.querySelector('app-object-glb-inspector [role=status]')?.textContent?.includes('GLB loaded')`,'reopen viewer',60000);
result.steps.push({action:'reopen',...(await stats())});
const assetNames=[
 'fractional-surface-v1-aligned-experimental.glb',
 'fractional-surface-synthetic-texture-experimental.glb',
 'fractional-surface-material-experimental.glb',
 'fractional-surface-rig-fixture-experimental.glb',
 'fractional-surface-weighted-bind-experimental.glb',
 'fractional-surface-weighted-pose-experimental.glb'];
for(const name of assetNames){
  const document=await call('DOM.getDocument');
  const input=await call('DOM.querySelector',{nodeId:document.root.nodeId,selector:'app-object-glb-inspector input[type=file]'});
  await call('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[resolve(output,name)]});
  const expectedBytes=statSync(resolve(output,name)).size;
  await until(`document.querySelector('app-object-glb-inspector .stats')?.textContent?.includes('${(expectedBytes/1048576).toFixed(2)} MiB') && document.querySelector('app-object-glb-inspector [role=status]')?.textContent?.includes('GLB loaded')`,'asset '+name,90000);
  await sleep(700);result.experimentalAssets.push({name,...(await stats())});
}
await screenshot('step13f-experimental-glb.png');
result.closeCycleHeapBytes=[];
for(let i=0;i<3;i++){
  await evaluate(`document.querySelector('app-object-glb-inspector button').click()`);
  await until(`document.querySelector('app-object-glb-inspector')===null`,'cycle close');
  await call('HeapProfiler.collectGarbage');
  result.closeCycleHeapBytes.push(metric(await call('Performance.getMetrics'),'JSHeapUsedSize'));
  await evaluate(`document.querySelector('button.inspector-toggle').click()`);
  await until(`document.querySelector('app-object-glb-inspector [role=status]')?.textContent?.includes('GLB loaded')`,'cycle reopen',60000);
}
const memoryAfter=await call('Performance.getMetrics');
result.chromeMetrics={jsHeapBefore:metric(memoryBefore,'JSHeapUsedSize'),jsHeapAfter:metric(memoryAfter,'JSHeapUsedSize'),
  taskDurationBefore:metric(memoryBefore,'TaskDuration'),taskDurationAfter:metric(memoryAfter,'TaskDuration')};
result.steps.push({action:'three_additional_open_close_cycles',count:3});
writeFileSync(resolve(output,'step13f-browser-validation.json'),JSON.stringify(result,null,2));
console.log(JSON.stringify(result));
socket.close();
