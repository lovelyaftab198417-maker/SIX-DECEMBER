import * as ort from 'onnxruntime-web';

/** ISNet general-use: centered RGB float32 input and sigmoid foreground output. */
export async function inferForeground(rgba: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  const side = 1024;
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = '/ort/';
  const session = await ort.InferenceSession.create('/models/model_quantized.onnx', {executionProviders: ['wasm']});
  const input = new Float32Array(3 * side * side);
  const canvas = new OffscreenCanvas(side, side);
  const context = canvas.getContext('2d', {willReadFrequently: true});
  if (!context) throw new Error('ONNX image canvas unavailable');
  const source = new OffscreenCanvas(width, height);
  const sourceContext = source.getContext('2d');
  if (!sourceContext) throw new Error('ONNX source canvas unavailable');
  sourceContext.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
  context.drawImage(source, 0, 0, side, side);
  const pixels = context.getImageData(0, 0, side, side).data;
  for (let i = 0; i < side * side; i++) {
    for (let channel = 0; channel < 3; channel++) input[channel * side * side + i] = pixels[i * 4 + channel] / 255 - 0.5;
  }
  const output = await session.run({input_image: new ort.Tensor('float32', input, [1, 3, side, side])});
  const probabilities = output['output_image']?.data;
  if (!(probabilities instanceof Float32Array) || probabilities.length !== side * side) throw new Error('Unexpected ISNet output');
  let minimum = Infinity, maximum = -Infinity;
  for (const value of probabilities) { minimum = Math.min(minimum, value); maximum = Math.max(maximum, value); }
  if (!Number.isFinite(minimum) || maximum - minimum < 1e-6) throw new Error('ONNX foreground confidence is invalid');
  const mask = new Uint8ClampedArray(side * side * 4);
  for (let i = 0; i < side * side; i++) {
    const value = Math.round((probabilities[i] - minimum) / (maximum - minimum) * 255);
    mask.set([value, value, value, 255], i * 4);
  }
  context.putImageData(new ImageData(mask, side, side), 0, 0);
  sourceContext.clearRect(0, 0, width, height);
  sourceContext.imageSmoothingEnabled = true;
  sourceContext.drawImage(canvas, 0, 0, width, height);
  const resized = sourceContext.getImageData(0, 0, width, height).data;
  const soft = new Uint8Array(width * height);
  for (let i = 0; i < soft.length; i++) soft[i] = resized[i * 4];
  return soft;
}
