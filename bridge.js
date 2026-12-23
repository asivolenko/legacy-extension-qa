// Isolated-world relay between the harness window and inject.js in the page.
let seq = 0;
const pending = new Map();

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.kh) return;
  const id = ++seq;
  pending.set(id, sendResponse);
  window.postMessage({ __kh: 'cmd', id, cmd: msg.cmd, payload: msg.payload }, '*');
  return true; // answer comes later
});

window.addEventListener('message', (e) => {
  if (e.source !== window || !e.data || e.data.__kh !== 'res') return;
  const reply = pending.get(e.data.id);
  if (!reply) return;
  pending.delete(e.data.id);
  reply(e.data.result);
});
