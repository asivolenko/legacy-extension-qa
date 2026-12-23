// Test case definitions. Thresholds were calibrated from the first accepted run
// (2026-10-29, manually verified by listening). Dropout limits are per minute now
// that whole recordings are played; recalibrate after the first full-length run: quality limits sit about 10 dB /
// 0.05 below what that run measured, latency about 40 ms (NC) / 60 ms (AC) above,
// CPU about 20% above. Adjusted after the second accepted run (2026-10-29) for
// run-to-run variation: NC-04's random clicks and the dropout counts vary most. A check whose metric can't be measured shows "n/a" and
// doesn't fail the test.
//
// krisp:  'off' = Krisp turned off (or not running), 'nc' = noise cancellation on,
//         'ac' = accent conversion on. With Krisp 2.x the harness sets the mode itself
//         (the account must have the feature available); with 1.x only on/off.
// toggles: switch Krisp during playback, [{ at: seconds, enabled: true|false }]
// windows: extra noise-reduction measurements, { metricKey: [fromSec, toSec] }
// signal: speech  - use the speech sample
//         noise   - pink | white | hum | keyboard | babble (omit for no noise)
//         snr     - speech-to-noise ratio in dB
//         sample  - which recording: default | indian | filipino | latam
//         noiseSec - length of noise-only tests; loopSec - minimum length
//         (shorter recordings are repeated). Recordings are otherwise used whole.
// accent: for AC tests, the accent Krisp must be set to in the admin dashboard.

const KH_PAGES = {
  nc: 'https://cdn.krisp.ai/extension/demo/index.html',
  ac: 'https://cdn.krisp.ai/extension/demo_ac/index.html',
};

// Recordings the tests use. Load each once in the Recordings section.
const KH_SAMPLES = [
  { id: 'default', label: 'Speech for noise cancellation tests', canRecord: true },
  { id: 'indian', label: 'Indian accent' },
  { id: 'filipino', label: 'Filipino accent' },
  { id: 'latam', label: 'LatAm accent' },
];

// Accent models. `file` recognises the model Krisp runs; `modelFile` is the file the
// harness asks Krisp 2.x to load when "Pick the accent model automatically" is on.
// File names are those shipped in Krisp for Chrome 2.1.1 (models/ folder, docs/models.md);
// update them here when a new Krisp build ships different model versions.
const KH_ACCENTS = {
  indian: { label: 'Indian', file: /^ar_ind_/, modelFile: 'ar_ind_wb_c_3.13.0_2.0.kef' },
  filipino: { label: 'Filipino', file: /^ar_phi_/, modelFile: 'ar_phi_wb_c_3.11.0_2.0.kef' },
  latam: { label: 'LatAm', file: /^ar_latam_/, modelFile: 'ar_latam_wb_c_3.11.0_2.0.kef' },
  african: { label: 'African', file: /^ar_sa_/, modelFile: 'ar_sa_wb_c_3.11.0_2.0.kef' },
  uk: { label: 'UK output', file: /^ar_uk_/, modelFile: 'ar_uk_wb_c_3.9.1_4.0.kef' },
};

const KH_METRICS = {
  noiseReductionDb: { label: 'Noise reduction', unit: 'dB', digits: 1 },
  residualNoiseDb: { label: 'Noise left over', unit: 'dBFS', digits: 1 },
  speechCorrelation: { label: 'Speech kept (0–1)', unit: '', digits: 2 },
  levelChangeDb: { label: 'Speech level change', unit: 'dB', digits: 1 },
  inputMatch: { label: 'Output matches input (0–1)', unit: '', digits: 2 },
  latencyMs: { label: 'Latency', unit: 'ms', digits: 0 },
  addedLatencyMs: { label: 'Added latency vs Krisp off', unit: 'ms', digits: 0 },
  latencyDriftMs: { label: 'Latency drift, start vs end', unit: 'ms', digits: 0 },
  dropouts: { label: 'Dropouts in speech', unit: '', digits: 0 },
  dropoutsPerMin: { label: 'Dropouts per minute', unit: '/min', digits: 1 },
  outputLevelDb: { label: 'Output level', unit: 'dBFS', digits: 1 },
  cpuMedian: { label: 'Tab CPU median', unit: '%', digits: 1 },
  cpuP95: { label: 'Tab CPU p95', unit: '%', digits: 1 },
  memPeakMB: { label: 'Tab memory peak', unit: 'MB', digits: 0 },
  nrBeforeOff: { label: 'Noise reduction before turning off', unit: 'dB', digits: 1 },
  nrWhileOff: { label: 'Noise reduction while off', unit: 'dB', digits: 1 },
  nrAfterOn: { label: 'Noise reduction after turning back on', unit: 'dB', digits: 1 },
};

const KH_TESTS = [
  {
    id: 'NC-00',
    name: 'Krisp off: audio passes through unchanged',
    note: 'Baseline. Also used to work out how much latency Krisp adds.',
    page: 'nc', krisp: 'off',
    signal: { speech: true, noise: 'pink', snr: 5 },
    checks: { inputMatch: { min: 0.95 }, noiseReductionDb: { max: 3 }, latencyMs: { max: 80 }, dropoutsPerMin: { max: 10 }, cpuP95: { max: 40 } },
  },
  {
    id: 'NC-01',
    name: 'Steady noise only (pink noise)',
    page: 'nc', krisp: 'nc',
    signal: { speech: false, noise: 'pink', noiseSec: 6 },
    checks: { noiseReductionDb: { min: 35 }, cpuP95: { max: 75 } },
  },
  {
    id: 'NC-02',
    name: 'Speech with steady noise (pink, 5 dB SNR)',
    page: 'nc', krisp: 'nc',
    signal: { speech: true, noise: 'pink', snr: 5 },
    checks: {
      noiseReductionDb: { min: 33 }, speechCorrelation: { min: 0.85 }, levelChangeDb: { min: -3, max: 3 },
      latencyMs: { max: 130 }, dropoutsPerMin: { max: 15 }, cpuP95: { max: 75 },
    },
  },
  {
    id: 'NC-03',
    name: 'Speech with electrical hum (0 dB SNR)',
    page: 'nc', krisp: 'nc',
    signal: { speech: true, noise: 'hum', snr: 0 },
    checks: { noiseReductionDb: { min: 40 }, speechCorrelation: { min: 0.88 }, dropoutsPerMin: { max: 5 } },
  },
  {
    id: 'NC-04',
    name: 'Speech with keyboard clicks (5 dB SNR)',
    page: 'nc', krisp: 'nc',
    signal: { speech: true, noise: 'keyboard', snr: 5 },
    checks: { noiseReductionDb: { min: 30 }, speechCorrelation: { min: 0.92 }, dropoutsPerMin: { max: 5 } },
  },
  {
    id: 'NC-05',
    name: 'Speech with background voices (10 dB SNR)',
    note: 'Background voices are made from the recording played backwards. Plain NC is not expected to remove them; BVC is.',
    page: 'nc', krisp: 'nc',
    signal: { speech: true, noise: 'babble', snr: 10 },
    checks: { speechCorrelation: { min: 0.83 }, dropoutsPerMin: { max: 40 } },
  },
  {
    id: 'NC-06',
    name: 'Clean speech is not damaged',
    page: 'nc', krisp: 'nc',
    signal: { speech: true },
    checks: { speechCorrelation: { min: 0.94 }, levelChangeDb: { min: -2, max: 2 }, dropoutsPerMin: { max: 5 } },
  },
  {
    id: 'NC-07',
    name: 'Long run (at least one minute): stability and CPU',
    page: 'nc', krisp: 'nc',
    signal: { speech: true, noise: 'pink', snr: 5, loopSec: 60 },
    checks: {
      noiseReductionDb: { min: 35 }, latencyDriftMs: { max: 20 }, dropoutsPerMin: { max: 10 },
      cpuMedian: { max: 60 }, cpuP95: { max: 72 }, memPeakMB: { max: 450 },
    },
  },
  {
    id: 'NC-08',
    name: 'Turning Krisp off and on during a recording',
    note: 'Off at 4.5 s, back on at 8.5 s, while steady noise plays.',
    page: 'nc', krisp: 'nc',
    signal: { speech: false, noise: 'pink', noiseSec: 12 },
    toggles: [{ at: 4.5, enabled: false }, { at: 8.5, enabled: true }],
    windows: { nrBeforeOff: [1.5, 4.5], nrWhileOff: [5.5, 8.5], nrAfterOn: [9.5, 12.5] },
    checks: { nrBeforeOff: { min: 35 }, nrWhileOff: { max: 3 }, nrAfterOn: { min: 35 } },
  },
  {
    id: 'AC-IN-01',
    name: 'Indian accent: whole recording',
    note: 'Listen to the output to judge how natural the converted voice sounds.',
    page: 'ac', krisp: 'ac', accent: 'indian',
    signal: { speech: true, sample: 'indian' },
    checks: { outputLevelDb: { min: -35 }, latencyMs: { max: 350 }, dropoutsPerMin: { max: 15 }, cpuP95: { max: 85 } },
  },
  {
    id: 'AC-IN-02',
    name: 'Indian accent with steady noise (pink, 10 dB SNR)',
    page: 'ac', krisp: 'ac', accent: 'indian',
    signal: { speech: true, sample: 'indian', noise: 'pink', snr: 10 },
    checks: { outputLevelDb: { min: -35 }, dropoutsPerMin: { max: 50 }, cpuP95: { max: 85 } },
  },
  {
    id: 'AC-PH-01',
    name: 'Filipino accent: whole recording',
    note: 'Listen to the output to judge how natural the converted voice sounds.',
    page: 'ac', krisp: 'ac', accent: 'filipino',
    signal: { speech: true, sample: 'filipino' },
    checks: { outputLevelDb: { min: -35 }, latencyMs: { max: 350 }, dropoutsPerMin: { max: 15 }, cpuP95: { max: 85 } },
  },
  {
    id: 'AC-PH-02',
    name: 'Filipino accent with steady noise (pink, 10 dB SNR)',
    page: 'ac', krisp: 'ac', accent: 'filipino',
    signal: { speech: true, sample: 'filipino', noise: 'pink', snr: 10 },
    checks: { outputLevelDb: { min: -35 }, dropoutsPerMin: { max: 50 }, cpuP95: { max: 85 } },
  },
  {
    id: 'AC-LA-01',
    name: 'LatAm accent: whole recording',
    note: 'Listen to the output to judge how natural the converted voice sounds.',
    page: 'ac', krisp: 'ac', accent: 'latam',
    signal: { speech: true, sample: 'latam' },
    checks: { outputLevelDb: { min: -35 }, latencyMs: { max: 350 }, dropoutsPerMin: { max: 15 }, cpuP95: { max: 85 } },
  },
  {
    id: 'AC-LA-02',
    name: 'LatAm accent with steady noise (pink, 10 dB SNR)',
    page: 'ac', krisp: 'ac', accent: 'latam',
    signal: { speech: true, sample: 'latam', noise: 'pink', snr: 10 },
    checks: { outputLevelDb: { min: -35 }, dropoutsPerMin: { max: 50 }, cpuP95: { max: 85 } },
  },
];
