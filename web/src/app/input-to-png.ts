export const MAX_INPUT_IMAGE_BYTES = 20 * 1024 * 1024;

function loadImage(blob: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => { URL.revokeObjectURL(url); resolve(image); };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Image could not be decoded.')); };
    image.src = url;
  });
}

export async function imageBlobToPng(blob: Blob, fileName = 'input.png'): Promise<File> {
  if (!blob.size) throw new Error('Choose a non-empty image.');
  if (blob.size > MAX_INPUT_IMAGE_BYTES) throw new Error('Image must be 20 MB or smaller.');
  const image = await loadImage(blob);
  if (!image.naturalWidth || !image.naturalHeight) throw new Error('Image has invalid dimensions.');
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('PNG conversion is unavailable in this browser.');
  context.drawImage(image, 0, 0);
  const png = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('PNG encoding failed.')), 'image/png'));
  const base = fileName.replace(/\.[^.]+$/, '') || 'input';
  return new File([png], `${base}.png`, { type: 'image/png', lastModified: Date.now() });
}

export async function imageUrlToPng(url: string): Promise<File> {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new Error('Enter a valid direct image URL.'); }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('Image URL must use HTTP or HTTPS.');
  let response: Response;
  try { response = await fetch(parsed, { mode: 'cors', credentials: 'omit' }); }
  catch { throw new Error('The site blocked browser access. Use a direct image URL that allows CORS; webpage screenshot support needs a server renderer.'); }
  if (!response.ok) throw new Error(`Image URL returned HTTP ${response.status}.`);
  const blob = await response.blob();
  if (!blob.type.startsWith('image/')) throw new Error('URL must point directly to an image, not an HTML webpage.');
  return imageBlobToPng(blob, parsed.pathname.split('/').pop() || 'web-image.png');
}
