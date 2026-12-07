import * as ort from 'onnxruntime-web';

export async function inferDepth(rgba: Uint8Array, width: number, height: number): Promise<{values: Float32Array; validity: Uint8Array}> {
  const side = 518;
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = '/ort/';
  const session = await ort.InferenceSession.create('/models/depth/model_quantized.onnx', {executionProviders: ['wasm']});
  const source = new OffscreenCanvas(width, height), sourceContext = source.getContext('2d');
  if (!sourceContext) throw new Error('Depth source canvas unavailable');
  sourceContext.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
  const inputCanvas = new OffscreenCanvas(side, side), inputContext = inputCanvas.getContext('2d', {willReadFrequently: true});
  if (!inputContext) throw new Error('Depth input canvas unavailable');
  inputContext.drawImage(source, 0, 0, side, side);
  const pixels = inputContext.getImageData(0, 0, side, side).data, input = new Float32Array(3 * side * side);
  const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
  for (let i = 0; i < side * side; i++) for (let c = 0; c < 3; c++) input[c * side * side + i] = (pixels[i * 4 + c] / 255 - mean[c]) / std[c];
  const output = await session.run({pixel_values: new ort.Tensor('float32', input, [1, 3, side, side])});
  const data = output['predicted_depth']?.data;
  if (!(data instanceof Float32Array) || data.length !== side * side) throw new Error('Unexpected Depth Anything output');
  let min = Infinity, max = -Infinity; for (const value of data) { min = Math.min(min, value); max = Math.max(max, value); }
  if (!Number.isFinite(min) || max <= min) throw new Error('Depth output has no usable range');
  const map = new Uint8ClampedArray(side * side * 4);
  for (let i = 0; i < data.length; i++) { const value = Math.round((data[i] - min) / (max - min) * 255); map.set([value, value, value, 255], i * 4); }
  inputContext.putImageData(new ImageData(map, side, side), 0, 0);
  sourceContext.clearRect(0, 0, width, height); sourceContext.drawImage(inputCanvas, 0, 0, width, height);
  const resized = sourceContext.getImageData(0, 0, width, height).data, values = new Float32Array(width * height), validity = new Uint8Array(width * height);
  for (let i = 0; i < values.length; i++) { values[i] = resized[i * 4] / 255; validity[i] = 255; }
  return {values, validity};
}
