/*
 * Ghostframe — main-world engine for Google Meet.
 *
 * Runs in the page's MAIN world at document_start so it can wrap
 * navigator.mediaDevices.getUserMedia before Meet asks for the camera.
 * Every camera track Meet receives is routed through a local frame pipeline
 * that can dissolve you into particles and leave a saved photo of the
 * empty room behind.
 *
 * Privacy: no network APIs are used anywhere in this file. Frames and audio
 * are processed in memory and never leave the tab.
 */
(() => {
  'use strict';
  if (window.__ghostframeLoaded) return;
  window.__ghostframeLoaded = true;

  // ---------------------------------------------------------------------------
  // Settings & storage
  // ---------------------------------------------------------------------------
  const NS = 'ghostframe';
  const SETTINGS_KEY = NS + ':settings';
  const BG_KEY = NS + ':bg';
  const DEFAULTS = {
    duration: 2.0,      // seconds, 0.8 – 4
    density: 1.0,       // 0.3x – 2x
    sensitivity: 6,     // 1 – 10
    snapEnabled: false, // mic listener on/off
    uiHidden: false,
  };

  function loadSettings() {
    try {
      const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
      return Object.assign({}, DEFAULTS, raw);
    } catch (_) {
      return Object.assign({}, DEFAULTS);
    }
  }
  const settings = loadSettings();
  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (_) {}
  }

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.debug('[Ghostframe]', ...a);

  // ---------------------------------------------------------------------------
  // Empty-room background
  // ---------------------------------------------------------------------------
  const bg = { canvas: null, ready: false };

  function setBackground(source, w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d').drawImage(source, 0, 0, w, h);
    bg.canvas = c;
    bg.ready = true;
    ui.refresh();
  }

  function dataUrlToBlob(url) {
    const [head, body] = url.split(',');
    const mime = (head.match(/data:([^;]+)/) || [])[1] || 'image/jpeg';
    const bin = atob(body);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  async function restoreBackground() {
    let url = null;
    try { url = localStorage.getItem(BG_KEY); } catch (_) {}
    if (!url) return;
    try {
      // createImageBitmap avoids depending on the page's img-src CSP.
      const bmp = await createImageBitmap(dataUrlToBlob(url));
      setBackground(bmp, bmp.width, bmp.height);
      bmp.close && bmp.close();
    } catch (e) {
      log('could not restore saved room', e);
    }
  }

  function persistBackground() {
    try {
      localStorage.setItem(BG_KEY, bg.canvas.toDataURL('image/jpeg', 0.9));
      return true;
    } catch (_) {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Effect state machine:  present → vanishing → gone → returning → present
  // ---------------------------------------------------------------------------
  const fx = { mode: 'present', t0: 0, dur: 2000, plan: null };
  const LIFE = 0.38;       // fraction of the timeline a particle spends flying
  const RELEASE_MAX = 1 - LIFE;

  function progress(now) {
    if (fx.mode === 'gone') return 1;
    if (fx.mode === 'present') return 0;
    const k = clamp((now - fx.t0) / fx.dur, 0, 1);
    if (fx.mode === 'vanishing') {
      if (k >= 1) { fx.mode = 'gone'; fx.plan = null; ui.refresh(); return 1; }
      return k;
    }
    // returning
    if (k >= 1) { fx.mode = 'present'; fx.plan = null; ui.refresh(); return 0; }
    return 1 - k;
  }

  function toggleVanish() {
    if (!pipelines.size) { ui.toast('Turn your camera on first'); return; }
    if (!bg.ready) { ui.toast('Capture the empty room first (open the ⚙ panel)'); ui.openPanel(true); return; }
    const now = performance.now();
    fx.dur = settings.duration * 1000;
    if (fx.mode === 'present') {
      fx.mode = 'vanishing'; fx.t0 = now; fx.plan = null;
    } else if (fx.mode === 'gone') {
      fx.mode = 'returning'; fx.t0 = now; fx.plan = null;
    } else if (fx.mode === 'vanishing') {
      // Reverse mid-flight: particles fly back to where they came from.
      const d = progress(now);
      fx.mode = 'returning'; fx.t0 = now - (1 - d) * fx.dur;
    } else if (fx.mode === 'returning') {
      const d = progress(now);
      fx.mode = 'vanishing'; fx.t0 = now - d * fx.dur;
    }
    ui.refresh();
  }

  // Smooth 2-D value noise, used to make the dissolve patchy rather than a wipe.
  function makeNoise(gw, gh) {
    const g = new Float32Array((gw + 1) * (gh + 1));
    for (let i = 0; i < g.length; i++) g[i] = Math.random();
    const at = (x, y) => g[y * (gw + 1) + x];
    return (x, y) => {
      const x0 = Math.floor(x), y0 = Math.floor(y);
      const fx_ = x - x0, fy = y - y0;
      const sx = fx_ * fx_ * (3 - 2 * fx_), sy = fy * fy * (3 - 2 * fy);
      const a = at(x0, y0), b = at(x0 + 1, y0), c = at(x0, y0 + 1), d = at(x0 + 1, y0 + 1);
      return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
    };
  }

  /**
   * Build the dissolve plan from one frame: split it into cells, give each cell
   * a release time, and turn every cell that differs from the empty room
   * (i.e. you) into a particle with its own colour and trajectory.
   */
  function buildPlan(src, W, H) {
    const cell = Math.max(2, Math.round((6 * W / 1280) / Math.sqrt(settings.density)));
    const cols = Math.ceil(W / cell), rows = Math.ceil(H / cell);

    const small = document.createElement('canvas');
    small.width = cols; small.height = rows;
    const sctx = small.getContext('2d', { willReadFrequently: true });
    sctx.imageSmoothingQuality = 'medium';
    sctx.drawImage(src, 0, 0, cols, rows);
    const A = sctx.getImageData(0, 0, cols, rows).data;
    sctx.drawImage(bg.canvas, 0, 0, cols, rows);
    const B = sctx.getImageData(0, 0, cols, rows).data;

    const noise = makeNoise(6, 4);
    const release = new Float32Array(cols * rows);
    const particles = [];

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        const n = noise((c / cols) * 6 * 0.999, (r / rows) * 4 * 0.999);
        // Slight right-to-left bias so it reads like being blown away.
        const sweep = 1 - c / cols;
        const rel = RELEASE_MAX * clamp(0.5 * n + 0.25 * sweep + 0.25 * Math.random(), 0, 1);
        release[i] = rel;

        const o = i * 4;
        const diff = Math.abs(A[o] - B[o]) + Math.abs(A[o + 1] - B[o + 1]) + Math.abs(A[o + 2] - B[o + 2]);
        if (diff > 48) {
          const ang = -0.45 + (Math.random() - 0.5) * 1.5; // mostly up-and-right
          const spd = 0.12 + Math.random() * 0.32;
          particles.push({
            x: c * cell + cell / 2,
            y: r * cell + cell / 2,
            rgb: (A[o + 2] << 16) | (A[o + 1] << 8) | A[o], // ABGR little-endian, alpha added later
            rel,
            vx: Math.cos(ang) * spd,
            vy: Math.sin(ang) * spd,
            phase: Math.random() * Math.PI * 2,
            wob: 1 + Math.random() * 3,
          });
        }
      }
    }

    const maskCanvas = document.createElement('canvas');
    maskCanvas.width = cols; maskCanvas.height = rows;
    const mctx = maskCanvas.getContext('2d');
    const maskData = mctx.createImageData(cols, rows);

    log(`plan: ${cols}x${rows} cells @${cell}px, ${particles.length} particles`);
    return { W, H, cell, cols, rows, release, particles, maskCanvas, mctx, maskData,
             mask32: new Uint32Array(maskData.data.buffer) };
  }

  function ensureBuffers(p, W, H) {
    if (p.W === W && p.H === H && p.canvas) return;
    p.W = W; p.H = H;
    if (!p.canvas) p.canvas = document.createElement('canvas');
    p.canvas.width = W; p.canvas.height = H;
    p.ctx = p.canvas.getContext('2d');
    p.tmp = document.createElement('canvas');
    p.tmp.width = W; p.tmp.height = H;
    p.tctx = p.tmp.getContext('2d');
    p.part = document.createElement('canvas');
    p.part.width = W; p.part.height = H;
    p.pctx = p.part.getContext('2d');
    p.pimg = p.pctx.createImageData(W, H);
    p.p32 = new Uint32Array(p.pimg.data.buffer);
  }

  /**
   * Draw the effect for one frame into p.canvas.
   * Returns false when the frame should pass through untouched.
   */
  function composite(p, src, now) {
    if (fx.mode === 'present') return false;
    const d = progress(now);
    if (fx.mode === 'present') return false; // just finished returning

    const { ctx, W, H } = p;
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.drawImage(bg.canvas, 0, 0, W, H);
    if (fx.mode === 'gone') return true;

    if (!fx.plan) fx.plan = buildPlan(src, W, H);
    const plan = fx.plan;
    const sx = W / plan.W, sy = H / plan.H;

    // 1) Cells not yet released still show the live camera.
    const rel = plan.release, m32 = plan.mask32;
    for (let i = 0; i < rel.length; i++) m32[i] = rel[i] > d ? 0xff000000 : 0;
    plan.mctx.putImageData(plan.maskData, 0, 0);

    const t = p.tctx;
    t.globalCompositeOperation = 'source-over';
    t.clearRect(0, 0, W, H);
    t.drawImage(src, 0, 0, W, H);
    t.globalCompositeOperation = 'destination-in';
    t.imageSmoothingEnabled = false;
    t.drawImage(plan.maskCanvas, 0, 0, W, H);
    t.globalCompositeOperation = 'source-over';
    ctx.drawImage(p.tmp, 0, 0);

    // 2) Released cells fly away as particles.
    const buf = p.p32;
    buf.fill(0);
    const baseSize = plan.cell * sx;
    for (let k = 0; k < plan.particles.length; k++) {
      const q = plan.particles[k];
      const life = (d - q.rel) / LIFE;
      if (life <= 0 || life >= 1) continue;
      const e = 1 - (1 - life) * (1 - life);
      const px = (q.x + q.vx * e * plan.W + Math.sin(q.phase + life * 7) * plan.cell * q.wob * life) * sx;
      const py = (q.y + q.vy * e * plan.W) * sy;
      const size = Math.max(1, Math.round(baseSize * (1 - 0.55 * life)));
      const alpha = Math.round(255 * Math.pow(1 - life, 1.3));
      const color = ((alpha << 24) | q.rgb) >>> 0;
      let x0 = Math.round(px - size / 2), y0 = Math.round(py - size / 2);
      let x1 = x0 + size, y1 = y0 + size;
      if (x1 <= 0 || y1 <= 0 || x0 >= W || y0 >= H) continue;
      if (x0 < 0) x0 = 0; if (y0 < 0) y0 = 0;
      if (x1 > W) x1 = W; if (y1 > H) y1 = H;
      for (let y = y0; y < y1; y++) {
        const row = y * W;
        for (let x = x0; x < x1; x++) buf[row + x] = color;
      }
    }
    p.pctx.putImageData(p.pimg, 0, 0);
    ctx.drawImage(p.part, 0, 0);
    return true;
  }

  function serviceGrabs(p, src, W, H) {
    if (!p.grabs.length) return;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    c.getContext('2d').drawImage(src, 0, 0, W, H);
    const list = p.grabs.splice(0);
    list.forEach((res) => res(c));
  }

  // ---------------------------------------------------------------------------
  // Camera pipelines
  // ---------------------------------------------------------------------------
  const pipelines = new Set();
  const newState = () => ({ W: 0, H: 0, canvas: null, grabs: [] });

  // Preferred: insertable streams (per-frame, not throttled by timers).
  function makeInsertablePipeline(srcTrack) {
    const processor = new MediaStreamTrackProcessor({ track: srcTrack });
    const generator = new MediaStreamTrackGenerator({ kind: 'video' });
    const p = newState();
    const transformer = new TransformStream({
      transform(frame, controller) {
        try {
          const W = frame.displayWidth, H = frame.displayHeight;
          if (p.grabs.length) serviceGrabs(p, frame, W, H);
          if (fx.mode === 'present') { controller.enqueue(frame); return; }
          ensureBuffers(p, W, H);
          if (!composite(p, frame, performance.now())) { controller.enqueue(frame); return; }
          const init = { timestamp: frame.timestamp };
          if (frame.duration != null) init.duration = frame.duration;
          const out = new VideoFrame(p.canvas, init);
          frame.close();
          controller.enqueue(out);
        } catch (e) {
          log('frame error', e);
          try { controller.enqueue(frame); } catch (_) { frame.close(); }
        }
      },
    });
    const done = processor.readable.pipeThrough(transformer).pipeTo(generator.writable);
    done.catch(() => {});
    return { track: generator, state: p, cleanup() {} };
  }

  // Fallback: hidden <video> → canvas → captureStream.
  function makeCanvasPipeline(srcTrack) {
    const s = srcTrack.getSettings ? srcTrack.getSettings() : {};
    const fps = s.frameRate || 30;
    const p = newState();
    ensureBuffers(p, s.width || 640, s.height || 480);
    const video = document.createElement('video');
    video.muted = true; video.playsInline = true;
    video.srcObject = new MediaStream([srcTrack]);
    video.play().catch(() => {});
    const out = p.canvas.captureStream(fps).getVideoTracks()[0];
    const timer = setInterval(() => {
      if (video.readyState < 2 || !video.videoWidth) return;
      const W = video.videoWidth, H = video.videoHeight;
      ensureBuffers(p, W, H);
      if (p.grabs.length) serviceGrabs(p, video, W, H);
      if (!composite(p, video, performance.now())) p.ctx.drawImage(video, 0, 0, W, H);
    }, 1000 / fps);
    return { track: out, state: p, cleanup() { clearInterval(timer); video.srcObject = null; } };
  }

  function wrapTrack(srcTrack) {
    let pipe = null;
    if (typeof MediaStreamTrackProcessor === 'function' && typeof MediaStreamTrackGenerator === 'function') {
      try { pipe = makeInsertablePipeline(srcTrack); } catch (e) { log('insertable streams unavailable', e); }
    }
    if (!pipe) pipe = makeCanvasPipeline(srcTrack);

    const out = pipe.track;
    const entry = { state: pipe.state, src: srcTrack, out };
    pipelines.add(entry);

    // Make the processed track look and behave like the real camera to Meet.
    const nativeStop = out.stop.bind(out);
    let stopped = false;
    out.stop = function () {
      if (stopped) return;
      stopped = true;
      pipelines.delete(entry);
      pipe.cleanup();
      try { srcTrack.stop(); } catch (_) {}
      nativeStop();
      ui.refresh();
    };
    srcTrack.addEventListener('ended', () => {
      out.stop();
      out.dispatchEvent(new Event('ended'));
    });
    try { Object.defineProperty(out, 'label', { get: () => srcTrack.label, configurable: true }); } catch (_) {}
    out.getSettings = () => Object.assign({}, srcTrack.getSettings());
    out.getConstraints = () => srcTrack.getConstraints();
    if (srcTrack.getCapabilities) out.getCapabilities = () => srcTrack.getCapabilities();
    out.applyConstraints = (c) => srcTrack.applyConstraints(c);

    ui.refresh();
    log('camera track wrapped', srcTrack.label);
    return out;
  }

  // ---------------------------------------------------------------------------
  // getUserMedia hook
  // ---------------------------------------------------------------------------
  const MD = window.MediaDevices && MediaDevices.prototype;
  const nativeGUM = MD && MD.getUserMedia;
  if (nativeGUM) {
    MD.getUserMedia = async function (constraints) {
      const stream = await nativeGUM.call(this, constraints);
      if (!constraints || !constraints.video) return stream;
      try {
        const vids = stream.getVideoTracks();
        if (!vids.length) return stream;
        const out = new MediaStream();
        stream.getAudioTracks().forEach((t) => out.addTrack(t));
        vids.forEach((t) => out.addTrack(wrapTrack(t)));
        return out;
      } catch (e) {
        log('wrap failed, passing camera through', e);
        return stream;
      }
    };
  }

  function latestPipeline() {
    let last = null;
    pipelines.forEach((e) => { if (e.out.readyState !== 'ended') last = e; });
    return last;
  }

  function grabFrame(entry, timeout = 3000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no frames')), timeout);
      entry.state.grabs.push((c) => { clearTimeout(timer); resolve(c); });
    });
  }

  let capturing = false;
  async function captureRoom() {
    if (capturing) return;
    const entry = latestPipeline();
    if (!entry) { ui.toast('Turn your camera on first'); return; }
    if (fx.mode !== 'present') { ui.toast('Reappear first, then capture'); return; }
    capturing = true;
    try {
      for (let n = 3; n > 0; n--) { ui.toast(`Step out of frame… ${n}`, 1100); await sleep(1000); }
      const c = await grabFrame(entry);
      setBackground(c, c.width, c.height);
      ui.toast(persistBackground() ? 'Empty room saved ✓' : 'Room captured (too big to save for next time)');
    } catch (e) {
      ui.toast('Capture failed — is your camera on?');
    } finally {
      capturing = false;
      ui.refresh();
    }
  }

  // ---------------------------------------------------------------------------
  // Snap detector (mic analysed in memory, never recorded)
  // ---------------------------------------------------------------------------
  const snap = {
    stream: null, ac: null, timer: null,
    floor: 0.003, level: 0, armed: null, lastTrigger: 0,

    thresholds() {
      const s = clamp(settings.sensitivity, 1, 10);
      return { abs: 0.25 * Math.pow(0.7, s - 1), mult: 14 - s, onset: 5, ratio: 0.3 };
    },

    async start() {
      if (this.stream || !nativeGUM) return;
      try {
        this.stream = await nativeGUM.call(navigator.mediaDevices, {
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          video: false,
        });
      } catch (e) {
        this.stream = null;
        settings.snapEnabled = false; saveSettings();
        ui.toast('Microphone access was blocked');
        ui.refresh();
        return;
      }
      const ac = (this.ac = new AudioContext());
      const src = ac.createMediaStreamSource(this.stream);
      const hp = ac.createBiquadFilter();
      hp.type = 'highpass'; hp.frequency.value = 2500; hp.Q.value = 0.7;
      this.anH = ac.createAnalyser(); this.anH.fftSize = 4096;
      this.anF = ac.createAnalyser(); this.anF.fftSize = 4096;
      src.connect(hp); hp.connect(this.anH); src.connect(this.anF);
      this.bufH = new Float32Array(4096);
      this.bufF = new Float32Array(4096);
      if (ac.state === 'suspended') ac.resume().catch(() => {});
      this.timer = setInterval(() => this.tick(), 20);
      ui.refresh();
    },

    stop() {
      clearInterval(this.timer); this.timer = null;
      if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
      if (this.ac) this.ac.close().catch(() => {});
      this.ac = null; this.level = 0; this.armed = null;
      ui.refresh();
    },

    tick() {
      const ac = this.ac;
      if (!ac || ac.state !== 'running') return;
      const sr = ac.sampleRate, n = this.bufH.length;
      this.anH.getFloatTimeDomainData(this.bufH);
      this.anF.getFloatTimeDomainData(this.bufF);
      const H = this.bufH, F = this.bufF;

      // Look for the peak in the newest ~25 ms.
      const tail = Math.min(n, Math.round(sr * 0.025));
      let peak = 0, peakIdx = n - 1, sh = 0, sf = 0;
      for (let i = n - tail; i < n; i++) {
        const a = Math.abs(H[i]);
        if (a > peak) { peak = a; peakIdx = i; }
        sh += H[i] * H[i]; sf += F[i] * F[i];
      }
      const hRms = Math.sqrt(sh / tail), fRms = Math.sqrt(sf / tail);

      // Energy just before the peak (5–30 ms earlier) → is the onset sharp?
      const a0 = Math.max(0, peakIdx - Math.round(sr * 0.03));
      const a1 = Math.max(a0 + 1, peakIdx - Math.round(sr * 0.005));
      let sp = 0;
      for (let i = a0; i < a1; i++) sp += H[i] * H[i];
      const preRms = Math.sqrt(sp / (a1 - a0));

      const th = this.thresholds();
      const need = Math.max(th.abs, this.floor * th.mult);
      this.level = clamp(peak / need, 0, 1.5);
      const now = performance.now();

      if (this.armed) {
        // A snap is short: high-band energy must collapse within ~150 ms.
        if (now - this.armed.t >= 150) {
          const decayed = hRms < this.armed.rms * 0.3;
          this.armed = null;
          if (decayed && now - this.lastTrigger > 800) {
            this.lastTrigger = now;
            ui.flashSnap();
            toggleVanish();
          }
        }
        return;
      }

      const sharp = peak > th.onset * Math.max(preRms, this.floor);
      const bright = hRms / (fRms + 1e-9) > th.ratio;
      if (peak > need && sharp && bright && now - this.lastTrigger > 800) {
        this.armed = { t: now, rms: hRms };
      } else {
        this.floor = Math.max(1e-4, this.floor * 0.98 + hRms * 0.02);
      }
    },
  };

  function setSnapEnabled(on) {
    settings.snapEnabled = !!on; saveSettings();
    if (on) snap.start(); else snap.stop();
    ui.refresh();
  }

  // Autoplay policy: resume audio on the first gesture if it started suspended.
  window.addEventListener('pointerdown', () => {
    if (snap.ac && snap.ac.state === 'suspended') snap.ac.resume().catch(() => {});
  }, true);

  // ---------------------------------------------------------------------------
  // On-screen UI (Shadow DOM, built without innerHTML for Trusted Types)
  // ---------------------------------------------------------------------------
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) for (const k in props) {
      if (k === 'style') el.style.cssText = props[k];
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), props[k]);
      else if (k in el) el[k] = props[k];
      else el.setAttribute(k, props[k]);
    }
    kids.flat().forEach((c) => c != null && el.append(c));
    return el;
  }

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: "Google Sans", Roboto, system-ui, sans-serif; }
    .pill { position: fixed; left: 16px; bottom: 96px; z-index: 2147483647; display: flex; align-items: center; gap: 6px;
      padding: 6px 6px 6px 12px; border-radius: 999px; background: rgba(32,33,36,.92); color: #e8eaed;
      box-shadow: 0 4px 18px rgba(0,0,0,.35); font-size: 13px; user-select: none; backdrop-filter: blur(6px); }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #81c995; transition: background .2s; }
    .dot.gone { background: #8ab4f8; } .dot.anim { background: #fdd663; }
    .label { min-width: 70px; }
    button { all: unset; cursor: pointer; border-radius: 999px; padding: 6px 12px; background: #3c4043; color: #e8eaed; font-size: 13px; }
    button:hover { background: #5f6368; } button.primary { background: #8ab4f8; color: #202124; } button.primary:hover { background: #aecbfa; }
    button.icon { padding: 6px 9px; }
    .snapflash { animation: flash .5s ease-out; }
    @keyframes flash { from { box-shadow: 0 0 0 0 rgba(138,180,248,.9); } to { box-shadow: 0 0 0 14px rgba(138,180,248,0); } }
    .panel { position: fixed; left: 16px; bottom: 146px; z-index: 2147483647; width: 300px; padding: 14px; border-radius: 14px;
      background: rgba(32,33,36,.97); color: #e8eaed; box-shadow: 0 8px 28px rgba(0,0,0,.45); font-size: 13px; display: none; }
    .panel.open { display: block; }
    h3 { margin: 0 0 10px; font-size: 15px; font-weight: 500; }
    .sec { margin: 12px 0 0; padding-top: 12px; border-top: 1px solid #3c4043; }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 6px 0; }
    .muted { color: #9aa0a6; font-size: 12px; }
    canvas.thumb { width: 100%; aspect-ratio: 16/9; border-radius: 8px; background: #202124; display: block; margin: 6px 0 8px; }
    input[type=range] { width: 100%; accent-color: #8ab4f8; }
    .meter { height: 6px; border-radius: 3px; background: #3c4043; overflow: hidden; position: relative; }
    .meter > i { position: absolute; inset: 0 auto 0 0; background: #81c995; width: 0; }
    .meter > b { position: absolute; top: -2px; bottom: -2px; left: 66.6%; width: 2px; background: #f28b82; }
    .switch { position: relative; width: 34px; height: 18px; flex: none; }
    .switch input { opacity: 0; width: 0; height: 0; }
    .switch span { position: absolute; inset: 0; border-radius: 9px; background: #5f6368; transition: .2s; cursor: pointer; }
    .switch span::after { content: ""; position: absolute; left: 2px; top: 2px; width: 14px; height: 14px; border-radius: 50%; background: #e8eaed; transition: .2s; }
    .switch input:checked + span { background: #8ab4f8; } .switch input:checked + span::after { left: 18px; }
    kbd { background: #3c4043; border-radius: 4px; padding: 1px 5px; font-size: 11px; }
    .toast { position: fixed; left: 50%; top: 24px; transform: translateX(-50%); z-index: 2147483647; padding: 10px 16px; border-radius: 8px;
      background: #e8eaed; color: #202124; font-size: 14px; box-shadow: 0 4px 16px rgba(0,0,0,.3); opacity: 0; transition: opacity .2s; pointer-events: none; }
    .toast.show { opacity: 1; }
  `;

  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const MOD = isMac ? '⌘' : 'Ctrl';

  const ui = {
    root: null, els: {}, toastTimer: null, meterRaf: 0,

    mount() {
      if (this.root || !document.body) return;
      const host = h('div', { id: 'ghostframe-root' });
      const shadow = host.attachShadow({ mode: 'closed' });
      const E = this.els;

      E.dot = h('span', { className: 'dot' });
      E.label = h('span', { className: 'label', textContent: 'Present' });
      E.vanish = h('button', { className: 'primary', textContent: 'Vanish', title: `Vanish / reappear (${MOD}+Shift+X)`, onclick: toggleVanish });
      E.gear = h('button', { className: 'icon', textContent: '⚙', title: 'Ghostframe settings', onclick: () => this.openPanel() });
      E.pill = h('div', { className: 'pill' }, E.dot, E.label, E.vanish, E.gear);

      E.thumb = h('canvas', { className: 'thumb', width: 320, height: 180 });
      E.capture = h('button', { textContent: 'Capture empty room', onclick: captureRoom });

      E.snapToggle = h('input', { type: 'checkbox', onchange: (e) => setSnapEnabled(e.target.checked) });
      E.meterFill = h('i');
      E.sens = h('input', { type: 'range', min: 1, max: 10, step: 1, oninput: (e) => {
        settings.sensitivity = +e.target.value; saveSettings(); this.refresh(); } });
      E.sensVal = h('span', { className: 'muted' });

      E.dur = h('input', { type: 'range', min: 0.8, max: 4, step: 0.1, oninput: (e) => {
        settings.duration = +e.target.value; saveSettings(); this.refresh(); } });
      E.durVal = h('span', { className: 'muted' });
      E.den = h('input', { type: 'range', min: 0.3, max: 2, step: 0.1, oninput: (e) => {
        settings.density = +e.target.value; saveSettings(); this.refresh(); } });
      E.denVal = h('span', { className: 'muted' });

      E.panel = h('div', { className: 'panel' },
        h('div', { className: 'row' }, h('h3', { textContent: 'Ghostframe' }),
          h('button', { className: 'icon', textContent: '✕', onclick: () => this.openPanel(false) })),
        h('div', { className: 'muted', textContent: '100% local. Nothing leaves this tab.' }),

        h('div', { className: 'sec' },
          h('div', { className: 'row' }, h('strong', { textContent: '1 · Empty room' })),
          E.thumb,
          h('div', { className: 'row' }, E.capture,
            h('span', { className: 'muted', textContent: '3 s countdown' }))),

        h('div', { className: 'sec' },
          h('div', { className: 'row' }, h('strong', { textContent: '2 · Snap to vanish' }),
            h('label', { className: 'switch' }, E.snapToggle, h('span'))),
          h('div', { className: 'meter' }, E.meterFill, h('b')),
          h('div', { className: 'row' }, h('span', { textContent: 'Sensitivity' }), E.sensVal), E.sens,
          h('div', { className: 'muted', textContent: 'Snap once to vanish, again to come back. The mic is released when this is off.' })),

        h('div', { className: 'sec' },
          h('div', { className: 'row' }, h('span', { textContent: 'Dissolve duration' }), E.durVal), E.dur,
          h('div', { className: 'row' }, h('span', { textContent: 'Particle density' }), E.denVal), E.den),

        h('div', { className: 'sec muted' },
          h('div', { className: 'row' }, h('span', { textContent: 'Vanish / reappear' }), h('kbd', { textContent: `${MOD}+Shift+X` })),
          h('div', { className: 'row' }, h('span', { textContent: 'Hide this control' }), h('kbd', { textContent: `${MOD}+Shift+H` })))
      );

      E.toast = h('div', { className: 'toast' });
      shadow.append(h('style', { textContent: CSS }), E.pill, E.panel, E.toast);
      document.body.appendChild(host);
      this.root = host;
      this.refresh();
    },

    refresh() {
      const E = this.els;
      if (!this.root) return;
      this.root.style.display = settings.uiHidden ? 'none' : '';
      const m = fx.mode;
      E.dot.className = 'dot' + (m === 'gone' ? ' gone' : m === 'present' ? '' : ' anim');
      E.label.textContent = { present: 'Present', vanishing: 'Vanishing…', gone: 'Vanished', returning: 'Returning…' }[m];
      E.vanish.textContent = m === 'gone' || m === 'vanishing' ? 'Reappear' : 'Vanish';
      E.snapToggle.checked = !!snap.stream;
      E.sens.value = settings.sensitivity; E.sensVal.textContent = String(settings.sensitivity);
      E.dur.value = settings.duration; E.durVal.textContent = settings.duration.toFixed(1) + ' s';
      E.den.value = settings.density; E.denVal.textContent = settings.density.toFixed(1) + '×';
      E.capture.textContent = bg.ready ? 'Recapture empty room' : 'Capture empty room';

      const tctx = E.thumb.getContext('2d');
      tctx.fillStyle = '#202124'; tctx.fillRect(0, 0, 320, 180);
      if (bg.ready) tctx.drawImage(bg.canvas, 0, 0, 320, 180);
      else {
        tctx.fillStyle = '#9aa0a6'; tctx.font = '14px system-ui'; tctx.textAlign = 'center';
        tctx.fillText('No room captured yet', 160, 95);
      }
      if (snap.stream && !this.meterRaf) this.meterLoop();
    },

    meterLoop() {
      const tick = () => {
        if (!snap.stream) { this.meterRaf = 0; this.els.meterFill.style.width = '0'; return; }
        const v = snap.level / 1.5;
        this.els.meterFill.style.width = (v * 100).toFixed(1) + '%';
        this.els.meterFill.style.background = snap.level >= 1 ? '#f28b82' : '#81c995';
        this.meterRaf = requestAnimationFrame(tick);
      };
      this.meterRaf = requestAnimationFrame(tick);
    },

    openPanel(force) {
      if (!this.root) return;
      const open = force === undefined ? !this.els.panel.classList.contains('open') : force;
      this.els.panel.classList.toggle('open', open);
      if (open && settings.uiHidden) { settings.uiHidden = false; saveSettings(); this.refresh(); }
    },

    toggleHidden() {
      settings.uiHidden = !settings.uiHidden; saveSettings();
      if (settings.uiHidden) this.openPanel(false);
      this.refresh();
    },

    toast(msg, ms = 2600) {
      if (!this.root) { log(msg); return; }
      const t = this.els.toast;
      t.textContent = msg; t.classList.add('show');
      clearTimeout(this.toastTimer);
      this.toastTimer = setTimeout(() => t.classList.remove('show'), ms);
    },

    flashSnap() {
      if (!this.root) return;
      const p = this.els.pill;
      p.classList.remove('snapflash'); void p.offsetWidth; p.classList.add('snapflash');
    },
  };

  // ---------------------------------------------------------------------------
  // Commands: extension shortcuts (via bridge.js) + in-page keyboard fallback
  // ---------------------------------------------------------------------------
  function runCommand(cmd) {
    if (cmd === 'toggle-vanish') toggleVanish();
    else if (cmd === 'toggle-ui') ui.toggleHidden();
    else if (cmd === 'open-panel') ui.openPanel(true);
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || typeof e.data.__ghostframeCmd !== 'string') return;
    runCommand(e.data.__ghostframeCmd);
  });

  window.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'x') { e.preventDefault(); e.stopPropagation(); runCommand('toggle-vanish'); }
    else if (k === 'h') { e.preventDefault(); e.stopPropagation(); runCommand('toggle-ui'); }
  }, true);

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------
  function boot() {
    ui.mount();
    restoreBackground();
    if (settings.snapEnabled) snap.start();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();

  // Small debug handle for the dev playground / console.
  window.__ghostframe = { toggle: toggleVanish, capture: captureRoom, get mode() { return fx.mode; }, settings, snap };
})();
