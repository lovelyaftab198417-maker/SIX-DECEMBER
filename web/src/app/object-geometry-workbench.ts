import {Component,ElementRef,Input,OnChanges,OnDestroy,SimpleChanges,ViewChild,inject,signal} from '@angular/core';
import {FormsModule} from '@angular/forms';
import {ObjectVolumeState} from './object-volume-state';
import {MeshViewMode,ObjectGeometryViewer} from './object-geometry-viewer';
import {RAM_LIMITS,resolveRamProfile,type RamProfile} from './ram-profile';

type GeometryReport={vertices:number;faces:number;processing_ms:number;estimated_peak_bytes:number;
  inferred_faces:number;observed_faces:number;validation:{valid:boolean;watertight:boolean;consistent_winding:boolean;
  nonmanifold_edges:number;nonmanifold_vertices:number;boundary_edges:number;connected_components:number;signed_volume:number}};

@Component({selector:'app-object-geometry-workbench',imports:[FormsModule],template:`
<section class="geometry-panel" aria-labelledby="geometry-title">
  <p>STEP 07 · LOCAL WASM</p><h2 id="geometry-title">Object 3D Geometry Engine</h2>
  <p>Builds a rotatable 3D mesh model from the Step 06 volume. Export the model as binary PLY; material and texture follow in later steps.</p>
  <div class="geometry-controls">
    <label>Memory budget MiB <input type="number" min="32" max="2048" [(ngModel)]="budgetMiB" /></label>
    <label>Max vertices <input type="number" min="3" [(ngModel)]="maxVertices" /></label>
    <label>Max triangles <input type="number" min="1" [(ngModel)]="maxFaces" /></label>
    <label>Quality <select [(ngModel)]="quality"><option value="original">Original</option><option value="balanced">Balanced</option><option value="high_quality">High Quality</option></select></label>
  </div>
  <p>For a saved Step 06 result, load both exported files:</p>
  <div class="geometry-controls">
    <label>Bit-packed volume <input type="file" accept=".bin" (change)="chooseBits($event)" /></label>
    <label>Volume metadata JSON <input type="file" accept=".json,application/json" (change)="chooseMetadata($event)" /></label>
  </div>
  <button type="button" [disabled]="busy()" (click)="generate()">Generate 3D Geometry</button>
  <button type="button" [disabled]="!busy()" (click)="cancel()">Cancel processing</button>
  <p role="status">{{status()}}</p>
  @if (report()) {
    <button type="button" (click)="downloadPly()" [disabled]="!report()!.validation.valid">Download 3D model (.ply)</button>
    <p>{{report()!.vertices}} vertices · {{report()!.faces}} triangles · {{elapsedMs().toFixed(1)}} ms WASM call ·
      {{report()!.estimated_peak_bytes}} B estimated peak geometry memory · {{wasmLinearBytes()}} B browser WASM linear memory</p>
    <p>Validation: {{report()!.validation.valid ? 'PASS' : 'FAIL'}} · Watertight: {{report()!.validation.watertight}} ·
      Winding: {{report()!.validation.consistent_winding}} · Components: {{report()!.validation.connected_components}} ·
      Boundary edges: {{report()!.validation.boundary_edges}} · Non-manifold edges/vertices:
      {{report()!.validation.nonmanifold_edges}}/{{report()!.validation.nonmanifold_vertices}}</p>
    <p>Inferred faces: {{report()!.inferred_faces}} · Observed faces: {{report()!.observed_faces}} · Signed volume:
      {{report()!.validation.signed_volume.toFixed(5)}} arbitrary³</p>
    <div class="geometry-controls"><label>View <select [(ngModel)]="viewMode" (change)="render()">
      <option value="solid">Solid</option><option value="wireframe">Full wireframe</option><option value="overlay">Solid + wireframe</option>
      <option value="adaptive">Adaptive detail</option><option value="region">Selected region</option></select></label>
      <label>Shading <select [(ngModel)]="shading" (change)="render()"><option value="smooth">Smooth</option><option value="flat">Flat</option></select></label>
      <label><input type="checkbox" [(ngModel)]="showNormals" (change)="render()" /> Show sampled surface normals</label></div>
    <div class="view-buttons">@for (direction of directions; track direction) {
      <button type="button" (click)="setView(direction)">{{direction}}</button>
    }<button type="button" (click)="selectRegion=true">Drag to select wireframe region</button></div>
    <canvas #viewer class="geometry-canvas" (pointerdown)="pointerDown($event)" (pointermove)="pointerMove($event)"
      (pointerup)="pointerUp($event)" (pointerleave)="pointerUp()" (wheel)="wheel($event)"></canvas>
    <p>Drag to rotate · Shift+drag to pan · scroll to zoom. Full wireframe uses all mesh edges. Adaptive detail shows a central region, then all edges when zoomed in. Select a region by dragging on the canvas.</p>
  }
</section>`,styles:[`.geometry-panel{border:1px solid #dce1ee;border-radius:16px;padding:24px;margin:18px 0;background:#ffffff;color:#172033;box-shadow:0 4px 16px #2037780d}
.geometry-panel p{color:#5b6478}.geometry-controls{display:flex;flex-wrap:wrap;gap:16px;margin:16px 0}.geometry-panel label{display:grid;gap:6px}
.geometry-panel input,.geometry-panel select{background:#ffffff;color:#172033;border:1px solid #dce1ee;padding:6px;max-width:100%}
.geometry-panel button{margin:8px 8px 8px 0;padding:8px;background:linear-gradient(135deg,#ffad42,#e65a00);color:#fff;border:0;border-radius:8px;font-weight:700;cursor:pointer}.geometry-canvas{width:100%;height:480px;background:#eef0fa;touch-action:none;cursor:grab}
.view-buttons{display:flex;flex-wrap:wrap;gap:5px}`]})
export class ObjectGeometryWorkbench implements OnChanges,OnDestroy {
  private readonly volumeState=inject(ObjectVolumeState);
  @Input() ramProfile: RamProfile = 'auto';
  @ViewChild('viewer') private canvas?:ElementRef<HTMLCanvasElement>;
  protected budgetMiB=512;protected maxVertices=2_000_000;protected maxFaces=4_000_000;
  protected quality:'original'|'balanced'|'high_quality'='original';protected shading:'smooth'|'flat'='smooth';
  protected busy=signal(false);protected status=signal('Generate a Step 06 volume first or load its two exported files.');
  protected report=signal<GeometryReport|null>(null);protected elapsedMs=signal(0);protected wasmLinearBytes=signal(0);
  protected viewMode:MeshViewMode='solid';protected showNormals=false;
  protected selectRegion=false;private region?:[number,number,number,number];private regionStart?:[number,number];
  protected readonly directions=['Front','Back','Left','Right','Top','Bottom'];
  private bitsFile?:File;private metadataFile?:File;private worker?:Worker;private viewer?:ObjectGeometryViewer;
  private vertices?:Float32Array;private faces?:Uint32Array;private normals?:Float32Array;
  private yaw=0;private pitch=0;private zoom=1;private pan:[number,number]=[0,0];
  ngOnChanges(changes:SimpleChanges):void{if(changes['ramProfile']&&!changes['ramProfile'].firstChange){const limits=RAM_LIMITS[resolveRamProfile(this.ramProfile)];this.budgetMiB=Math.min(this.budgetMiB,limits.volumeBudgetMiB*2);this.report.set(null);this.status.set('RAM profile changed. Geometry budget was safely clamped.');}}
  private dragging=false;private dragPan=false;private lastX=0;private lastY=0;
  protected chooseBits(event:Event):void{this.bitsFile=(event.target as HTMLInputElement).files?.[0];}
  protected chooseMetadata(event:Event):void{this.metadataFile=(event.target as HTMLInputElement).files?.[0];}
  protected async generate():Promise<void>{if(this.busy())return;try{
    if(![this.budgetMiB,this.maxVertices,this.maxFaces].every(Number.isInteger)||this.budgetMiB<32||this.maxVertices<3||this.maxFaces<1)
      throw Error('Invalid memory or mesh limits.');
    let volume=this.volumeState.current();if(this.bitsFile||this.metadataFile){if(!this.bitsFile||!this.metadataFile)
      throw Error('Load both bit-packed volume and matching metadata JSON.');
      if(this.bitsFile.size>32*1024*1024||this.metadataFile.size>1024*1024)throw Error('Volume files exceed local limits.');
      volume={bits:new Uint8Array(await this.bitsFile.arrayBuffer()),metadata:await this.metadataFile.text()};}
    if(!volume)throw Error('No Step 06 volume is available.');
    const metadata=JSON.parse(volume.metadata) as {dimensions:number[]};const [x,y,z]=metadata.dimensions;
    if(!Array.isArray(metadata.dimensions)||metadata.dimensions.length!==3||![x,y,z].every(Number.isSafeInteger)||[x,y,z].some(value=>value<1||value>2048))throw Error('Volume metadata dimensions are invalid.');
    const voxelCount=x*y*z;if(!Number.isSafeInteger(voxelCount)||volume.bits.length!==Math.ceil(voxelCount/8))throw Error('Bit-packed volume does not match metadata dimensions.');
    const config={max_bytes:this.budgetMiB*1048576,max_vertices:this.maxVertices,max_faces:this.maxFaces,quality:this.quality};
    this.busy.set(true);this.report.set(null);this.status.set('Geometry processing locally…');
    this.worker=new Worker(new URL('./object-geometry.worker',import.meta.url),{type:'module'});
    this.worker.onmessage=(event:MessageEvent)=>{const data=event.data;
      if(data.type==='progress')this.status.set(`Geometry processing ${data.percent}%`);
      else if(data.type==='error'){this.status.set(data.message);this.cancel(false);}
      else if(data.type==='result'){this.vertices=data.vertices;this.faces=data.faces;this.normals=data.normals;
        const report=JSON.parse(data.report) as GeometryReport;
        const finite=(values:Float32Array)=>values.every(Number.isFinite);
        const validArrays=!!this.vertices&&!!this.faces&&!!this.normals&&this.vertices.length===report.vertices*3&&this.faces.length===report.faces*3&&this.normals.length===this.vertices.length&&finite(this.vertices)&&finite(this.normals)&&Array.from(this.faces).every(index=>index<report.vertices);
        if(!validArrays||report.vertices<3||report.faces<1){this.status.set('Geometry output failed mesh array validation.');this.cancel(false);return;}
        this.report.set(report);this.elapsedMs.set(data.elapsedMs);this.wasmLinearBytes.set(data.wasmLinearBytes);
        this.status.set(this.report()!.validation.valid?'3D model ready; Mesh validation PASS.':'Mesh validation FAIL; inspect report.');
        this.cancel(false);setTimeout(()=>this.initializeViewer(),0);}};
    this.worker.postMessage({type:'run',bits:volume.bits,metadata:volume.metadata,config:JSON.stringify(config)});
  }catch(error){this.status.set(String(error));this.busy.set(false);}}
  protected cancel(user=true):void{this.worker?.terminate();this.worker=undefined;this.busy.set(false);if(user)this.status.set('Geometry processing cancelled.');}
  private initializeViewer():void{if(!this.canvas||!this.vertices||!this.faces||!this.normals)return;
    try{this.viewer?.dispose();this.viewer=new ObjectGeometryViewer(this.canvas.nativeElement);
      this.viewer.setMesh(this.vertices,this.faces,this.normals);this.render();}
    catch(error){this.status.set(`Mesh generated, preview unavailable: ${String(error)}`);}}
  protected render():void{this.viewer?.render(this.viewMode,this.showNormals,this.yaw,this.pitch,this.zoom,this.pan,this.shading,this.region);}
  protected setView(direction:string):void{const views:Record<string,[number,number]>={Front:[0,0],Back:[Math.PI,0],Left:[-Math.PI/2,0],
    Right:[Math.PI/2,0],Top:[0,-Math.PI/2],Bottom:[0,Math.PI/2]};[this.yaw,this.pitch]=views[direction];this.render();}
  protected downloadPly():void{if(!this.vertices||!this.faces||!this.normals||!this.report()?.validation.valid)return;
    const vertexCount=this.vertices.length/3,faceCount=this.faces.length/3;
    const header=new TextEncoder().encode(`ply\nformat binary_little_endian 1.0\ncomment Step 07 inferred geometry\nelement vertex ${vertexCount}\nproperty float x\nproperty float y\nproperty float z\nproperty float nx\nproperty float ny\nproperty float nz\nelement face ${faceCount}\nproperty list uchar uint vertex_indices\nend_header\n`);
    const bytes=new Uint8Array(header.length+vertexCount*24+faceCount*13),view=new DataView(bytes.buffer);bytes.set(header);
    let offset=header.length;
    for(let i=0;i<this.vertices.length;i+=3){for(let axis=0;axis<3;axis++)view.setFloat32(offset+axis*4,this.vertices[i+axis],true);
      for(let axis=0;axis<3;axis++)view.setFloat32(offset+12+axis*4,this.normals[i+axis],true);offset+=24;}
    for(let i=0;i<this.faces.length;i+=3){view.setUint8(offset,3);for(let axis=0;axis<3;axis++)view.setUint32(offset+1+axis*4,this.faces[i+axis],true);offset+=13;}
    const url=URL.createObjectURL(new Blob([bytes],{type:'application/octet-stream'})),link=document.createElement('a');
    link.href=url;link.download='object-step07-model.ply';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  protected pointerDown(event:PointerEvent):void{this.dragging=true;this.dragPan=event.shiftKey;this.lastX=event.clientX;this.lastY=event.clientY;
    if(this.selectRegion){const rect=(event.target as HTMLCanvasElement).getBoundingClientRect();
      this.regionStart=[event.clientX-rect.left,event.clientY-rect.top];}
    (event.target as HTMLCanvasElement).setPointerCapture(event.pointerId);}
  protected pointerMove(event:PointerEvent):void{if(!this.dragging)return;
    if(this.regionStart){const rect=(event.target as HTMLCanvasElement).getBoundingClientRect();
      const x=event.clientX-rect.left,y=event.clientY-rect.top;
      this.region=[Math.min(x,this.regionStart[0]),Math.min(y,this.regionStart[1]),Math.abs(x-this.regionStart[0]),Math.abs(y-this.regionStart[1])];
      this.viewMode='region';this.render();return;}
    const dx=event.clientX-this.lastX,dy=event.clientY-this.lastY;
    this.lastX=event.clientX;this.lastY=event.clientY;if(this.dragPan){this.pan=[this.pan[0]+dx*.003,this.pan[1]-dy*.003];}
    else{this.yaw+=dx*.01;this.pitch=Math.max(-Math.PI/2,Math.min(Math.PI/2,this.pitch+dy*.01));}this.render();}
  protected pointerUp(_event?:PointerEvent):void{this.dragging=false;if(this.regionStart){this.regionStart=undefined;this.selectRegion=false;this.render();}}
  protected wheel(event:WheelEvent):void{event.preventDefault();this.zoom=Math.max(.25,Math.min(8,this.zoom*Math.exp(-event.deltaY*.001)));this.render();}
  ngOnDestroy():void{this.cancel(false);this.viewer?.dispose();}
}
