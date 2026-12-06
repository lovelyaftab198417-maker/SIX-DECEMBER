import {readFile,writeFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';
const wasmBytes=await readFile('web/public/object-geometry-wasm/object_geometry_wasm.wasm');
const bits=await readFile('outputs/step-06/confident-man-green-suit-bitpacked.bin');
const metadata=JSON.parse(await readFile('outputs/step-06/confident-man-green-suit-metadata.json','utf8'));
const mode=process.argv[2]||'original';
if(!['original','balanced','high_quality'].includes(mode))throw Error('Unknown quality mode');
const budgetMiB=Number(process.argv[3]||512);
if(!Number.isSafeInteger(budgetMiB)||budgetMiB<1)throw Error('Invalid memory budget');
const maxFaces=Number(process.argv[4]||4_000_000);
if(!Number.isSafeInteger(maxFaces)||maxFaces<1)throw Error('Invalid triangle limit');
const config={max_bytes:budgetMiB*1024*1024,max_vertices:2_000_000,max_faces:maxFaces,quality:mode};
const {instance}=await WebAssembly.instantiate(wasmBytes,{env:{geometry_progress:()=>1}}),wasm=instance.exports;
const encoder=new TextEncoder();
function put(data){const ptr=wasm.geometry_alloc(data.length);if(!ptr)throw Error('WASM allocation failed');
  new Uint8Array(wasm.memory.buffer,ptr,data.length).set(data);return ptr;}
function output(kind){const len=wasm.geometry_output_len(kind),ptr=wasm.geometry_output_ptr(kind);
  return new Uint8Array(wasm.memory.buffer,ptr,len);}
const inputs=[bits,encoder.encode(JSON.stringify(metadata)),encoder.encode(JSON.stringify(config))];
const ptrs=inputs.map(put),start=performance.now();
const code=wasm.geometry_run(ptrs[0],inputs[0].length,ptrs[1],inputs[1].length,ptrs[2],inputs[2].length);
const elapsedMs=performance.now()-start;
if(code!==0){const error=new TextDecoder().decode(output(4));
  if(maxFaces<584_972&&error.includes('triangle limit')){console.log(JSON.stringify({maxFaces,controlledRejection:error}));process.exit(0);}
  throw Error(error);}
const report=JSON.parse(new TextDecoder().decode(output(0)));
await writeFile(`outputs/step-07/confident-man-green-suit-${mode}-report.json`,JSON.stringify(report,null,2)+'\n');
if(mode==='original'){
  await writeFile('outputs/step-07/confident-man-green-suit-positions-f32le.bin',output(1));
  await writeFile('outputs/step-07/confident-man-green-suit-faces-u32le.bin',output(2));
  await writeFile('outputs/step-07/confident-man-green-suit-normals-f32le.bin',output(3));
}
const result={mode,budget_mib:budgetMiB,elapsed_ms:elapsedMs,wasm_linear_memory_bytes:wasm.memory.buffer.byteLength,
  output_bytes:[1,2,3].map(kind=>wasm.geometry_output_len(kind)),
  node_reported_maxrss:process.resourceUsage().maxRSS,vertices:report.vertices,faces:report.faces,
  valid:report.validation.valid,front_volume_projection_iou:report.front_volume_projection_iou};
for(let i=0;i<3;i++)wasm.geometry_dealloc(ptrs[i],inputs[i].length);
console.log(JSON.stringify(result,null,2));
