/* global KH_TESTS, KH_PAGES, KH_METRICS, KHdsp */
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Blocked extends Error {}
class ModeBlocked extends Blocked {
  constructor(target, observed) {
    super((observed ? observed + '\n' : '') + modeText(target));
    this.target = target;
  }
}
const KRISP_ACCOUNT_URL = 'https://account.krisp.ai';
function modeText(target) {
  const steps = 'Krisp menu → profile icon → your email → Team settings → EQ testing AL → Products';
  return target === 'ac'
    ? `If Accent Conversion is off for the team, enable it: ${steps} → Accent Conversion → enable Agent accent conversion. Then press Retry.`
    : `If Noise Cancellation is off for the team, enable it: ${steps} → Noise Cancellation. Then press Retry.`;
}

function accentFromFile(urlOrFile) {
  if (!urlOrFile) return null;
  const file = String(urlOrFile).split('/').pop();
  for (const [id, a] of Object.entries(KH_ACCENTS)) if (a.file.test(file)) return id;
  return file;
}
const accentName = (id) => (id ? (KH_ACCENTS[id] || { label: id }).label : 'unknown');

// ---------- Moving audio to and from the page in chunks ----------
const CHUNK = 1 << 20; // samples per message (~2.7 MB of text)
async function uploadAudio(tabId, f32, R, opts, onProgress) {
  const begin = await sendCmd(tabId, 'prepareBegin', { total: f32.length, rate: R, ...opts });
  for (let o = 0; o < f32.length; o += CHUNK) {
    await sendCmd(tabId, 'prepareChunk', { pcm: KHdsp.toB64(f32.subarray(o, o + CHUNK)) }, 60000);
    if (onProgress) onProgress(Math.min(1, (o + CHUNK) / f32.length));
  }
  const end = await sendCmd(tabId, 'prepareEnd', {}, 60000);
  return { ...begin, ...end };
}
async function downloadRec(tabId, which, length) {
  const out = new Float32Array(length);
  for (let o = 0; o < length; o += CHUNK) {
    const r = await sendCmd(tabId, 'fetchRec', { which, offset: o, count: CHUNK }, 60000);
    out.set(KHdsp.fromB64(r.pcm), o);
  }
  return out;
}

// Krisp reads its team settings at startup. Restarting it makes it pick up a
// changed setting right away instead of within 3 hours.
async function findKrisp() {
  const all = await chrome.management.getAll();
  return all.find((x) => x.type === 'extension' && x.id !== chrome.runtime.id && /^Krisp for /.test(x.name) && x.enabled) || null;
}

async function restartKrisp() {
  const all = await chrome.management.getAll();
  const krisp = all.find((x) => x.type === 'extension' && x.id !== chrome.runtime.id && /^Krisp for /.test(x.name) && x.enabled);
  if (!krisp) return 'Krisp extension not found or not enabled.';
  try {
    await chrome.management.setEnabled(krisp.id, false);
    await sleep(1000);
    await chrome.management.setEnabled(krisp.id, true);
  } catch (e) {
    return 'Could not restart Krisp (' + e.message + '). Open the Krisp menu once so it reloads its settings.';
  }
  await sleep(5000); // service worker start + profile fetch
  return null;
}
class Stopped extends Error {}

const state = {
  results: {},
  running: false,
  stopRequested: false,
  testTabId: null,
  debuggerTabs: new Set(),
  samples: {}, // slot -> { name, rate, data: Float32Array }
  baselineLatency: null,
  lastKrisp: null,
  bannerResolve: null,
};

// ---------- Messaging with the test page ----------
function sendCmd(tabId, cmd, payload, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`The page did not answer (${cmd}).`)), timeoutMs);
    chrome.tabs.sendMessage(tabId, { kh: true, cmd, payload }, { frameId: 0 }, (r) => {
      clearTimeout(timer);
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!r) return reject(new Error(`Empty answer from the page (${cmd}).`));
      if (r.error) return reject(new Error(r.error));
      resolve(r);
    });
  });
}

// ---------- CPU sampling (chrome.processes, Developer channel) ----------
class CpuSampler {
  constructor() { this.listener = null; this.samples = []; }
  async start(tabId, onSample) {
    this.stop();
    this.samples = [];
    if (!chrome.processes) return false;
    const pid = await new Promise((r) => chrome.processes.getProcessIdForTab(tabId, (id) => {
      void chrome.runtime.lastError;
      r(id);
    }));
    if (pid === undefined) return false;
    this.listener = (procs) => {
      const p = procs[pid];
      if (!p) return;
      this.samples.push({ cpu: p.cpu, mem: p.privateMemory });
      if (onSample) onSample(p.cpu);
    };
    chrome.processes.onUpdatedWithMemory.addListener(this.listener);
    return true;
  }
  stop() {
    if (this.listener) {
      chrome.processes.onUpdatedWithMemory.removeListener(this.listener);
      this.listener = null;
    }
    return this.samples.slice();
  }
}
const runCpu = new CpuSampler();
const manualCpu = new CpuSampler();

// ---------- Driving the demo page ----------
async function openTestPage(url, overrides = {}) {
  const token = 'kh=' + Date.now();
  const extra = Object.entries(overrides).filter(([, v]) => v).map(([k, v]) => `&${k}=${encodeURIComponent(v)}`).join('');
  const target = url + (url.includes('?') ? '&' : '?') + token + extra;
  let tab = null;
  if (state.testTabId !== null) {
    try { tab = await chrome.tabs.get(state.testTabId); } catch (e) { tab = null; }
  }
  if (tab) {
    await chrome.tabs.update(tab.id, { url: target, active: true });
  } else {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    tab = win
      ? await chrome.tabs.create({ windowId: win.id, url: target, active: true })
      : (await chrome.windows.create({ url: target, type: 'normal' })).tabs[0];
    state.testTabId = tab.id;
  }
  const until = Date.now() + 30000;
  for (;;) {
    checkStop();
    const t = await chrome.tabs.get(state.testTabId).catch(() => null);
    if (!t) throw new Error('The test tab was closed.');
    if (t.status === 'complete' && (t.url || '').includes(token)) break;
    if (Date.now() > until) throw new Error('The test page took too long to load. Check the internet connection.');
    await sleep(200);
  }
  await sleep(800);
  return state.testTabId;
}

async function attachDebugger(tabId) {
  if (state.debuggerTabs.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    if (!/already attached/i.test(e.message)) throw new Error('Could not control the test page: ' + e.message);
  }
  state.debuggerTabs.add(tabId);
}
chrome.debugger.onDetach.addListener((src) => state.debuggerTabs.delete(src.tabId));
async function detachAll() {
  for (const id of state.debuggerTabs) {
    try { await chrome.debugger.detach({ tabId: id }); } catch (e) {}
  }
  state.debuggerTabs.clear();
}

// A real (trusted) click, like a person's, so the page may start audio.
async function trustedClick(tabId, text) {
  const expr = `(() => {
    const want = ${JSON.stringify(text)};
    const b = [...document.querySelectorAll('button,[role=button]')]
      .find((x) => (x.textContent || '').trim().toLowerCase().includes(want));
    if (!b) return null;
    b.scrollIntoView({ block: 'center' });
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, disabled: !!b.disabled };
  })()`;
  const r = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: expr, returnByValue: true });
  const v = r && r.result && r.result.value;
  if (!v) throw new Error(`Couldn't find the "${text}" button on the test page. The page may have changed.`);
  if (v.disabled) throw new Error(`The "${text}" button is disabled on the test page.`);
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: v.x, y: v.y });
  for (const type of ['mousePressed', 'mouseReleased']) {
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type, x: v.x, y: v.y, button: 'left', clickCount: 1 });
  }
}

// ---------- Krisp state from its own page logs ----------
const KRISP_WORDS = {
  absent: 'not running on the test page',
  off: 'turned off',
  nc: 'noise cancellation on',
  ac: 'accent conversion on',
  inactive: 'on, but its filter did not attach',
  signedout: 'signed out',
  unknown: 'running, state unclear',
};
const REQUIRED_WORDS = { off: 'Krisp off', nc: 'Noise cancellation', ac: 'Accent conversion' };

// Krisp 2.x: state comes from the config it last applied plus what happened to the stream.
function krispStateV2(logs, cfg, present) {
  const rev = [...logs].reverse();
  const outcome = rev.find((l) => /^patch: (stream returned to page|NC INACTIVE - fallback|no filter attached|signed out - microphone not processed|getUserMedia before config - passthrough|concurrent stream limit reached)/.test(l.message || ''));
  const filter = rev.find((l) => l.message === 'patch: filter built for stream');
  const info = {
    modelKey: cfg && cfg.mode === 'ac' ? String(cfg.modelAR || '').split('/').pop() || null : (filter && filter.meta && filter.meta.sdk) || (cfg && cfg.mode) || null,
    deviceLabel: null,
    stages: cfg ? cfg.stages : null,
    warnings: rev.filter((l) => l.level === 'warn' || l.level === 'error').slice(0, 8).map((l) => `${l.level}: ${l.message}`),
  };
  if (!present && !cfg) return { state: 'absent', ...info };
  if (cfg && cfg.signedIn === false) return { state: 'signedout', ...info };
  if (!cfg || !outcome) return { state: 'unknown', ...info };
  if (cfg.enabled === false) return { state: 'off', ...info };
  if (outcome.message === 'patch: stream returned to page' && filter) return { state: cfg.mode === 'ac' ? 'ac' : 'nc', ...info };
  return { state: 'inactive', reason: outcome.message.replace(/^patch: /, ''), ...info };
}

function krispState(logs, present) {
  const rev = [...logs].reverse();
  const streamLog = rev.find((l) => /^patch: NC (ACTIVE|INACTIVE)/.test(l.message || ''));
  const model = rev.find((l) => l.message === 'patch: model loaded');
  const init = rev.find((l) => l.message === 'patch: SDK init');
  const meta = (streamLog && streamLog.meta) || {};
  const info = {
    modelKey: meta.modelKey || (model && model.meta && model.meta.activeModelKey) || null,
    deviceLabel: meta.deviceLabel || null,
    warnings: rev.filter((l) => l.level === 'warn' || l.level === 'error').slice(0, 8).map((l) => `${l.level}: ${l.message}`),
  };
  if (!present && !init) return { state: 'absent', ...info };
  if (!streamLog) return { state: 'unknown', ...info };
  let s;
  if (meta.featureEnabled === false) s = 'off';
  else if (/^patch: NC ACTIVE/.test(streamLog.message)) s = meta.isACMode ? 'ac' : 'nc';
  else s = 'inactive';
  return { state: s, isACMode: !!meta.isACMode, featureEnabled: meta.featureEnabled, ...info };
}

function needText(required, krisp) {
  const now = `Krisp was ${KRISP_WORDS[krisp.state] || krisp.state}.`;
  if (required === 'off') return `This test needs Krisp turned off. ${now} Turn it off in the Krisp menu, then retry.`;
  if (required === 'nc') return `This test needs Krisp noise cancellation turned on. ${now} Switch it in the Krisp menu, then retry.`;
  return `This test needs Krisp accent conversion turned on. ${now} Switch it in the Krisp menu, then retry.`;
}

function micProblem(st) {
  if (!st) return 'The test page did not answer. Reload it and retry.';
  if (st.permission === 'denied' || /NotAllowed|Permission/i.test(st.gumError || '')) {
    return 'Microphone access is blocked for cdn.krisp.ai. In the test tab, click the icon at the left of the address bar, set Microphone to Allow, then retry.';
  }
  if (st.gumError) return `The page asked for the microphone but Chrome refused: ${st.gumError}. Check that a microphone is connected and not in use, then retry.`;
  if (st.permission === 'prompt') {
    return 'Chrome is asking for microphone access in the test tab (it is now in front). Click Allow there, then retry.';
  }
  if (!st.gumCalls && !st.legacyCalls) {
    return 'After clicking Start Recording, the page never asked for the microphone. The click may have missed the button, or the page changed. Look at the test tab: if it shows "Recording", tell me; otherwise press Retry.';
  }
  return `The page asked for the microphone (${st.gumCalls + st.legacyCalls} time(s)) but the harness could not see the audio Krisp returned. Retry once; if it happens again, send me a screenshot of the test tab and this message.`;
}

// ---------- Checks ----------
function evaluate(test, m) {
  return Object.entries(test.checks).map(([key, lim]) => {
    const v = m[key];
    if (v === null || v === undefined || Number.isNaN(v)) return { key, value: null, lim, ok: null };
    let ok = true;
    if (lim.min !== undefined && v < lim.min) ok = false;
    if (lim.max !== undefined && v > lim.max) ok = false;
    return { key, value: v, lim, ok };
  });
}

// ---------- One test ----------
function checkStop() {
  if (state.stopRequested) throw new Stopped('Stopped.');
}

async function runTest(t) {
  const res = { id: t.id, status: 'running', step: '', startedAt: new Date().toISOString() };
  const step = (s) => {
    res.step = s;
    setResult(t.id, res);
    setLive(`${t.id}: ${s}`);
  };
  setResult(t.id, res);

  const slot = t.signal.sample || 'default';
  if (t.signal.speech && !state.samples[slot]) {
    throw new Blocked(`This test needs the "${sampleLabel(slot)}" recording. Load it in the Recordings section, then retry.`);
  }

  step('Opening the test page');
  const auto = $('autoToggle').checked;
  const autoModel = auto && t.accent && $('autoAccent').checked;
  const tabId = await openTestPage(KH_PAGES[t.page], {
    khMode: auto ? t.krisp : null,
    khModel: autoModel ? KH_ACCENTS[t.accent].modelFile : null,
  });
  await attachDebugger(tabId);

  step('Waiting for Krisp');
  let st = null;
  for (let i = 0; i < 25; i++) {
    st = await sendCmd(tabId, 'status');
    if (st.krispInstalled || st.krispWrapped) break;
    await sleep(300);
    checkStop();
  }
  if (st.otherVirtualMic) {
    throw new Blocked('The separate Virtual Mic extension is also active and will interfere. Turn it off in chrome://extensions, then retry.');
  }
  const krispPresent = st.krispInstalled || st.krispWrapped;
  if (t.krisp !== 'off' && !krispPresent) {
    throw new Blocked('Krisp is not running on the test page. Check that you are signed in to Krisp and it is turned on, then retry.');
  }
  if (krispPresent && st.v2 !== false) {
    // Krisp 2.x sends its settings (AUDIO_CONFIG) once its page script is installed. Right after
    // Krisp starts or restarts this can take a while, so wait up to 25 s before judging anything.
    step("Waiting for Krisp's settings");
    for (let i = 0; i < 125 && !(st.cfg && st.cfg.stages); i++) {
      await sleep(200);
      st = await sendCmd(tabId, 'status');
      checkStop();
    }
    if (st.v2 && !(st.cfg && st.cfg.stages)) {
      res.diag = { krispLog: (st.recentLogs || []) };
      throw new Blocked("Krisp is running on the test page but did not send its settings within 25 seconds, so the test can't tell which features it will use. Press Retry; if it keeps happening, open the Krisp popup once and retry.");
    }
  }
  if (st.v2 && st.cfg) {
    res.krispSettings = { stages: st.cfg.stages, mode: st.cfg.mode, enabled: st.cfg.enabled, signedIn: st.cfg.signedIn };
    if (st.cfg.signedIn === false) throw new Blocked('Krisp is signed out, so it will not process the microphone. Sign in to Krisp, then retry.');
    if (t.krisp !== 'off' && !(st.cfg.stages || []).includes(t.krisp)) {
      const sent = (st.cfg.stages || []).map((x) => REQUIRED_WORDS[x] || x).join(' and ') || 'no features';
      throw new ModeBlocked(t.krisp, `Krisp's settings for this page include ${sent}, but not ${REQUIRED_WORDS[t.krisp]}.`);
    }
    if (!auto && t.krisp !== 'off' && (st.cfg.mode !== t.krisp || st.cfg.enabled === false)) {
      throw new Blocked(`This test needs ${REQUIRED_WORDS[t.krisp]} switched on in the Krisp menu (Krisp is ${st.cfg.enabled === false ? 'off' : KRISP_WORDS[st.cfg.mode]}). Switch it, then retry, or tick "Turn Krisp on and off automatically".`);
    }
  }
  if (!st.v2 && t.krisp !== 'off' && st.sdkInit && st.sdkInit.meta) {
    const isAC = !!st.sdkInit.meta.isACMode;
    if (t.krisp === 'ac' && !isAC) throw new ModeBlocked('ac');
    if (t.krisp === 'nc' && isAC) throw new ModeBlocked('nc');
  }

  step('Preparing test audio');
  const R = st.rate;
  const sample = t.signal.speech ? state.samples[slot] : null;
  const speech = sample ? KHdsp.resample(sample.data, sample.rate, R) : null;
  const built = KHdsp.buildSignal(t.signal, speech, R);
  const prep = await uploadAudio(tabId, built.mix, R, { muteMic: $('muteMic').checked }, (f) =>
    step(`Preparing test audio (${Math.round(f * 100)}%)`));
  if (krispPresent && !prep.krispWrapped) {
    throw new Error('Krisp is not between the page and the test microphone, so its output cannot be measured. Reload this extension and Krisp in chrome://extensions, then retry.');
  }

  let forced = false;
  if (krispPresent && $('autoToggle').checked) {
    step(t.krisp === 'off' ? 'Turning Krisp off' : 'Turning Krisp on');
    await sendCmd(tabId, 'setKrisp', { enabled: t.krisp !== 'off' });
    forced = true;
  }

  let rec;
  try {
    await runCpu.start(tabId, setLiveCpu);
    step('Pressing Start Recording');
    await trustedClick(tabId, 'start recording');

    step('Waiting for the microphone');
    let got = false;
    let last = null;
    let shownPrompt = false;
    for (let i = 0; i < 80; i++) {
      last = await sendCmd(tabId, 'status');
      if (last.hasStream) { got = true; break; }
      if (last.gumError) break;
      if (last.permission === 'prompt' && !shownPrompt && i >= 4) {
        // Chrome is asking for permission in the test tab: bring it to the front.
        shownPrompt = true;
        step('Allow microphone access in the test tab');
        const tab = await chrome.tabs.get(tabId);
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      await sleep(250);
      checkStop();
    }
    if (!got) throw new Blocked(micProblem(last));

    if (t.krisp !== 'off') {
      step('Waiting for Krisp to attach its filter');
      for (let i = 0; i < (t.krisp === 'ac' ? 240 : 120); i++) {
        const s = await sendCmd(tabId, 'status');
        if (s.streamLog) break;
        await sleep(250);
        checkStop();
      }
    }

    const durSec = built.mix.length / R;
    step(`Playing ${fmtDur(durSec)} of test audio`);
    const toggles = (t.toggles || []).map((x) => ({ at: x.at + built.layout.firstSound / R, enabled: x.enabled }));
    rec = await sendCmd(tabId, 'play', { toggles }, (durSec + 45) * 1000);
    step('Pressing Stop Recording');
    await trustedClick(tabId, 'stop recording').catch(() => {});
  } finally {
    var samples = runCpu.stop(); // eslint-disable-line no-var
    setLiveCpu(null);
  }

  step('Analysing');
  const krisp = rec.v2 ? krispStateV2(rec.logs || [], rec.cfg, krispPresent) : krispState(rec.logs || [], krispPresent);
  if (t.accent) res.accentLoaded = accentFromFile(rec.cfg ? rec.cfg.modelAR : null);
  state.lastKrisp = krisp;
  renderChips();
  if (forced) krisp.setBy = 'harness';
  const stateOk = t.krisp === 'off'
    ? krisp.state === 'off' || krisp.state === 'absent'
    : krisp.state === t.krisp || krisp.state === 'inactive';
  if (!stateOk) {
    if (krisp.state === 'signedout') throw new Blocked('Krisp is signed out, so it did not process the microphone. Sign in to Krisp, then retry.');
    if (!rec.v2 && ((t.krisp === 'ac' && krisp.state === 'nc') || (t.krisp === 'nc' && krisp.state === 'ac'))) throw new ModeBlocked(t.krisp);
    throw new Blocked(needText(t.krisp, krisp));
  }

  step('Collecting the recording');
  const out = await downloadRec(tabId, 'out', rec.length);
  const inj = await downloadRec(tabId, 'inj', rec.length);
  const an = KHdsp.analyze({ rate: rec.rate, out, inj }, built);
  if (an.error) throw new Error(an.error);
  const m = an.metrics;

  if (t.windows) {
    for (const [key, [from, to]] of Object.entries(t.windows)) {
      const a = Math.round((from + built.layout.firstSound / R) * R);
      const b = Math.round((to + built.layout.firstSound / R) * R);
      const rin = KHdsp.rms(built.mix, a, b);
      const rout = KHdsp.rms(an.outAligned, a, b);
      m[key] = Math.min(60, KHdsp.db(rin) - KHdsp.db(rout));
    }
  }

  const cpus = samples.map((s) => s.cpu).filter(Number.isFinite);
  if (cpus.length) {
    m.cpuMedian = KHdsp.percentile(cpus, 50);
    m.cpuP95 = KHdsp.percentile(cpus, 95);
  }
  const mems = samples.map((s) => s.mem).filter(Number.isFinite);
  if (mems.length) m.memPeakMB = Math.max(...mems) / 1048576;
  if (t.krisp === 'off' && m.latencyMs != null) state.baselineLatency = m.latencyMs;
  if (t.krisp !== 'off' && m.latencyMs != null && state.baselineLatency != null) {
    m.addedLatencyMs = m.latencyMs - state.baselineLatency;
  }

  const checks = evaluate(t, m);
  let status = checks.some((c) => c.ok === false) ? 'failed' : 'passed';
  let message = '';
  if (krisp.state === 'inactive') {
    status = 'failed';
    message = `Krisp was on but did not process the audio${krisp.reason ? ` (${krisp.reason})` : ''}.`;
  }
  if (t.accent && res.accentLoaded !== t.accent) {
    status = 'failed';
    message = (message ? message + ' ' : '') + (autoModel
      ? `The harness asked for the ${accentName(t.accent)} model, but Krisp ran ${accentName(res.accentLoaded)}.`
      : `Krisp ran the ${accentName(res.accentLoaded)} accent model, not ${accentName(t.accent)}. Krisp 2.1.1 always picks the Filipino model for US output (ModelUrlResolver.ts), so this is expected to fail until that is fixed. Tick "Pick the accent model automatically" to test the ${accentName(t.accent)} model itself.`);
  }
  if (!cpus.length) message = (message ? message + ' ' : '') + 'CPU was not measured (needs the Developer channel).';

  Object.assign(res, {
    status, step: '', message, metrics: m, checks, krisp,
    cpuSamples: cpus.length, constraints: rec.constraints || null, trackLabel: rec.trackLabel || null,
    tapVia: rec.tapVia || null,
    durationSec: built.mix.length / R, rate: R, finishedAt: new Date().toISOString(),
    audio: {
      input: URL.createObjectURL(KHdsp.wavBlob(built.mix, R)),
      output: URL.createObjectURL(KHdsp.wavBlob(an.outAligned, R)),
    },
  });
  if ($('saveAudio').checked) {
    res.savedFiles = [];
    for (const [kind, url] of [['input', res.audio.input], ['output', res.audio.output]]) {
      const name = `${state.runFolder}/${t.id}_${kind}.wav`;
      if (await saveFile(url, name)) res.savedFiles.push('Downloads/' + name);
    }
  }
  setResult(t.id, res);
}

async function runWithRetry(t) {
  for (;;) {
    try {
      await runTest(t);
      return;
    } catch (e) {
      if (e instanceof Stopped) {
        setResult(t.id, { id: t.id, status: 'skipped', message: 'Stopped before it finished.' });
        return;
      }
      const blocked = e instanceof Blocked;
      setResult(t.id, { id: t.id, status: blocked ? 'blocked' : 'error', message: e.message });
      const isMode = e instanceof ModeBlocked;
      const choice = await askUser(`${t.id}: ${e.message}`, { accountLink: isMode });
      if (choice === 'retry' && !state.stopRequested) {
        const k = state.krispInfo || (await findKrisp().catch(() => null));
        const v1 = k && /^1\./.test(String(k.version || k.versionName || ''));
        if (isMode && v1) {
          setLive(`${t.id}: Restarting Krisp so it picks up the new setting`);
          const problem = await restartKrisp();
          if (problem) setLive(`${t.id}: ${problem}`);
        }
        continue;
      }
      setResult(t.id, { id: t.id, status: 'skipped', message: e.message });
      return;
    }
  }
}

async function saveFile(url, filename) {
  try {
    await chrome.downloads.download({ url, filename, saveAs: false, conflictAction: 'uniquify' });
    return true;
  } catch (e) {
    setLive('Could not save ' + filename + ': ' + e.message);
    return false;
  }
}

function buildReport() {
  return {
    automation: chrome.runtime.getManifest().version,
    krisp: state.krispInfo || null,
    exportedAt: new Date().toISOString(),
    browser: navigator.userAgent,
    cpuSource: chrome.processes ? 'chrome.processes' : 'unavailable',
    tests: KH_TESTS.map((t) => ({ id: t.id, name: t.name, krisp: t.krisp, checks: t.checks, result: state.results[t.id] ? stripForSave(state.results[t.id]) : null })),
  };
}

async function runList(tests) {
  if (state.running) return;
  if (!tests.length) {
    setLive('Select at least one test.');
    return;
  }
  const missing = [...new Set(tests.filter((t) => t.signal.speech).map((t) => t.signal.sample || 'default'))]
    .filter((slot) => !state.samples[slot]);
  if (missing.length) {
    setLive(`Load these recordings first: ${missing.map(sampleLabel).join(', ')}.`);
    $('samplesTitle').scrollIntoView({ block: 'center' });
    return;
  }
  state.running = true;
  state.stopRequested = false;
  state.runFolder = `krisp-ext-automation/${stamp()}`;
  const k = await findKrisp().catch(() => null);
  state.krispInfo = k ? { name: k.name, version: k.versionName || k.version, id: k.id, installType: k.installType } : null;
  renderChips();
  setRunning(true);
  try {
    for (const t of tests) {
      if (state.stopRequested) break;
      await runWithRetry(t);
    }
  } finally {
    if (state.testTabId !== null) {
      sendCmd(state.testTabId, 'stop', null, 3000).catch(() => {});
      sendCmd(state.testTabId, 'setKrisp', {}, 3000).catch(() => {});
    }
    await detachAll();
    if (state.bannerResolve) state.bannerResolve('skip');
    $('banner').hidden = true;
    state.running = false;
    setRunning(false);
    let saved = '';
    if ($('saveAudio').checked) {
      const url = URL.createObjectURL(new Blob([JSON.stringify(buildReport(), null, 2)], { type: 'application/json' }));
      if (await saveFile(url, `${state.runFolder}/results.json`)) saved = ` Recordings and results saved in Downloads/${state.runFolder}.`;
    }
    setLive((state.stopRequested ? 'Stopped.' : 'Finished.') + saved);
    renderSummary();
  }
}

// ---------- Banner ----------
function askUser(text, opts = {}) {
  if (state.stopRequested) return Promise.resolve('skip');
  $('bannerText').textContent = text;
  $('bannerSettings').hidden = !opts.accountLink;
  $('banner').hidden = false;
  return new Promise((resolve) => {
    state.bannerResolve = (choice) => {
      $('banner').hidden = true;
      state.bannerResolve = null;
      resolve(choice);
    };
  });
}
$('bannerRetry').addEventListener('click', () => state.bannerResolve && state.bannerResolve('retry'));
$('bannerSettings').addEventListener('click', () => chrome.tabs.create({ url: KRISP_ACCOUNT_URL }));
$('bannerSkip').addEventListener('click', () => state.bannerResolve && state.bannerResolve('skip'));

// ---------- Rendering ----------
function fmt(key, v) {
  if (v === null || v === undefined || Number.isNaN(v)) return 'n/a';
  const d = KH_METRICS[key] || { digits: 2, unit: '' };
  return `${Number(v).toFixed(d.digits)}${d.unit ? ' ' + d.unit : ''}`;
}
function limText(key, lim) {
  const u = (KH_METRICS[key] || {}).unit || '';
  const f = (x) => `${x}${u ? ' ' + u : ''}`;
  if (lim.min !== undefined && lim.max !== undefined) return `${f(lim.min)} to ${f(lim.max)}`;
  if (lim.min !== undefined) return `at least ${f(lim.min)}`;
  return `at most ${f(lim.max)}`;
}
const STATUS_TEXT = {
  idle: 'Not run', running: 'Running', passed: 'Passed', failed: 'Failed',
  blocked: 'Needs action', error: 'Error', skipped: 'Skipped',
};
const KEY_ORDER = ['nrBeforeOff', 'nrWhileOff', 'nrAfterOn', 'noiseReductionDb', 'speechCorrelation', 'inputMatch', 'latencyMs', 'outputLevelDb', 'cpuP95'];

function el(tag, attrs = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else e.setAttribute(k, v);
  }
  for (const c of children) e.append(c);
  return e;
}

function buildTable() {
  const body = $('testRows');
  body.textContent = '';
  for (const t of KH_TESTS) {
    const cb = el('input', { type: 'checkbox', 'aria-label': `Select ${t.id}` });
    cb.checked = true;
    cb.dataset.id = t.id;
    cb.className = 'sel';
    const nameCell = el('td', {}, [
      el('span', { class: 'id', text: t.id }),
      el('span', { text: t.name }),
      ...(t.note ? [el('span', { class: 'step note', text: t.note })] : []),
      el('span', { class: 'step', id: `step-${t.id}` }),
    ]);
    const toggle = el('button', { type: 'button', text: 'Details', 'aria-expanded': 'false', id: `tog-${t.id}` });
    toggle.disabled = true;
    toggle.addEventListener('click', () => {
      const d = $(`det-${t.id}`);
      d.hidden = !d.hidden;
      toggle.setAttribute('aria-expanded', String(!d.hidden));
    });
    const tr = el('tr', {}, [
      el('td', {}, [cb]),
      nameCell,
      el('td', { text: REQUIRED_WORDS[t.krisp] }),
      el('td', {}, [el('span', { class: 'pill idle', id: `pill-${t.id}`, text: STATUS_TEXT.idle })]),
      el('td', { class: 'keynums', id: `nums-${t.id}` }),
      el('td', {}, [toggle]),
    ]);
    const det = el('tr', { class: 'detail', id: `det-${t.id}` }, [el('td', { colspan: '6', id: `detc-${t.id}` })]);
    det.hidden = true;
    body.append(tr, det);
  }
}

function setResult(id, res) {
  state.results[id] = res;
  renderRow(id);
  renderSummary();
  if (res.status !== 'running') saveResults();
}

function renderRow(id) {
  const res = state.results[id];
  const t = KH_TESTS.find((x) => x.id === id);
  const pill = $(`pill-${id}`);
  const status = res ? res.status : 'idle';
  pill.className = `pill ${status}`;
  pill.textContent = STATUS_TEXT[status] || status;
  $(`step-${id}`).textContent = res && res.status === 'running' ? res.step : res && res.message ? res.message : '';
  const nums = $(`nums-${id}`);
  nums.textContent = '';
  if (res && res.metrics) {
    const keys = KEY_ORDER.filter((k) => res.metrics[k] != null).slice(0, 3);
    nums.textContent = keys.map((k) => `${KH_METRICS[k].label}: ${fmt(k, res.metrics[k])}`).join('\n');
    nums.style.whiteSpace = 'pre-line';
  }
  const tog = $(`tog-${id}`);
  tog.disabled = !(res && res.checks);
  if (res && res.checks) renderDetail(t, res);
}

function renderDetail(t, res) {
  const cell = $(`detc-${t.id}`);
  cell.textContent = '';
  const rows = res.checks.map((c) =>
    el('tr', {}, [
      el('td', { text: (KH_METRICS[c.key] || { label: c.key }).label }),
      el('td', { text: fmt(c.key, c.value) }),
      el('td', { text: limText(c.key, c.lim) }),
      el('td', { class: c.ok === null ? 'na' : c.ok ? 'ok' : 'bad', text: c.ok === null ? 'n/a' : c.ok ? 'Pass' : 'Fail' }),
    ]));
  const checked = new Set(res.checks.map((c) => c.key));
  const extra = Object.keys(KH_METRICS)
    .filter((k) => !checked.has(k) && res.metrics[k] != null)
    .map((k) => el('tr', {}, [
      el('td', { text: KH_METRICS[k].label }), el('td', { text: fmt(k, res.metrics[k]) }),
      el('td', { class: 'na', text: 'info only' }), el('td'),
    ]));
  const checksTable = el('table', { class: 'checks' }, [
    el('thead', {}, [el('tr', {}, ['Check', 'Value', 'Limit', 'Result'].map((h) => el('th', { text: h })))]),
    el('tbody', {}, [...rows, ...extra]),
  ]);

  const k = res.krisp || {};
  const facts = [
    ['Krisp', (KRISP_WORDS[k.state] || k.state || 'n/a') + (k.setBy === 'harness' ? ' (switched by the harness)' : '')],
    ['Model', k.modelKey || 'n/a'],
    ['Krisp settings on the page', res.krispSettings ? `features: ${(res.krispSettings.stages || []).join(', ') || 'none'}; mode: ${res.krispSettings.mode}; ${res.krispSettings.enabled ? 'on' : 'off'}` : 'n/a'],
    ...(t.accent ? [['Accent model loaded', res.accentLoaded ? (KH_ACCENTS[res.accentLoaded] || { label: res.accentLoaded }).label : 'n/a']] : []),
    ...(t.signal.speech ? [['Recording', (state.samples[t.signal.sample || 'default'] || {}).name || 'n/a']] : []),
    ['Microphone name Krisp saw', k.deviceLabel || res.trackLabel || 'n/a'],
    ['Page asked for', res.constraints ? JSON.stringify(res.constraints) : 'n/a'],
    ['Output captured via', res.tapVia || 'n/a'],
    ['Saved recordings', res.savedFiles && res.savedFiles.length ? res.savedFiles.join('\n') : 'not saved'],
    ['Length', `${(res.durationSec || 0).toFixed(1)} s at ${res.rate} Hz`],
    ['CPU samples', String(res.cpuSamples || 0)],
    ['Krisp warnings', k.warnings && k.warnings.length ? k.warnings.join('\n') : 'none'],
  ];
  const dl = el('dl');
  for (const [a, b] of facts) {
    const dd = el('dd', { text: b });
    dd.style.whiteSpace = 'pre-line';
    dl.append(el('dt', { text: a }), dd);
  }

  const audios = [];
  if (res.audio) {
    const a1 = el('audio', { controls: '', src: res.audio.input, preload: 'none' });
    const a2 = el('audio', { controls: '', src: res.audio.output, preload: 'none' });
    audios.push(el('div', { text: 'Test audio sent to the microphone' }), a1, el('div', { text: 'What Krisp sent back (time-aligned)' }), a2);
  } else {
    audios.push(el('p', { class: 'note', text: 'Audio from earlier sessions is not kept. Run the test again to listen.' }));
  }
  cell.append(el('div', { class: 'grid' }, [el('div', {}, [checksTable, dl]), el('div', {}, audios)]));
}

function renderSummary() {
  const counts = {};
  for (const t of KH_TESTS) {
    const s = state.results[t.id] ? state.results[t.id].status : 'idle';
    counts[s] = (counts[s] || 0) + 1;
  }
  const parts = [];
  for (const s of ['passed', 'failed', 'blocked', 'error', 'skipped', 'running', 'idle']) {
    if (counts[s]) parts.push(`${counts[s]} ${STATUS_TEXT[s].toLowerCase()}`);
  }
  $('summary').textContent = parts.join(', ');
}

function renderChips() {
  const chips = $('chips');
  chips.textContent = '';
  const add = (text, cls) => chips.append(el('li', { class: cls || '', text }));
  if (chrome.processes) add('CPU: exact, same as Task Manager', 'ok');
  else add('CPU: unavailable, needs the Developer channel', 'warn');
  const have = KH_SAMPLES.filter((x) => state.samples[x.id]).length;
  add(`Recordings: ${have} of ${KH_SAMPLES.length} loaded`, have === KH_SAMPLES.length ? 'ok' : 'warn');
  if (state.lastKrisp) add(`Krisp: ${KRISP_WORDS[state.lastKrisp.state]}`, state.lastKrisp.state === 'absent' ? 'warn' : 'ok');
  else add('Krisp: not checked yet');
  if (state.krispInfo) add(`Krisp version ${state.krispInfo.version}`, 'ok');
}

function setLive(text) { $('liveText').textContent = text; }
function setLiveCpu(v) {
  const c = $('liveCpu');
  if (v === null || v === undefined) { c.hidden = true; return; }
  c.hidden = false;
  c.textContent = `Tab CPU ${v.toFixed(1)}%`;
}
function setRunning(on) {
  $('runSelected').disabled = on;
  $('runAll').disabled = on;
  $('stopRun').disabled = !on;
  $('manualPlay').disabled = on;
}

// ---------- Results storage and export ----------
function stripForSave(res) {
  const { audio, ...rest } = res; // eslint-disable-line no-unused-vars
  return rest;
}
function saveResults() {
  const out = {};
  for (const [k, v] of Object.entries(state.results)) out[k] = stripForSave(v);
  chrome.storage.local.set({ results: out });
}
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const stamp = () => new Date().toISOString().slice(0, 19).replace(/:/g, '-');

$('exportJson').addEventListener('click', () => {
  const report = buildReport();
  download(`krisp-test-results-${stamp()}.json`, JSON.stringify(report, null, 2), 'application/json');
});
$('exportCsv').addEventListener('click', () => {
  const keys = Object.keys(KH_METRICS);
  const esc = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
  const lines = [['id', 'name', 'status', 'message', 'krisp_state', ...keys].join(',')];
  for (const t of KH_TESTS) {
    const r = state.results[t.id] || {};
    const m = r.metrics || {};
    lines.push([t.id, esc(t.name), r.status || 'idle', esc(r.message), (r.krisp || {}).state || '',
      ...keys.map((k) => (m[k] == null ? '' : Number(m[k]).toFixed(3)))].join(','));
  }
  download(`krisp-test-results-${stamp()}.csv`, lines.join('\n'), 'text/csv');
});
$('clearResults').addEventListener('click', () => {
  state.results = {};
  chrome.storage.local.remove('results');
  for (const t of KH_TESTS) renderRow(t.id);
  renderSummary();
});

// ---------- Recordings (stored in IndexedDB, any length) ----------
const sampleLabel = (slot) => (KH_SAMPLES.find((x) => x.id === slot) || { label: slot }).label;
const fmtDur = (sec) => (sec >= 60 ? `${Math.floor(sec / 60)} min ${Math.round(sec % 60)} s` : `${Math.round(sec)} s`);

function db() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('krisp-harness', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('samples');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function dbDo(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction('samples', mode);
    const req = fn(tx.objectStore('samples'));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = () => reject(tx.error);
  });
}
function toI16(f32) {
  const i16 = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const v = Math.max(-1, Math.min(1, f32[i]));
    i16[i] = v < 0 ? v * 32768 : v * 32767;
  }
  return i16;
}
function fromI16(i16) {
  const f = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) f[i] = i16[i] / 32768;
  return f;
}
async function saveSample(slot, name, data) {
  state.samples[slot] = { name, rate: 48000, data };
  await dbDo('readwrite', (st) => st.put({ name, rate: 48000, pcm: toI16(data).buffer }, slot));
  renderSamples();
}
async function removeSample(slot) {
  delete state.samples[slot];
  await dbDo('readwrite', (st) => st.delete(slot));
  renderSamples();
}
async function loadSamples() {
  for (const x of KH_SAMPLES) {
    const v = await dbDo('readonly', (st) => st.get(x.id)).catch(() => null);
    if (v) state.samples[x.id] = { name: v.name, rate: v.rate, data: fromI16(new Int16Array(v.pcm)) };
  }
}

function prepareSpeech(f32) {
  let peak = 0;
  for (const v of f32) peak = Math.max(peak, Math.abs(v));
  if (peak > 0) for (let i = 0; i < f32.length; i++) f32[i] *= 0.5 / peak;
  // Trim leading and trailing silence only; the rest of the recording is kept whole.
  const thr = 0.01;
  let a = 0, b = f32.length;
  while (a < b && Math.abs(f32[a]) < thr) a++;
  while (b > a && Math.abs(f32[b - 1]) < thr) b--;
  return f32.slice(Math.max(0, a - 2400), Math.min(f32.length, b + 2400));
}

async function decodeFile(file) {
  const ctx = new AudioContext({ sampleRate: 48000 });
  try {
    const buf = await ctx.decodeAudioData(await file.arrayBuffer());
    const mono = new Float32Array(buf.length);
    for (let c = 0; c < buf.numberOfChannels; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < d.length; i++) mono[i] += d[i] / buf.numberOfChannels;
    }
    return mono;
  } finally {
    ctx.close();
  }
}

async function recordSample(slot, info, btn) {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  } catch (e) {
    info.textContent = 'Microphone access was denied, so nothing was recorded.';
    return;
  }
  btn.disabled = true;
  const ctx = new AudioContext({ sampleRate: 48000 });
  const src = ctx.createMediaStreamSource(stream);
  const sp = ctx.createScriptProcessor(4096, 1, 1);
  const chunks = [];
  sp.onaudioprocess = (ev) => chunks.push(new Float32Array(ev.inputBuffer.getChannelData(0)));
  src.connect(sp);
  sp.connect(ctx.destination);
  for (let n = 15; n > 0; n--) {
    info.textContent = `Recording… speak now (${n} s left)`;
    await sleep(1000);
  }
  sp.disconnect();
  src.disconnect();
  stream.getTracks().forEach((t) => t.stop());
  ctx.close();
  const all = new Float32Array(chunks.reduce((a, c) => a + c.length, 0));
  let o = 0;
  for (const c of chunks) { all.set(c, o); o += c.length; }
  btn.disabled = false;
  await saveSample(slot, 'Recorded sample', prepareSpeech(all));
}

function renderSamples() {
  const body = $('sampleRows');
  body.textContent = '';
  for (const x of KH_SAMPLES) {
    const smp = state.samples[x.id];
    const info = el('span', { class: smp ? 'speechinfo' : 'na', text: smp ? `${smp.name}, ${fmtDur(smp.data.length / smp.rate)}` : 'Not loaded' });
    const input = el('input', { type: 'file', accept: 'audio/*', 'aria-label': `Choose a file for ${x.label}` });
    input.addEventListener('change', async () => {
      const file = input.files && input.files[0];
      input.value = '';
      if (!file) return;
      info.textContent = `Reading ${file.name}…`;
      try {
        await saveSample(x.id, file.name, prepareSpeech(await decodeFile(file)));
      } catch (e) {
        info.textContent = 'That file could not be read. Try a WAV, MP3, OGG or M4A file.';
      }
    });
    const actions = [el('label', { class: 'filebtn', text: smp ? 'Replace' : 'Choose file' }, [input])];
    if (x.canRecord) {
      const rb = el('button', { type: 'button', text: 'Record 15 seconds' });
      rb.addEventListener('click', () => recordSample(x.id, info, rb));
      actions.push(rb);
    }
    if (smp) {
      const del = el('button', { type: 'button', text: 'Remove' });
      del.addEventListener('click', () => removeSample(x.id));
      actions.push(del);
    }
    const play = smp ? el('audio', { controls: '', preload: 'none', src: URL.createObjectURL(KHdsp.wavBlob(smp.data, smp.rate)) }) : el('span');
    body.append(el('tr', {}, [
      el('td', { text: x.label }),
      el('td', {}, [info]),
      el('td', {}, [el('div', { class: 'row' }, actions)]),
      el('td', {}, [play]),
    ]));
  }
  // Manual playback recording choices
  const sel = $('manualSample');
  const keep = sel.value;
  sel.textContent = '';
  for (const x of KH_SAMPLES) if (state.samples[x.id]) sel.append(el('option', { value: x.id, text: x.label }));
  if (keep && state.samples[keep]) sel.value = keep;
  renderChips();
}

// ---------- Manual playback into any tab ----------
async function refreshTabs() {
  const sel = $('manualTab');
  const keep = sel.value;
  sel.textContent = '';
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) {
    if (!/^https?:/.test(t.url || '')) continue;
    const o = el('option', { value: String(t.id), text: (t.title || t.url).slice(0, 70) });
    sel.append(o);
  }
  if (keep) sel.value = keep;
}
let manualTabId = null;
$('refreshTabs').addEventListener('click', refreshTabs);
$('manualPlay').addEventListener('click', async () => {
  const status = $('manualStatus');
  const tabId = Number($('manualTab').value);
  if (!tabId) { status.textContent = 'Pick a tab first.'; return; }
  const choice = $('manualSignal').value;
  const [first, second] = choice.split('-');
  const withSpeech = first === 'speech';
  const smp = state.samples[$('manualSample').value];
  if (withSpeech && !smp) { status.textContent = 'This option needs a recording. Load one in the Recordings section first.'; return; }
  let st;
  try {
    st = await sendCmd(tabId, 'status', null, 4000);
  } catch (e) {
    status.textContent = 'That tab is not ready. Reload it (the harness only works in pages opened after it was installed), then press Play again.';
    return;
  }
  const R = st.rate;
  const speech = withSpeech ? KHdsp.resample(smp.data, smp.rate, R) : null;
  const spec = withSpeech ? { speech: true, noise: second, snr: 5 } : { speech: false, noise: first, noiseSec: 20 };
  const built = KHdsp.buildSignal(spec, speech, R);
  try {
    status.textContent = 'Sending the audio to the tab…';
    await uploadAudio(tabId, built.mix, R, { muteMic: $('manualMute').checked, capture: false });
    await sendCmd(tabId, 'play', { capture: false, loop: $('manualLoop').checked });
  } catch (e) {
    status.textContent = e.message;
    return;
  }
  manualTabId = tabId;
  const ok = await manualCpu.start(tabId, () => {
    const c = manualCpu.samples.map((s) => s.cpu);
    status.textContent = `Playing. Tab CPU now ${c[c.length - 1].toFixed(1)}%, median ${KHdsp.percentile(c, 50).toFixed(1)}%, p95 ${KHdsp.percentile(c, 95).toFixed(1)}% (${c.length} samples).`;
  });
  status.textContent = ok ? 'Playing. Waiting for the first CPU sample…' : 'Playing. CPU is not available (needs the Developer channel).';
  if (!st.armed) status.textContent += ' The call was already using the real microphone: turn the mic off and on in the call so it picks up the test audio.';
  if (!st.krispInstalled && !st.krispWrapped) status.textContent += ' Note: Krisp is not running in that tab.';
});
$('manualStop').addEventListener('click', async () => {
  const samples = manualCpu.stop();
  if (manualTabId !== null) await sendCmd(manualTabId, 'stop', null, 3000).catch(() => {});
  const c = samples.map((s) => s.cpu);
  $('manualStatus').textContent = c.length
    ? `Stopped. Tab CPU median ${KHdsp.percentile(c, 50).toFixed(1)}%, p95 ${KHdsp.percentile(c, 95).toFixed(1)}% over ${c.length} samples.`
    : 'Stopped.';
});

// ---------- Run controls ----------
const selectedTests = () => KH_TESTS.filter((t) => document.querySelector(`input.sel[data-id="${t.id}"]`).checked);
$('runSelected').addEventListener('click', () => runList(selectedTests()));
$('runAll').addEventListener('click', () => runList(KH_TESTS.slice()));
$('stopRun').addEventListener('click', () => {
  state.stopRequested = true;
  setLive('Stopping…');
  if (state.bannerResolve) state.bannerResolve('skip');
});
$('selectAll').addEventListener('change', (e) => {
  document.querySelectorAll('input.sel').forEach((c) => (c.checked = e.target.checked));
});

// ---------- Start ----------
(async () => {
  buildTable();
  const saved = await chrome.storage.local.get(['speech', 'results']);
  await loadSamples();
  if (saved.speech && !state.samples.default) {
    await saveSample('default', saved.speech.name, KHdsp.fromB64(saved.speech.b64));
  }
  if (saved.speech) chrome.storage.local.remove('speech');
  if (saved.results) {
    state.results = saved.results;
    for (const r of Object.values(state.results)) if (r.status === 'running') r.status = 'skipped';
  }
  for (const t of KH_TESTS) renderRow(t.id);
  renderSamples();
  renderSummary();
  refreshTabs();
})();
