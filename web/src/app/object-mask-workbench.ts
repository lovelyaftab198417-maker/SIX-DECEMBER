import { Component, ElementRef, ViewChild, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';

type Mask = {
  width(): number; height(): number; status(): string; foreground(): number; background(): number;
  regions(): number; coverage(): number; bounds_json(): string; soft(): Uint8Array; binary(): Uint8Array;
  soft_png(): Uint8Array; binary_png(): Uint8Array; correct(x:number,y:number,radius:number,foreground:boolean):void;
};
type MaskModule = { default(input?: string | URL): Promise<unknown>; BrowserObjectMask: new(
  rgba:Uint8Array,width:number,height:number,threshold:number|undefined,noiseArea:number|undefined,
  erode:boolean,dilate:boolean,open:boolean,close:boolean)=>Mask };

@Component({
  selector: 'app-object-mask-workbench', imports: [FormsModule],
  template: `
  <section class="mask-panel" aria-labelledby="mask-title">
    <p class="eyebrow">STEP 02 · LOCAL WASM</p><h2 id="mask-title">Object Mask Engine</h2>
    <p>Load an image to inspect its alpha channel. Fully opaque images need a separate segmentation module.</p>
    <input type="file" accept="image/png,image/webp,image/jpeg" (change)="loadImage($event)" aria-label="Load object image" />
    <div class="mask-settings">
      <label>Alpha threshold {{threshold}} <input type="range" min="0" max="255" [(ngModel)]="threshold" (change)="process()" /></label>
      <label>Noise area <input type="number" min="1" max="10000" [(ngModel)]="noiseArea" (change)="process()" /></label>
      <label><input type="checkbox" [(ngModel)]="erode" (change)="process()" /> Erode</label>
      <label><input type="checkbox" [(ngModel)]="dilate" (change)="process()" /> Dilate</label>
      <label><input type="checkbox" [(ngModel)]="open" (change)="process()" /> Open</label>
      <label><input type="checkbox" [(ngModel)]="close" (change)="process()" /> Close</label>
    </div>
    <div class="mask-settings">
      <label>Preview <select [(ngModel)]="mode" (change)="draw()"><option value="original">Original</option><option value="binary">Binary</option><option value="soft">Soft</option><option value="overlay">Overlay</option></select></label>
      <label>Brush radius <input type="number" min="0" max="256" [(ngModel)]="radius" /></label>
      <label><input type="radio" name="mask-brush" [value]="true" [(ngModel)]="paint" /> Add</label>
      <label><input type="radio" name="mask-brush" [value]="false" [(ngModel)]="paint" /> Remove</label>
    </div>
    <p role="status">{{status()}}</p>
    <canvas #preview (pointerdown)="correct($event)" aria-label="Object mask preview; click to correct binary mask"></canvas>
    <div class="mask-actions"><button type="button" (click)="download('binary')" [disabled]="!mask">Download binary PNG</button><button type="button" (click)="download('soft')" [disabled]="!mask">Download soft PNG</button></div>
  </section>`,
  styles: [`
    .mask-panel{border:1px solid #244253;border-radius:18px;background:#0e2432;padding:26px;margin-top:18px}
    .mask-settings{display:flex;flex-wrap:wrap;gap:20px;margin:18px 0;color:#c1d5dd;align-items:center}
    .mask-settings label{display:flex;align-items:center;gap:8px}
    .mask-settings input[type=number]{width:76px}
    canvas{display:block;max-width:100%;max-height:640px;background:repeating-conic-gradient(#aaa 0% 25%,#eee 0% 50%) 50%/20px 20px;image-rendering:pixelated;touch-action:none}
    .mask-actions{display:flex;gap:12px;margin-top:18px}
    button{background:#63e0ce;border:0;border-radius:8px;padding:10px;color:#08212a;cursor:pointer}
    button:disabled{opacity:.5}
  `]
})
export class ObjectMaskWorkbench {
  @ViewChild('preview') preview!: ElementRef<HTMLCanvasElement>;
  protected status = signal('Choose a local image.');
  protected threshold = 128; protected noiseArea = 1;
  protected erode = false; protected dilate = false; protected open = false; protected close = false;
  protected mode = 'original'; protected radius = 4; protected paint = true;
  protected mask: Mask | null = null;
  private original: ImageData | null = null;
  private wasm: MaskModule | null = null;

  protected async loadImage(event: Event): Promise<void> {
    const file = (event.target as HTMLInputElement).files?.[0]; if (!file) return;
    try {
      const bitmap = await createImageBitmap(file);
      if (bitmap.width * bitmap.height > 16_777_216) throw Error('Image exceeds 16 million pixels.');
      const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
      const context = canvas.getContext('2d', {willReadFrequently:true}); if (!context) throw Error('Canvas unavailable.');
      context.drawImage(bitmap,0,0); bitmap.close(); this.original = context.getImageData(0,0,canvas.width,canvas.height);
      if (!this.wasm) {
        const moduleUrl = '/object-mask-wasm/object_mask_wasm.js';
        this.wasm = await import(/* @vite-ignore */ moduleUrl) as MaskModule;
        await this.wasm.default('/object-mask-wasm/object_mask_wasm_bg.wasm');
      }
      this.process();
    } catch(error) { this.status.set(error instanceof Error ? error.message : String(error)); }
  }
  protected process(): void {
    if (!this.original || !this.wasm) return;
    try {
      this.mask = new this.wasm.BrowserObjectMask(new Uint8Array(this.original.data),this.original.width,this.original.height,
        this.threshold,this.noiseArea,this.erode,this.dilate,this.open,this.close);
      this.updateStatus(); this.draw();
    } catch(error) { this.status.set(String(error)); }
  }
  private updateStatus(): void {
    if (!this.mask) return;
    if (this.mask.status() === 'segmentation_required') {this.status.set('Fully opaque image: background segmentation required.');return;}
    const bounds = JSON.parse(this.mask.bounds_json()) as {x:number;y:number;width:number;height:number}|null;
    this.status.set(`${this.mask.width()} × ${this.mask.height()} · ${this.mask.foreground()} foreground · ${this.mask.background()} background · ${this.mask.coverage().toFixed(2)}% coverage · ${this.mask.regions()} regions · bbox ${bounds ? `${bounds.x},${bounds.y} ${bounds.width}×${bounds.height}` : 'empty'}`);
  }
  protected draw(): void {
    if (!this.original || !this.mask || !this.preview) return;
    const canvas = this.preview.nativeElement; canvas.width=this.original.width; canvas.height=this.original.height;
    const context=canvas.getContext('2d'); if(!context)return;
    const pixels=new Uint8ClampedArray(this.original.data);
    const soft=this.mask.soft(), binary=this.mask.binary();
    for(let i=0;i<binary.length;i++) {
      const j=i*4;
      if(this.mode==='binary'||this.mode==='soft') {const value=this.mode==='binary'?binary[i]:soft[i];pixels[j]=value;pixels[j+1]=value;pixels[j+2]=value;pixels[j+3]=255;}
      if(this.mode==='overlay'&&binary[i]) {pixels[j]=Math.round(pixels[j]*.45);pixels[j+1]=Math.round(pixels[j+1]*.45+140);pixels[j+2]=Math.round(pixels[j+2]*.45+90);pixels[j+3]=255;}
    }
    context.putImageData(new ImageData(pixels,canvas.width,canvas.height),0,0);
  }
  protected correct(event: PointerEvent): void {
    if (!this.mask || this.mask.status()==='segmentation_required') return;
    const rect=this.preview.nativeElement.getBoundingClientRect();
    const x=Math.floor((event.clientX-rect.left)*this.mask.width()/rect.width),y=Math.floor((event.clientY-rect.top)*this.mask.height()/rect.height);
    try {this.mask.correct(x,y,this.radius,this.paint);this.updateStatus();this.draw();}catch(error){this.status.set(String(error));}
  }
  protected download(which:'binary'|'soft'): void {
    if(!this.mask)return; const bytes=which==='binary'?this.mask.binary_png():this.mask.soft_png();
    const blob=new Blob([Uint8Array.from(bytes)],{type:'image/png'});const url=URL.createObjectURL(blob);
    const link=document.createElement('a');link.href=url;link.download=`object-${which}-mask.png`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
}
