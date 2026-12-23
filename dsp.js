// Test signal generation and analysis. Pure functions, no browser APIs.
const KHdsp = (() => {
  const db = (v) => 20 * Math.log10(Math.max(v, 1e-9));

  function rms(x, a = 0, b = x.length) {
    a = Math.max(0, a); b = Math.min(x.length, b);
    if (b <= a) return 0;
    let s = 0;
    for (let i = a; i < b; i++) s += x[i] * x[i];
    return Math.sqrt(s / (b - a));
  }

  function firstNonZero(x, thr = 1e-5) {
    for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > thr) return i;
    return -1;
  }

  function resample(x, from, to) {
    if (from === to) return x;
    const n = Math.round((x.length * to) / from);
    const y = new Float32Array(n);
    const r = from / to;
    for (let i = 0; i < n; i++) {
      const p = i * r, j = Math.floor(p), f = p - j;
      const a = x[j] || 0, b = x[j + 1] || 0;
      y[i] = a + (b - a) * f;
    }
    return y;
  }

  // Frame RMS values (frame length f samples) over [a, b).
  function frames(x, a, b, f) {
    const n = Math.max(0, Math.floor((b - a) / f));
    const e = new Float32Array(n);
    for (let k = 0; k < n; k++) {
      let s = 0;
      const o = a + k * f;
      for (let j = 0; j < f; j++) { const v = x[o + j] || 0; s += v * v; }
      e[k] = Math.sqrt(s / f);
    }
    return e;
  }

  // RMS over the active (non-silent) parts only.
  function activeRms(x, R) {
    const e = frames(x, 0, x.length, Math.round(R / 100));
    let max = 0;
    for (const v of e) max = Math.max(max, v);
    const thr = max * Math.pow(10, -35 / 20);
    let s = 0, n = 0;
    for (const v of e) if (v > thr) { s += v * v; n++; }
    return n ? Math.sqrt(s / n) : 0;
  }

  // ---------- Noise ----------
  function white(n) {
    const y = new Float32Array(n);
    for (let i = 0; i < n; i++) y[i] = Math.random() * 2 - 1;
    return y;
  }
  function pink(n) {
    const y = new Float32Array(n);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < n; i++) {
      const w = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759;
      b2 = 0.969 * b2 + w * 0.153852; b3 = 0.8665 * b3 + w * 0.3104856;
      b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
      y[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
      b6 = w * 0.115926;
    }
    return y;
  }
  function hum(n, R) {
    const y = new Float32Array(n);
    const p = pink(n);
    for (let i = 0; i < n; i++) {
      const t = i / R;
      let s = 0;
      for (let h = 1; h <= 12; h++) s += Math.sin(2 * Math.PI * 50 * h * t + h) / h;
      y[i] = s + 0.05 * p[i];
    }
    return y;
  }
  function keyboard(n, R) {
    const y = new Float32Array(n);
    let i = Math.floor(R * 0.05);
    while (i < n) {
      const len = Math.floor(R * (0.004 + Math.random() * 0.01));
      const amp = 0.5 + Math.random() * 0.5;
      for (let k = 0; k < len && i + k < n; k++) y[i + k] += (Math.random() * 2 - 1) * amp * Math.exp(-k / (len / 4));
      i += Math.floor(R * (0.08 + Math.random() * 0.22));
    }
    return y;
  }
  function babble(n, speech) {
    if (!speech || !speech.length) return pink(n);
    const y = new Float32Array(n);
    const L = speech.length;
    for (let c = 0; c < 4; c++) {
      const off = Math.floor(Math.random() * L);
      for (let i = 0; i < n; i++) y[i] += speech[L - 1 - ((i + off) % L)];
    }
    return y;
  }
  function makeNoise(type, n, R, speech) {
    switch (type) {
      case 'white': return white(n);
      case 'hum': return hum(n, R);
      case 'keyboard': return keyboard(n, R);
      case 'babble': return babble(n, speech);
      default: return pink(n);
    }
  }
  function scaleTo(x, targetRms, active = false, R = 48000) {
    const r = active ? activeRms(x, R) : rms(x);
    if (r <= 0) return x;
    const g = targetRms / r;
    for (let i = 0; i < x.length; i++) x[i] *= g;
    return x;
  }

  // ---------- Test signal ----------
  // Layout: [0.5 s silence][noise only][speech (+noise)][1 s tail]
  function buildSignal(spec, speech, R) {
    const lead = Math.round(0.5 * R);
    if (!spec.speech) {
      const nlen = Math.round((spec.noiseSec || 6) * R);
      const total = lead + nlen;
      const mix = new Float32Array(total);
      const noise = scaleTo(makeNoise(spec.noise, nlen, R, null), 0.05, spec.noise === 'keyboard', R);
      mix.set(noise, lead);
      return {
        mix, clean: new Float32Array(total), rate: R,
        layout: { firstSound: firstNonZero(mix), noiseOnly: [lead + R, total], speech: null, end: total },
      };
    }
    let sp = speech;
    // loopSec = minimum length: shorter recordings are repeated, longer ones used whole.
    if (spec.loopSec && speech.length < Math.round(spec.loopSec * R)) {
      const target = Math.round(spec.loopSec * R);
      const gap = Math.round(0.5 * R);
      const looped = new Float32Array(target);
      let p = 0;
      while (p < target) {
        const k = Math.min(speech.length, target - p);
        looped.set(speech.subarray(0, k), p);
        p += k + gap;
      }
      sp = looped;
    } else if (spec.speechSec) {
      const maxS = Math.round(spec.speechSec * R);
      if (sp.length > maxS) sp = sp.subarray(0, maxS);
    }
    const pre = spec.noise ? Math.round(3 * R) : 0;
    const tail = R;
    const total = lead + pre + sp.length + tail;
    const clean = new Float32Array(total);
    clean.set(sp, lead + pre);
    const mix = new Float32Array(clean);
    if (spec.noise) {
      const nlen = total - lead;
      const noise = makeNoise(spec.noise, nlen, R, speech);
      const target = activeRms(sp, R) / Math.pow(10, (spec.snr ?? 5) / 20);
      scaleTo(noise, target, spec.noise === 'keyboard', R);
      for (let i = 0; i < nlen; i++) mix[lead + i] += noise[i];
    }
    let peak = 0;
    for (let i = 0; i < total; i++) peak = Math.max(peak, Math.abs(mix[i]));
    if (peak > 0.95) {
      const g = 0.95 / peak;
      for (let i = 0; i < total; i++) { mix[i] *= g; clean[i] *= g; }
    }
    return {
      mix, clean, rate: R,
      layout: {
        firstSound: firstNonZero(mix),
        noiseOnly: spec.noise ? [lead + R, lead + pre] : null,
        speech: [lead + pre, lead + pre + sp.length],
        end: total,
        long: sp.length >= 30 * R,
      },
    };
  }

  // ---------- Analysis ----------
  // Delay of `out` relative to `ref` over [a, b), by correlating 1 ms envelopes.
  function findLag(ref, out, a, b, R, maxSec = 1) {
    const f = Math.max(1, Math.round(R / 1000));
    const maxL = Math.round(maxSec * 1000);
    const er = frames(ref, a, b, f);
    const eo = frames(out, a, b + maxL * f, f);
    const n = er.length;
    if (n < 50) return null;
    let mean = 0;
    for (const v of er) mean += v;
    mean /= n;
    for (let k = 0; k < n; k++) er[k] -= mean;
    let best = -Infinity, bestL = null;
    for (let l = 0; l <= maxL; l++) {
      let s = 0, so = 0, so2 = 0;
      for (let k = 0; k < n; k++) {
        const v = eo[k + l] || 0;
        s += er[k] * v; so += v; so2 += v * v;
      }
      const varo = so2 - (so * so) / n;
      if (varo <= 1e-14) continue;
      const c = s / Math.sqrt(varo);
      if (c > best) { best = c; bestL = l; }
    }
    return bestL === null ? null : bestL * f;
  }

  function dbEnvelope(x, a, b, R) {
    return Array.from(frames(x, a, b, Math.round(R / 100)), (v) => Math.max(-80, db(v)));
  }
  function pearson(x, y) {
    const n = Math.min(x.length, y.length);
    if (n < 10) return null;
    let mx = 0, my = 0;
    for (let i = 0; i < n; i++) { mx += x[i]; my += y[i]; }
    mx /= n; my /= n;
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < n; i++) {
      const dx = x[i] - mx, dy = y[i] - my;
      sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
    }
    if (sxx <= 0 || syy <= 0) return 0;
    return sxy / Math.sqrt(sxx * syy);
  }

  function countDropouts(outA, clean, a, b, R) {
    const f = Math.round(R / 100);
    const e = frames(clean, a, b, f);
    let max = 0;
    for (const v of e) max = Math.max(max, v);
    const thr = max * Math.pow(10, -35 / 20);
    const minRun = Math.round(0.01 * R);
    let count = 0, run = 0, counted = false;
    for (let k = 0; k < e.length; k++) {
      if (e[k] <= thr) { run = 0; counted = false; continue; }
      for (let j = 0; j < f; j++) {
        const v = outA[a + k * f + j];
        if (Math.abs(v) < 1e-6) {
          run++;
          if (run >= minRun && !counted) { count++; counted = true; }
        } else { run = 0; counted = false; }
      }
    }
    return count;
  }

  function analyze(rec, built) {
    const R = built.rate;
    const L = built.layout;
    if (rec.rate !== R) return { error: `The page's audio sample rate changed during the test (${R} → ${rec.rate} Hz).` };
    const fi = firstNonZero(rec.inj);
    if (fi < 0) return { error: 'The test audio never reached the microphone path.' };
    const P = fi - L.firstSound; // recording index of layout index 0

    // Put the injected signal and the output on the layout's time axis.
    const n = built.mix.length;
    const injA = new Float32Array(n);
    for (let i = 0; i < n; i++) injA[i] = rec.inj[P + i] || 0;

    let lag = 0;
    const m = {};
    if (L.speech) {
      const l = findLag(injA, rec.out.subarray(Math.max(0, P)), L.speech[0], L.speech[1], R, 1);
      if (l !== null) { lag = l; m.latencyMs = (l / R) * 1000; }
      if (L.long) {
        const w = 10 * R;
        const l1 = findLag(injA, rec.out.subarray(Math.max(0, P)), L.speech[0], L.speech[0] + w, R, 1);
        const l2 = findLag(injA, rec.out.subarray(Math.max(0, P)), L.speech[1] - w, L.speech[1], R, 1);
        if (l1 !== null && l2 !== null) m.latencyDriftMs = (Math.abs(l2 - l1) / R) * 1000;
      }
    }
    const outA = new Float32Array(n);
    for (let i = 0; i < n; i++) outA[i] = rec.out[P + i + lag] || 0;

    if (L.noiseOnly) {
      const [a, b] = L.noiseOnly;
      const rin = rms(built.mix, a, b), rout = rms(outA, a, b);
      m.noiseReductionDb = Math.min(60, db(rin) - db(rout));
      m.residualNoiseDb = db(rout);
    }
    if (L.speech) {
      const [a, b] = L.speech;
      m.speechCorrelation = pearson(dbEnvelope(built.clean, a, b, R), dbEnvelope(outA, a, b, R));
      m.levelChangeDb = db(rms(outA, a, b)) - db(rms(built.clean, a, b));
      m.dropouts = countDropouts(outA, built.clean, a, b, R);
      m.dropoutsPerMin = m.dropouts / ((b - a) / R / 60);
    }
    m.inputMatch = pearson(dbEnvelope(built.mix, L.firstSound, L.end, R), dbEnvelope(outA, L.firstSound, L.end, R));
    m.outputLevelDb = db(rms(outA, L.firstSound, L.end));
    return { metrics: m, outAligned: outA };
  }

  function percentile(arr, p) {
    if (!arr.length) return null;
    const s = [...arr].sort((a, b) => a - b);
    const k = ((s.length - 1) * p) / 100;
    const lo = Math.floor(k), hi = Math.min(lo + 1, s.length - 1);
    return s[lo] + (s[hi] - s[lo]) * (k - lo);
  }

  // ---------- Encoding ----------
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
  function wavBlob(f32, R) {
    const n = f32.length;
    const buf = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, R, true); v.setUint32(28, R * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    str(36, 'data'); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) {
      const s = Math.max(-1, Math.min(1, f32[i]));
      v.setInt16(44 + i * 2, s < 0 ? s * 32768 : s * 32767, true);
    }
    return new Blob([buf], { type: 'audio/wav' });
  }

  return { buildSignal, analyze, resample, percentile, toB64, fromB64, wavBlob, rms, db, activeRms, firstNonZero };
})();
if (typeof module !== 'undefined') module.exports = KHdsp;
