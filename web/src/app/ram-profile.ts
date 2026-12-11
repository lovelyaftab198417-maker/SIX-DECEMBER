export type RamProfile = 'auto' | '2gb' | '4gb' | '8gb' | '16gb' | '32gb';

export type RamLimits = {
  memoryGiB: number;
  /** Max X*Y cells for the reconstruction grid. */
  maxPixels: number;
  /** Max grid detail (longest axis resolution). */
  maxDetail: number;
  /** Max source image pixels accepted by the pipeline. */
  maxImagePixels: number;
  /** Max source image side length in pixels. */
  maxImageSide: number;
  /** Step 06 volume grid dimensions [x, y, z]. */
  volume: [number, number, number];
  /** Volume worker memory budget in MiB. */
  volumeBudgetMiB: number;
  /** Depth worker memory budget in bytes. */
  depthMaxBytes: number;
};

// The existing segmentation and boundary workbenches accept up to four million pixels per view.
const STEP_ONE_HANDOFF_MAX_PIXELS = 4_000_000;

export const RAM_LIMITS: Record<Exclude<RamProfile, 'auto'>, RamLimits> = {
  '2gb':  { memoryGiB: 2,  maxPixels: 1_000_000,   maxDetail: 32,  maxImagePixels: 400_000,   maxImageSide: 640,  volume: [128, 192, 64],  volumeBudgetMiB: 32,  depthMaxBytes: 64_000_000 },
  '4gb':  { memoryGiB: 4,  maxPixels: 2_000_000,   maxDetail: 48,  maxImagePixels: 1_000_000,  maxImageSide: 1024, volume: [192, 288, 96],  volumeBudgetMiB: 64,  depthMaxBytes: 128_000_000 },
  '8gb':  { memoryGiB: 8,  maxPixels: 6_000_000,   maxDetail: 72,  maxImagePixels: 2_000_000,  maxImageSide: 1448, volume: [256, 384, 128], volumeBudgetMiB: 128, depthMaxBytes: 256_000_000 },
  '16gb': { memoryGiB: 16, maxPixels: 12_000_000,  maxDetail: 128, maxImagePixels: STEP_ONE_HANDOFF_MAX_PIXELS, maxImageSide: 2048, volume: [320, 480, 160], volumeBudgetMiB: 256, depthMaxBytes: 512_000_000 },
  '32gb': { memoryGiB: 32, maxPixels: 25_000_000,  maxDetail: 192, maxImagePixels: STEP_ONE_HANDOFF_MAX_PIXELS, maxImageSide: 2048, volume: [384, 576, 192], volumeBudgetMiB: 512, depthMaxBytes: 1_024_000_000 },
};

export const RAM_PROFILE_KEYS = Object.keys(RAM_LIMITS) as Array<Exclude<RamProfile, 'auto'>>;

export function detectMemoryGiB(): number {
  const reported = Number((navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8);
  return Number.isFinite(reported) && reported > 0 ? Math.max(2, Math.floor(reported)) : 8;
}

export function resolveRamProfile(requested: RamProfile, detectedMemoryGiB = detectMemoryGiB()): Exclude<RamProfile, 'auto'> {
  if (requested !== 'auto') return requested;
  const detected = Number.isFinite(detectedMemoryGiB) ? Math.max(2, Math.floor(detectedMemoryGiB)) : 8;
  return [...RAM_PROFILE_KEYS].reverse().find(key => RAM_LIMITS[key].memoryGiB <= detected) ?? '2gb';
}

/** Downscale to whole pixels without crossing either the area or longest-side limit. */
export function fitImageDimensions(width: number, height: number, limits: RamLimits): [number, number] {
  const sideLimit = Math.min(limits.maxImageSide, limits.maxImagePixels);
  const scale = Math.min(1, sideLimit / Math.max(width, height),
    Math.sqrt(limits.maxImagePixels / (width * height)));
  return [Math.max(1, Math.floor(width * scale)), Math.max(1, Math.floor(height * scale))];
}

/** Decode an image file and re-encode it as PNG scaled to the profile budget. Returns the original file when it already fits. */
export async function fitImageToRamProfile(file: Blob, limits: RamLimits, name = 'image.png'): Promise<File> {
  const bitmap = await createImageBitmap(file);
  try {
    const [width, height] = fitImageDimensions(bitmap.width, bitmap.height, limits);
    if (width === bitmap.width && height === bitmap.height) {
      return file instanceof File ? file : new File([file], name, { type: 'image/png' });
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas unavailable.');
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(value => value ? resolve(value) : reject(new Error('PNG encoding failed.')), 'image/png'));
    return new File([blob], name, { type: 'image/png' });
  } finally {
    bitmap.close();
  }
}

/** Resize a PNG file to exact dimensions (used to keep supplied masks aligned with fitted views). */
export async function resizePngTo(file: Blob, width: number, height: number): Promise<File> {
  const bitmap = await createImageBitmap(file);
  try {
    if (bitmap.width === width && bitmap.height === height) return file instanceof File ? file : new File([file], 'mask.png', { type: 'image/png' });
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Canvas unavailable.');
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(bitmap, 0, 0, width, height);
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(value => value ? resolve(value) : reject(new Error('PNG encoding failed.')), 'image/png'));
    return new File([blob], file instanceof File ? file.name : 'mask.png', { type: 'image/png' });
  } finally {
    bitmap.close();
  }
}
