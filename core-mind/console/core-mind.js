const headers = { 'X-Core-Mind': '1' };
const byId = (id) => document.getElementById(id);
const inputs = new Map();
const previewUrls = new Map();
const outputUrls = new Set();
const downloads = {
  'model.glb': 'Download GLB',
  'rigged.glb': 'Download rigged GLB',
  'mesh.obj': 'Download OBJ',
  'render.png': 'Download render',
  'base-color.png': 'Base Color atlas',
  'normal.png': 'Normal map',
  'roughness.png': 'Roughness map',
  'alignment.json': 'Alignment report',
};
const baseArtifacts = Object.keys(downloads).filter(name => name !== 'rigged.glb' && name !== 'alignment.json');
let running = false;
let ready = false;
let promptReady = false;
let currentJob = null;

const viewLabels = {
  front: 'Front (+Z) · required', back: 'Back (−Z) · required', right: 'Right (+X)',
  left: 'Left (−X)', top: 'Top (+Y)', bottom: 'Bottom (−Y)',
};
for (const [name, label] of Object.entries(viewLabels)) {
  const card = document.createElement('label');
  card.className = 'view';
  card.append(document.createTextNode(label));
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/png,image/jpeg,image/webp';
  input.required = name === 'front' || name === 'back';
  const image = document.createElement('img');
  image.alt = `${name} reference`;
  image.hidden = true;
  input.addEventListener('change', () => {
    if (previewUrls.has(name)) URL.revokeObjectURL(previewUrls.get(name));
    previewUrls.delete(name);
    image.hidden = true;
    image.removeAttribute('src');
    if (input.files[0]) {
      const preview = URL.createObjectURL(input.files[0]);
      previewUrls.set(name, preview);
      image.src = preview;
      image.hidden = false;
    }
  });
  card.append(input, image);
  byId('views').append(card);
  inputs.set(name, input);
}

function syncButtons() {
  byId('generate').disabled = running || !ready;
  byId('generate-single').disabled = running || !ready;
  byId('generate-prompt').disabled = running || !ready || !promptReady;
  byId('apply-materials').disabled = running || !ready || !currentJob;
}

async function api(path, options = {}) {
  const response = await fetch(`/api/core-mind/${path}`, {
    ...options, headers: { ...headers, ...options.headers },
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw Error(error.error || `HTTP ${response.status}`);
  }
  return response;
}

async function checkHealth() {
  byId('refresh-health').disabled = true;
  try {
    const health = await (await api('health', { signal: AbortSignal.timeout(7000) })).json();
    ready = health.engine && health.blender;
    promptReady = health.prompt === true;
    byId('health').textContent = ready ? 'Local studio ready'
      : `Engine ${health.engine ? 'ready' : 'unavailable'} · Blender ${health.blender ? 'ready' : 'unavailable'}`;
    byId('prompt-status').textContent = promptReady
      ? 'The AI provider generates one front reference. Core Mind uses it to reconstruct the model.'
      : 'Connect the image provider to use prompts. Image uploads work locally.';
  } catch (error) {
    ready = false;
    promptReady = false;
    byId('health').textContent = 'Could not reach the local studio.';
  } finally {
    byId('refresh-health').disabled = false;
    syncButtons();
  }
}

function base64(file, limit) {
  if (!file || !file.size || file.size > limit * 1024 * 1024) {
    throw Error(`Choose an image of at most ${limit} MiB.`);
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(Error('Could not read the image.'));
    reader.readAsDataURL(file);
  });
}

function options(mode) {
  return {
    rig: byId(`rig-${mode}`).checked,
    matte: byId(`polish-${mode}`).checked,
    renderSize: Number(byId('render-size').value),
  };
}

function clearResult() {
  byId('downloads').replaceChildren();
  for (const id of ['render', 'reference-preview']) {
    byId(id).hidden = true;
    byId(id).removeAttribute('src');
  }
  for (const url of outputUrls) URL.revokeObjectURL(url);
  outputUrls.clear();
}

function rememberBlob(blob) {
  const url = URL.createObjectURL(blob);
  outputUrls.add(url);
  return url;
}

async function post(path, data) {
  return (await api(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })).json();
}

async function showJob(job) {
  while (job.status === 'running') {
    byId('status').textContent = job.stage;
    await new Promise(resolve => setTimeout(resolve, 1200));
    job = await (await api(`jobs/${job.id}`)).json();
  }
  if (job.status !== 'done') throw Error(job.error || 'Reconstruction failed.');
  currentJob = job.id;
  clearResult();
  const names = job.artifacts ?? baseArtifacts;
  for (const name of names) {
    if (!Object.hasOwn(downloads, name)) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = downloads[name];
    button.onclick = async () => {
      button.disabled = true;
      try {
        const blob = await (await api(`jobs/${job.id}/${name}`)).blob();
        const link = document.createElement('a');
        link.href = rememberBlob(blob);
        link.download = name;
        link.click();
      } catch (error) {
        byId('status').textContent = error.message;
      } finally {
        button.disabled = false;
      }
    };
    byId('downloads').append(button);
  }
  const previews = [['render.png', 'render'], ['reference.png', 'reference-preview']];
  await Promise.all(previews.filter(([name]) => names.includes(name)).map(async ([name, id]) => {
    const image = await (await api(`jobs/${job.id}/${name}`)).blob();
    byId(id).src = rememberBlob(image);
    byId(id).hidden = false;
  }));
  byId('status').textContent = job.warning || 'Complete. Inspect the render and download your model.';
}

function submitForm(id, canRun, submit) {
  byId(id).addEventListener('submit', async (event) => {
    event.preventDefault();
    if (running || !ready || !canRun()) return;
    running = true;
    syncButtons();
    byId('progress').hidden = false;
    byId('status').textContent = 'Submitting your request…';
    byId('result').scrollIntoView?.({ behavior: 'instant' });
    try {
      await showJob(await submit());
    } catch (error) {
      byId('status').textContent = error.message;
    } finally {
      running = false;
      byId('progress').hidden = true;
      syncButtons();
    }
  });
}

submitForm('reconstruct', () => true, async () => {
  const views = {};
  const swapSides = byId('swap-side-cameras').checked;
  for (const [name, input] of inputs) {
    const target = swapSides ? ({left: 'right', right: 'left'}[name] ?? name) : name;
    if (input.files[0]) views[target] = await base64(input.files[0], 4);
  }
  const dimensions = ['width', 'height', 'depth'].map(id => Number(byId(id).value));
  return post('jobs', {
    views, dimensions, mode: byId('mode').value, detail: Number(byId('detail').value),
    requireSix: byId('require-six').checked, alignOpposite: byId('align-opposite').checked,
    ...options('object'),
  });
});

submitForm('single-form', () => true, async () => post('jobs', {
  image: await base64(byId('single-image').files[0], 16), ...options('single'),
}));

submitForm('prompt-form', () => promptReady, () => post('jobs', {
  prompt: byId('prompt-text').value.trim(), ...options('prompt'),
}));

submitForm('materials', () => !!currentJob, async () => {
  const maps = { normalStrength: Number(byId('normal-strength').value) };
  for (const name of ['normal', 'roughness']) {
    const file = byId(`${name}-map`).files[0];
    if (file) maps[name] = await base64(file, 8);
  }
  if (!maps.normal && !maps.roughness) throw Error('Choose at least one map.');
  return post(`jobs/${currentJob}/materials`, maps);
});

window.addEventListener('pagehide', () => {
  for (const url of [...previewUrls.values(), ...outputUrls]) URL.revokeObjectURL(url);
});
byId('refresh-health').addEventListener('click', checkHealth);
checkHealth();
