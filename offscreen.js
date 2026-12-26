let audioContext;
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
    message.type === 'CREATE_DOWNLOAD_URL' ? createDownloadUrl(message.key, message.temporary) : null;
  if (!action) return;
  action.then(result => sendResponse(result ?? {ok:true}), error => sendResponse({error:error.message}));
  return true;
});