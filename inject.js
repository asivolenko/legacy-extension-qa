// Runs in the page before any site or Krisp script. It
//  1. replaces getUserMedia, so the page's microphone = test audio (+ real mic),
//  2. after Krisp has wrapped us, adds an outer tap that records what Krisp returns,
//  3. collects Krisp's own log events from the page (2.x: window messages; 1.x: 'persistLog'),
//  4. for Krisp 2.x, applies the mode / accent model the harness asked for (URL parameters
//     khMode and khModel) to Krisp's own config messages before Krisp reads them.
// Chain once everything is installed: page -> tap -> Krisp -> this mic -> real mic.
(() => {
  if (window.__khLoaded) return;
  window.__khLoaded = true;

  const md = navigator.mediaDevices;
  if (!md || !md.getUserMedia) return;
  const nativeGUM = md.getUserMedia.bind(md);
  const AC = window.AudioContext || window.webkitAudioContext;
  const nativeCMSS = AC.prototype.createMediaStreamSource;
  const source = (ctx, stream) => nativeCMSS.call(ctx, stream);
  const ourTracks = new WeakSet();

  const S = {
    ctx: null, logs: [], krispInstalled: false, outerInstalled: false, krispWrapped: null,
    hasStream: false, capSrc: null, capLabel: null, lastConstraints: null,
    buf: null, rec0: [], rec1: [], recording: false, playing: null,
    // Only Krisp's demo pages use the test microphone from the start. Everywhere
    // else the real microphone passes through untouched until the harness arms it.
    armed: location.hostname === 'cdn.krisp.ai',
    // Krisp on/off override. null = follow Krisp's own setting.
    forcedEnabled: null, lastAppState: null,
    gumCalls: 0, legacyCalls: 0, gumError: null, tapVia: null,
  };

  // Krisp's toggle reaches the page as a window 'appState' event. This listener is
  // registered before Krisp's, so while the harness forces a state it holds back
  // Krisp's own pushes (remembering them) and only the harness's events get through.
  window.addEventListener('appState', (e) => {
    const d = e.detail || {};
    if (d.__kh) return;
    S.lastAppState = d;
    if (S.forcedEnabled !== null) e.stopImmediatePropagation();
  });
  function sendAppState(enabled) {
    const detail = Object.assign({ canPatch: true }, S.lastAppState || {}, { isFeatureEnabled: enabled, __kh: true });
    window.dispatchEvent(new CustomEvent('appState', { detail }));
  }
  // ---------- Krisp 2.x message bus ----------
  // Krisp 2.x talks between its content script and its page script with window.postMessage
  // envelopes carrying this fixed ID (src/content/IntegrationManager/addons/InjectedScriptMessage.ts).
  const KRISP_GUID = '2a2d22e8-2519-4d7e-92f4-f27ac5219014';
  const params = new URLSearchParams(location.search);
  if (params.has('khMode')) {
    S.force = { mode: params.get('khMode'), modelFile: params.get('khModel') || null };
    if (S.force.mode !== 'off') S.onMode = S.force.mode;
  }

  function parseLog(text) {
    const i = text.indexOf(' {');
    if (i < 0) return { message: text, meta: null };
    try { return { message: text.slice(0, i), meta: JSON.parse(text.slice(i + 1)) }; } catch (e) { return { message: text, meta: null }; }
  }
  function swapModelFile(url, file) {
    return typeof url === 'string' ? url.slice(0, url.lastIndexOf('/') + 1) + file : url;
  }
  // Rewrites a real Krisp envelope in place, before Krisp's own listener (registered later) reads it.
  function applyForce(type, d) {
    if (!S.force || !d) return;
    const want = S.force.mode;
    if (type === 'AUDIO_CONFIG') {
      const stages = Object.keys(d.modelUrlsByMode || {});
      if (S.force.modelFile && d.modelUrlsByMode && d.modelUrlsByMode.ac) {
        d.modelUrlsByMode.ac = Object.assign({}, d.modelUrlsByMode.ac, { modelAR: swapModelFile(d.modelUrlsByMode.ac.modelAR, S.force.modelFile) });
      }
      if (want === 'off') d.enabled = false;
      else if (stages.includes(want)) { d.enabled = true; d.mode = want; }
      if (d.modelUrls !== undefined && d.modelUrlsByMode && d.modelUrlsByMode[d.mode]) d.modelUrls = d.modelUrlsByMode[d.mode];
    } else if (type === 'AUDIO_APP_STATE') {
      if (want === 'off') d.enabled = false;
      else if (S.cfg && (S.cfg.stages || []).includes(want)) { d.enabled = true; d.mode = want; }
    }
  }
  function recordCfg(d, full) {
    S.cfg = Object.assign({}, S.cfg || {}, { enabled: d.enabled, mode: d.mode, signedIn: d.signedIn, outputAccent: d.outputAccent });
    if (full) {
      S.cfg.stages = Object.keys(d.modelUrlsByMode || {});
      S.cfg.modelAR = d.modelUrlsByMode && d.modelUrlsByMode.ac ? d.modelUrlsByMode.ac.modelAR : null;
    }
  }
  // --- v1.12.2+ schema-tolerant model detection ----------------------------
  // 1.12.2 dropped the AUDIO_CONFIG envelope and modelUrlsByMode that older
  // builds carried the accent model in. The model now shows up elsewhere
  // (the "patch: model loaded" log meta.activeModelUrl, or a store payload's
  // models.modelAR). Instead of binding to one shape, scan every GUID envelope
  // for an accent-model (.kef) path so detection survives schema changes.
  const KEF_KEYS = ['activeModelUrl', 'modelAR', 'modelPath', 'modelUrl'];
  function findKefByKey(o, depth) {
    if (o == null || typeof o !== 'object' || depth > 6) return null;
    for (const k in o) {
      try {
        const v = o[k];
        if (KEF_KEYS.indexOf(k) >= 0 && typeof v === 'string' && /\.kef(\?|$)/i.test(v)) return v;
        const r = findKefByKey(v, depth + 1); if (r) return r;
      } catch (e) {}
    }
    return null;
  }
  function findAccentKef(o, depth) {
    if (o == null || depth > 6) return null;
    if (typeof o === 'string') { const mm = o.match(/ar_(?:phi|ind|latam|sa|uk)_[^"'/\\?]*\.kef/i); return mm ? mm[0] : null; }
    if (typeof o !== 'object') return null;
    for (const k in o) { try { const r = findAccentKef(o[k], depth + 1); if (r) return r; } catch (e) {} }
    return null;
  }
  function captureModelFromBus(m) {
    if (!S.modelKefSeen) {
      const kef = findKefByKey(m, 0) || findAccentKef(m, 0);
      if (kef) {
        S.cfg = S.cfg || {}; S.cfg.modelAR = kef; S.modelKefSeen = kef;
        S.logs.push({ t: Date.now(), level: 'info', message: 'kh: model path seen', meta: { kef } });
      }
    }
    S.busTypes = S.busTypes || {};
    if (m && m.type && !S.busTypes[m.type]) {
      S.busTypes[m.type] = 1;
      S.logs.push({ t: Date.now(), level: 'info', message: 'kh: bus type', meta: { type: String(m.type) } });
    }
  }
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const m = e.data;
    if (!m || m.GUID !== KRISP_GUID) return;
    S.v2 = true;
    try {
      if (m.type === 'LOG' && m.data) {
        const p = parseLog(String(m.data.message || ''));
        S.logs.push({ t: Date.now(), level: m.data.level, message: p.message, meta: p.meta });
        if (S.logs.length > 800) S.logs.shift();
        if (p.message === 'patch: getUserMedia override installed') S.krispInstalled = true;
      } else if (m.type === 'AUDIO_CONFIG' && m.data) {
        if (!m.__kh) {
          S.realConfig = JSON.parse(JSON.stringify(m.data));
          applyForce('AUDIO_CONFIG', m.data);
        }
        recordCfg(m.data, true);
      } else if (m.type === 'AUDIO_APP_STATE' && m.data) {
        if (!m.__kh) {
          S.realAppState = Object.assign({}, m.data);
          applyForce('AUDIO_APP_STATE', m.data);
        }
        recordCfg(m.data, false);
      }
      captureModelFromBus(m);
    } catch (err) {}
  });
  function postAppState(data) {
    window.postMessage({ GUID: KRISP_GUID, type: 'AUDIO_APP_STATE', data, __kh: true }, '*');
  }
  function setKrispV2(enabled) {
    const c = S.cfg || {};
    if (enabled === null) {
      S.force = null;
      const real = S.realAppState || (S.realConfig && { enabled: S.realConfig.enabled, mode: S.realConfig.mode, outputAccent: S.realConfig.outputAccent, signedIn: S.realConfig.signedIn });
      if (real) postAppState(Object.assign({}, real));
      return;
    }
    const mode = (enabled ? S.onMode : null) || c.mode || 'nc';
    if (enabled) S.onMode = mode;
    S.force = Object.assign({}, S.force || {}, { mode: enabled ? mode : 'off' });
    postAppState({ enabled: !!enabled, mode, outputAccent: c.outputAccent || 'us', signedIn: c.signedIn !== false });
  }

  function setKrisp(enabled) {
    if (S.v2) return setKrispV2(enabled);
    if (enabled === null) {
      S.forcedEnabled = null;
      if (S.lastAppState) window.dispatchEvent(new CustomEvent('appState', { detail: S.lastAppState }));
      return;
    }
    S.forcedEnabled = !!enabled;
    sendAppState(!!enabled);
  }

  window.addEventListener('persistLog', (e) => {
    const d = e.detail || {};
    S.logs.push({ t: Date.now(), level: d.level, message: d.message, meta: d.meta });
    if (S.logs.length > 500) S.logs.shift();
    if (d.message === 'patch: getUserMedia overrides installed') S.krispInstalled = true;
  });

  function ensureCtx() {
    if (S.ctx) return S.ctx;
    const ctx = new AudioContext();
    S.ctx = ctx;
    S.dest = ctx.createMediaStreamDestination(); // the virtual microphone
    S.fileGain = ctx.createGain();
    S.micGain = ctx.createGain();
    S.fileGain.connect(S.dest);
    S.micGain.connect(S.dest);
    // Recorder: channel 0 = what Krisp returned, channel 1 = what we injected.
    S.merger = ctx.createChannelMerger(2);
    S.fileGain.connect(S.merger, 0, 1);
    const sp = ctx.createScriptProcessor(4096, 2, 1);
    sp.onaudioprocess = (e) => {
      if (!S.recording) return;
      S.rec0.push(new Float32Array(e.inputBuffer.getChannelData(0)));
      S.rec1.push(new Float32Array(e.inputBuffer.getChannelData(1)));
    };
    S.merger.connect(sp);
    const silent = ctx.createGain();
    silent.gain.value = 0;
    sp.connect(silent);
    silent.connect(ctx.destination);
    S.sp = sp;
    return ctx;
  }

  window.addEventListener('pointerdown', () => {
    if (S.ctx && S.ctx.state === 'suspended') S.ctx.resume().catch(() => {});
  }, true);

  const innerGUM = async function (c) {
    if (!c || !c.audio || !S.armed) return nativeGUM(c);
    S.gumCalls++;
    let real;
    try {
      real = await nativeGUM(c);
    } catch (err) {
      S.gumError = (err && (err.name + ': ' + err.message)) || String(err);
      throw err;
    }
    const ctx = ensureCtx();
    const micTracks = real.getAudioTracks();
    let micSrc = null;
    if (micTracks.length) {
      micSrc = source(ctx, new MediaStream(micTracks));
      micSrc.connect(S.micGain);
    }
    const mixed = S.dest.stream.getAudioTracks()[0].clone();
    ourTracks.add(mixed);
    // Keep the real device name: Krisp enables background voice cancellation by device.
    try {
      Object.defineProperty(mixed, 'label', { value: micTracks[0] ? micTracks[0].label : 'Test microphone', configurable: true });
    } catch (e) {}
    const nativeStop = mixed.stop.bind(mixed);
    mixed.stop = () => {
      nativeStop();
      micTracks.forEach((t) => t.stop());
      try { micSrc && micSrc.disconnect(); } catch (e) {}
    };
    return new MediaStream([mixed, ...real.getVideoTracks()]);
  };
  md.getUserMedia = innerGUM;

  // Older pages use the callback-style API. Route it through the test microphone
  // too (Krisp wraps these as well, on top of ours).
  const legacy = function (c, ok, fail) {
    S.legacyCalls++;
    // Through the current entry, so Krisp's wrapper (and the harness tap) sit in the chain.
    navigator.mediaDevices.getUserMedia(c).then(ok, fail || (() => {}));
  };
  try { navigator.getUserMedia = legacy; } catch (e) {}
  try { navigator.webkitGetUserMedia = legacy; } catch (e) {}

  // Fallback tap: whatever stream the page itself feeds into Web Audio or a
  // MediaRecorder is what it received from Krisp. Our own test-mic track (which
  // Krisp also feeds into Web Audio internally) is ignored.
  const isPageStream = (stream) => {
    try {
      const t = stream && stream.getAudioTracks && stream.getAudioTracks()[0];
      return !!t && !ourTracks.has(t) && S.armed;
    } catch (e) { return false; }
  };
  AC.prototype.createMediaStreamSource = function (stream) {
    if (!S.hasStream && isPageStream(stream)) {
      try { tap(stream, 'web audio'); } catch (e) {}
    }
    return nativeCMSS.call(this, stream);
  };
  if (window.MediaRecorder) {
    window.MediaRecorder = new Proxy(window.MediaRecorder, {
      construct(target, args, newTarget) {
        if (!S.hasStream && isPageStream(args[0])) {
          try { tap(args[0], 'recorder'); } catch (e) {}
        }
        return Reflect.construct(target, args, newTarget);
      },
    });
  }

  function tap(stream, via) {
    const track = stream && stream.getAudioTracks()[0];
    if (!track) return;
    const ctx = ensureCtx();
    try { S.capSrc && S.capSrc.disconnect(); } catch (e) {}
    S.capSrc = source(ctx, new MediaStream([track]));
    S.tapVia = via || 'getUserMedia';
    S.capSrc.connect(S.merger, 0, 0);
    S.capLabel = track.label;
    S.hasStream = true;
  }

  function installOuter() {
    if (S.outerInstalled) return;
    const current = md.getUserMedia;
    S.krispWrapped = current !== innerGUM;
    md.getUserMedia = async function (c) {
      const stream = await current.call(md, c);
      try {
        if (c && c.audio) {
          S.lastConstraints = c.audio;
          tap(stream, 'getUserMedia');
        }
      } catch (e) {}
      return stream;
    };
    S.outerInstalled = true;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function toB64(f32) {
    const i16 = new Int16Array(f32.length);
    for (let i = 0; i < f32.length; i++) {
      const v = Math.max(-1, Math.min(1, f32[i]));
      i16[i] = v < 0 ? v * 32768 : v * 32767;
    }
    const bytes = new Uint8Array(i16.buffer);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function fromB64(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const i16 = new Int16Array(bytes.buffer);
    const f = new Float32Array(i16.length);
    for (let i = 0; i < i16.length; i++) f[i] = i16[i] / 32768;
    return f;
  }
  function concat(chunks) {
    const n = chunks.reduce((a, c) => a + c.length, 0);
    const out = new Float32Array(n);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  }
  function stopPlay() {
    if (!S.playing) return;
    try { S.playing.stop(); } catch (e) {}
    S.playing.disconnect();
    S.playing = null;
  }
  async function waitRunning(ctx, ms) {
    const until = Date.now() + ms;
    while (ctx.state !== 'running' && Date.now() < until) await sleep(50);
  }

  const lastMatching = (re) => {
    for (let i = S.logs.length - 1; i >= 0; i--) if (re.test(S.logs[i].message || '')) return S.logs[i];
    return null;
  };

  // Krisp 2.x: what happened to the captured stream.
  const V2_STREAM = /^patch: (stream returned to page|NC INACTIVE - fallback|no filter attached|signed out - microphone not processed|getUserMedia before config - passthrough|concurrent stream limit reached|stream already processed by Krisp)/;

  const commands = {
    status: async () => {
      const ctx = ensureCtx();
      let permission = 'unknown';
      try { permission = (await navigator.permissions.query({ name: 'microphone' })).state; } catch (e) {}
      return {
        permission,
        gumCalls: S.gumCalls,
        legacyCalls: S.legacyCalls,
        gumError: S.gumError,
        tapVia: S.tapVia,
        url: location.href,
        rate: ctx.sampleRate,
        ctxState: ctx.state,
        krispInstalled: S.krispInstalled,
        krispWrapped: md.getUserMedia !== innerGUM,
        hasStream: S.hasStream,
        streamLog: S.v2 ? lastMatching(V2_STREAM) : lastMatching(/^patch: NC (ACTIVE|INACTIVE)/),
        filterLog: lastMatching(/^patch: filter built for stream$/),
        v2: !!S.v2,
        cfg: S.cfg || null,
        recentLogs: S.logs.slice(-15).map((l) => l.message),
        sdkInit: lastMatching(/^patch: SDK init$/),
        modelLoaded: !!lastMatching(/^patch: model loaded$/),
        modelLog: lastMatching(/^patch: model loaded$/),
        otherVirtualMic: !!window.__vcableLoaded,
        armed: S.armed,
      };
    },
    prepareBegin: async (p) => {
      ensureCtx();
      S.pending = new Float32Array(p.total);
      S.pendingRate = p.rate;
      S.pendingOff = 0;
      S.micGain.gain.value = p.muteMic ? 0 : 1;
      S.armed = true;
      if (p.capture !== false) installOuter();
      return { ok: true, krispWrapped: S.krispWrapped };
    },
    prepareChunk: async (p) => {
      const f = fromB64(p.pcm);
      S.pending.set(f, S.pendingOff);
      S.pendingOff += f.length;
      return { ok: true, received: S.pendingOff };
    },
    prepareEnd: async () => {
      const ctx = ensureCtx();
      const buf = ctx.createBuffer(1, S.pending.length, S.pendingRate);
      buf.copyToChannel(S.pending, 0);
      S.buf = buf;
      S.pending = null;
      return { ok: true, krispWrapped: S.krispWrapped, seconds: buf.duration };
    },
    fetchRec: async (p) => {
      const src = p.which === 'inj' ? S.recInj : S.recOut;
      if (!src) throw new Error('No recording on the page.');
      return { pcm: toB64(src.subarray(p.offset, p.offset + p.count)) };
    },
    prepare: async (p) => {
      const ctx = ensureCtx();
      const f = fromB64(p.pcm);
      const buf = ctx.createBuffer(1, f.length, p.rate);
      buf.copyToChannel(f, 0);
      S.buf = buf;
      S.micGain.gain.value = p.muteMic ? 0 : 1;
      S.armed = true;
      if (p.capture !== false) installOuter();
      return { ok: true, krispWrapped: S.krispWrapped };
    },
    play: async (p) => {
      const ctx = ensureCtx();
      ctx.resume().catch(() => {});
      await waitRunning(ctx, 2000);
      if (ctx.state !== 'running') {
        throw new Error('Audio is blocked on this page until it is clicked. Click anywhere on the page once, then try again.');
      }
      stopPlay();
      const capture = p.capture !== false;
      S.rec0 = [];
      S.rec1 = [];
      S.recording = capture;
      const src = ctx.createBufferSource();
      src.buffer = S.buf;
      src.loop = !!p.loop;
      src.connect(S.fileGain);
      S.playing = src;
      src.start();
      const timers = (p.toggles || []).map((tg) => setTimeout(() => setKrisp(tg.enabled), tg.at * 1000));
      if (!capture) return { ok: true };
      await new Promise((r) => (src.onended = r));
      timers.forEach(clearTimeout);
      await sleep(1500); // let the processed tail arrive
      S.recording = false;
      S.playing = null;
      S.recOut = concat(S.rec0);
      S.recInj = concat(S.rec1);
      S.rec0 = [];
      S.rec1 = [];
      return {
        rate: ctx.sampleRate,
        length: S.recOut.length,
        logs: S.logs.slice(),
        constraints: S.lastConstraints,
        trackLabel: S.capLabel,
        krispWrapped: S.krispWrapped,
        tapVia: S.tapVia,
        v2: !!S.v2,
        cfg: S.cfg || null,
      };
    },
    setKrisp: async (p) => {
      setKrisp(p.enabled === undefined ? null : p.enabled);
      return { ok: true, forced: S.forcedEnabled, sawKrispState: !!S.lastAppState };
    },
    stop: async () => {
      stopPlay();
      S.recording = false;
      return { ok: true };
    },
  };

  window.addEventListener('message', async (e) => {
    if (e.source !== window || !e.data || e.data.__kh !== 'cmd') return;
    const { id, cmd, payload } = e.data;
    let result;
    try {
      const fn = commands[cmd];
      if (!fn) throw new Error('Unknown command: ' + cmd);
      result = await fn(payload || {});
    } catch (err) {
      result = { error: (err && err.message) || String(err) };
    }
    window.postMessage({ __kh: 'res', id, result }, '*');
  });
})();
