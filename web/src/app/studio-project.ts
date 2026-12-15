import type { RamProfile } from './ram-profile';

const viewIds = ['front', 'back', 'left', 'right'];
const maxImage = 20 * 1024 * 1024;
const maxMask = 4 * 1024 * 1024;
const maxProject = 132 * 1024 * 1024;
type EncodedFile = { name: string; type: string; data: string };
export type StudioSettings = {
  name: string; prompt: string; mode: 'fast' | 'quality' | 'enhanced'; inputMode: 'single' | 'multi';
  ram: RamProfile; dimensions: [number, number, number]; detail: number;
  color: string; roughness: number; metallic: number; opacity: number;
  reference?: { view: string; size?: [number, number]; points: (number | null)[]; length: number | null; uncertainty: number | null };
};

async function encode(file: File): Promise<EncodedFile> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return { name: file.name, type: file.type, data: btoa(binary) };
}

function decode(file: EncodedFile, max: number, imageTypes: string[]): File {
  if (!file || typeof file.name !== 'string' || file.name.length > 255 || !imageTypes.includes(file.type)
    || typeof file.data !== 'string' || file.data.length > 4 * Math.ceil(max / 3)) throw Error('Invalid saved image.');
  const binary = atob(file.data);
  if (!binary.length || binary.length > max) throw Error('Saved image is outside the file size limit.');
  return new File([Uint8Array.from(binary, char => char.charCodeAt(0))], file.name, { type: file.type });
}

export async function writeStudioProject(settings: StudioSettings, sources: Record<string, File | undefined>,
  masks: Record<string, File | undefined>, batch?: File[]): Promise<void> {
  if (batch && batch.length !== 6) throw Error('A saved batch requires six original images.');
  const files = [...Object.values(sources), ...Object.values(masks), ...(batch ?? [])];
  const bytes = files.reduce((sum, f) => sum + (f ? 4 * Math.ceil(f.size / 3) : 0), 0);
  if (bytes > maxProject) throw Error('Project file exceeds 132 MiB.');
  const views = await Promise.all(viewIds.filter(id => sources[id]).map(async id => ({
    id, source: await encode(sources[id]!), mask: masks[id] ? await encode(masks[id]!) : undefined,
  })));
  const originals = batch ? await Promise.all(batch.map(encode)) : undefined;
  const blob = new Blob([JSON.stringify({ format: 'wings-studio', version: batch ? 2 : 1, settings, views, batch: originals })], { type: 'application/json' });
  if (blob.size > maxProject) throw Error('Project file exceeds 132 MiB.');
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'wings-project.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export async function readStudioProject(file: File): Promise<{
  settings: StudioSettings; views: { id: string; source: File; mask?: File }[]; batch?: File[];
}> {
  if (file.size > maxProject) throw Error('Project file exceeds 132 MiB.');
  const project = JSON.parse(await file.text());
  const s: StudioSettings | undefined = project?.settings;
  const validNumber = (value: unknown, min: number, max: number) => typeof value === 'number'
    && Number.isFinite(value) && value >= min && value <= max;
  if (project?.format !== 'wings-studio' || ![1, 2].includes(project.version) || !s
    || typeof s.name !== 'string' || !s.name.trim() || s.name.length > 80
    || typeof s.prompt !== 'string' || s.prompt.length > 1000
    || !['fast', 'quality', 'enhanced'].includes(s.mode) || !['single', 'multi'].includes(s.inputMode)
    || !['auto', '2gb', '4gb', '8gb', '16gb', '32gb'].includes(s.ram)
    || !Array.isArray(s.dimensions) || s.dimensions.length !== 3 || !s.dimensions.every(n => validNumber(n, .01, 1000))
    || !Number.isInteger(s.detail) || !validNumber(s.detail, 16, 512)
    || typeof s.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(s.color)
    || ![s.roughness, s.metallic, s.opacity].every(n => validNumber(n, 0, 1))
    || !Array.isArray(project.views) || project.views.length > viewIds.length) throw Error('Invalid WINGS project file.');
  const ids = new Set<string>();
  const views = project.views.map((view: { id: string; source: EncodedFile; mask?: EncodedFile }) => {
    if (!view || !viewIds.includes(view.id) || ids.has(view.id)) throw Error('Invalid or duplicate camera view.');
    ids.add(view.id);
    return {
      id: view.id,
      source: decode(view.source, maxImage, ['image/png', 'image/jpeg', 'image/webp', '']),
      mask: view.mask ? decode(view.mask, maxMask, ['image/png']) : undefined,
    };
  });
  const r = s.reference;
  if (r?.size !== undefined && (!Array.isArray(r.size) || r.size.length !== 2 ||
      !r.size.every(n => Number.isInteger(n) && n > 0))) throw Error('Invalid reference image size.');
  if (r && (!ids.has(r.view) || !Array.isArray(r.points) || r.points.length !== 4
    || !r.points.every(value => value === null || validNumber(value, 0, Number.MAX_SAFE_INTEGER))
    || ![r.length, r.uncertainty].every(value => value === null || validNumber(value, 0, Number.MAX_SAFE_INTEGER)))) {
    throw Error('Invalid project calibration.');
  }
  if (project.version === 2) {
    if (!Array.isArray(project.batch) || project.batch.length !== 6) throw Error('Invalid saved six-image batch.');
    const batch = project.batch.map((image: EncodedFile) => decode(image, maxImage, ['image/png','image/jpeg','image/webp','']));
    return { settings: s, views, batch };
  }
  return { settings: s, views };
}
