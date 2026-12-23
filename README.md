# Krisp Ext Automation

A Chrome extension that tests **Krisp for Chrome** automatically. It plays speech
recordings and generated noise into Krisp on Krisp's own demo pages, records what
Krisp sends back, and scores the result: noise reduction, speech quality, latency,
dropouts, and tab CPU and memory.

Built for Krisp for Chrome 2.x. With 1.x, only switching Krisp on and off is automatic.

There is no build step and there are no dependencies: the folder is the extension.

## Install

1. Install Krisp for Chrome and sign in.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose this folder.

CPU and memory numbers use `chrome.processes`, which needs the Developer channel.
Without it everything else still runs; those metrics show `n/a` and don't fail a test.

## Run the tests

1. Click the toolbar icon. The automation opens in its own window.
2. Load the recordings, which are not included in this repo. Use clean speech from a
   quiet room, because the harness adds the noise itself:

   | Recording | Used by |
   | --- | --- |
   | Speech for noise cancellation tests | NC tests with speech |
   | Indian accent | `AC-IN-*` |
   | Filipino accent | `AC-PH-*` |
   | LatAm accent | `AC-LA-*` |

   Recordings are kept in the browser, so this is needed only once. The noise
   cancellation sample can also be recorded in the window (15 seconds).
3. Click **Run selected** or **Run all**. Allow microphone access for `cdn.krisp.ai`
   if Chrome asks.
4. If a test needs something from you, a banner says what. Fix it and press **Retry**,
   or skip the test.

### Options

| Option | What it does |
| --- | --- |
| Mute my real microphone during tests | Only the test audio reaches Krisp |
| Set Krisp's mode automatically | Switches Krisp to NC, AC or off for each test. The account must have the feature available |
| Pick the accent model automatically | AC tests load the accent model they are for. Untick to check which model Krisp chooses itself |
| Save recordings | Saves results and audio to Downloads |

The two automatic options adjust Krisp's own config message on the test page before
Krisp reads it. Krisp's popup and icon don't change.

## Results

Each test shows its status, measurements and limits, with players for the input and
Krisp's output. With saving on, each run writes to
`Downloads/krisp-ext-automation/<run>/`:

- `<test id>_input.wav` - audio sent to the microphone
- `<test id>_output.wav` - what Krisp returned, time-aligned to the input
- `results.json` - measurements, limits, Krisp version and state for the run

Results can also be exported as JSON or CSV from the window.

## Tests

| ID | What it checks |
| --- | --- |
| NC-00 | Krisp off: audio passes through unchanged. Also the latency baseline |
| NC-01 | Steady (pink) noise only |
| NC-02 | Speech with pink noise, 5 dB SNR |
| NC-03 | Speech with electrical hum, 0 dB SNR |
| NC-04 | Speech with keyboard clicks, 5 dB SNR |
| NC-05 | Speech with background voices, 10 dB SNR |
| NC-06 | Clean speech is not damaged |
| NC-07 | Run of at least one minute: stability, CPU and memory |
| NC-08 | Turning Krisp off and on during a recording |
| AC-IN-01, AC-IN-02 | Indian accent: clean, and with pink noise at 10 dB SNR |
| AC-PH-01, AC-PH-02 | Filipino accent: clean, and with pink noise at 10 dB SNR |
| AC-LA-01, AC-LA-02 | LatAm accent: clean, and with pink noise at 10 dB SNR |

The AC tests check level, dropouts, CPU and that the right accent model ran; the clean
ones also check latency. They don't judge how natural the converted voice sounds, so
listen to the output for that.

## Play test audio into any tab

The last section of the window plays the same audio into any open tab, for manual
checks in Meet, Zoom and other web call apps. Open or reload the call tab after
installing the extension, and press **Play** before joining the call.

## How it works

```
page -> recorder tap -> Krisp -> test microphone -> real microphone
```

1. `inject.js` loads before any page or Krisp script and replaces `getUserMedia`, so
   the page's microphone becomes the test audio.
2. Krisp wraps that microphone as usual. The harness then adds a tap outside Krisp to
   record what Krisp returns.
3. `harness.js` opens the demo page and clicks **Start Recording** and **Stop
   Recording** through the Chrome debugger, so the page sees real clicks.
4. `dsp.js` lines the output up with the input and calculates the metrics, which are
   compared with the limits in `testcases.js`.

## Files

| File | Purpose |
| --- | --- |
| `testcases.js` | Tests, limits, demo page URLs and accent model files. Edit here |
| `dsp.js` | Test signals and measurements |
| `harness.html`, `harness.css`, `harness.js` | The window and test runner |
| `inject.js` | Test microphone, recorder and Krisp control inside the page |
| `bridge.js` | Passes messages between the window and `inject.js` |
| `background.js` | Opens the window from the toolbar icon |

## Maintenance

- **New Krisp build:** accent model file names in `testcases.js` match Krisp for Chrome
  2.1.1. Update `KH_ACCENTS` if a new build ships different models.
- **Limits:** calibrated from accepted runs on 2026-10-29. Dropout limits are now per
  minute and should be recalibrated after the first full-length run.
- **Krisp internals:** the harness relies on Krisp's page messages and log texts, so
  changes to those can break mode switching or state detection.

## Permissions

The extension runs on all `http` and `https` pages and can use the debugger, manage
other extensions and save downloads. Outside `cdn.krisp.ai` the real microphone is
left untouched until you play audio into that tab. Use it in a test profile, and turn
it off when you aren't testing.
