let audioContext;
const captures = new Map();
async function playDoneSound() {
  audioContext ??= new AudioContext();
  await audioContext.resume();
  const now = audioContext.currentTime;
  for (const [frequency, delay, duration] of [[880, 0, .16], [1318.51, .18, .28]]) {
    const tone = audioContext.createOscillator(), gain = audioContext.createGain();
    tone.frequency.value = frequency;
    gain.gain.setValueAtTime(.0001, now + delay);
    gain.gain.exponentialRampToValueAtTime(.2, now + delay + .015);
    gain.gain.exponentialRampToValueAtTime(.0001, now + delay + duration);
    tone.connect(gain).connect(audioContext.destination);
    tone.start(now + delay);
    tone.stop(now + delay + duration + .02);
  }
}

async function startCapture(streamId, key) {
  if (!key) throw new Error('Falta la clave de la captura.');
  if (captures.has(key)) throw new Error('Ya hay una captura en curso.');
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    throw new Error('Chrome no permite grabar el audio de la pestaña.');
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {mandatory: {chromeMediaSource: 'tab', chromeMediaSourceId: streamId}}, video: false,
  });
  const mimeType = ['audio/webm;codecs=opus', 'audio/webm'].find(type => MediaRecorder.isTypeSupported?.(type)) || '';
  const recorder = new MediaRecorder(stream, mimeType ? {mimeType} : undefined);
  const chunks = [];
  recorder.ondataavailable = event => { if (event.data?.size) chunks.push(event.data); };
  const stopped = new Promise((resolve, reject) => {
    recorder.onstop = () => {
      stream.getTracks().forEach(track => track.stop());
      resolve(new Blob(chunks, {type: recorder.mimeType || mimeType || 'audio/webm'}));
    };
    recorder.onerror = event => {
      stream.getTracks().forEach(track => track.stop());
      reject(event.error || new Error('La grabación de la pestaña falló.'));
    };
  });
  recorder.start();
  captures.set(key, {recorder, stopped});
  return {ok: true};
}

async function storeTemporaryBlob(key, blob) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('verosec-extension');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('temporary-downloads', 'readwrite');
      tx.objectStore('temporary-downloads').put(blob, key);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error || new Error('No se pudo guardar la captura.'));
      tx.onerror = () => reject(tx.error || new Error('No se pudo guardar la captura.'));
    });
  } finally { db.close(); }
}

async function stopCapture(key, discard = false) {
  const capture = captures.get(key);
  if (!capture) {
    if (discard) return {ok: true, discarded: true};
    throw new Error('No hay una captura en curso.');
  }
  captures.delete(key);
  if (capture.recorder.state !== 'inactive') capture.recorder.stop();
  const blob = await capture.stopped;
  if (discard) return {ok: true, discarded: true};
  await storeTemporaryBlob(key, blob);
  return {ok: true, key, mimeType: blob.type || 'audio/webm', size: blob.size};
}

async function createDownloadUrl(key, temporary) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('verosec-extension');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const value = await new Promise((resolve, reject) => {
      const request = db.transaction(temporary ? 'temporary-downloads' : 'operations').objectStore(
        temporary ? 'temporary-downloads' : 'operations').get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const blob = temporary ? value : value?.audioBlob;
    return {url:blob ? URL.createObjectURL(blob) : null};
  } finally { db.close(); }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target !== 'offscreen' || sender.url !== chrome.runtime.getURL('background.js')) return;
  if (message.type === 'REVOKE_DOWNLOAD_URL') {
    URL.revokeObjectURL(message.url);
    sendResponse({ok:true});
    return;
  }
  const action = message.type === 'PLAY_DONE' ? playDoneSound() :
    message.type === 'CREATE_DOWNLOAD_URL' ? createDownloadUrl(message.key, message.temporary) :
    message.type === 'START_CAPTURE' ? startCapture(message.streamId, message.key) :
    message.type === 'STOP_CAPTURE' ? stopCapture(message.key, message.discard) : null;
  if (!action) return;
  action.then(result => sendResponse(result ?? {ok:true}), error => sendResponse({error:error.message}));
  return true;
});