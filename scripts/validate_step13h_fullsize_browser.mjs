// Inspect the generated synthetic full-size Quality GLB in the existing local viewer.
import {writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
const assetPath=process.argv[2]??'outputs/step-13/quality-fullsize-synthetic.glb';
const previewPath=process.argv[3]??'outputs/step-13/quality-fullsize-browser.png';
const targets=await (await fetch('http://127.0.0.1:9224/json')).json();
const target=targets.find(t=>t.type==='page'&&t.url.startsWith('http://localhost:4200'))
  ??targets.find(t=>t.type==='page');
if(!target)throw Error('No Chrome page target found');
const socket=new WebSocket(target.webSocketDebuggerUrl);
await new Promise((yes,no)=>{socket.onopen=yes;socket.onerror=no;});
let id=0;const waiting=new Map();
socket.onmessage=event=>{const m=JSON.parse(event.data);if(m.id){const q=waiting.get(m.id);if(q){waiting.delete(m.id);m.error?q.no(Error(m.error.message)):q.yes(m.result);}}};
function call(method,params={}){const n=++id;return new Promise((yes,no)=>{waiting.set(n,{yes,no});socket.send(JSON.stringify({id:n,method,params}));setTimeout(()=>{if(waiting.delete(n))no(Error(`${method} timeout`));},120000);});}
async function evalJs(expression){const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.text);return r.result.value;}
const sleep=ms=>new Promise(done=>setTimeout(done,ms));
async function until(expression,label,ms=120000){const start=Date.now();while(Date.now()-start<ms){if(await evalJs(expression))return;await sleep(500);}throw Error(`Timed out: ${label}; ${await evalJs("document.querySelector('app-object-glb-inspector [role=status]')?.textContent")}`);}
await call('Page.enable');await call('Runtime.enable');await call('Performance.enable');
await call('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
await until(`document.querySelector('button.inspector-toggle')!==null`,'Angular');
await evalJs(`document.querySelector('button.inspector-toggle').click()`);
await until(`document.querySelector('app-object-glb-inspector input[type=file]')!==null`,'viewer');
const dom=await call('DOM.getDocument');
const input=await call('DOM.querySelector',{nodeId:dom.root.nodeId,selector:'app-object-glb-inspector input[type=file]'});
await call('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[resolve(assetPath)]});
await until(`document.querySelector('app-object-glb-inspector [role=status]')?.textContent?.includes('GLB loaded')`,'fullsize GLB render');
await evalJs(`document.querySelector('app-object-glb-inspector canvas').scrollIntoView({block:'center'})`);
await sleep(400);
const screenshot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
writeFileSync(resolve(previewPath),Buffer.from(screenshot.data,'base64'));
const metric=(await call('Performance.getMetrics')).metrics;
const report={asset:assetPath,status:await evalJs(`document.querySelector('app-object-glb-inspector [role=status]')?.textContent`),
 stats:await evalJs(`document.querySelector('app-object-glb-inspector .stats')?.textContent`),
 js_heap_used_bytes:metric.find(m=>m.name==='JSHeapUsedSize')?.value??null};
writeFileSync(resolve(previewPath.replace(/\.png$/,'-report.json')),JSON.stringify(report,null,2));
console.log(JSON.stringify(report,null,2));
socket.close();
