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
      <div class="heading"><h2 id="glb-inspector-title">3D World</h2><div class="controls">
        <label class="world-file">Open GLB <input type="file" accept=".glb,model/gltf-binary" (change)="choose($event)" [disabled]="busy() || unavailable()" /></label>
        @if (generatedGlb) { <button type="button" (click)="loadGenerated()" [disabled]="busy()">Load generated GLB</button> }
        @if (downloadUrl()) { <a [href]="downloadUrl()" [download]="fileName()">Download GLB</a> }
        <button type="button" (click)="close()">Close</button>
      </div></div>
      <div class="world-viewport" #viewport [attr.data-background]="background">
        <canvas #canvas aria-label="Interactive GLB view; drag to orbit, scroll to zoom, right drag to pan"></canvas>
        @if (!model || busy()) {
          <div class="world-empty"><div><strong>{{ busy() ? 'Loading model…' : '3D viewport' }}</strong><p>{{ status() }}</p></div></div>
        }
        <button class="world-fullscreen" type="button" (click)="toggleFullscreen(viewport)" [disabled]="!model">Fullscreen</button>
      </div>
      <div class="controls world-controls">
        @for (direction of directions; track direction) {
          <button type="button" (click)="setDirection(direction)" [disabled]="!model">{{ direction }}</button>
        }
        <button type="button" (click)="resetCamera()" [disabled]="!model">Reset camera</button>
        <button type="button" aria-label="Zoom in" (click)="zoom(true)" [disabled]="!model">+</button>
        <button type="button" aria-label="Zoom out" (click)="zoom(false)" [disabled]="!model">−</button>
        <button type="button" (click)="toggleOrbit()" [attr.aria-pressed]="autoOrbit()" [disabled]="!model">Auto-rotate</button>
        <button type="button" (click)="setWireframe(!wireframe())" [attr.aria-pressed]="wireframe()" [disabled]="!model">Wireframe</button>
        <label>Surface <select [value]="surfaceView" (change)="setSurfaceView($event)" [disabled]="!model">
          <option value="textured">Texture + lighting</option><option value="unlit">Texture only</option>
          <option value="solid">Surface + lighting</option><option value="normals">Normals</option>
        </select></label>
        @if (hasRig()) { <button type="button" (click)="resetPose()">Reset pose</button> }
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
      <p class="hint">Drag to rotate · scroll to zoom · right drag to pan. Rendering pauses while idle.</p>
    </section>`,
  styles:[`.glb-inspector { padding: 0; }
    .heading, .controls { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
    .heading { justify-content: space-between; padding: 4px 2px 9px; }
    .heading h2 { font-size: 16px; margin: 0; }
    .controls button, .controls a, .controls select, .world-file, .world-fullscreen {
      border: 1px solid var(--line, #e8dfd3); border-radius: 7px; padding: 5px 8px;
      background: var(--paper, #fffdfa); color: var(--ink, #29251f); font-size: 12px; font-weight: 650; text-decoration: none;
    }
    .controls button[aria-pressed=true] { background: var(--selected, #fce4d3); color: var(--accent, #a63e16); }
    .world-file { position: relative; cursor: pointer; }
    .world-file input { position: absolute; inset: 0; opacity: 0; width: 100%; cursor: pointer; }
    .world-file:focus-within { outline: 2px solid var(--accent, #a63e16); outline-offset: 2px; }
    .world-viewport { position: relative; border-radius: 10px; overflow: hidden; background: #f7f4ee; }
    .world-viewport[data-background=sunrise] { background: linear-gradient(156deg, #fff8ed 22%, #ffecd2 66%, #c5e5f5); }
    .world-viewport[data-background=transparent] { background: repeating-conic-gradient(#e8e5df 0% 25%, #fffdfa 0% 50%) 50% / 22px 22px; }
    .world-viewport canvas { display: block; width: 100%; height: clamp(300px, 47vh, 650px); touch-action: none; }
    .world-viewport:fullscreen canvas { height: 100dvh; }
    .world-empty { position: absolute; inset: 0; display: grid; place-items: center; text-align: center; pointer-events: none; padding: 20px; }
    .world-empty strong { font-size: 22px; }
    .world-fullscreen { position: absolute; right: 10px; bottom: 10px; }
    .world-controls { margin-block: 8px; }
    .glb-inspector p { font-size: 12px; line-height: 1.4; color: var(--muted, #675d52); margin: 5px 0; }
    .stats { overflow-wrap: anywhere; }
    .joint-controls { border: 1px solid var(--line, #e8dfd3); border-radius: 9px; padding: 12px; margin: 10px 0; }
    .joint-controls h3 { margin: 0 0 8px; font-size: 14px; }
    .joint-control { display: flex; align-items: center; gap: 8px; margin: 5px 0; }
    .joint-control label { flex: 1; display: flex; align-items: center; gap: 8px; }
    .joint-control input[type=range] { flex: 1; }
    .joint-control span { min-width: 45px; text-align: right; font-family: monospace; }`]
})
export class ObjectGlbInspector implements AfterViewInit, OnChanges, OnDestroy {
  @Input() generatedGlb: Blob | null = null;
  @Input() visible = true;
  @Input() projection: 'perspective' | 'orthographic' = 'perspective';
  @Input() background: 'neutral' | 'sunrise' | 'transparent' = 'sunrise';
  @Input() intensity = 1;
  @Input() rotate = false;
  @Output() closeRequested=new EventEmitter<void>();
  @ViewChild('canvas') canvas!: ElementRef<HTMLCanvasElement>;
  protected readonly status=signal('Choose a GLB to inspect.');
  protected readonly stats=signal<InspectorStats|null>(null);
  protected readonly busy=signal(false);
  protected readonly unavailable = signal(false);
  protected readonly autoOrbit = signal(false);
  protected readonly wireframe = signal(false);
  protected readonly downloadUrl = signal<string | null>(null);
  protected readonly fileName = signal('object-reconstruction.glb');
  protected readonly directions = ['Front', 'Back', 'Left', 'Right', 'Top', 'Bottom'] as const;
  protected readonly jointControls=signal<{name:string;rotation:number}[]>([]);
  protected model:any=null;
  private renderer:any;private scene:any;private camera:any;private controls:any;private resizeObserver?:ResizeObserver;
  private frame=0;private generation=0;private disposed=false;private activeBlob:Blob|null=null;private activeFileKey:string|null=null;
  private perspective: any;
  private orthographic: any;
  private ambient: any;
  private key: any;
  private fill: any;
  private lastFrame = 0;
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
    this.setWireframe(this.wireframe());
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
    try {
      this.renderer=new THREE.WebGLRenderer({canvas,antialias:true,alpha:true,powerPreference:'low-power'});
    } catch {
      this.unavailable.set(true);
      this.status.set('WebGL could not start. Check browser graphics support.');
      return;
    }
    this.renderer.setPixelRatio(Math.min(devicePixelRatio||1,2));
    this.renderer.setClearColor(0,0);
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.scene=new THREE.Scene();
    this.ambient = new THREE.HemisphereLight(0xf5f8ff, 0xc8af96, 1.55);
    this.key = new THREE.DirectionalLight(0xffeddb, 1.65);
    this.key.position.set(3, 5, 4);
    this.fill = new THREE.DirectionalLight(0xd7eaff, .55);
    this.fill.position.set(-4, 2, -3);
    this.scene.add(this.ambient, this.key, this.fill);
    this.perspective = new THREE.PerspectiveCamera(42, 1, .01, 1000);
    this.orthographic = new THREE.OrthographicCamera(-1, 1, 1, -1, .01, 1000);
    this.camera = this.perspective;
    this.camera.position.set(0,0,4);
    this.controls=new OrbitControls(this.camera,canvas);
    this.controls.enableDamping=false;
    this.controls.addEventListener('change',()=>this.requestRender());
    this.resizeObserver=new ResizeObserver(()=>this.resize());this.resizeObserver.observe(canvas);
    this.updateProjection();
    this.updateLighting();
    if(this.generatedGlb)void this.load(this.generatedGlb);
  }

  ngOnChanges(changes:SimpleChanges):void{
    if (!this.renderer) return;
    if (changes['projection']) this.updateProjection();
    if (changes['intensity']) this.updateLighting();
    if (changes['rotate'] && this.controls && this.autoOrbit() !== this.rotate) {
      this.autoOrbit.set(this.rotate);
      this.controls.autoRotate = this.rotate;
      this.lastFrame = 0;
      this.requestRender();
    }
    if (changes['visible'] && this.visible) this.requestRender();
    if (changes['generatedGlb']) {
      if (this.generatedGlb) void this.load(this.generatedGlb);
      else if (changes['generatedGlb'].previousValue === this.activeBlob || this.busy()) this.clearModel();
    }
  }

  protected choose(event:Event):void{
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if(file) void this.load(file);
  }
  protected loadGenerated():void{if(this.generatedGlb)void this.load(this.generatedGlb);}
  protected close():void{this.closeRequested.emit();}

  private async load(blob:Blob):Promise<void>{
    const fileKey=blob instanceof File?`${blob.name}\u0000${blob.size}\u0000${blob.lastModified}`:null;
    if(this.disposed||!this.renderer||this.activeBlob===blob||fileKey!==null&&fileKey===this.activeFileKey)return;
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
      this.releaseModel();
      this.surfaceView='textured';
      this.wireframe.set(false);
      this.autoOrbit.set(false);
      this.controls.autoRotate = false;
      this.rig=null;this.skeleton=null;this.jointControls.set([]);
      this.model=gltf.scene;this.scene.add(this.model);this.activeBlob=blob;this.activeFileKey=fileKey;
      this.downloadUrl.set(URL.createObjectURL(blob));
      this.fileName.set(blob instanceof File ? blob.name : 'object-reconstruction.glb');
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
    this.wireframe.set(enabled);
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
    this.camera.position.copy(center).add(new THREE.Vector3(0,0,radius*1.9));
    this.camera.zoom = 1;
    this.camera.near=Math.max(radius/1000,.0001);this.camera.far=Math.max(radius*100,10);
    this.orthographic.userData['halfHeight'] = radius * .67;
    this.resize();
    this.camera.updateProjectionMatrix();this.controls.update();this.requestRender();
  }

  protected setDirection(direction: typeof this.directions[number]): void {
    if (!this.model) return;
    this.resetCamera();
    const axes = {
      Front: [0, 0, 1], Back: [0, 0, -1], Left: [-1, 0, 0], Right: [1, 0, 0],
      Top: [0, 1, 0], Bottom: [0, -1, 0],
    };
    const distance = this.camera.position.distanceTo(this.controls.target);
    this.camera.position.copy(this.controls.target).addScaledVector(new THREE.Vector3(...axes[direction]), distance);
    this.controls.update();
    this.requestRender();
  }

  protected zoom(inward: boolean): void {
    if (!this.model) return;
    const factor = inward ? 1.18 : 1 / 1.18;
    this.camera.zoom = THREE.MathUtils.clamp(this.camera.zoom * factor, .25, 8);
    this.camera.updateProjectionMatrix();
    this.requestRender();
  }

  protected toggleOrbit(): void {
    this.autoOrbit.update(value => !value);
    this.controls.autoRotate = this.autoOrbit();
    this.lastFrame = 0;
    this.requestRender();
  }

  protected async toggleFullscreen(viewport: HTMLElement): Promise<void> {
    try {
      if (document.fullscreenElement === viewport) await document.exitFullscreen();
      else await viewport.requestFullscreen();
    } catch {
      this.status.set('Fullscreen is unavailable in this browser context.');
    }
  }

  private updateProjection(): void {
    const next = this.projection === 'orthographic' ? this.orthographic : this.perspective;
    if (next !== this.camera) {
      next.position.copy(this.camera.position);
      next.quaternion.copy(this.camera.quaternion);
      next.near = this.camera.near;
      next.far = this.camera.far;
      next.zoom = 1;
      if (next.isOrthographicCamera) {
        next.userData['halfHeight'] = Math.max(.001, next.position.distanceTo(this.controls.target)
          * Math.tan(THREE.MathUtils.degToRad(this.perspective.fov / 2)) / this.perspective.zoom);
      }
      this.camera = next;
      this.controls.object = next;
      this.controls.update();
    }
    this.resize();
  }

  private updateLighting(): void {
    this.ambient.intensity = 1.55 * this.intensity;
    this.key.intensity = 1.65 * this.intensity;
    this.fill.intensity = .55 * this.intensity;
    this.requestRender();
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
    this.renderer.setSize(w,h,false);
    const aspect = w / h;
    if (this.camera.isOrthographicCamera) {
      const halfHeight = this.camera.userData['halfHeight'] ?? 1;
      const halfWidth = halfHeight * Math.max(aspect, 1);
      const fittedHeight = halfHeight * Math.max(1, 1 / aspect);
      Object.assign(this.camera, { top: fittedHeight, bottom: -fittedHeight, left: -halfWidth, right: halfWidth });
    } else {
      this.camera.aspect = aspect;
      this.camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(21)) / Math.min(1, aspect)));
    }
    this.camera.updateProjectionMatrix();
    this.requestRender();
  }
  private requestRender():void{
    if(this.disposed||!this.renderer||!this.visible||this.frame)return;
    this.frame=requestAnimationFrame(time=>{
      if (this.disposed || !this.visible) { this.frame = 0; this.lastFrame = 0; return; }
      if (this.autoOrbit() && this.model) this.controls.update(this.lastFrame ? Math.min((time - this.lastFrame) / 1000, .05) : 0);
      this.lastFrame = time;
      this.renderer.render(this.scene,this.camera);
      this.frame=0;
      if (this.autoOrbit() && this.model) this.requestRender();
    });
  }

  private releaseModel(): void {
    this.restoreMaterials();
    if (this.model) {
      this.scene.remove(this.model);
      this.disposeObject(this.model);
      this.model = null;
    }
    const url = this.downloadUrl();
    if (url) URL.revokeObjectURL(url);
    this.downloadUrl.set(null);
    this.activeBlob = null;
    this.activeFileKey = null;
  }

  private clearModel(): void {
    this.generation++;
    this.releaseModel();
    this.autoOrbit.set(false);
    this.controls.autoRotate = false;
    this.jointControls.set([]);
    this.rig = null;
    this.skeleton = null;
    this.stats.set(null);
    this.busy.set(false);
    this.status.set('Choose a GLB to inspect.');
    this.requestRender();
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
    this.releaseModel();
    this.rig=null;this.skeleton=null;
    this.renderer?.renderLists?.dispose();this.renderer?.dispose();this.renderer?.forceContextLoss();
    this.activeBlob=null;
    this.activeFileKey=null;
  }
}
