import assert from 'node:assert/strict';
import { access, mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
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
  await evaluate("(()=>{const ram=document.querySelector('.studio-top-select');ram.value='8gb';ram.dispatchEvent(new Event('change',{bubbles:true}))})()");
  await pause(150);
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
  await evaluate(`(()=>{const post=Worker.prototype.postMessage;Worker.prototype.postMessage=function(m,...args){
if(m.step2Mask){const binary=m.step2Mask.binary.slice();window.results??=[];window.audit=null;this.addEventListener('message',e=>{if(e.data.type==='snapshot'){const map=e.data.map;let diff=0,fg=0;for(let i=0;i<map.length;i++){if(map[i])fg++;if(!!binary[i]!==!!map[i])diff++}window.audit={diff,fg,size:map.length,count:e.data.count};window.results.push(window.audit);window.map=map;window.meta=JSON.parse(e.data.metadata)}})}return post.call(this,m,...args)}})()`);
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

  const result=await evaluate(`(async()=>{
    const p=document.querySelector('.segment-panel'),q=s=>p.querySelector(s);
    const status=()=>q('[role=status]').innerText;
    const wait=async f=>{for(let n=0;n<300;n++){if(f())return;await new Promise(r=>setTimeout(r,50))}throw Error(status())};
    const click=label=>{const b=[...p.querySelectorAll('button')].find(b=>b.textContent.trim().startsWith(label));if(!b||b.disabled)throw Error(label+' '+status());b.click()};
    click('Segment all');
    await wait(()=>status().includes('Batch complete'));
    const batch=results.slice();
    const id=meta.find(m=>m.pixel_count>30).segment_id;
    const i=map.indexOf(id),c=q('canvas'),rect=c.getBoundingClientRect();
    c.dispatchEvent(new PointerEvent('pointerdown',{clientX:rect.left+(i%512+.5)*rect.width/512,clientY:rect.top+(Math.floor(i/512)+.5)*rect.height/768}));
    await wait(()=>p.innerText.includes('Selected segment: '+id));
    const edit=async label=>{let n=results.length;click(label);await wait(()=>results.length>n);await new Promise(r=>setTimeout(r,100))};
    await edit('Lock selected');
    click('Split selected');await wait(()=>status().includes('Unlock'));
    await edit('Unlock selected');
    await edit('Split selected');
    const split=map[i];if(split===id)throw Error('split');
    const target=q('input[min="1"]:not([max])');
    target.value=id;target.dispatchEvent(new Event('input',{bubbles:true}));
    await edit('Merge selected');
    if(map[i]!==id)throw Error('merge');
    await edit('Split selected');
    await edit('Paint selected');
    if(map[i]!==id)throw Error('paint');
    await edit('Undo edit');
    if(map[i]!==split)throw Error('undo');
    for(const value of ['batch-1','batch-6']){
      const select=q('select');select.value=value;select.dispatchEvent(new Event('change',{bubbles:true}));
      await new Promise(r=>setTimeout(r,120));await edit('Load selected');
    }
    if(map[i]!==split)throw Error('restore');
    return {batch,edits:results.length-6,errors:results.filter(r=>r.diff)};
  })()`);
  console.log(result);
  assert.deepEqual(result.batch.map(r=>r.fg),step2.map(r=>r.foreground));
  assert.equal(result.errors.length,0);
  if(process.argv.includes('--boundary')){
    await send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:profile});
    const report=await evaluate(`(async()=>{
      const p=document.querySelector('.boundary-panel');
      const status=()=>p.querySelector('[role=status]').textContent;
      const wait=async f=>{for(let i=0;i<600;i++){if(f())return;await new Promise(r=>setTimeout(r,100))}throw Error(status())};
      const click=label=>{
        const b=[...p.querySelectorAll('button')].find(b=>b.textContent.trim().startsWith(label));
        if(!b||b.disabled)throw Error(label+' '+status());b.click();
      };
      document.querySelectorAll('.studio-step')[3].click();
      await wait(()=>p.offsetWidth>0);
      click('Extract all');
      await wait(()=>!p.querySelector('button[disabled]')||[...p.querySelectorAll('button')].some(b=>b.textContent==='Cancel'&&!b.disabled));
      click('Cancel');
      await wait(()=>status().includes('cancelled'));
      click('Extract all');
      await wait(()=>/Batch complete|failed|mismatch|error/i.test(status()));
      const rows=[...p.querySelectorAll('[data-trace-result]')].map(el=>el.textContent);
      if(rows.length!==6)throw Error(status());
      click('Image 5');
      await wait(()=>status().includes('restored'));
      for(const label of ['Download JSON','Download SVG','Download preview']){
        click(label);await new Promise(r=>setTimeout(r,500));
      }
      return rows;
    })()`);
    console.log(report);
    assert(report.every(row=>row.includes('IoU 100.00%')));
    const exported=async name=>readFile(path.join(profile,'batch-5-object-boundaries'+name));
    const json=JSON.parse(await exported('.json'));
    assert.equal(json.width,512);assert.equal(json.height,768);
    assert(json.boundaries.length>0);
    assert.match(String(await exported('.svg')),/<svg/);
    const png=await exported('-preview.png');
    assert.equal(png.readUInt32BE(16),512);assert.equal(png.readUInt32BE(20),768);
    console.log('PASS cancel, restart, preview restore, JSON, SVG and PNG');
    if(process.argv.includes('--depth')){
      const depth=await evaluate(`(async()=>{
        const panel=document.querySelector('.depth-panel');
        if(${process.argv.includes('--python-depth')}){
          const mode=panel.querySelector('[data-depth-mode]');
          mode.value='python';
          mode.dispatchEvent(new Event('change',{bubbles:true}));
        }
        const button=panel.querySelector('[data-depth-all]');
        const status=()=>panel.querySelector('[role=status]').textContent;
        const wait=async f=>{for(let i=0;i<300;i++){if(f())return;await new Promise(r=>setTimeout(r,100))}throw Error(status())};
        const post=Worker.prototype.postMessage, checks=[];
        Worker.prototype.postMessage=function(m,...args){
          if(m.type==='run'&&m.sourceWidth){
            const input=JSON.parse(m.boundaryJson);
            checks.push([input.width,input.height,input.boundaries.length,m.segmentMap.length,m.maxBytes,m.mode]);
          }
          return post.call(this,m,...args);
        };
        document.querySelectorAll('.studio-step')[4].click();
        await wait(()=>button&&!button.disabled);
        const cancel=[...panel.querySelectorAll('button')].find(b=>b.textContent==='Cancel');
        button.click();await wait(()=>!cancel.disabled);cancel.click();
        await wait(()=>!button.disabled);checks.length=0;
        button.click();await wait(()=>status().includes('Batch complete'));
        return {checks,rows:[...panel.querySelectorAll('[data-depth-result]')].map(e=>e.textContent).sort()};
      })()`);
      console.log(depth);
      assert.equal(depth.checks.length,6);
      if(process.argv.includes('--python-depth'))assert(depth.checks.every(row=>row[5]==='python'));
      depth.checks.forEach(([w,h,count,n,budget],i)=>{
        assert.deepEqual([w,h,n,budget],[512,768,393216,256000000]);
        assert(report[i].includes(count+' boundaries'));
      });
      assert.deepEqual(depth.rows.map(row=>Number(row.match(/(\d+) valid pixels/)[1])),step2.map(r=>r.foreground));
    }
    if(process.argv.includes('--volume')){
      const volume=await evaluate(`(async()=>{
        document.querySelectorAll('.studio-step')[5].click();
        const panel=document.querySelector('.volume-panel');
        const button=panel.querySelector('[data-volume-all]');
        const wait=async f=>{for(let i=0;i<900;i++){if(f())return;await new Promise(r=>setTimeout(r,100))}throw Error(panel.innerText)};
        button.click();
        await wait(()=>button.disabled);
        [...panel.querySelectorAll('button')].find(b=>b.textContent.trim()==='Cancel').click();
        await wait(()=>!button.disabled);
        panel.querySelector('[data-review-volume]').click();
        await wait(()=>panel.querySelector('[data-volume-advice]'));
        const advice=panel.querySelector('[data-volume-advice]').textContent;
        if(!advice.includes('Compare 6 independent volumes'))throw Error(advice);
        const details=panel.querySelector('fieldset details');
        details.open=true;
        const input=details.querySelector('input');
        input.value='Green coat rear view';
        input.dispatchEvent(new Event('input',{bubbles:true}));
        await wait(()=>!details.querySelector('button').disabled);
        const original=window.fetch;
        let payload;
        window.fetch=async(url,opts)=>{
          if(url!=='/api/lab/generate-image')throw Error('Unexpected endpoint');
          payload=JSON.parse(opts.body);
          return Response.json({generated:true,b64_png:document.createElement('canvas').toDataURL().split(',')[1]});
        };
        try{
          details.querySelector('button').click();
          await wait(()=>details.querySelector('a'));
          if(payload.prompt!==input.value||Object.keys(payload).length!==2)throw Error('Unexpected reference payload');
        }finally{window.fetch=original}
        panel.querySelector('[data-apply-volume]').click();
        await wait(()=>button.disabled);
        await wait(()=>!button.disabled);
        return {rows:[...panel.querySelectorAll('[data-volume-row]')].map(e=>e.textContent),
          selected:panel.querySelector('.depth-source').value,
          previews:panel.querySelectorAll('.volume-previews canvas').length,
          details:panel.innerText.slice(-950)};
      })()`);
      console.log(volume);
      assert.equal(volume.rows.length,6);
      assert.equal(new Set(volume.rows.map(r=>r.split(' · ')[0])).size,6);
      assert(volume.rows.at(-1).startsWith(volume.selected+' · '));
      assert.equal(volume.previews,6);
      assert(volume.details.includes('256 × 384 × 128'));
      if(process.argv.includes('--geometry')){
        const mesh=await evaluate(`(async()=>{
          document.querySelectorAll('.studio-step')[6].click();
          const run=document.querySelector('[data-generate-mesh]'), panel=run.closest('section');
          const sleep=ms=>new Promise(r=>setTimeout(r,ms));
          const wait=async f=>{for(let i=0;i<900;i++){if(f())return;await sleep(100)}throw Error(panel.innerText)};
          const budget=panel.querySelector('input[type=number]');
          if(budget.value!=='256')throw Error('Unexpected budget '+budget.value);
          run.click();await wait(()=>run.disabled);
          run.nextElementSibling.click();await wait(()=>!run.disabled);
          run.click();await wait(()=>run.disabled);await wait(()=>!run.disabled);
          await sleep(400);
          const canvas=panel.querySelector('canvas');
          if(!canvas)return {summary:panel.innerText};
          const solid=canvas.toDataURL();
          const mode=panel.querySelectorAll('select')[1];
          mode.value='wireframe';mode.dispatchEvent(new Event('change',{bubbles:true}));
          await sleep(250);
          const changed=solid!==canvas.toDataURL();
          const original=HTMLAnchorElement.prototype.click;
          let url;
          HTMLAnchorElement.prototype.click=function(){url=this.href};
          try{[...panel.querySelectorAll('button')].find(b=>b.textContent.includes('Download 3D')).click()}
          finally{HTMLAnchorElement.prototype.click=original}
          const ply=url?await (await fetch(url)).blob():null;
          const summary=panel.innerText.slice(0,900);
          let uv;
          if(${process.argv.includes('--uv')}){
            document.querySelectorAll('.studio-step')[7].click();
            const stage=document.querySelector('.uv-panel');
            const bake=stage.querySelector('.bake');
            await sleep(100);
            bake.click();await wait(()=>bake.disabled);
            bake.nextElementSibling.click();await wait(()=>!bake.disabled);
            bake.click();await wait(()=>bake.disabled);
            await wait(()=>!bake.disabled);
            if(!stage.querySelector('.atlas-preview'))throw Error(stage.innerText);
            await wait(()=>stage.querySelector('.preview-grid select')||stage.innerText.includes('unavailable'));
            const links={};
            HTMLAnchorElement.prototype.click=function(){links[this.download]=fetch(this.href).then(r=>r.blob())};
            try{
              for(const b of stage.querySelectorAll('button'))if(b.textContent.startsWith('Download'))b.click();
            }finally{HTMLAnchorElement.prototype.click=original}
            const report=JSON.parse(await (await links['object-step08-report.json']).text());
            const image=await createImageBitmap(await links['object-step08-atlas.png']);
            uv={faces:report.face_count,projected:report.projected_faces,missing:report.unobserved_faces,
              size:[image.width,image.height],tile:report.tile_size,overlap:report.overlap_cells,
              degenerate:report.degenerate_uv_faces,integrity:report.integrity,
              bytes:(await links['object-step08-uv-f32le.bin']).size,
              status:stage.querySelector('[role=status]').textContent};
            image.close();
            if(${process.argv.includes('--surface')}){
              const step=n=>document.querySelectorAll('.studio-step')[n-1].click();
              const preview=stage.querySelector('.uv-canvas');
              preview.style.cssText='width:1200px;height:1200px;max-width:none;max-height:none';
              await wait(()=>preview.width>=1200);
              const before=preview.toDataURL();
              step(9);await wait(()=>stage.querySelector('[data-refined]'));
              const refined=preview.toDataURL();
              if(refined===before)throw Error('Refinement not visible');
              step(10);await wait(()=>stage.querySelector('[data-optimized]'));
              if(preview.toDataURL()!==refined)throw Error('Optimization changed preview');
              uv.surface=stage.querySelector('[data-refined]').textContent+' '+stage.querySelector('[data-optimized]').textContent;
              uv.finalPreview=refined.split(',')[1];
              let output;
              HTMLAnchorElement.prototype.click=function(){output=fetch(this.href).then(r=>r.blob())};
              try{stage.querySelector('[data-compact-ply]').click()}finally{HTMLAnchorElement.prototype.click=original}
              const file=await output;
              const header=(await file.slice(0,512).text()).split('end_header')[0]+'end_header'+String.fromCharCode(10);
              const vertices=Number(header.split('element vertex ')[1].split(String.fromCharCode(10))[0]);
              const buf=new DataView(await file.arrayBuffer());
              const coords=new Float32Array(await (await links['object-step08-uv-f32le.bin']).arrayBuffer());
              let cursor=header.length+vertices*12;
              for(let i=0;i<uv.faces;i++){
                if(buf.getUint8(cursor++)!==3)throw Error('Invalid face');
                for(let j=0;j<3;j++,cursor+=4)if(buf.getUint32(cursor,true)>=vertices)throw Error('Index overflow');
                if(buf.getUint8(cursor++)!==6)throw Error('Invalid UV list');
                for(let j=0;j<6;j++,cursor+=4)if(buf.getFloat32(cursor,true)!==coords[6*i+j])throw Error('Changed UV');
              }
              if(cursor!==file.size)throw Error('PLY length mismatch');
              uv.plyBytes=file.size;
              window.surfaceFiles=[file,await links['object-step08-atlas.png']];
              if(${process.argv.includes('--finish')}){
                step(11);
                const finish=document.querySelector('[data-finish]');
                for(let n=0;n<1200&&!finish.querySelector('.preview-grid select');n++)await sleep(100);
                const canvas=finish.querySelector('canvas');
                if(!canvas)throw Error(finish.innerText);
                canvas.style.cssText='width:1200px;height:1200px;max-width:none;max-height:none';
                await wait(()=>canvas.width>=1200);
                const mapped=canvas.toDataURL();
                const files={};
                HTMLAnchorElement.prototype.click=function(){files[this.download]=fetch(this.href).then(r=>r.blob())};
                try{
                  for(const b of finish.querySelectorAll('button'))if(b.textContent.startsWith('Download'))b.click();
                  const report=JSON.parse(await (await files['object-step11-report.json']).text());
                  uv.finish={projected:report.projected_faces,missing:report.unobserved_faces,estimates:report.estimated_preview};
                  if(report.face_count!==uv.faces||report.overlap_cells||report.degenerate_uv_faces)throw Error('Bad final atlas');
                  const estimate=finish.querySelector('.show-estimates');
                  if(estimate){
                    estimate.click();await sleep(150);await wait(()=>!estimate.disabled);
                    if(!estimate.checked||canvas.toDataURL()===mapped)throw Error('Estimate did not affect preview '+finish.innerText);
                  }
                  const flat=canvas.toDataURL();
                  step(12);await wait(()=>finish.querySelector('[data-render-png]'));
                  await sleep(300);
                  if(canvas.toDataURL()===flat)throw Error('Lighting unchanged');
                  finish.querySelector('[data-render-png]').click();
                  const png=await files[Object.keys(files).find(key=>key.startsWith('step12-'))];
                  if(!png||png.size<20000)throw Error('Empty render');
                  window.surfaceFiles.push(png,await files['object-step11-atlas.png'],await files['object-step11-report.json']);
                  if(estimate)window.surfaceFiles.push(await files['object-step11-estimated-atlas.png']);
                  if(${process.argv.includes('--final')}){
                    step(13);
                    const panel=document.querySelector('.action-panel');
                    for(let i=0;i<250&&!panel.querySelector('a.download');i++)await sleep(100);
                    const link=panel.querySelector('a.download');
                    if(!link)throw Error(panel.innerText);
                    const glb=await (await fetch(link.href)).blob();
                    window.surfaceFiles.push(glb);
                    uv.glbBytes=glb.size;
                  }
                }finally{HTMLAnchorElement.prototype.click=original}
              }
              step(8);await wait(()=>!stage.querySelector('[data-refined]'));
              if(preview.toDataURL()!==before)throw Error('Original preview changed');
            }
            if(${process.argv.includes('--save-preview')}){
              const preview=stage.querySelector('.uv-canvas');
              preview.style.cssText='width:1440px;height:1440px;max-width:none;max-height:none';
              await wait(()=>preview.width>=1440);
              await sleep(500);
              uv.png=preview.toDataURL('image/png').split(',')[1];
            }
            document.querySelectorAll('.studio-step')[6].click();await sleep(100);
          }
          budget.value='257';budget.dispatchEvent(new Event('input',{bubbles:true}));
          budget.dispatchEvent(new Event('change',{bubbles:true}));await sleep(100);
          run.click();await sleep(100);
          return {summary,changed,uv,bytes:ply?.size,header:await ply?.slice(0,32).text(),
            rejected:!panel.querySelector('canvas')&&panel.innerText.includes('up to 256')};
        })()`);
        if(mesh.uv?.finalPreview){
          const dir='outputs/step-10/green-coat';
          await mkdir(dir,{recursive:true});
          await writeFile(dir+'/front.png',Buffer.from(mesh.uv.finalPreview,'base64'));
          delete mesh.uv.finalPreview;
          const names=['object-step10.ply','object-step08-atlas.png'];
          if(mesh.uv.finish){
            console.log(mesh.uv.finish);
            await mkdir('outputs/step-12/green-coat',{recursive:true});
            names.push('front.png','object-step11-atlas.png','object-step11-report.json');
            if(mesh.uv.finish.estimates?.inferred_faces)names.push('object-step11-estimated-atlas.png');
            if(mesh.uv.glbBytes)names.push('green-coat.glb');
          }
          for(const [i,name] of names.entries()){
            const size=await evaluate('window.surfaceFiles['+i+'].size');
            for(let offset=0;offset<size;offset+=2097152){
              const b64=await evaluate(`new Promise(resolve=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.readAsDataURL(window.surfaceFiles[${i}].slice(${offset},${offset+2097152}))})`);
              await writeFile((i<2?dir:'outputs/step-12/green-coat')+'/'+name,Buffer.from(b64,'base64'),{flag:offset?'a':'w'});
            }
          }
          console.log(mesh.uv);
        }
        if(mesh.uv?.png){
          await mkdir('outputs/step-08',{recursive:true});
          await writeFile('outputs/step-08/green-coat-step08-front.png',Buffer.from(mesh.uv.png,'base64'));
          delete mesh.uv.png;
        }
        console.log(mesh);
        assert.match(mesh.summary,/Validation: PASS/);
        if(process.argv.includes('--uv')){
          const u=mesh.uv;
          assert.equal(u.status,'UV atlas ready.');
          assert.equal(u.bytes,u.faces*24);
          assert.equal(u.projected+u.missing,u.faces);
          assert.equal(u.overlap+u.degenerate+u.integrity.out_of_bounds_uv_corners,0);
          assert.equal(await evaluate("document.querySelector('.atlas-preview')===null"),true);
        }
        assert(mesh.changed&&mesh.rejected&&mesh.header.startsWith('ply')&&mesh.bytes>1000);
      }
    }
    await evaluate("document.querySelectorAll('.studio-step')[2].click()");
    await pause(200);
    await evaluate("[...document.querySelectorAll('.segment-panel button')].find(b=>b.textContent.includes('Undo edit')).click()");
    for(let n=0;n<100;n++){
      if(await evaluate("document.querySelectorAll('[data-trace-result]').length===5"))break;
      await pause(100);
    }
    assert.deepEqual(await evaluate("[...document.querySelectorAll('[data-trace-result]')].map(e=>e.textContent.split(' · ')[0])"),
      ['Image 1','Image 2','Image 3','Image 4','Image 5']);
    console.log('PASS Step 3 undo invalidated only image 6');
  }
} finally {
  ws?.close();
  chrome.kill();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
