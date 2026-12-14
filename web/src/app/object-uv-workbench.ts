import {afterNextRender,Component,ElementRef,inject,Injector,Input,OnChanges,OnDestroy,SimpleChanges,ViewChild,signal} from '@angular/core';
import {FormsModule} from '@angular/forms';
import {RAM_LIMITS,resolveRamProfile,type RamProfile} from './ram-profile';

type UvReport={geometry_fingerprint:number;face_count:number;atlas_size:[number,number];atlas_bytes:number;
  projected_faces:number;unobserved_faces:number;seam_edges:number;overlap_cells:number;degenerate_uv_faces:number;
  maximum_area_distortion:number;maximum_shape_stretch_ratio:number;visibility_buffer_bytes:number;
  visible_texels:number;occluded_texels:number;limitations:string[]};
type UvView={id:string;image?:File;projection?:File};
type ProjectionJson={projection:{horizontal:number[];vertical:number[];outward:number[];
  horizontal_range:number[];vertical_range:number[]}};

@Component({selector:'app-object-uv-workbench',imports:[FormsModule],template:`
<section class="uv-panel" aria-labelledby="uv-title">
  <p>STEP 08 · LOCAL WASM</p><h2 id="uv-title">Object UV &amp; Texture Atlas Engine</h2>
  <p>Builds a per-face UV atlas and bakes texture from calibrated source views. Load a Step 07 mesh export plus one or more source images with their projection JSON.</p>
  <div class="uv-controls">
    <label>Vertex positions .bin <input type="file" accept=".bin" (change)="chooseMesh('positions',$event)" /></label>
    <label>Face indices .bin <input type="file" accept=".bin" (change)="chooseMesh('faces',$event)" /></label>
  </div>
  @for (view of views(); track $index) {
    <fieldset class="uv-view">
      <legend>View {{$index+1}}</legend>
      <div class="uv-controls">
        <label>View id <input type="text" [(ngModel)]="view.id" /></label>
        <label>Texture image (PNG) <input type="file" accept="image/png" (change)="chooseImage($index,$event)" /></label>
        <label>Projection JSON <input type="file" accept=".json,application/json" (change)="chooseProjection($index,$event)" /></label>
        <button type="button" (click)="removeView($index)" [disabled]="views().length<=1">Remove</button>
      </div>
    </fieldset>
  }
  <button type="button" (click)="addView()">Add view</button>
  <div class="uv-controls">
    <label>Tile size <input type="number" min="2" max="64" [(ngModel)]="tileSize" /></label>
    <label>Atlas budget MiB <input type="number" min="1" max="512" [(ngModel)]="atlasMiB" /></label>
  </div>
  <p>Each projection JSON contains a <code>projection</code> object with horizontal, vertical, outward axes plus horizontal_range and vertical_range — the same fields as a service view projection.</p>
  <button type="button" [disabled]="busy()" (click)="generate()">Generate UV Atlas</button>
  <p role="status">{{status()}}</p>
  @if (report()) {
    <p>{{report()!.face_count}} faces · Atlas {{report()!.atlas_size[0]}}x{{report()!.atlas_size[1]}} ·
      Projected {{report()!.projected_faces}} · Unobserved {{report()!.unobserved_faces}} ·
      Seam edges {{report()!.seam_edges}} · Overlap cells {{report()!.overlap_cells}} ·
      Visible texels {{report()!.visible_texels}} · {{elapsedMs().toFixed(1)}} ms WASM ·
      {{wasmLinearBytes()}} B WASM memory</p>
    <p>Max area distortion {{report()!.maximum_area_distortion.toFixed(4)}} ·
      Max shape stretch {{report()!.maximum_shape_stretch_ratio.toFixed(4)}} ·
      Islands {{islandCount()}}</p>
    @for (limit of report()!.limitations; track limit) { <p class="limit">{{limit}}</p> }
    @if (atlasUrl()) {
      <p><img [src]="atlasUrl()" alt="Generated UV atlas" class="atlas-preview" /></p>
      <button type="button" (click)="downloadAtlas()">Download atlas PNG</button>
    }
    @if (previewReady()) {
      <div class="uv-controls"><label>Mesh view
        <select [(ngModel)]="previewView" (change)="renderPreview()">
          <option value="front">Front</option><option value="right">Right</option><option value="back">Back</option>
          <option value="top">Top</option>
        </select></label></div>
      <p class="limit">Textured preview uses the generated UVs and atlas; drag is not supported — pick a view above.</p>
    }
    <canvas #preview class="uv-canvas" [hidden]="!previewReady()"></canvas>
  }
</section>`,styles:[`.uv-panel{border:1px solid #dce1ee;border-radius:16px;padding:24px;margin:18px 0;background:#ffffff;color:#172033;box-shadow:0 4px 16px #2037780d}
.uv-panel p{color:#5b6478}.uv-controls{display:flex;flex-wrap:wrap;gap:16px;margin:16px 0;align-items:end}.uv-panel label{display:grid;gap:6px}
.uv-panel input,.uv-panel select{background:#ffffff;color:#172033;border:1px solid #dce1ee;padding:6px;max-width:100%}
.uv-panel button{margin:8px 8px 8px 0;padding:8px;background:linear-gradient(135deg,#ffad42,#e65a00);color:#fff;border:0;border-radius:8px;font-weight:700;cursor:pointer}.uv-view{border:1px solid #dce1ee;border-radius:10px;margin:10px 0;padding:10px}
.atlas-preview{max-width:100%;image-rendering:pixelated;border:1px solid #dce1ee}
.uv-canvas{width:100%;height:420px;background:#eef0fa;border-radius:12px;display:block}
.uv-canvas[hidden]{display:none}
.limit{color:#e65a00!important}code{color:#203778}`]})
export class ObjectUvWorkbench implements OnChanges,OnDestroy {
  @Input() ramProfile: RamProfile = 'auto';
  protected tileSize=8;protected atlasMiB=128;
  protected busy=signal(false);protected status=signal('Load a Step 07 mesh export, texture images and their projection JSON files.');
  protected report=signal<UvReport|null>(null);protected islandCount=signal(0);
  protected elapsedMs=signal(0);protected wasmLinearBytes=signal(0);protected atlasUrl=signal<string|null>(null);
  protected previewReady=signal(false);protected previewView:'front'|'right'|'back'|'top'='front';
  @ViewChild('preview') private previewCanvas?:ElementRef<HTMLCanvasElement>;
  private readonly injector=inject(Injector);
  protected views=signal<UvView[]>([{id:'front'}]);
  private positionsFile?:File;private facesFile?:File;
  private meshPositions?:ArrayBuffer;private meshFaces?:ArrayBuffer;private meshUvs?:Float32Array;
  private atlasPng?:Uint8Array;private previewScene?:{render(view:string):void;dispose():void};
  private worker?:Worker;private atlasObjectUrl?:string;
  ngOnChanges(changes:SimpleChanges):void{if(changes['ramProfile']&&!changes['ramProfile'].firstChange){const limits=RAM_LIMITS[resolveRamProfile(this.ramProfile)];this.atlasMiB=Math.min(this.atlasMiB,Math.max(1,limits.volumeBudgetMiB));this.clearPreview();this.report.set(null);this.status.set('RAM profile changed. Atlas budget was safely clamped.');}}
  protected chooseMesh(kind:'positions'|'faces',event:Event):void{
    const file=(event.target as HTMLInputElement).files?.[0];
    if(kind==='positions')this.positionsFile=file;else this.facesFile=file;}
  protected addView():void{this.views.update(v=>[...v,{id:`view${v.length+1}`}]);}
  protected removeView(index:number):void{this.views.update(v=>v.filter((_,i)=>i!==index));}
  protected chooseImage(index:number,event:Event):void{const file=(event.target as HTMLInputElement).files?.[0];
    this.views.update(v=>v.map((item,i)=>i===index?{...item,image:file}:item));}
  protected chooseProjection(index:number,event:Event):void{const file=(event.target as HTMLInputElement).files?.[0];
    this.views.update(v=>v.map((item,i)=>i===index?{...item,projection:file}:item));}
  private async decodeView(view:UvView):Promise<{meta:object;rgba:Uint8Array}>{
    if(!view.image||!view.projection)throw Error(`View "${view.id||'?'}" needs both an image and a projection JSON.`);
    const [bitmap,jsonText]=await Promise.all([createImageBitmap(view.image),view.projection.text()]);
    try{
      const parsed=JSON.parse(jsonText) as ProjectionJson;
      if(!parsed.projection)throw Error(`View "${view.id}" projection JSON must contain a projection object.`);
      const canvas=document.createElement('canvas');canvas.width=bitmap.width;canvas.height=bitmap.height;
      const ctx=canvas.getContext('2d');if(!ctx)throw Error('Canvas 2D unavailable.');
      ctx.drawImage(bitmap,0,0);
      const pixels=ctx.getImageData(0,0,canvas.width,canvas.height);
      const rgba=new Uint8Array(pixels.data.buffer,pixels.data.byteOffset,pixels.data.byteLength).slice();
      return {meta:{id:view.id||'view',width:canvas.width,height:canvas.height,
        projection:parsed.projection,offset:0,length:rgba.length},rgba};
    }finally{bitmap.close();}
  }
  protected async generate():Promise<void>{if(this.busy())return;
    try{if(!this.positionsFile||!this.facesFile)throw Error('Load positions and faces .bin files.');
      const list=this.views();if(!list.length)throw Error('Add at least one view.');
      if(!Number.isInteger(this.tileSize)||this.tileSize<2||!Number.isInteger(this.atlasMiB)||this.atlasMiB<1)
        throw Error('Invalid atlas settings.');
      const [positions,faces,decoded]=await Promise.all([
        this.positionsFile.arrayBuffer(),this.facesFile.arrayBuffer(),
        Promise.all(list.map(v=>this.decodeView(v)))]);
      if(positions.byteLength%12!==0||faces.byteLength%12!==0)throw Error('Mesh buffers must be vec3/ivec3 triples.');
      const positionValues=new Float32Array(positions),faceValues=new Uint32Array(faces),vertexCount=positionValues.length/3;
      if(vertexCount<3||faceValues.length<3)throw Error('Mesh must contain at least one triangle.');
      if(!positionValues.every(Number.isFinite)||Array.from(faceValues).some(index=>index>=vertexCount))throw Error('Mesh positions or face indices are invalid.');
      this.meshPositions=positions.slice(0);this.meshFaces=faces.slice(0);
      let offset=0;const meta:any[]=[];const chunks:Uint8Array[]=[];
      for(const item of decoded){meta.push({...item.meta,offset});chunks.push(item.rgba);offset+=item.rgba.length;}
      const rgba=new Uint8Array(offset);let at=0;for(const chunk of chunks){rgba.set(chunk,at);at+=chunk.length;}
      const viewsMeta=JSON.stringify(meta);
      const config=JSON.stringify({tile_size:this.tileSize,max_atlas_bytes:this.atlasMiB*1048576});
      this.clearPreview();this.busy.set(true);this.report.set(null);this.status.set('UV atlas processing locally…');
      this.worker=new Worker(new URL('./object-uv.worker',import.meta.url),{type:'module'});
      this.worker.onmessage=(event:MessageEvent)=>{const data=event.data;
        if(data.type==='error'){this.status.set(data.message);this.cancel(false);}
        else if(data.type==='result'){
          const parsed=JSON.parse(data.report) as UvReport;
          if(parsed.face_count<1||parsed.atlas_size.some(value=>!Number.isSafeInteger(value)||value<1)||parsed.atlas_bytes<1||parsed.degenerate_uv_faces>0||parsed.overlap_cells<0){this.status.set('UV atlas failed geometry/overlap validation.');this.cancel(false);return;}
          this.report.set(parsed);this.islandCount.set(JSON.parse(data.islandsJson).length);
          this.elapsedMs.set(data.elapsedMs);this.wasmLinearBytes.set(data.wasmLinearBytes);
          this.meshUvs=new Float32Array(data.uvs.buffer,data.uvs.byteOffset,data.uvs.byteLength/4);
          this.atlasPng=new Uint8Array(data.atlasPng);
          if(this.atlasObjectUrl)URL.revokeObjectURL(this.atlasObjectUrl);
          this.atlasObjectUrl=URL.createObjectURL(new Blob([data.atlasPng],{type:'image/png'}));
          this.atlasUrl.set(this.atlasObjectUrl);
          this.status.set('UV atlas ready.');this.cancel(false);
          afterNextRender(()=>void this.initPreview(),{injector:this.injector});}};
      this.worker.postMessage({type:'run',vertices:new Uint8Array(positions),faces:new Uint8Array(faces),
        evidence:new Uint8Array(0),rgba,viewsMeta,config},
        {transfer:[positions,faces,rgba.buffer]});
    }catch(error){this.status.set(String(error));this.busy.set(false);}}
  private async initPreview():Promise<void>{
    const canvas=this.previewCanvas?.nativeElement;
    const meshPositions=this.meshPositions,meshFaces=this.meshFaces,meshUvs=this.meshUvs,atlasPng=this.atlasPng;
    if(!canvas||!meshPositions||!meshFaces||!meshUvs||!atlasPng)return;
    const isCurrent=()=>this.atlasPng===atlasPng&&this.previewCanvas?.nativeElement===canvas;
    try{
      // @ts-expect-error approved JavaScript package without bundled declarations
      const THREE=await import('three');
      if(!isCurrent())return;
      const positions=new Float32Array(meshPositions),faces=new Uint32Array(meshFaces);
      const positionCount=positions.length/3,faceCount=faces.length/3,vertexCount=faceCount*3;
      if(!Number.isInteger(positionCount)||positionCount<3||!Number.isInteger(faceCount)||faceCount<1||
        meshUvs.length!==vertexCount*2||faces.some(index=>index>=positionCount))throw Error('Mesh/UV size mismatch.');
      const pos=new Float32Array(vertexCount*3),nor=new Float32Array(vertexCount*3),uv=new Float32Array(vertexCount*2);
      for(let f=0;f<faceCount;f++){
        const ia=faces[f*3],ib=faces[f*3+1],ic=faces[f*3+2];
        const ax=positions[ia*3],ay=positions[ia*3+1],az=positions[ia*3+2];
        const bx=positions[ib*3],by=positions[ib*3+1],bz=positions[ib*3+2];
        const cx=positions[ic*3],cy=positions[ic*3+1],cz=positions[ic*3+2];
        const abx=bx-ax,aby=by-ay,abz=bz-az,acx=cx-ax,acy=cy-ay,acz=cz-az;
        const nx=aby*acz-abz*acy,ny=abz*acx-abx*acz,nz=abx*acy-aby*acx;
        for(let c=0;c<3;c++){
          const vi=(f*3+c)*3,ui=(f*3+c)*2,fi=f*3+c;
          const src=faces[fi]*3;
          pos[vi]=positions[src];pos[vi+1]=positions[src+1];pos[vi+2]=positions[src+2];
          nor[vi]=nx;nor[vi+1]=ny;nor[vi+2]=nz;
          // WASM uses V=0 at the bottom; this unflipped canvas texture uses the PNG top row.
          uv[ui]=meshUvs[ui];uv[ui+1]=1-meshUvs[ui+1];
        }
      }
      const geometry=new THREE.BufferGeometry();
      geometry.setAttribute('position',new THREE.BufferAttribute(pos,3));
      geometry.setAttribute('normal',new THREE.BufferAttribute(nor,3));
      geometry.setAttribute('uv',new THREE.BufferAttribute(uv,2));
      const blob=new Blob([atlasPng as BlobPart],{type:'image/png'});
      const bitmap=await createImageBitmap(blob);
      if(!isCurrent()){bitmap.close();geometry.dispose();return;}
      const texCanvas=document.createElement('canvas');texCanvas.width=bitmap.width;texCanvas.height=bitmap.height;
      const tctx=texCanvas.getContext('2d');if(!tctx)throw Error('Canvas 2D unavailable.');
      tctx.drawImage(bitmap,0,0);bitmap.close();
      const texture=new THREE.CanvasTexture(texCanvas);
      texture.colorSpace=THREE.SRGBColorSpace;texture.flipY=false;
      const material=new THREE.MeshStandardMaterial({map:texture,side:THREE.DoubleSide,roughness:0.9,metalness:0});
      const mesh=new THREE.Mesh(geometry,material);
      const scene=new THREE.Scene();scene.background=new THREE.Color(0x0b1721);scene.add(mesh);
      scene.add(new THREE.AmbientLight(0xffffff,1.2));
      const dir=new THREE.DirectionalLight(0xffffff,1.5);dir.position.set(2,3,4);scene.add(dir);
      const camera=new THREE.PerspectiveCamera(40,1,0.01,100);
      const renderer=new THREE.WebGLRenderer({canvas,antialias:true});
      renderer.setSize(canvas.parentElement?.clientWidth||640,420,false);
      renderer.outputColorSpace=THREE.SRGBColorSpace;
      const box=new THREE.Box3().setFromBufferAttribute(geometry.getAttribute('position'));
      const center=box.getCenter(new THREE.Vector3()),radius=box.getSize(new THREE.Vector3()).length()/2||1;
      const views:Record<string,[number,number,number]>= {front:[0,0,1],right:[1,0,0],back:[0,0,-1],top:[0,1,0]};
      const render=(view:string)=>{const dir=views[view]??views['front'];camera.position.set(center.x+dir[0]*radius*2.2,center.y+dir[1]*radius*2.2,center.z+dir[2]*radius*2.2);
        camera.lookAt(center);camera.updateProjectionMatrix();renderer.render(scene,camera);};
      this.previewScene={render,dispose:()=>{renderer.dispose();geometry.dispose();material.dispose();texture.dispose();}};
      this.previewReady.set(true);this.renderPreview();
    }catch(error){if(isCurrent())this.status.set(`UV atlas ready; textured preview unavailable: ${String(error)}`);}}
  private clearPreview():void{this.previewReady.set(false);this.previewScene?.dispose();this.previewScene=undefined;this.atlasPng=undefined;}
  protected renderPreview():void{this.previewScene?.render(this.previewView);}
  protected cancel(user=true):void{this.worker?.terminate();this.worker=undefined;this.busy.set(false);if(user)this.status.set('UV processing cancelled.');}
  protected downloadAtlas():void{if(!this.atlasObjectUrl)return;
    const link=document.createElement('a');link.href=this.atlasObjectUrl;link.download='object-step08-atlas.png';link.click();}
  ngOnDestroy():void{this.cancel(false);this.clearPreview();if(this.atlasObjectUrl)URL.revokeObjectURL(this.atlasObjectUrl);}
}
