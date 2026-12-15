import {Injectable,signal} from '@angular/core';

import type {TextureSource} from './uv-input';
export type SharedObjectVolume={bits:Uint8Array;metadata:string;sources?:readonly TextureSource[]};
@Injectable({providedIn:'root'})
export class ObjectVolumeState {
  readonly current=signal<SharedObjectVolume|null>(null);
  set(bits:Uint8Array,metadata:string,sources?:readonly TextureSource[]):void{this.current.set({bits,metadata,sources});}
  clear():void{this.current.set(null);}
}
