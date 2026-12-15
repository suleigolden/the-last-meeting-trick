# TheLastMeetingTrick 🪄

Snap your fingers on a Google Meet call and you vanish with the effect of your choice, leaving an empty room behind. Snap again and you come back. You stay in the call the whole time.

100% local: no server, no analytics, no network calls. CI enforces that.

This is an open source project and contributions are welcome. See [Contributing](#contributing).

![Snap your fingers, dissolve, and you're gone: three steps from live call to empty room](docs/demo-image-1.jpeg)

![Choosing a disappearance effect from the settings panel during a Google Meet call](docs/demo-image-2.jpeg)

## Features

- **Snap to vanish.** The mic is analysed in memory for the sharp, bright, short sound of a finger snap. Speech, hissing and knocks are filtered out, and a sensitivity slider handles the rest. Audio is never recorded.
- **Empty-room capture.** Click *Capture empty room*, step out of frame during the 3-second countdown, and that photo becomes your replacement background. It is saved for next time.
- **16 disappearance effects.** Pick one in ⚙ → *Disappearance effect*: Lightning, Wasted (GTA-style), Bird fader, Smoke, Fire, Explosion, Wave, Ripple, Dissolve (default), Fade, Shrink, Expand, Rotate, Scale (old-TV squash), Jump and Bounce. Only the parts of the frame that are *you* (pixels that differ from the empty room) are affected. Adjustable duration (0.8–4 s) and particle density (0.3×–2×, particle effects). Snapping mid-effect reverses it, and you can use a different effect to come back.
- **Backup triggers.** The *Vanish* button on the pill, `Ctrl/⌘ + Shift + X`, or the toolbar icon. The mic listener can be switched off, which fully releases the microphone.
- **Hide the control.** `Ctrl/⌘ + Shift + H` hides the on-screen pill (useful while recording).

## Install (developer mode)

1. Download / clone this folder.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the folder.
4. Open (or reload) a `meet.google.com` tab.

Works in Chrome 111+ and other Chromium browsers (Edge, Brave, Arc). Firefox isn't supported because it lacks MAIN-world content scripts.

## Use

1. Join a call with your camera on. A small pill appears bottom-left.
2. Open ⚙ → **Capture empty room** and step out of frame for the countdown.
3. Turn on **Snap to vanish** (optional) and snap. Or press `Ctrl/⌘ + Shift + X`.
4. Snap again to reappear.

Tip: capture the room with the same lighting you'll have when you vanish. The background is a still photo, so lighting changes and moving objects will give it away.

## How it works

| Step | What happens |
|---|---|
| Hook | `main.js` runs in the page's MAIN world at `document_start` and wraps `getUserMedia`, so every camera track Meet receives goes through a local pipeline (insertable streams, with a canvas fallback). |
| Detect | A high-passed copy of the mic is checked every 20 ms. A snap must be loud relative to the noise floor, have a sharp onset, be mostly high-frequency, and decay within ~150 ms. |
| Effect | The frame is split into cells. Each cell gets a release time from smooth noise plus a slight sweep. Cells that differ from the empty room become coloured particles that fly off and fade. Cells still attached keep showing the live camera. |
| Gone | Meet receives the empty-room photo as your video. |

## Files

| File | Purpose |
|---|---|
| `manifest.json` | Manifest V3. Content scripts limited to `meet.google.com`, no extra permissions. |
| `effects.js` | The 16 disappearance effects. Each is a pure function of progress, so reversing is free. To add one, append an entry to `LIST`. |
| `main.js` | Engine: camera hook, vanish state machine, snap detector, UI (Shadow DOM, Trusted-Types safe). |
| `bridge.js` | Isolated-world relay from extension shortcuts to the engine. |
| `background.js` | Service worker for browser-wide shortcuts and toolbar clicks. |
| `dev/effects.html` | Gallery rendering every effect at several progress points on a synthetic scene, no camera needed. |
| `dev/playground.html` | Try the effect locally without a call: `npx serve .` → `/dev/playground.html`. |
| `scripts/validate.mjs` | Manifest, syntax and privacy checks (`node scripts/validate.mjs`). |
| `.github/workflows/ci.yml` | Runs the validator and packages a zip. |

## Privacy

- Camera frames and audio never leave the tab.
- Settings and the room photo live in the Meet tab's `localStorage`.
- `scripts/validate.mjs` fails the build if any shipped script uses `fetch`, `XMLHttpRequest`, `WebSocket`, `sendBeacon`, `EventSource`, `RTCPeerConnection` or dynamic imports.

## Limitations

- Snap detection depends on your mic and room. Tune sensitivity with the meter in the panel.
- The background is a single still frame.
- Meet's own background blur/replacement processes *after* TheLastMeetingTrick. Turn it off for the cleanest result.
- Meet's UI changes can move things around. The camera hook doesn't depend on Meet's DOM, so it should be resilient.

## Contributing

TheLastMeetingTrick is open source and anyone can contribute. Bug reports, new effects, fixes, docs and ideas are all welcome.

1. **Fork** the repo and create a branch: `git checkout -b feat/my-change`.
2. **Load it unpacked** (see [Install](#install-developer-mode)) and reload the extension after each edit.
3. **Make your change.** There's no build step; the files are plain JS.
4. **Check it:** run `node scripts/validate.mjs` (the same check CI runs). For effects, open `dev/effects.html` to see every effect without a camera.
5. **Open a pull request** with a short description of what changed and why. Screenshots or a short clip help for visual changes.

Good first contributions:

- **A new disappearance effect.** Append an entry to `LIST` in `effects.js`. Each effect is a pure function of progress, so reversing works for free.
- **Better snap detection** for different mics and rooms.
- **Bug reports**, especially when Meet's UI changes. Open an issue with your Chrome version and what you saw.

Ground rules: keep it 100% local. The validator rejects any network API, and PRs that add one won't be merged. Please also keep the extension free of extra permissions.
