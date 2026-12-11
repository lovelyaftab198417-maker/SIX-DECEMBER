import { TestBed } from '@angular/core/testing';
import { App } from './app';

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

  it('offers quality and RAM profile controls', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const selects = fixture.nativeElement.querySelectorAll('section[aria-labelledby="views-title"] select') as NodeListOf<HTMLSelectElement>;
    expect(Array.from(selects[0].options).map(option => option.value)).toEqual(['fast', 'quality', 'enhanced']);
    expect(Array.from(selects[1].options).map(option => option.value)).toEqual(['auto', '2gb', '4gb', '8gb', '16gb', '32gb']);
    expect(Array.from(selects[2].options).map(option => option.value)).toEqual(['single', 'multi']);
  });
});
