import {Injectable,signal} from '@angular/core';

export type SharedObjectVolume={bits:Uint8Array;metadata:string};
@Injectable({providedIn:'root'})
export class ObjectVolumeState {
  readonly current=signal<SharedObjectVolume|null>(null);
  set(bits:Uint8Array,metadata:string):void{this.current.set({bits,metadata});}
  clear():void{this.current.set(null);}
}
