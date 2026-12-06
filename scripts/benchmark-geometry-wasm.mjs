import {readFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';
const wasmBytes=await readFile('web/public/object-geometry-wasm/object_geometry_wasm.wasm');
const bits=await readFile('outputs/step-07/source-volume-bits.bin');
const source=JSON.parse(await readFile('outputs/step-06/object-volume-report.json','utf8'));
const [height,width,depth]=source.shape_yxz;
const metadata={method:'single_view',axis_order:'YXZ',coordinate_system:'right_handed_x_right_y_up_z_depth_image_top_left',
  dimensions:[width,height,depth],bounds_min:[-1,-1,-1],bounds_max:[1,1,1],occupied:source.occupied,
  observed_views:['front'],inferred_geometry:true,observed_empty_voxels:0,inferred_occupied_voxels:source.occupied,
  unknown_voxels:0,reprojection:[],estimated_peak_bytes:0,elapsed_ms:0,limitations:[]};
const mode=process.argv[2]||'original';
if(!['original','balanced','high_quality'].includes(mode))throw Error('Unknown quality mode');
const budgetMiB=Number(process.argv[3]||512);
if(!Number.isSafeInteger(budgetMiB)||budgetMiB<1)throw Error('Invalid memory budget');
const config={max_bytes:budgetMiB*1024*1024,max_vertices:2_000_000,max_faces:4_000_000,quality:mode};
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
if(code!==0)throw Error(new TextDecoder().decode(output(4)));
const report=JSON.parse(new TextDecoder().decode(output(0)));
const result={mode,budget_mib:budgetMiB,elapsed_ms:elapsedMs,wasm_linear_memory_bytes:wasm.memory.buffer.byteLength,
  output_bytes:[1,2,3].map(kind=>wasm.geometry_output_len(kind)),
  node_reported_maxrss:process.resourceUsage().maxRSS,vertices:report.vertices,faces:report.faces,
  valid:report.validation.valid,front_volume_projection_iou:report.front_volume_projection_iou};
for(let i=0;i<3;i++)wasm.geometry_dealloc(ptrs[i],inputs[i].length);
console.log(JSON.stringify(result,null,2));
