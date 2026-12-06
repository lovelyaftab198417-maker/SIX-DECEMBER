'use strict';

const localPage = document.body.hasAttribute('data-local-mode');
const api = (localPage ? '' : 'http://127.0.0.1:8792') + '/api/core-mind';
const $ = selector => document.querySelector(selector);
const form = $('#generate');
const state = $('#job-status');
const connection = $('#connection');
const modes = [...form.querySelectorAll('[name=input]')];
const knownTypes = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
const savedJob = 'core-mind-current-job';
const commonError = 'Could not reach the local bridge. Start it on this PC and allow local device access if prompted.';
let health;
let job = sessionStorage.getItem(savedJob);
if (job && !/^[a-f0-9]{32}$/.test(job)) job = null;
let busy = false;
let checking = false;
let timer;
let previewUrl;

function mode() {
  return modes.find(input => input.checked).value;
}

function setStatus(message, error = false) {
  state.textContent = message;
  state.dataset.state = error ? 'error' : 'normal';
}

function sync() {
  const prompt = mode() === 'prompt';
  $('#image-field').hidden = prompt;
  $('#image').required = !prompt;
  $('#prompt-field').hidden = !prompt;
  $('#prompt').required = prompt;
  $('#submit').disabled = busy || checking || !health?.engine || !health?.blender || (prompt && !health?.prompt);
  $('#retry').disabled = checking;
}

async function request(path, {method = 'GET', type, body, timeout = 8000} = {}) {
  const headers = { 'X-Core-Mind': '1' };
  if (type) headers['Content-Type'] = type;
  let response;
  try {
    response = await fetch(api + path, { method, body, headers, signal: AbortSignal.timeout(timeout) });
  } catch {
    throw new Error(commonError);
  }
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    const failure = new Error(error.error || `Bridge request failed (HTTP ${response.status}).`);
    failure.status = response.status;
    throw failure;
  }
  return response;
}

async function connect() {
  checking = true;
  sync();
  try {
    health = await (await request('/health')).json();
    connection.dataset.state = health.engine && health.blender ? 'ready' : 'error';
    if (!health.engine) connection.textContent = 'Rust engine is offline.';
    else if (!health.blender) connection.textContent = 'Blender was not found on the engine PC.';
    else connection.textContent = health.prompt ? 'Engine connected. Image and prompt ready.' : 'Engine connected. Image ready. Prompt setup needed.';
    if (job) {
      clearTimeout(timer);
      void follow(job);
    }
  } catch (error) {
    health = null;
    connection.dataset.state = 'error';
    connection.textContent = error.message;
  } finally {
    checking = false;
    sync();
  }
}

async function artifact(id, name) {
  return (await request(`/jobs/${id}/${name}`, {timeout: 30000})).blob();
}

async function showOutputs(id) {
  $('#downloads').hidden = false;
  try {
    const blob = await artifact(id, 'render.png');
    if (id !== job) return;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = URL.createObjectURL(blob);
    $('#render').src = previewUrl;
    $('#render').hidden = false;
    $('#empty').hidden = true;
  } catch (error) {
    $('#output-status').textContent = error.message;
  }
}

async function follow(id) {
  try {
    const record = await (await request(`/jobs/${id}`)).json();
    if (id !== job) return;
    busy = record.status === 'running';
    sync();
    if (busy) {
      setStatus(record.stage + '…');
      timer = setTimeout(() => void follow(id), 2000);
    } else if (record.status === 'done') {
      setStatus('Model ready. All three outputs are available.');
      void showOutputs(id);
    } else {
      setStatus(`${record.stage}. ${record.error}`, true);
    }
  } catch (error) {
    if (id !== job) return;
    if (error.status === 404) {
      job = null;
      busy = false;
      sessionStorage.removeItem(savedJob);
      $('#downloads').hidden = true;
      sync();
    }
    setStatus(error.message, true);
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy || checking || !health?.engine || !health?.blender) return;
  let body, type;
  if (mode() === 'prompt') {
    const prompt = $('#prompt').value.trim();
    if (!health.prompt || prompt.length < 3) {
      setStatus('Enter a prompt with at least 3 characters and check the prompt service.', true);
      return;
    }
    body = JSON.stringify({ prompt });
    type = 'application/json';
  } else {
    body = $('#image').files[0];
    type = knownTypes[body?.name.split('.').at(-1).toLowerCase()];
    if (!type || body.size > 16 * 1024 * 1024) {
      setStatus('Choose PNG, JPEG or WebP up to 16 MB.', true);
      return;
    }
  }
  const previousJob = job;
  busy = true;
  sync();
  setStatus('Submitting input…');
  try {
    const record = await (await request('/jobs', { method: 'POST', type, body, timeout: 60000 })).json();
    clearTimeout(timer);
    job = record.id;
    sessionStorage.setItem(savedJob, job);
    $('#downloads').hidden = $('#render').hidden = true;
    $('#empty').hidden = false;
    $('#output-status').textContent = 'The engine estimates depth and unseen surfaces from one view.';
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = undefined;
    await follow(job);
  } catch (error) {
    if (job === previousJob) busy = false;
    sync();
    setStatus(error.message, true);
  }
});

$('#downloads').addEventListener('click', async event => {
  const button = event.target.closest('button[data-file]');
  if (!button || !job) return;
  button.disabled = true;
  const name = button.dataset.file;
  try {
    const url = URL.createObjectURL(await artifact(job, name));
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  } catch (error) {
    $('#output-status').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

for (const input of modes) input.addEventListener('change', sync);
$('#retry').addEventListener('click', connect);
if (!localPage) $('#dashboard').href = '/';
if (job) busy = true;
void connect();
