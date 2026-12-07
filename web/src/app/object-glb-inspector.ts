import { AfterViewInit, Component, ElementRef, EventEmitter, Input, OnChanges, OnDestroy, Output, SimpleChanges, ViewChild, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
// The approved three package does not ship TypeScript declarations. Keep this panel isolated.
// @ts-expect-error approved JavaScript package without bundled declarations
import * as THREE from 'three';
// @ts-expect-error approved package addon without bundled declarations
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
// @ts-expect-error approved package addon without bundled declarations
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

type InspectorStats = {vertices:number;triangles:number;meshes:number;materials:number;textures:string[];bytes:number;loadMs:number;observed:number;inferred:number;joints?:number;dimensions:string};

@Component({
  selector:'app-object-glb-inspector',
  imports:[CommonModule],
  template:`
    <section class="panel glb-inspector" aria-labelledby="glb-inspector-title">
      <div class="heading"><div><p class="eyebrow">GLB INSPECTION</p><h2 id="glb-inspector-title">Interactive object viewer</h2></div>
        <button type="button" class="secondary" (click)="close()">Close viewer</button></div>
      <p>Choose a local GLB or inspect the generated asset. Silhouette geometry and hidden surfaces are inferred unless measured evidence is supplied.</p>
      <div class="controls">
        <label>Local GLB <input type="file" accept=".glb,model/gltf-binary" (change)="choose($event)" /></label>
        <button type="button" (click)="loadGenerated()" [disabled]="!generatedGlb || busy()">Load generated GLB</button>
        <button type="button" (click)="resetCamera()" [disabled]="!model">Reset camera</button>
        <button type="button" (click)="setWireframe(false)" [disabled]="!model">Solid</button>
        <button type="button" (click)="setWireframe(true)" [disabled]="!model">Wireframe</button>
        <label>Surface view <select [value]="surfaceView" (change)="setSurfaceView($event)" [disabled]="!model">
          <option value="textured">Texture + lighting</option><option value="unlit">Texture only</option>
          <option value="solid">Surface + lighting</option><option value="normals">Normals</option>
        </select></label>
        <button type="button" (click)="resetPose()" [disabled]="!model || !hasRig()">Reset pose</button>
      </div>
      <p role="status">{{status()}}</p>
      <p class="stats" *ngIf="stats()">{{stats()!.vertices.toLocaleString()}} vertices · {{stats()!.triangles.toLocaleString()}} triangles ·
        {{stats()!.meshes}} meshes · {{stats()!.materials}} materials ·
        textures: {{stats()!.textures.join(', ') || 'none'}} · {{(stats()!.bytes/1048576).toFixed(2)}} MiB GLB ·
        {{stats()!.loadMs.toFixed(1)}} ms load · {{stats()!.observed}} observed faces · {{stats()!.inferred}} inferred faces · {{stats()!.dimensions}}
        <span *ngIf="stats()!.joints"> · {{stats()!.joints}} rigged joints</span>
      </p>
      <div class="joint-controls" *ngIf="jointControls().length > 0">
        <h3>Rigged Joint Controls</h3>
        <div class="joint-control" *ngFor="let joint of jointControls(); trackBy: trackJoint">
          <label>{{joint.name}} <input type="range" min="-1" max="1" step="0.1" [value]="joint.rotation" (input)="updateJoint(joint.name, $event)" /></label>
          <span>{{joint.rotation.toFixed(2)}}</span>
        </div>
      </div>
      <canvas #canvas aria-label="Interactive GLB view; drag to orbit, scroll to zoom, right drag to pan"></canvas>
      <p class="hint">Drag to rotate · scroll to zoom · right drag to pan. Rendering pauses while idle.</p>
    </section>`,
  styles:[`.glb-inspector{border:1px solid #355b6b;border-radius:18px;background:#0e2432;padding:26px;margin-top:18px}
    .heading,.controls{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}.controls{justify-content:flex-start;margin:20px 0}
    .glb-inspector button,.glb-inspector input,.glb-inspector select{background:#143445;color:#e6f5f8;border:1px solid #5b8492;border-radius:8px;padding:8px}
    .glb-inspector button:disabled{opacity:.5}.glb-inspector canvas{display:block;width:100%;height:min(70vh,620px);min-height:320px;background:#091822;border-radius:12px;touch-action:none}
    .glb-inspector p{color:#b9d0d8}.stats{color:#8cebdd!important}.hint{font-size:.85rem}
    .joint-controls{background:#143445;border:1px solid #5b8492;border-radius:12px;padding:16px;margin:16px 0}
    .joint-controls h3{color:#8cebdd;margin:0 0 12px 0;font-size:1rem}
    .joint-control{display:flex;align-items:center;gap:12px;margin:8px 0;color:#b9d0d8}
    .joint-control label{flex:1;display:flex;align-items:center;gap:8px}
    .joint-control input[type=range]{flex:1}
    .joint-control span{min-width:48px;text-align:right;font-family:monospace}`]
})
export class ObjectGlbInspector implements AfterViewInit, OnChanges, OnDestroy {
  @Input() generatedGlb: Blob | null = null;
  @Output() closeRequested=new EventEmitter<void>();
  @ViewChild('canvas') canvas!: ElementRef<HTMLCanvasElement>;
  protected readonly status=signal('Choose a GLB to inspect.');
  protected readonly stats=signal<InspectorStats|null>(null);
  protected readonly busy=signal(false);
  protected readonly jointControls=signal<{name:string;rotation:number}[]>([]);
  protected model:any=null;
  private renderer:any;private scene:any;private camera:any;private controls:any;private resizeObserver?:ResizeObserver;
  private frame=0;private generation=0;private disposed=false;private activeBlob:Blob|null=null;private activeFileKey:string|null=null;
  private readonly loader=new GLTFLoader();
  private rig:any=null;
  private skeleton:any=null;
  protected surfaceView='textured';
  private readonly sourceMaterials=new Map<any,any>();
  private readonly previewMaterials=new Set<any>();

  protected setSurfaceView(event:Event):void{
    const mode=(event.target as HTMLSelectElement).value;
    if(!['textured','unlit','solid','normals'].includes(mode))return;
    this.restoreMaterials();this.surfaceView=mode;
    if(mode!=='textured')this.model?.traverse((object:any)=>{
      if(!object.isMesh)return;
      const original=object.material;this.sourceMaterials.set(object,original);
      const convert=(source:any)=>{
        if(!source)return source;
        const options={side:source.side,wireframe:source.wireframe,opacity:source.opacity,
          transparent:source.transparent,alphaTest:source.alphaTest,depthWrite:source.depthWrite};
        const material=mode==='normals'?new THREE.MeshNormalMaterial(options):mode==='unlit'?
          new THREE.MeshBasicMaterial({...options,map:source.map,alphaMap:source.alphaMap,
            color:source.color?.clone(),vertexColors:source.vertexColors}):
          new THREE.MeshStandardMaterial({...options,color:0xb7c4d1,roughness:.82,metalness:0});
        this.previewMaterials.add(material);return material;
      };
      object.material=Array.isArray(original)?original.map(convert):convert(original);
    });
    this.requestRender();
  }

  private restoreMaterials():void{
    for(const [object,material] of this.sourceMaterials)object.material=material;
    this.sourceMaterials.clear();
    for(const material of this.previewMaterials)material.dispose();
    this.previewMaterials.clear();
  }

  ngAfterViewInit():void{
    const canvas=this.canvas.nativeElement;
    this.renderer=new THREE.WebGLRenderer({canvas,antialias:true,alpha:true,powerPreference:'low-power'});
    this.renderer.setPixelRatio(Math.min(devicePixelRatio||1,2));
    this.renderer.setClearColor(0x091822,0);
    this.scene=new THREE.Scene();
    this.scene.add(new THREE.HemisphereLight(0xffffff,0x63788c,2.2));
    const key=new THREE.DirectionalLight(0xffffff,2);key.position.set(3,5,6);this.scene.add(key);
    this.camera=new THREE.PerspectiveCamera(45,1,.01,1000);
    this.camera.position.set(0,0,4);
    this.controls=new OrbitControls(this.camera,canvas);
    this.controls.enableDamping=false;
    this.controls.addEventListener('change',()=>this.requestRender());
    this.resizeObserver=new ResizeObserver(()=>this.resize());this.resizeObserver.observe(canvas);
    this.resize();
    if(this.generatedGlb)void this.load(this.generatedGlb);
  }

  ngOnChanges(changes:SimpleChanges):void{
    if(changes['generatedGlb']&&this.renderer&&this.generatedGlb&&this.generatedGlb!==this.activeBlob)void this.load(this.generatedGlb);
  }

  protected choose(event:Event):void{const file=(event.target as HTMLInputElement).files?.[0];if(file)void this.load(file);}
  protected loadGenerated():void{if(this.generatedGlb)void this.load(this.generatedGlb);}
  protected close():void{this.closeRequested.emit();}

  private async load(blob:Blob):Promise<void>{
    const fileKey=blob instanceof File?`${blob.name}\u0000${blob.size}\u0000${blob.lastModified}`:null;
    if(this.disposed||this.activeBlob===blob||fileKey!==null&&fileKey===this.activeFileKey||this.busy())return;
    if(blob.size<20||blob.size>256*1048576){this.status.set('GLB must be 20 bytes to 256 MiB.');return;}
    const ticket=++this.generation;this.busy.set(true);this.status.set('Loading GLB locally…');
    const began=performance.now();
    try{
      const bytes=await blob.arrayBuffer();
      if(new DataView(bytes).getUint32(0,true)!==0x46546c67||new DataView(bytes).getUint32(8,true)!==bytes.byteLength)
        throw Error('Invalid GLB header or length.');
      const jsonLength=new DataView(bytes).getUint32(12,true);
      if(jsonLength>bytes.byteLength-20||new DataView(bytes).getUint32(16,true)!==0x4e4f534a)throw Error('Invalid GLB JSON chunk.');
      const document=JSON.parse(new TextDecoder().decode(new Uint8Array(bytes,20,jsonLength))) as {
        asset?:{extras?:{objectScale?:{scaleMethod?:string;metresPerModelUnit?:number|null}}};
        meshes?:{primitives?:{extras?:{geometryEvidence?:string;faceCount?:number}}[]}[]};
      let observed=0,inferred=0;
      for(const mesh of document.meshes??[])for(const primitive of mesh.primitives??[]){
        const count=primitive.extras?.faceCount??0;
        if(primitive.extras?.geometryEvidence==='observed')observed+=count;
        if(primitive.extras?.geometryEvidence==='inferred')inferred+=count;
      }
      const gltf=await this.loader.parseAsync(bytes,'');
      if(this.disposed||ticket!==this.generation){this.disposeObject(gltf.scene);return;}
      this.restoreMaterials();this.surfaceView='textured';
      if(this.model){this.scene.remove(this.model);this.disposeObject(this.model);this.model=null;}
      this.rig=null;this.skeleton=null;this.jointControls.set([]);
      this.model=gltf.scene;this.scene.add(this.model);this.activeBlob=blob;this.activeFileKey=fileKey;
      const worldSize=new THREE.Box3().setFromObject(this.model).getSize(new THREE.Vector3());
      const scaleInfo=document.asset?.extras?.objectScale;
      const unit=scaleInfo?.scaleMethod==='known_reference_length'&&Number.isFinite(scaleInfo.metresPerModelUnit)&&Number(scaleInfo.metresPerModelUnit)>0?'m':scaleInfo?.scaleMethod==='unknown'?'normalized units':'units unspecified';
      const dimensions=`X ${worldSize.x.toFixed(3)} × Y ${worldSize.y.toFixed(3)} × Z ${worldSize.z.toFixed(3)} ${unit}`;
      const geometries=new Set<any>(),materials=new Set<any>(),textures=new Set<any>();
      let vertices=0,triangles=0,meshes=0;
      this.model.traverse((object:any)=>{if(!object.isMesh)return;meshes++;
        const geometry=object.geometry;geometries.add(geometry);
        vertices+=geometry.getAttribute('position')?.count??0;
        triangles+=(geometry.index?.count??geometry.getAttribute('position')?.count??0)/3;
        for(const material of (Array.isArray(object.material)?object.material:[object.material])){
          if(!material)continue;materials.add(material);
          for(const key of ['map','normalMap','roughnessMap','metalnessMap','emissiveMap','alphaMap','aoMap']){
            const texture=material[key];if(texture?.isTexture)textures.add(texture);
          }
        }
      });
      const textureSizes=Array.from(textures,(texture:any)=>{
        const image=texture.image??texture.source?.data;
        return image?.width&&image?.height?`${image.width}×${image.height}`:'unknown';
      });
      // Check for skeletal rig
      let jointCount=0;
      const joints:{name:string;rotation:number}[]=[];
      this.model.traverse((object:any)=>{
        if(object.isSkinnedMesh){
          this.skeleton=object.skeleton;
          this.rig=object;
          jointCount=this.skeleton.bones.length;
          for(let i=0;i<jointCount;i++){
            const bone=this.skeleton.bones[i];
            joints.push({name:bone.name||`joint_${i}`,rotation:0});
          }
        }
      });
      this.jointControls.set(joints);
      this.stats.set({vertices,triangles,meshes,materials:materials.size,textures:[...new Set(textureSizes)],bytes:blob.size,loadMs:performance.now()-began,observed,inferred,joints:jointCount||undefined,dimensions});
      this.status.set(`GLB loaded. ${observed+inferred?'Geometry provenance read from GLB.':'Geometry provenance unverified.'}${jointCount?` Skeletal rig with ${jointCount} joints detected.`:''}`);
      this.resetCamera();
    }catch(error){if(ticket===this.generation&&!this.disposed)this.status.set(error instanceof Error?error.message:String(error));}
    finally{if(ticket===this.generation&&!this.disposed)this.busy.set(false);}
  }

  protected setWireframe(enabled:boolean):void{
    if(!this.model)return;
    for(const original of this.sourceMaterials.values())for(const material of (Array.isArray(original)?original:[original])){
      if(material&&'wireframe' in material)material.wireframe=enabled;
    }
    this.model.traverse((object:any)=>{if(!object.isMesh)return;
      for(const material of (Array.isArray(object.material)?object.material:[object.material])){
        if(material&&'wireframe' in material)material.wireframe=enabled;
      }
    });this.requestRender();
  }

  protected resetCamera():void{
    if(!this.model)return;
    const box=new THREE.Box3().setFromObject(this.model);
    if(box.isEmpty())return;
    const center=box.getCenter(new THREE.Vector3()),size=box.getSize(new THREE.Vector3());
    const radius=Math.max(size.x,size.y,size.z,.01);
    this.controls.target.copy(center);
    this.camera.position.copy(center).add(new THREE.Vector3(0,0,radius*2.5));
    this.camera.near=Math.max(radius/1000,.0001);this.camera.far=Math.max(radius*100,10);
    this.camera.updateProjectionMatrix();this.controls.update();this.requestRender();
  }

  protected hasRig():boolean{
    return this.skeleton?.bones?.length>0;
  }

  protected trackJoint(index:number,joint:{name:string;rotation:number}):string{
    return joint.name;
  }

  protected updateJoint(jointName:string,event:Event):void{
    if(!this.skeleton)return;
    const input=event.target as HTMLInputElement;
    const rotation=parseFloat(input.value);
    const joint=this.skeleton.bones.find((b:any)=>b.name===jointName);
    if(joint){
      joint.rotation.y=rotation;
      this.jointControls.update(jc=>jc.map(j=>j.name===jointName?{...j,rotation}:j));
      this.requestRender();
    }
  }

  protected resetPose():void{
    if(!this.skeleton)return;
    this.skeleton.bones.forEach((bone:any)=>{
      bone.rotation.set(0,0,0);
    });
    this.jointControls.update(jc=>jc.map(j=>({...j,rotation:0})));
    this.requestRender();
  }

  private resize():void{
    if(!this.renderer)return;
    const canvas=this.canvas.nativeElement,w=Math.max(1,canvas.clientWidth),h=Math.max(1,canvas.clientHeight);
    this.renderer.setSize(w,h,false);this.camera.aspect=w/h;this.camera.updateProjectionMatrix();this.requestRender();
  }
  private requestRender():void{
    if(this.disposed||!this.renderer||this.frame)return;
    this.frame=requestAnimationFrame(()=>{this.frame=0;if(!this.disposed)this.renderer.render(this.scene,this.camera);});
  }
  private disposeObject(root:any):void{
    const geometries=new Set<any>(),materials=new Set<any>(),textures=new Set<any>();
    root.traverse((object:any)=>{if(!object.isMesh)return;geometries.add(object.geometry);
      for(const material of (Array.isArray(object.material)?object.material:[object.material])){
        if(!material)continue;materials.add(material);
        for(const value of Object.values(material))if((value as any)?.isTexture)textures.add(value);
      }
    });
    textures.forEach(texture=>{texture.dispose();const image=texture.source?.data??texture.image;if(typeof image?.close==='function')image.close();});
    materials.forEach(material=>material.dispose());geometries.forEach(geometry=>geometry.dispose());
  }
  ngOnDestroy():void{
    this.disposed=true;this.generation++;
    if(this.frame)cancelAnimationFrame(this.frame);
    this.resizeObserver?.disconnect();this.controls?.dispose();
    this.restoreMaterials();
    if(this.model){this.scene.remove(this.model);this.disposeObject(this.model);this.model=null;}
    this.rig=null;this.skeleton=null;
    this.renderer?.renderLists?.dispose();this.renderer?.dispose();this.renderer?.forceContextLoss();
    this.activeBlob=null;
    this.activeFileKey=null;
  }
}
