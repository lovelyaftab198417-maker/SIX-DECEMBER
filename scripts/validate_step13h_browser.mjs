// Synthetic local Quality Mode browser smoke test using built-in CDP WebSocket.
import {writeFileSync} from 'node:fs';
import {resolve} from 'node:path';

const target=await (await fetch('http://127.0.0.1:9224/json/new?http%3A%2F%2Flocalhost%3A4200%2F',{method:'PUT'})).json();
const socket=new WebSocket(target.webSocketDebuggerUrl);
await new Promise((yes,no)=>{socket.onopen=yes;socket.onerror=no;});
let next=0;const pending=new Map();
socket.onmessage=event=>{const message=JSON.parse(event.data);if(message.id){const item=pending.get(message.id);if(item){pending.delete(message.id);message.error?item.reject(Error(message.error.message)):item.resolve(message.result);}}};
function call(method,params={}){const id=++next;return new Promise((yes,no)=>{pending.set(id,{resolve:yes,reject:no});socket.send(JSON.stringify({id,method,params}));setTimeout(()=>{if(pending.delete(id))no(Error(`${method} timed out`));},60000);});}
async function evaluate(expression){const result=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(result.exceptionDetails)throw Error(result.exceptionDetails.text);return result.result.value;}
const sleep=ms=>new Promise(done=>setTimeout(done,ms));
async function until(expression,label,timeout=90000){const began=Date.now();while(Date.now()-began<timeout){const value=await evaluate(expression);if(value)return value;await sleep(250);}throw Error(`Timed out: ${label}; status=${await evaluate('document.querySelector("section.action-panel [role=status]")?.textContent')}`);}
await call('Page.enable');await call('Runtime.enable');await call('Performance.enable');
await call('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
await until(`document.querySelector('section[aria-labelledby="views-title"] select')!==null`,'Angular app');
const report={fixture:'synthetic local canvas RGBA circle',results:[]};
for(const count of [1,2]){
  await evaluate(`(async()=>{
    const selectors=document.querySelectorAll('section[aria-labelledby="views-title"] select');
    selectors[0].value='quality';selectors[0].dispatchEvent(new Event('change',{bubbles:true}));
    selectors[1].value=${count===1?"'single'":"'multi'"};selectors[1].dispatchEvent(new Event('change',{bubbles:true}));
    const canvas=document.createElement('canvas');canvas.width=32;canvas.height=32;const ctx=canvas.getContext('2d');
    ctx.clearRect(0,0,32,32);ctx.fillStyle='rgb(70,160,210)';ctx.beginPath();ctx.arc(16,16,12,0,Math.PI*2);ctx.fill();
    const blob=await new Promise(done=>canvas.toBlob(done,'image/png'));
    for(const id of ${JSON.stringify(count===1?['+Z']:['+Z','+X'])}){
      const input=document.querySelector('input[aria-label="'+id+' camera object PNG"]');
      const transfer=new DataTransfer();transfer.items.add(new File([blob],'synthetic-'+id+'.png',{type:'image/png'}));
      input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));
    }
    document.querySelector('button.primary').click();return true;
  })()`);
  await until(`document.querySelector('section.action-panel [role=status]')?.textContent?.includes('Quality GLB is ready')`,`${count} view GLB`);
  await evaluate(`document.querySelector('button.inspector-toggle').textContent.includes('Open') && document.querySelector('button.inspector-toggle').click()`);
  await until(`document.querySelector('app-object-glb-inspector [role=status]')?.textContent?.includes('GLB loaded')`,`${count} view render`);
  const summary=await evaluate(`document.querySelector('.result-summary')?.textContent`);
  const viewer=await evaluate(`({status:document.querySelector('app-object-glb-inspector [role=status]')?.textContent,stats:document.querySelector('app-object-glb-inspector .stats')?.textContent,canvas:!!document.querySelector('app-object-glb-inspector canvas')})`);
  await evaluate(`document.querySelector('app-object-glb-inspector canvas').scrollIntoView({block:'center'})`);
  await sleep(250);
  const screenshot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
  writeFileSync(resolve(`outputs/step-13/quality-${count}-view-browser.png`),Buffer.from(screenshot.data,'base64'));
  const memory=(await call('Performance.getMetrics')).metrics;
  report.results.push({views:count,summary,viewer,js_heap_used_bytes:memory.find(x=>x.name==='JSHeapUsedSize')?.value??null});
  await evaluate(`document.querySelector('button.inspector-toggle').click()`);
  await until(`document.querySelector('app-object-glb-inspector')===null`,'viewer close');
}
writeFileSync(resolve('outputs/step-13/quality-browser-synthetic-report.json'),JSON.stringify(report,null,2));
socket.close();
console.log(JSON.stringify(report,null,2));
