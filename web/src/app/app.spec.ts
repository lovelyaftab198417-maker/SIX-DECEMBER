import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { App } from './app';
import { StepOneWasmFilter, type StepOneFilterResult } from './step-one-wasm-filter';
import { ObjectMaskWorkbench } from './object-mask-workbench';
import { ObjectSegmentationWorkbench } from './object-segmentation-workbench';
import { ObjectBoundaryWorkbench } from './object-boundary-workbench';
import { ObjectDepthWorkbench } from './object-depth-workbench';

describe('App', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
    })
      .compileComponents();
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;
    expect(app).toBeTruthy();
  });

  it('should show object input and local processing controls', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('h1')?.textContent).toContain('Universal Object Reconstruction Studio');
    expect(compiled.querySelector('form[aria-label="Image and prompt input"] input[type="file"]')).toBeTruthy();
    expect(compiled.querySelector('#mask-title')?.textContent).toContain('Object Mask Engine');
    expect(compiled.querySelector('#segment-title')?.textContent).toContain('Object Segmentation Engine');
    expect(compiled.querySelector('#boundary-title')?.textContent).toContain('Object Boundary Engine');
    expect(compiled.querySelector('#depth-title')?.textContent).toContain('Object Depth Engine');
    expect(compiled.querySelector('#volume-title')?.textContent).toContain('Object Volume Engine');
    expect(compiled.querySelector('#geometry-title')?.textContent).toContain('Object 3D Geometry Engine');
    expect(compiled.querySelector('button.primary')?.textContent).toContain('Reconstruct object');
  });

  it('propagates edited batch masks and drops stale segment maps when inputs change', () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    const child = <T>(type: new (...args: never[]) => T): T =>
      fixture.debugElement.query(By.directive(type)).componentInstance;
    const filter = child(StepOneWasmFilter);
    const source = new File([], 'view.png');
    const view = 'batch-1';
    const item: StepOneFilterResult = {
      id: view, index: 1, source, file: source, width: 2, height: 1, status: 'ready',
      foreground: 1, background: 1, regions: 1, coverage: 50, bounds: null,
      binary: new Uint8Array([255, 0]), soft: new Uint8Array([200, 0]),
      binaryFile: new File([], 'initial.png'), softFile: null,
    };
    filter.batchReady.emit({ profile: '8gb', width: 2, height: 1, items: [item] });
    fixture.detectChanges();
    const mask = child(ObjectMaskWorkbench);
    const segment = child(ObjectSegmentationWorkbench);
    const boundary = child(ObjectBoundaryWorkbench);
    const edited = { source, file: new File([], 'edited.png'), width: 2, height: 1,
      binary: new Uint8Array([0, 255]), soft: new Uint8Array([0, 220]) };
    mask.maskReady.emit({ view, source, artifact: edited });
    fixture.detectChanges();
    expect(mask.filteredBatch[0]).toBe(item);
    for (const stage of [segment, boundary, child(ObjectDepthWorkbench)]) {
      expect(stage.filteredBatch[0].binaryFile).toBe(edited.file);
      expect(stage.filteredBatch[0].binary).toBe(edited.binary);
      expect(stage.filteredBatch[0].soft).toBe(edited.soft);
    }
    const map = { ...edited, maskFile: edited.file, segmentMap: new Uint32Array([0, 1]) };
    segment.segmentsReady.emit({ view, source, artifact: map });
    fixture.detectChanges();
    expect(boundary.segmentArtifacts[view]).toBe(map);
    mask.maskReady.emit({ view, source, artifact: { ...edited, file: new File([], 'new.png') } });
    segment.segmentsReady.emit({ view, source, artifact: map });
    fixture.detectChanges();
    expect(child(ObjectDepthWorkbench).segmentArtifacts[view]).toBeUndefined();
    filter.batchReady.emit(null);
    fixture.detectChanges();
    expect(segment.filteredBatch).toHaveLength(0);
    expect(segment.stepMasks[view]).toBeUndefined();
  });

  it('offers quality and RAM profile controls', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const selects = fixture.nativeElement.querySelectorAll('section[aria-labelledby="views-title"] select') as NodeListOf<HTMLSelectElement>;
    expect(Array.from(selects[0].options).map(option => option.value)).toEqual(['fast', 'quality', 'enhanced']);
    expect(Array.from(selects[1].options).map(option => option.value)).toEqual(['auto', '2gb', '4gb', '8gb', '16gb', '32gb']);
    expect(Array.from(selects[2].options).map(option => option.value)).toEqual(['single', 'multi']);
  });
});
