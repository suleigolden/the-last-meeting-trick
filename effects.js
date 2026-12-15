/*
 * TheLastMeetingTrick — disappearance effects.
 *
 * Loaded before main.js in the page's MAIN world. Exposes
 * window.__lastTrickEffects, which main.js uses to build and render an effect.
 *
 * Every effect is a pure function of progress `d` (0 = you are fully visible,
 * 1 = you are gone), so reversing mid-flight or reappearing just plays it
 * backwards. Two kinds:
 *
 *   particles  The frame is split into cells; each cell has a release time.
 *              Unreleased cells show the live camera, released cells show the
 *              empty room and (for cells that are "you") spawn a particle.
 *   cutout     "You" is cut out of the live frame as one layer that the effect
 *              transforms (scale, rotate, wave, ...) over the empty room.
 *
 * Privacy: no network APIs. Everything is drawn from in-memory canvases.
 */
(() => {
  'use strict';
  if (window.__lastTrickEffects) return;

  const TAU = Math.PI * 2;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const smooth = (t) => { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };
  const easeOut = (t) => { t = clamp(t, 0, 1); return 1 - (1 - t) * (1 - t); };

  function rng(seed) { // mulberry32
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Smooth 2-D value noise, used to make releases patchy rather than a wipe.
  function makeNoise(gw, gh) {
    const g = new Float32Array((gw + 1) * (gh + 1));
    for (let i = 0; i < g.length; i++) g[i] = Math.random();
    const at = (x, y) => g[y * (gw + 1) + x];
    return (x, y) => {
      const x0 = Math.floor(x), y0 = Math.floor(y);
      const fx = x - x0, fy = y - y0;
      const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
      const a = at(x0, y0), b = at(x0 + 1, y0), c = at(x0, y0 + 1), d = at(x0 + 1, y0 + 1);
      return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
    };
  }

  // ---------------------------------------------------------------------------
  // Shared drawing helpers
  // ---------------------------------------------------------------------------
  let spriteCache = null;
  function sprites() {
    if (spriteCache) return spriteCache;
    const make = (r, g, b) => {
      const c = document.createElement('canvas');
      c.width = c.height = 64;
      const x = c.getContext('2d');
      const gr = x.createRadialGradient(32, 32, 0, 32, 32, 32);
      gr.addColorStop(0, `rgba(${r},${g},${b},1)`);
      gr.addColorStop(0.45, `rgba(${r},${g},${b},0.55)`);
      gr.addColorStop(1, `rgba(${r},${g},${b},0)`);
      x.fillStyle = gr; x.fillRect(0, 0, 64, 64);
      return c;
    };
    const smoke = [];
    for (let k = 0; k < 8; k++) { const g = 60 + k * 22; smoke.push(make(g, g, g)); }
    const stops = [[0, 255, 245, 200], [0.3, 255, 190, 60], [0.6, 240, 90, 20], [1, 90, 20, 10]];
    const fire = [];
    for (let k = 0; k < 12; k++) {
      const t = k / 11;
      let s = 0; while (s < stops.length - 2 && t > stops[s + 1][0]) s++;
      const a = stops[s], b = stops[s + 1], u = clamp((t - a[0]) / (b[0] - a[0]), 0, 1);
      fire.push(make(...[1, 2, 3].map((i) => Math.round(a[i] + (b[i] - a[i]) * u))));
    }
    return (spriteCache = { smoke, fire });
  }

  // Square, alpha-faded pixels written straight into a Uint32 buffer (fast for thousands of them).
  function blocksBegin(env) { env.p.p32.fill(0); }
  function blocksEnd(env) {
    const { p, ctx } = env;
    p.pctx.putImageData(p.pimg, 0, 0);
    ctx.drawImage(p.part, 0, 0);
  }
  function plotBlock(buf, W, H, px, py, size, alpha, rgb) {
    const color = ((Math.round(255 * alpha) << 24) | rgb) >>> 0;
    let x0 = Math.round(px - size / 2), y0 = Math.round(py - size / 2);
    let x1 = x0 + size, y1 = y0 + size;
    if (x1 <= 0 || y1 <= 0 || x0 >= W || y0 >= H) return;
    if (x0 < 0) x0 = 0; if (y0 < 0) y0 = 0;
    if (x1 > W) x1 = W; if (y1 > H) y1 = H;
    for (let y = y0; y < y1; y++) {
      const row = y * W;
      for (let x = x0; x < x1; x++) buf[row + x] = color;
    }
  }

  // Draw the person cutout with a transform around (ax, ay).
  function place(env, o) {
    const alpha = clamp(o.alpha === undefined ? 1 : o.alpha, 0, 1);
    const sx = o.sx === undefined ? 1 : o.sx, sy = o.sy === undefined ? 1 : o.sy;
    if (alpha <= 0.002 || Math.abs(sx) < 0.002 || Math.abs(sy) < 0.002) return;
    const { ctx, cut, W, H } = env;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(o.ax + (o.dx || 0), o.ay + (o.dy || 0));
    if (o.rot) ctx.rotate(o.rot);
    ctx.scale(sx, sy);
    ctx.translate(-o.ax, -o.ay);
    ctx.drawImage(cut, 0, 0, W, H);
    ctx.restore();
  }

  // ---------------------------------------------------------------------------
  // Particle effects
  // ---------------------------------------------------------------------------
  const rgbOf = (q) => [q.rgb & 255, (q.rgb >> 8) & 255, (q.rgb >> 16) & 255];

  const dissolve = {
    id: 'dissolve', label: 'Dissolve', kind: 'particles', life: 0.38,
    hint: 'Crumbles into coloured pixels that drift away.',
    release: (k) => 0.5 * k.n + 0.25 * (1 - k.u) + 0.25 * k.rnd,
    init(q) {
      const ang = -0.45 + (Math.random() - 0.5) * 1.5; // mostly up-and-right
      const spd = 0.12 + Math.random() * 0.32;
      q.vx = Math.cos(ang) * spd; q.vy = Math.sin(ang) * spd;
    },
    draw(env) {
      const { plan, d, W, H, sx, sy, p } = env;
      const buf = p.p32, base = plan.cell * sx;
      blocksBegin(env);
      for (const q of plan.particles) {
        const life = (d - q.rel) / this.life;
        if (life <= 0 || life >= 1) continue;
        const e = 1 - (1 - life) * (1 - life);
        const px = (q.x + q.vx * e * plan.W + Math.sin(q.phase + life * 7) * plan.cell * q.wob * life) * sx;
        const py = (q.y + q.vy * e * plan.W) * sy;
        plotBlock(buf, W, H, px, py, Math.max(1, Math.round(base * (1 - 0.55 * life))), Math.pow(1 - life, 1.3), q.rgb);
      }
      blocksEnd(env);
    },
  };

  const smoke = {
    id: 'smoke', label: 'Smoke', kind: 'particles', life: 0.55, bgEarly: true, max: 2200,
    hint: 'Turns into grey smoke that billows upward.',
    release: (k) => 0.5 * k.n + 0.2 * (1 - k.bv) + 0.3 * k.rnd,
    init(q) {
      const [r, g, b] = rgbOf(q);
      const luma = 0.3 * r + 0.59 * g + 0.11 * b;
      q.lv = clamp(Math.round(((0.35 * luma + 0.65 * 150) - 60) / 22 + (Math.random() - 0.5) * 1.5), 0, 7);
      q.spd = 0.15 + Math.random() * 0.3;
      q.big = Math.random();
      q.vx = (Math.random() - 0.3) * 0.12;
    },
    draw(env) {
      const { ctx, plan, d, sx, sy } = env;
      const S = sprites().smoke;
      for (const q of plan.particles) {
        const life = (d - q.rel) / this.life;
        if (life <= 0 || life >= 1) continue;
        const e = easeOut(life);
        const px = (q.x + q.vx * e * plan.W + Math.sin(q.phase + life * 4) * plan.cell * q.wob * 2 * life) * sx;
        const py = (q.y - q.spd * e * plan.H * 0.7) * sy;
        const r = plan.cell * (1.5 + 7 * q.big * e) * sx;
        ctx.globalAlpha = 0.6 * smooth(life / 0.15) * Math.pow(1 - life, 1.5);
        ctx.drawImage(S[q.lv], px - r, py - r, r * 2, r * 2);
      }
      ctx.globalAlpha = 1;
    },
  };

  const fire = {
    id: 'fire', label: 'Fire', kind: 'particles', life: 0.45, bgEarly: true, max: 2600,
    hint: 'Burns away from the feet up in rising flames.',
    release: (k) => 0.55 * (1 - k.bv) + 0.2 * k.n + 0.25 * k.rnd,
    init(q) {
      q.spd = 0.25 + Math.random() * 0.55;
      q.big = Math.random();
    },
    draw(env) {
      const { ctx, plan, d, sx, sy } = env;
      const F = sprites().fire;
      ctx.globalCompositeOperation = 'lighter';
      for (const q of plan.particles) {
        const life = (d - q.rel) / this.life;
        if (life <= 0 || life >= 1) continue;
        const e = easeOut(life);
        const px = (q.x + Math.sin(q.phase + life * 9) * plan.cell * q.wob * 1.5 * life) * sx;
        const py = (q.y - q.spd * e * plan.H * 0.45) * sy;
        const r = plan.cell * (2.4 + 2.6 * q.big) * (1 - 0.6 * life) * sx;
        ctx.globalAlpha = 0.38 * smooth(life / 0.08) * Math.pow(1 - life, 0.8);
        ctx.drawImage(F[Math.min(11, Math.floor(life * 12))], px - r, py - r, r * 2, r * 2);
      }
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
    },
  };

  const explosion = {
    id: 'explosion', label: 'Explosion', kind: 'particles', life: 0.6,
    hint: 'Blows apart in a flash, debris flying outward.',
    release: (k) => 0.45 * k.rad + 0.1 * k.rnd,
    init(q, plan) {
      const b = plan.box;
      const ang = Math.atan2(q.y - b.cy, q.x - b.cx) + (Math.random() - 0.5) * 0.6;
      const spd = 0.15 + Math.random() * 0.85;
      q.vx = Math.cos(ang) * spd; q.vy = Math.sin(ang) * spd;
    },
    setup(plan) {
      const balls = [];
      for (let i = 0; i < 70; i++) {
        balls.push({ ang: Math.random() * TAU, spd: 0.2 + Math.random() * 0.8, size: Math.random(), delay: Math.random() * 0.12 });
      }
      plan.extra = { balls };
    },
    draw(env) {
      const { ctx, plan, d, W, H, sx, sy, p, box } = env;
      const buf = p.p32, base = plan.cell * sx;
      blocksBegin(env);
      for (const q of plan.particles) {
        const life = (d - q.rel) / this.life;
        if (life <= 0 || life >= 1) continue;
        const e = easeOut(life);
        const px = (q.x + q.vx * e * plan.W * 0.55) * sx;
        const py = (q.y + q.vy * e * plan.W * 0.55 + 0.28 * plan.H * life * life) * sy;
        plotBlock(buf, W, H, px, py, Math.max(1, Math.round(base * (1.4 - 0.6 * life))), Math.pow(1 - life, 1.2), q.rgb);
      }
      blocksEnd(env);

      const F = sprites().fire, diag = box.diag;
      ctx.globalCompositeOperation = 'lighter';
      for (const b of plan.extra.balls) {
        const life = (d - b.delay) / 0.45;
        if (life <= 0 || life >= 1) continue;
        const e = easeOut(life);
        const px = box.cx + Math.cos(b.ang) * b.spd * e * diag * 1.1;
        const py = box.cy + Math.sin(b.ang) * b.spd * e * diag * 1.1 - life * 0.1 * H;
        const r = diag * (0.18 + 0.25 * b.size) * (0.5 + 0.8 * e);
        ctx.globalAlpha = 0.8 * smooth(life / 0.1) * (1 - life);
        ctx.drawImage(F[Math.min(11, Math.floor(life * 12))], px - r, py - r, r * 2, r * 2);
      }
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;

      // Flash.
      const f = smooth(d / 0.04) * Math.pow(Math.max(0, 1 - d / 0.28), 2);
      if (f > 0.003) {
        const r = diag * (0.4 + 1.4 * easeOut(d / 0.28));
        const gr = ctx.createRadialGradient(box.cx, box.cy, 0, box.cx, box.cy, r);
        gr.addColorStop(0, `rgba(255,255,255,${f})`);
        gr.addColorStop(0.35, `rgba(255,200,90,${f * 0.6})`);
        gr.addColorStop(1, 'rgba(255,120,30,0)');
        ctx.fillStyle = gr;
        ctx.fillRect(0, 0, W, H);
      }
      // Shockwave.
      const t = d / 0.5;
      if (t > 0 && t < 1) {
        ctx.strokeStyle = `rgba(255,230,180,${0.7 * smooth(d / 0.04) * (1 - t)})`;
        ctx.lineWidth = (10 * (1 - t) + 1) * sy;
        ctx.beginPath();
        const r = diag * (0.2 + 1.6 * easeOut(t));
        ctx.ellipse(box.cx, box.cy, r, r * 0.85, 0, 0, TAU);
        ctx.stroke();
      }
    },
  };

  const birds = {
    id: 'birds', label: 'Bird fader', kind: 'particles', life: 0.5, bgEarly: true, max: 600,
    hint: 'Bursts into a flock of birds that flies away.',
    release: (k) => 0.5 * k.n + 0.25 * (1 - k.u) + 0.25 * k.rnd,
    init(q) {
      const ang = -0.9 + (Math.random() - 0.5) * 1.3;
      const spd = 0.2 + Math.random() * 0.45;
      q.vx = Math.cos(ang) * spd * (Math.random() < 0.35 ? -1 : 1);
      q.vy = Math.sin(ang) * spd;
      q.flaps = 3 + Math.random() * 2.5;
      const [r, g, b] = rgbOf(q);
      q.css = `rgb(${Math.round(r * 0.45 + 16)},${Math.round(g * 0.45 + 16)},${Math.round(b * 0.45 + 20)})`;
    },
    draw(env) {
      const { ctx, plan, d, sx, sy } = env;
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      for (const q of plan.particles) {
        const life = (d - q.rel) / this.life;
        if (life <= 0 || life >= 1) continue;
        const e = easeOut(life);
        const x = (q.x + q.vx * e * plan.W * 1.1 + Math.sin(q.phase + life * 6) * plan.cell * 1.5) * sx;
        const y = (q.y + q.vy * e * plan.W * 1.1) * sy;
        const s = plan.cell * sx * (0.8 + 2.4 * smooth(life * 3));
        const f = Math.sin(q.phase + life * q.flaps * TAU);
        const tip = y - f * s * 0.55 - s * 0.1, ctl = y - s * (0.45 + 0.5 * f);
        ctx.globalAlpha = life < 0.7 ? 1 : 1 - (life - 0.7) / 0.3;
        ctx.strokeStyle = q.css;
        ctx.lineWidth = Math.max(1.2, s * 0.28);
        ctx.beginPath();
        ctx.moveTo(x - s, tip);
        ctx.quadraticCurveTo(x - s * 0.5, ctl, x, y);
        ctx.quadraticCurveTo(x + s * 0.5, ctl, x + s, tip);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    },
  };

  // ---------------------------------------------------------------------------
  // Cutout effects
  // ---------------------------------------------------------------------------
  const fade = {
    id: 'fade', label: 'Fade', kind: 'cutout',
    hint: 'Simply fades out.',
    draw(env) { place(env, { ax: 0, ay: 0, alpha: 1 - smooth(env.d) }); },
  };

  const shrink = {
    id: 'shrink', label: 'Shrink', kind: 'cutout',
    hint: 'Shrinks to a point.',
    draw(env) {
      const s = 1 - smooth(env.d), b = env.box;
      place(env, { ax: b.cx, ay: b.cy, sx: s, sy: s, alpha: s * 4 });
    },
  };

  const expand = {
    id: 'expand', label: 'Expand', kind: 'cutout',
    hint: 'Swells up and fades away.',
    draw(env) {
      const s = 1 + 2 * env.d, b = env.box;
      place(env, { ax: b.cx, ay: b.cy, sx: s, sy: s, alpha: 1 - smooth(env.d) });
    },
  };

  const rotate = {
    id: 'rotate', label: 'Rotate', kind: 'cutout',
    hint: 'Spins twice while shrinking away.',
    draw(env) {
      const { d, box: b } = env, s = 1 - 0.9 * smooth(d);
      place(env, { ax: b.cx, ay: b.cy, rot: d * TAU * 2, sx: s, sy: s, alpha: 1 - smooth((d - 0.55) / 0.45) });
    },
  };

  // Like an old TV switching off: flattens to a line, then to a dot.
  const scale = {
    id: 'scale', label: 'Scale', kind: 'cutout',
    hint: 'Squashes flat like an old TV switching off.',
    draw(env) {
      const { ctx, d, box: b, sy: k } = env;
      const sy = 1 - 0.985 * smooth(d / 0.5);
      const sx = 1 - smooth((d - 0.5) / 0.4);
      place(env, { ax: b.cx, ay: b.cy, sx, sy });
      const a = smooth((d - 0.35) / 0.25) * sx;
      if (a > 0.01) {
        ctx.fillStyle = `rgba(255,255,255,${a})`;
        ctx.fillRect(b.cx - b.w * sx / 2, b.cy - 1.5 * k, b.w * sx, 3 * k);
      }
    },
  };

  const jump = {
    id: 'jump', label: 'Jump', kind: 'cutout',
    hint: 'Crouches, then leaps out of the top of the frame.',
    draw(env) {
      const { d, box: b } = env;
      const crouch = 0.16;
      let sx = 1, sy = 1, dy = 0;
      if (d < crouch) {
        const t = Math.sin(Math.PI * d / crouch);
        sy = 1 - 0.14 * t; sx = 1 + 0.06 * t;
      } else {
        const u = (d - crouch) / (1 - crouch);
        dy = -(b.y1 + 20 * env.sy) * (u * (0.35 + 0.65 * u));
        sy = 1 + 0.1 * Math.sin(Math.PI * u); sx = 1 - 0.04 * Math.sin(Math.PI * u);
      }
      place(env, { ax: b.cx, ay: b.y1, sx, sy, dy });
    },
  };

  const bounce = {
    id: 'bounce', label: 'Bounce', kind: 'cutout',
    hint: 'Bounces on the spot, then shrinks away.',
    draw(env) {
      const { d, box: b } = env;
      const hop = Math.abs(Math.sin(Math.PI * 3 * d));
      const dy = -b.h * 0.5 * Math.pow(1 - d, 1.2) * hop;
      const squash = 0.18 * Math.pow(1 - hop, 8) * (1 - d) * smooth(d * 8);
      const s = 1 - 0.7 * smooth((d - 0.55) / 0.45);
      place(env, { ax: b.cx, ay: b.y1, dy, sx: s * (1 + squash * 0.6), sy: s * (1 - squash),
                   alpha: 1 - smooth((d - 0.6) / 0.4) });
    },
  };

  const wave = {
    id: 'wave', label: 'Wave', kind: 'cutout',
    hint: 'Ripples sideways into a wavy ribbon and fades.',
    draw(env) {
      const { ctx, cut, d, W, H, box: b } = env;
      const amp = b.w * 0.3 * smooth(d * 2);
      const alpha = 1 - smooth((d - 0.35) / 0.65);
      if (alpha <= 0.002) return;
      const squeeze = 1 - 0.6 * smooth(d);
      const freq = TAU * 3 / Math.max(1, b.h);
      const sh = Math.max(2, Math.round(3 * H / 720));
      const y0 = Math.max(0, Math.floor(b.y0) - sh), y1 = Math.min(H, Math.ceil(b.y1) + sh);
      ctx.globalAlpha = alpha;
      for (let y = y0; y < y1; y += sh) {
        const h = Math.min(sh, H - y);
        const dx = amp * Math.sin(y * freq + d * 18) + b.cx * (1 - squeeze);
        ctx.drawImage(cut, 0, y, W, h, dx, y, W * squeeze, h);
      }
      ctx.globalAlpha = 1;
    },
  };

  const ripple = {
    id: 'ripple', label: 'Ripple', kind: 'cutout',
    hint: 'Water rings spread out from your middle and wash you away.',
    draw(env) {
      const { ctx, p, d, W, H, box: b, sy: k } = env;
      const rmax = Math.hypot(Math.max(b.cx - b.x0, b.x1 - b.cx), Math.max(b.cy - b.y0, b.y1 - b.cy)) + 24 * k;
      const R = rmax * smooth(d) * 1.08;
      const sc = p.sctx;
      sc.globalCompositeOperation = 'source-over';
      sc.clearRect(0, 0, W, H);
      sc.drawImage(env.cut, 0, 0, W, H);
      if (R > 1) {
        const feather = Math.min(R, 40 * k);
        const gr = sc.createRadialGradient(b.cx, b.cy, 0, b.cx, b.cy, R);
        gr.addColorStop(0, 'rgba(0,0,0,1)');
        gr.addColorStop(clamp((R - feather) / R, 0, 1), 'rgba(0,0,0,1)');
        gr.addColorStop(1, 'rgba(0,0,0,0)');
        sc.globalCompositeOperation = 'destination-out';
        sc.fillStyle = gr;
        sc.fillRect(0, 0, W, H);
        sc.globalCompositeOperation = 'source-over';
      }
      ctx.drawImage(p.scratch, 0, 0);

      const gap = Math.max(14 * k, b.h * 0.07), fadeOut = 1 - smooth((d - 0.8) / 0.2);
      for (let i = 0; i < 6; i++) {
        const r = R - i * gap;
        if (r <= 2) break;
        const a = 0.55 * (1 - i / 6) * fadeOut * smooth(d / 0.05);
        const lw = Math.max(1.5, 4 - i * 0.5) * k;
        ctx.lineWidth = lw;
        ctx.strokeStyle = `rgba(0,20,40,${a * 0.35})`;
        ctx.beginPath(); ctx.ellipse(b.cx, b.cy, r + lw, (r + lw) * 0.8, 0, 0, TAU); ctx.stroke();
        ctx.strokeStyle = `rgba(220,240,255,${a})`;
        ctx.beginPath(); ctx.ellipse(b.cx, b.cy, r, r * 0.8, 0, 0, TAU); ctx.stroke();
      }
    },
  };

  // Jagged bolt from (x0,y0) to (x1,y1) by repeated midpoint displacement.
  function boltPoints(rand, x0, y0, x1, y1, spread, iters) {
    let pts = [[x0, y0], [x1, y1]], disp = spread;
    for (let i = 0; i < iters; i++) {
      const next = [pts[0]];
      for (let j = 1; j < pts.length; j++) {
        const a = pts[j - 1], c = pts[j];
        next.push([(a[0] + c[0]) / 2 + (rand() - 0.5) * disp, (a[1] + c[1]) / 2 + (rand() - 0.5) * disp * 0.25], c);
      }
      pts = next; disp *= 0.55;
    }
    return pts;
  }

  const STRIKES = [0.10, 0.27, 0.45, 0.62]; // the last one takes you
  const lightning = {
    id: 'lightning', label: 'Lightning', kind: 'cutout',
    hint: 'A storm closes in and lightning strikes you out of the frame.',
    draw(env) {
      const { ctx, p, d, W, H, plan, box: b, sy: k } = env;
      const last = STRIKES[3];
      const r = rng(plan.seed ^ Math.imul(Math.floor(d * 90) + 1, 2654435761));

      let flash = 0;
      STRIKES.forEach((s, i) => {
        const dt = d - s;
        if (dt > -0.012 && dt < 0.09) {
          const v = dt < 0 ? (1 + dt / 0.012) * 0.6 : Math.exp(-dt / 0.03);
          flash = Math.max(flash, v * (i === 3 ? 1 : 0.7));
        }
      });

      // The sky darkens between strikes.
      const dark = 0.4 * Math.sin(Math.PI * clamp(d / 0.95, 0, 1)) * (1 - flash);
      if (dark > 0.003) { ctx.fillStyle = `rgba(8,12,30,${dark})`; ctx.fillRect(0, 0, W, H); }

      // You flicker, shake and glow white on each strike.
      if (d < last + 0.012) {
        const fin = d >= last;
        const tint = fin ? 1 : flash * 0.9;
        const alpha = fin ? 1 - (d - last) / 0.012 : (flash > 0.3 ? 1 : 0.6 + 0.4 * r());
        const sc = p.sctx;
        sc.globalCompositeOperation = 'source-over';
        sc.clearRect(0, 0, W, H);
        sc.drawImage(env.cut, 0, 0, W, H);
        if (tint > 0.01) {
          sc.globalCompositeOperation = 'source-atop';
          sc.fillStyle = `rgba(215,230,255,${tint})`;
          sc.fillRect(0, 0, W, H);
          sc.globalCompositeOperation = 'source-over';
        }
        ctx.globalAlpha = clamp(alpha, 0, 1);
        const shake = flash * 6 * k;
        ctx.drawImage(p.scratch, (r() - 0.5) * shake * 2, (r() - 0.5) * shake);
        ctx.globalAlpha = 1;
      }

      // The bolts themselves.
      const ty = b.y0 + b.h * 0.35;
      STRIKES.forEach((s, i) => {
        const dt = d - s;
        if (dt < -0.006 || dt > 0.06) return;
        const power = (dt < 0 ? 0.5 : 1 - dt / 0.06) * (0.6 + 0.4 * r());
        const sr = rng(plan.seed + i * 7919);
        const tx = b.cx + (sr() - 0.5) * b.w * 0.3;
        const main = boltPoints(sr, tx + (sr() - 0.5) * b.w * 1.2, 0, tx, ty, H * 0.28, 6);
        const paths = [main];
        const branches = i === 3 ? 4 : 2;
        for (let j = 0; j < branches; j++) {
          const o = main[Math.floor(main.length * (0.2 + 0.6 * sr()))];
          paths.push(boltPoints(sr, o[0], o[1], o[0] + (sr() - 0.5) * b.w * 0.9, o[1] + H * (0.12 + 0.2 * sr()), H * 0.08, 4));
        }
        ctx.globalCompositeOperation = 'lighter';
        ctx.lineJoin = 'round'; ctx.lineCap = 'round';
        [[9, 0.22, '150,180,255'], [4.5, 0.5, '190,210,255'], [1.8, 1, '255,255,255']].forEach(([w, a, col]) => {
          ctx.lineWidth = w * k;
          ctx.strokeStyle = `rgba(${col},${clamp(a * power, 0, 1)})`;
          paths.forEach((pts, n) => {
            ctx.lineWidth = w * k * (n === 0 ? 1 : 0.5);
            ctx.beginPath();
            pts.forEach((q, m) => (m ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1])));
            ctx.stroke();
          });
        });
        ctx.globalCompositeOperation = 'source-over';
      });

      if (flash > 0.003) {
        ctx.fillStyle = `rgba(230,240,255,${flash * (flash > 0.9 ? 0.8 : 0.6)})`;
        ctx.fillRect(0, 0, W, H);
      }
    },
  };

  // GTA-style "wasted": you crumple, the world drains of colour and the title stamps in.
  const wasted = {
    id: 'wasted', label: 'Wasted (GTA)', kind: 'cutout',
    hint: 'You crumple, the world drains to grey and a red WASTED title stamps across the screen. Best at 3 s or longer.',
    draw(env) {
      const { ctx, p, d, W, H, plan, box: b, sy: k } = env;
      const dir = plan.seed & 1 ? 1 : -1;
      const out = 1 - smooth((d - 0.9) / 0.1); // hand the frame back to the plain room at the very end

      // 1. You take the hit, stagger, and collapse sideways onto your feet-line.
      const t = clamp((d - 0.05) / 0.3, 0, 1);
      const land = clamp((d - 0.35) / 0.1, 0, 1);
      const recoil = 0.1 * Math.sin(Math.PI * clamp(d / 0.06, 0, 1));
      const ang = dir * (1.48 * t * t - recoil - 0.05 * Math.sin(Math.PI * land) * (1 - land));
      place(env, { ax: b.cx, ay: b.y1, rot: ang, sy: 1 - 0.08 * t, alpha: 1 - smooth((d - 0.5) / 0.3) });

      // 2. Grade the whole frame: drained, cool, slightly blurred, darker.
      const g = smooth(d / 0.22) * out;
      if (g > 0.004) {
        const sc = p.sctx;
        sc.globalCompositeOperation = 'source-over';
        sc.clearRect(0, 0, W, H);
        sc.drawImage(p.canvas, 0, 0);
        ctx.clearRect(0, 0, W, H);
        ctx.filter = `grayscale(${(0.92 * g).toFixed(3)}) contrast(${(1 + 0.18 * g).toFixed(3)}) ` +
                     `brightness(${(1 - 0.22 * g).toFixed(3)}) blur(${(1.3 * g * H / 720).toFixed(2)}px)`;
        ctx.drawImage(p.scratch, 0, 0);
        ctx.filter = 'none';
        ctx.globalCompositeOperation = 'multiply';
        ctx.fillStyle = `rgb(${Math.round(255 - 70 * g)},${Math.round(255 - 62 * g)},${Math.round(255 - 40 * g)})`;
        ctx.fillRect(0, 0, W, H);
        ctx.globalCompositeOperation = 'source-over';

        // Dark red vignette that throbs like a heartbeat.
        const beat = 1 + 0.12 * Math.sin(d * TAU * 4);
        const vg = ctx.createRadialGradient(W / 2, H / 2, H * 0.22, W / 2, H / 2, Math.hypot(W, H) / 2);
        vg.addColorStop(0, 'rgba(30,0,0,0)');
        vg.addColorStop(0.6, `rgba(40,0,0,${0.28 * g * beat})`);
        vg.addColorStop(1, `rgba(8,0,0,${Math.min(0.9, 0.85 * g * beat)})`);
        ctx.fillStyle = vg; ctx.fillRect(0, 0, W, H);
      }

      // The hit itself: a red flash that fades fast.
      if (d < 0.08) { ctx.fillStyle = `rgba(190,10,10,${0.45 * (1 - d / 0.08)})`; ctx.fillRect(0, 0, W, H); }

      // 3. The dark band and the title.
      const ta = smooth((d - 0.3) / 0.12) * out;
      if (ta <= 0.004) return;
      const bandH = H * 0.4, by = H / 2 - bandH / 2;
      const band = ctx.createLinearGradient(0, by, 0, by + bandH);
      band.addColorStop(0, 'rgba(0,0,0,0)');
      band.addColorStop(0.28, `rgba(0,0,0,${0.55 * ta})`);
      band.addColorStop(0.72, `rgba(0,0,0,${0.55 * ta})`);
      band.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = band; ctx.fillRect(0, by, W, bandH);

      let size = H * 0.3;
      ctx.save();
      ctx.font = `900 ${size}px "Pricedown Bl", Pricedown, "Arial Black", Impact, sans-serif`;
      if ('letterSpacing' in ctx) ctx.letterSpacing = `${size * 0.02}px`;
      const wide = ctx.measureText('wasted').width;
      if (wide > W * 0.62) {
        size *= (W * 0.62) / wide;
        ctx.font = `900 ${size}px "Pricedown Bl", Pricedown, "Arial Black", Impact, sans-serif`;
        if ('letterSpacing' in ctx) ctx.letterSpacing = `${size * 0.02}px`;
      }
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.translate(W / 2, H / 2);
      const grow = 0.9 + 0.14 * clamp((d - 0.3) / 0.6, 0, 1); // slow push-in
      ctx.scale(env.mirrorText ? -grow : grow, grow);
      ctx.globalAlpha = ta;
      ctx.lineJoin = 'round';
      ctx.shadowColor = 'rgba(0,0,0,0.85)'; ctx.shadowBlur = size * 0.12;
      ctx.shadowOffsetX = size * 0.035; ctx.shadowOffsetY = size * 0.05;
      ctx.lineWidth = size * 0.07; ctx.strokeStyle = 'rgba(25,0,0,0.95)';
      ctx.strokeText('wasted', 0, 0);
      ctx.shadowColor = 'transparent';
      const fill = ctx.createLinearGradient(0, -size * 0.5, 0, size * 0.5);
      fill.addColorStop(0, '#e8343c'); fill.addColorStop(0.55, '#c3191f'); fill.addColorStop(1, '#8a0f15');
      ctx.fillStyle = fill;
      ctx.fillText('wasted', 0, 0);
      ctx.restore();
    },
  };

  // Order here is the order shown in the picker.
  const LIST = [lightning, wasted, birds, smoke, fire, explosion, wave, ripple, dissolve,
                fade, shrink, expand, rotate, scale, jump, bounce];
  const BY_ID = {};
  LIST.forEach((e) => { BY_ID[e.id] = e; });

  // ---------------------------------------------------------------------------
  // Plan: everything computed once from the first frame of an animation.
  // ---------------------------------------------------------------------------
  const DEFAULT = 'dissolve';

  function ensureBuffers(p, W, H) {
    if (p.W === W && p.H === H && p.canvas) return;
    p.W = W; p.H = H;
    const mk = () => { const c = document.createElement('canvas'); c.width = W; c.height = H; return c; };
    if (!p.canvas) p.canvas = document.createElement('canvas');
    p.canvas.width = W; p.canvas.height = H;
    p.ctx = p.canvas.getContext('2d');
    p.tmp = mk(); p.tctx = p.tmp.getContext('2d');
    p.part = mk(); p.pctx = p.part.getContext('2d');
    p.pimg = p.pctx.createImageData(W, H);
    p.p32 = new Uint32Array(p.pimg.data.buffer);
    p.scratch = mk(); p.sctx = p.scratch.getContext('2d');
  }

  function maskLayer(cols, rows) {
    const canvas = document.createElement('canvas');
    canvas.width = cols; canvas.height = rows;
    const ctx = canvas.getContext('2d');
    const data = ctx.createImageData(cols, rows);
    return { canvas, ctx, data, m32: new Uint32Array(data.data.buffer) };
  }

  /**
   * Split the frame into cells and find the ones that are "you" (they differ
   * from the empty-room reference). For particle effects also give each cell a release
   * time and turn the person's cells into particles.
   */
  function buildPlan(id, src, bgCanvas, W, H, density, refCanvas) {
    const fx = BY_ID[id] || BY_ID[DEFAULT];
    const cell = Math.max(2, Math.round((6 * W / 1280) / Math.sqrt(density)));
    const cols = Math.ceil(W / cell), rows = Math.ceil(H / cell), total = cols * rows;

    const small = document.createElement('canvas');
    small.width = cols; small.height = rows;
    const sctx = small.getContext('2d', { willReadFrequently: true });
    sctx.imageSmoothingQuality = 'medium';
    sctx.drawImage(src, 0, 0, cols, rows);
    const A = sctx.getImageData(0, 0, cols, rows).data;
    sctx.drawImage(refCanvas || bgCanvas, 0, 0, cols, rows);
    const B = sctx.getImageData(0, 0, cols, rows).data;

    // refCanvas: the empty room used to find you. Omitted → same as the background;
    // null → no reference exists, so the whole frame counts as "you".
    const person = new Uint8Array(total);
    if (refCanvas === null) person.fill(1);
    else for (let i = 0; i < total; i++) {
      const o = i * 4;
      person[i] = Math.abs(A[o] - B[o]) + Math.abs(A[o + 1] - B[o + 1]) + Math.abs(A[o + 2] - B[o + 2]) > 48 ? 1 : 0;
    }

    // Neighbourhood count (3x3) → smooth person matte with holes filled and specks dropped.
    const near = new Uint8Array(total);
    const pm = maskLayer(cols, rows);
    let minC = cols, maxC = -1, minR = rows, maxR = -1;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        let n = 0;
        for (let dr = -1; dr <= 1; dr++) {
          const rr = r + dr; if (rr < 0 || rr >= rows) continue;
          for (let dc = -1; dc <= 1; dc++) {
            const cc = c + dc; if (cc >= 0 && cc < cols) n += person[rr * cols + cc];
          }
        }
        const i = r * cols + c;
        near[i] = n;
        pm.m32[i] = (Math.round(clamp((n - 2) / 4, 0, 1) * 255) << 24) >>> 0;
        if (n >= 5) {
          if (c < minC) minC = c; if (c > maxC) maxC = c;
          if (r < minR) minR = r; if (r > maxR) maxR = r;
        }
      }
    }
    pm.ctx.putImageData(pm.data, 0, 0);

    // Bounding box of "you" in plan pixels (centre-frame fallback if nobody is found).
    let x0 = minC * cell, y0 = minR * cell, x1 = (maxC + 1) * cell, y1 = (maxR + 1) * cell;
    if (maxC < 0) { x0 = W * 0.25; x1 = W * 0.75; y0 = H * 0.2; y1 = H * 0.95; }
    const box = { x0, y0, x1, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, w: x1 - x0, h: y1 - y0 };
    box.diag = Math.hypot(box.w, box.h) / 2 + 1;

    const plan = { fx, W, H, cell, cols, rows, box, pmask: pm.canvas,
                   seed: (Math.random() * 4294967296) >>> 0, particles: [], extra: null };

    if (fx.kind === 'particles') {
      const relMax = 1 - fx.life;
      const noise = makeNoise(6, 4);
      const release = new Float32Array(total);
      const raw = [];
      const k = { u: 0, v: 0, n: 0, rnd: 0, bv: 0, rad: 0 };
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const i = r * cols + c;
          const x = c * cell + cell / 2, y = r * cell + cell / 2;
          k.u = c / cols; k.v = r / rows;
          k.n = noise((c / cols) * 6 * 0.999, (r / rows) * 4 * 0.999);
          k.rnd = Math.random();
          k.bv = clamp((y - box.y0) / box.h, 0, 1);
          k.rad = Math.min(1, Math.hypot(x - box.cx, y - box.cy) / box.diag);
          const rel = fx.bgEarly && near[i] === 0
            ? relMax * (0.1 + 0.4 * k.rnd)
            : relMax * clamp(fx.release(k), 0, 1);
          release[i] = rel;
          if (person[i]) {
            const o = i * 4;
            raw.push({ x, y, rel, rgb: (A[o + 2] << 16) | (A[o + 1] << 8) | A[o], // ABGR little-endian, alpha added later
                       vx: 0, vy: 0, phase: Math.random() * TAU, wob: 1 + Math.random() * 3 });
          }
        }
      }
      const keep = fx.max && raw.length > fx.max ? fx.max / raw.length : 1;
      plan.particles = keep < 1 ? raw.filter(() => Math.random() < keep) : raw;
      plan.particles.forEach((q) => fx.init(q, plan));
      if (fx.setup) fx.setup(plan);
      plan.release = release;
      plan.rm = maskLayer(cols, rows);
    }
    return plan;
  }

  // The empty room, kept only where you are: fills the hole you leave behind.
  function healLayer(plan, bgCanvas) {
    const c = document.createElement('canvas');
    c.width = plan.W; c.height = plan.H;
    const x = c.getContext('2d');
    x.drawImage(bgCanvas, 0, 0, plan.W, plan.H);
    x.globalCompositeOperation = 'destination-in';
    x.drawImage(plan.pmask, 0, 0, plan.W, plan.H);
    return c;
  }

  /** Draw one frame of the effect into p.canvas. d: 0 = visible … 1 = gone. */
  function render(p, plan, src, bgCanvas, d, opts) {
    const { ctx, W, H } = p;
    const fx = plan.fx, t = p.tctx;
    const sx = W / plan.W, sy = H / plan.H;
    const pb = plan.box;
    const box = { x0: pb.x0 * sx, x1: pb.x1 * sx, y0: pb.y0 * sy, y1: pb.y1 * sy,
                  cx: pb.cx * sx, cy: pb.cy * sy, w: pb.w * sx, h: pb.h * sy, diag: pb.diag * Math.max(sx, sy) };
    const env = { p, ctx, W, H, sx, sy, d, plan, box, cut: null, mirrorText: !!(opts && opts.mirrorText) };

    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;

    if (fx.kind === 'particles') {
      // Cells not yet released still show the live camera; the rest show the empty room.
      const rel = plan.release, m32 = plan.rm.m32;
      for (let i = 0; i < rel.length; i++) m32[i] = rel[i] > d ? 0xff000000 : 0;
      plan.rm.ctx.putImageData(plan.rm.data, 0, 0);
      ctx.drawImage(bgCanvas, 0, 0, W, H);
      t.globalCompositeOperation = 'source-over';
      t.clearRect(0, 0, W, H);
      t.drawImage(src, 0, 0, W, H);
      t.globalCompositeOperation = 'destination-in';
      t.imageSmoothingEnabled = false;
      t.drawImage(plan.rm.canvas, 0, 0, W, H);
      t.globalCompositeOperation = 'source-over';
      ctx.drawImage(p.tmp, 0, 0);
    } else {
      // Live camera, crossfading to the empty room, with your silhouette healed first.
      ctx.drawImage(src, 0, 0, W, H);
      const a = smooth(d);
      if (a > 0) { ctx.globalAlpha = a; ctx.drawImage(bgCanvas, 0, 0, W, H); ctx.globalAlpha = 1; }
      const h = clamp(d * 20, 0, 1);
      if (h > 0) {
        if (!plan.heal) plan.heal = healLayer(plan, bgCanvas);
        ctx.globalAlpha = h; ctx.drawImage(plan.heal, 0, 0, W, H); ctx.globalAlpha = 1;
      }
      t.globalCompositeOperation = 'source-over';
      t.clearRect(0, 0, W, H);
      t.drawImage(src, 0, 0, W, H);
      t.globalCompositeOperation = 'destination-in';
      t.imageSmoothingEnabled = true;
      t.drawImage(plan.pmask, 0, 0, W, H);
      t.globalCompositeOperation = 'source-over';
      env.cut = p.tmp;
    }

    fx.draw(env);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  Object.defineProperty(window, '__lastTrickEffects', {
    value: Object.freeze({
      list: LIST.map(({ id, label, hint }) => ({ id, label, hint })),
      DEFAULT,
      has: (id) => Object.prototype.hasOwnProperty.call(BY_ID, id),
      ensureBuffers, buildPlan, render,
    }),
  });
})();
