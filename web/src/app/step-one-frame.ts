import { MAX_INPUT_IMAGE_BYTES } from './input-to-png';
import { fitImageDimensions, type RamLimits } from './ram-profile';

type Size = { width: number; height: number };

/** Choose the same canvas regardless of file order. Clamp again because the
 * maximum width and maximum height may come from different cameras. */
export function batchFrame(sizes: Size[], limits: RamLimits): Size {
  const fitted = sizes.map(s => fitImageDimensions(s.width, s.height, limits));
  const [width, height] = fitImageDimensions(
    Math.max(...fitted.map(s => s[0])), Math.max(...fitted.map(s => s[1])), limits);
  return { width, height };
}

export function insideFrame(source: Size, frame: Size) {
  const scale = Math.min(frame.width / source.width, frame.height / source.height);
  const width = Math.max(1, Math.round(source.width * scale));
  const height = Math.max(1, Math.round(source.height * scale));
  return { width, height, x: Math.floor((frame.width - width) / 2), y: Math.floor((frame.height - height) / 2) };
}

export async function sourceSize(file: File): Promise<Size> {
  if (!file.size) throw new Error('Empty image file.');
  if (file.size > MAX_INPUT_IMAGE_BYTES) throw new Error('Image exceeds the 20 MiB input limit.');
  const bitmap = await createImageBitmap(file);
  try {
    return { width: bitmap.width, height: bitmap.height };
  } finally { bitmap.close(); }
}

export async function frameImage(source: File, frame: Size, name: string) {
  const bitmap = await createImageBitmap(source);
  const canvas = document.createElement('canvas');
  const { width, height } = frame;
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  const rect = insideFrame(bitmap, frame);
  try {
    if (!context) throw new Error('Canvas unavailable for Step 1 filter.');
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, rect.x, rect.y, rect.width, rect.height);
  } finally { bitmap.close(); }

  // A transparent border around an opaque photo would produce a false
  // rectangular foreground in the alpha-only classifier, including Step 2.
  if (rect.width !== width || rect.height !== height) {
    const data = context.getImageData(rect.x, rect.y, rect.width, rect.height).data;
    let opaque = true;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] !== 255) { opaque = false; break; }
    }
    if (opaque) {
      context.globalCompositeOperation = 'destination-over';
      context.fillStyle = '#fff';
      context.fillRect(0, 0, width, height);
    }
  }
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(value => value ? resolve(value) : reject(new Error('PNG encoding failed.')), 'image/png'));
  if (blob.size > 4 * 1024 * 1024) throw new Error('Final PNG exceeds 4 MiB. Choose a lower RAM profile.');
  const file = new File([blob], name, {type: 'image/png'});
  const rgba = new Uint8Array(context.getImageData(0, 0, width, height).data.buffer);
  canvas.width = canvas.height = 0;
  return { source, file, width, height, rect, rgba };
}
