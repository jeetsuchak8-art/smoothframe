// Built-in Cinema Motion Calibration Reel
// Renders crisp, high-contrast 1280x720 scenes sampled at a configurable low FPS
// (12, 15, 24, or 30 fps) and feeds them through the exact same WebGL2 optical flow
// pipeline as real uploaded videos. Includes an automatic hard cut between two visually
// distinct scenes to demonstrate scene-cut detection.

export class DemoReelSource {
  constructor() {
    this.width = 1280;
    this.height = 720;
    this.duration = 13.0; // Seconds (cuts at 6.5s)
    this.sourceFps = 24;
    this.sceneMode = 'auto'; // 'auto' | 'pan' | 'pendulum'
    this.currentTime = 0;
    this.lastRenderedFrameIndex = -1;

    this.canvas = document.createElement('canvas');
    this.canvas.width = this.width;
    this.canvas.height = this.height;
    this.ctx = this.canvas.getContext('2d', { alpha: false });

    // Deterministic ridge & building layouts so every frame is pure f(t)
    this.farRidge = this._buildRidge(28, 390, 62, 11);
    this.midRidge = this._buildRidge(24, 465, 48, 29);
    this.buildings = this._buildBuildings();
    this.stars = this._buildStars(52);
  }

  _rand(seed) {
    const x = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
    return x - Math.floor(x);
  }

  _buildRidge(count, baseY, amp, seedOffset) {
    const pts = [];
    for (let i = 0; i <= count; i++) {
      const n = this._rand(i + seedOffset);
      const peak = (Math.sin(i * 0.9 + seedOffset) * 0.5 + 0.5) * amp;
      pts.push({
        u: i / count,
        y: baseY - peak * (0.45 + n * 0.85)
      });
    }
    return pts;
  }

  _buildBuildings() {
    const list = [];
    let x = 0;
    let i = 0;
    while (x < 1600) {
      const w = 52 + Math.round(this._rand(i * 3.1 + 7) * 78);
      const h = 95 + Math.round(this._rand(i * 5.7 + 19) * 195);
      const cols = Math.max(2, Math.floor((w - 16) / 14));
      const rows = Math.max(3, Math.floor((h - 24) / 20));
      const litSeed = i * 17.3;
      list.push({ x, w, h, cols, rows, litSeed });
      x += w + 12 + Math.round(this._rand(i * 2.3 + 41) * 34);
      i++;
    }
    return list;
  }

  _buildStars(count) {
    const stars = [];
    for (let i = 0; i < count; i++) {
      stars.push({
        x: this._rand(i * 1.9 + 3) * this.width,
        y: this._rand(i * 4.3 + 11) * 290,
        r: 0.7 + this._rand(i * 7.1 + 5) * 1.4,
        a: 0.25 + this._rand(i * 9.7 + 23) * 0.55
      });
    }
    return stars;
  }

  setSourceFps(fps) {
    this.sourceFps = Math.max(6, Math.min(60, Number(fps) || 24));
    this.lastRenderedFrameIndex = -1;
  }

  setSceneMode(mode) {
    this.sceneMode = mode;
    this.lastRenderedFrameIndex = -1;
  }

  seek(timeSec) {
    this.currentTime = ((timeSec % this.duration) + this.duration) % this.duration;
    this.lastRenderedFrameIndex = -1;
  }

  /**
   * Renders the discrete quantized frame for currentTime if a new source frame index was reached.
   * Returns { isNewFrame, frameIndex, frameTime }.
   */
  sample(force = false) {
    const frameIndex = Math.floor(this.currentTime * this.sourceFps);
    if (!force && frameIndex === this.lastRenderedFrameIndex) {
      return { isNewFrame: false, frameIndex, frameTime: frameIndex / this.sourceFps };
    }
    this.lastRenderedFrameIndex = frameIndex;
    const t = (frameIndex / this.sourceFps) % this.duration;

    const usePendulum =
      this.sceneMode === 'pendulum' ||
      (this.sceneMode === 'auto' && t >= this.duration * 0.5);

    if (usePendulum) {
      this._drawPendulumStudio(t);
    } else {
      this._drawHorizonPan(t);
    }

    return { isNewFrame: true, frameIndex, frameTime: t };
  }

  _drawHorizonPan(t) {
    const ctx = this.ctx;
    const W = this.width;
    const H = this.height;

    // Deep slate-blue dusk sky gradient (distinct palette from Scene B for reliable cut detection)
    const sky = ctx.createLinearGradient(0, 0, 0, H);
    sky.addColorStop(0.0, '#0d1522');
    sky.addColorStop(0.42, '#172638');
    sky.addColorStop(0.68, '#2d3b46');
    sky.addColorStop(0.84, '#594a3f');
    sky.addColorStop(1.0, '#161414');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, W, H);

    // Subtle stars drifting slowly
    for (const s of this.stars) {
      const sx = ((s.x - t * 18) % W + W) % W;
      ctx.fillStyle = `rgba(228, 238, 250, ${s.a})`;
      ctx.beginPath();
      ctx.arc(sx, s.y, s.r, 0, Math.PI * 2);
      ctx.fill();
    }

    // Warm low sun disc + soft halo
    const sunX = 890 - ((t * 14) % 140);
    const sunY = 238 + Math.sin(t * 0.55) * 8;
    const halo = ctx.createRadialGradient(sunX, sunY, 12, sunX, sunY, 210);
    halo.addColorStop(0, 'rgba(247, 198, 112, 0.55)');
    halo.addColorStop(0.35, 'rgba(235, 162, 82, 0.16)');
    halo.addColorStop(1, 'rgba(235, 162, 82, 0)');
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(sunX, sunY, 210, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#f9d48d';
    ctx.beginPath();
    ctx.arc(sunX, sunY, 42, 0, Math.PI * 2);
    ctx.fill();

    // Far ridge parallax
    this._drawTiledRidge(this.farRidge, t * 48, '#1b2734', H);

    // Mid ridge parallax
    this._drawTiledRidge(this.midRidge, t * 105, '#131b24', H);

    // Foreground architectural skyline moving briskly (tests crisp vertical edges + parallax)
    const scrollCity = t * 230;
    const cycleW = 1600;
    const groundY = 588;

    for (let copy = -1; copy <= 1; copy++) {
      for (const b of this.buildings) {
        const bx = b.x + copy * cycleW - (scrollCity % cycleW);
        if (bx + b.w < -40 || bx > W + 40) continue;

        const by = groundY - b.h;
        ctx.fillStyle = '#0e1319';
        ctx.fillRect(bx, by, b.w, b.h);

        // Subtle sunlit rim edge
        ctx.fillStyle = 'rgba(244, 196, 118, 0.16)';
        ctx.fillRect(bx + b.w - 2, by, 2, b.h);

        // Crisp lighted windows
        const padX = 10;
        const padY = 14;
        const stepX = (b.w - padX * 2) / b.cols;
        const stepY = (b.h - padY * 2) / b.rows;
        for (let r = 0; r < b.rows; r++) {
          for (let c = 0; c < b.cols; c++) {
            const lit = this._rand(b.litSeed + r * 11 + c * 3.7);
            if (lit > 0.64) {
              ctx.fillStyle = lit > 0.88 ? '#f0be67' : 'rgba(232, 204, 152, 0.38)';
              ctx.fillRect(
                bx + padX + c * stepX + 1,
                by + padY + r * stepY + 1,
                Math.max(4, stepX - 6),
                Math.max(6, stepY - 8)
              );
            }
          }
        }
      }
    }

    // Track / foreground deck
    ctx.fillStyle = '#0c0e11';
    ctx.fillRect(0, groundY, W, H - groundY);
    ctx.fillStyle = '#252a30';
    ctx.fillRect(0, groundY, W, 2);

    // High-speed glinting commuter pod / light runner across tracks
    const podPeriod = 3.2;
    const podPhase = (t % podPeriod) / podPeriod;
    const podX = -260 + podPhase * (W + 520);
    const podY = groundY - 38;
    const podGrad = ctx.createLinearGradient(podX - 180, podY, podX + 120, podY);
    podGrad.addColorStop(0, 'rgba(229, 169, 60, 0)');
    podGrad.addColorStop(0.75, 'rgba(229, 169, 60, 0.32)');
    podGrad.addColorStop(1, 'rgba(255, 226, 168, 0.85)');
    ctx.fillStyle = podGrad;
    ctx.fillRect(podX - 180, podY + 16, 260, 4);

    ctx.fillStyle = '#d9dfe6';
    this._roundRect(ctx, podX, podY, 172, 28, 8);
    ctx.fill();
    ctx.fillStyle = '#181c22';
    this._roundRect(ctx, podX + 18, podY + 7, 134, 9, 3);
    ctx.fill();
    ctx.fillStyle = '#e5a93c';
    ctx.fillRect(podX + 158, podY + 14, 12, 6);

    // Orbiting specular spheres (upper left — tests smooth curved motion & rotation)
    const cx = 270;
    const cy = 225;
    ctx.strokeStyle = 'rgba(232, 238, 246, 0.14)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(cx, cy, 108, 0, Math.PI * 2);
    ctx.stroke();

    // Rotating precision clock-hand sweep
    const angle = t * 1.9;
    ctx.strokeStyle = 'rgba(241, 243, 245, 0.65)';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(angle) * 96, cy + Math.sin(angle) * 96);
    ctx.stroke();

    // Orbiting sphere
    const ox = cx + Math.cos(angle) * 108;
    const oy = cy + Math.sin(angle) * 108;
    const sg = ctx.createRadialGradient(ox - 8, oy - 8, 3, ox, oy, 24);
    sg.addColorStop(0, '#fff4da');
    sg.addColorStop(0.55, '#e5a93c');
    sg.addColorStop(1, '#6f4812');
    ctx.fillStyle = sg;
    ctx.beginPath();
    ctx.arc(ox, oy, 22, 0, Math.PI * 2);
    ctx.fill();

    // Secondary counter-orbiting matte sphere
    const ox2 = cx + Math.cos(-angle * 1.5 + 1.2) * 62;
    const oy2 = cy + Math.sin(-angle * 1.5 + 1.2) * 62;
    const sg2 = ctx.createRadialGradient(ox2 - 5, oy2 - 5, 2, ox2, oy2, 14);
    sg2.addColorStop(0, '#f4f7fa');
    sg2.addColorStop(1, '#4c5968');
    ctx.fillStyle = sg2;
    ctx.beginPath();
    ctx.arc(ox2, oy2, 13, 0, Math.PI * 2);
    ctx.fill();

    // Crisp horizontal cadence ticker bar (makes 24fps vs 60fps judder unmistakable!)
    this._drawTickerBar(t, '#101318', '#e5a93c', `SCENE 01 · ALPINE HORIZON PAN · ${this.sourceFps} FPS SOURCE`);
  }

  _drawPendulumStudio(t) {
    const ctx = this.ctx;
    const W = this.width;
    const H = this.height;

    // Bright warm architectural alabaster/stone backdrop (high contrast vs dark Scene A for reliable cut!)
    const bg = ctx.createLinearGradient(0, 0, 0, H);
    bg.addColorStop(0, '#d8d4cc');
    bg.addColorStop(0.7, '#c7c1b7');
    bg.addColorStop(1, '#a9a296');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    // Subtle moving architectural light stripes
    ctx.fillStyle = 'rgba(255, 252, 246, 0.24)';
    const stripeShift = (t * 140) % 220;
    for (let x = -220; x < W + 220; x += 220) {
      ctx.beginPath();
      ctx.moveTo(x + stripeShift, 0);
      ctx.lineTo(x + stripeShift + 68, 0);
      ctx.lineTo(x + stripeShift - 110, H);
      ctx.lineTo(x + stripeShift - 178, H);
      ctx.closePath();
      ctx.fill();
    }

    // Horizontal sliding geometric cards (opposite directions -> stress-tests bidirectional occlusion!)
    const barY1 = 152;
    const barY2 = 236;
    const count = 9;
    const gap = 190;
    const shift1 = (t * 255) % gap;
    const shift2 = (t * 215) % gap;

    for (let i = -1; i < count; i++) {
      const x1 = i * gap + shift1;
      ctx.fillStyle = i % 2 === 0 ? '#1b1e23' : '#b8761c';
      this._roundRect(ctx, x1, barY1, 108, 42, 6);
      ctx.fill();

      const x2 = W - (i * gap + shift2);
      ctx.fillStyle = i % 2 === 0 ? '#313740' : '#f4f0e8';
      this._roundRect(ctx, x2, barY2, 118, 38, 6);
      ctx.fill();
    }

    // Dual harmonic pendulums with crisp obsidian bobs & soft floor shadows
    const pivots = [
      { x: W * 0.34, y: 58, len: 392, phase: 0, speed: 2.35, color: '#17191d' },
      { x: W * 0.66, y: 58, len: 360, phase: Math.PI * 0.65, speed: 2.85, color: '#b57214' }
    ];

    for (const p of pivots) {
      const swing = Math.sin(t * p.speed + p.phase) * 0.66;
      const bx = p.x + Math.sin(swing) * p.len;
      const by = p.y + Math.cos(swing) * p.len;

      // Ground shadow
      ctx.fillStyle = 'rgba(28, 24, 18, 0.16)';
      ctx.beginPath();
      ctx.ellipse(bx, 560, 44, 11, 0, 0, Math.PI * 2);
      ctx.fill();

      // Rod
      ctx.strokeStyle = 'rgba(28, 30, 34, 0.72)';
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(bx, by);
      ctx.stroke();

      // Pivot cap
      ctx.fillStyle = '#17191d';
      ctx.beginPath();
      ctx.arc(p.x, p.y, 7, 0, Math.PI * 2);
      ctx.fill();

      // Bob disc with specular rim
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(bx, by, 40, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(bx, by, 26, -Math.PI * 0.85, -Math.PI * 0.15);
      ctx.stroke();

      ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
      ctx.beginPath();
      ctx.arc(bx, by, 6, 0, Math.PI * 2);
      ctx.fill();
    }

    // Center bouncing calibration puck
    const puckX = W * 0.5 + Math.sin(t * 2.1) * 280;
    const puckY = 516 - Math.abs(Math.sin(t * 3.8)) * 120;
    ctx.fillStyle = '#17191d';
    ctx.beginPath();
    ctx.arc(puckX, puckY, 22, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#f2ede4';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(puckX, puckY, 12, 0, Math.PI * 2);
    ctx.stroke();

    // Crisp bottom ticker strip
    this._drawTickerBar(t, '#1d1f23', '#f0b850', `SCENE 02 · PENDULUM & OCCLUSION · ${this.sourceFps} FPS SOURCE`);
  }

  _drawTiledRidge(points, scrollPx, color, H) {
    const ctx = this.ctx;
    const W = this.width;
    const offset = ((scrollPx % W) + W) % W;

    ctx.fillStyle = color;
    for (let copy = -1; copy <= 1; copy++) {
      ctx.beginPath();
      const startX = copy * W - offset;
      ctx.moveTo(startX, H);
      for (const p of points) {
        ctx.lineTo(startX + p.u * W, p.y);
      }
      ctx.lineTo(startX + W, H);
      ctx.closePath();
      ctx.fill();
    }
  }

  _drawTickerBar(t, bgColor, accentColor, label) {
    const ctx = this.ctx;
    const W = this.width;
    const barY = 612;
    const barH = 74;

    ctx.fillStyle = bgColor;
    ctx.fillRect(0, barY, W, barH);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.fillRect(0, barY, W, 1);

    // Moving high-contrast cadence bars (classic motion-interpolation judder test!)
    const spacing = 84;
    const scroll = (t * 280) % spacing;
    for (let x = -spacing; x < W + spacing; x += spacing) {
      ctx.fillStyle = accentColor;
      ctx.fillRect(x + scroll, barY + 12, 16, 22);
      ctx.fillStyle = 'rgba(241, 243, 245, 0.28)';
      ctx.fillRect(x + scroll + 36, barY + 18, 28, 10);
    }

    // Crisp scrolling metadata banner
    ctx.font = '600 13px "JetBrains Mono", monospace';
    ctx.fillStyle = 'rgba(241, 243, 245, 0.72)';
    const fullText = `${label}   ·   COMPARE LEFT (ORIGINAL) VS RIGHT (OPTICAL FLOW)   ·   `;
    const tw = ctx.measureText(fullText).width;
    const tx = -((t * 110) % tw);
    for (let x = tx; x < W; x += tw) {
      ctx.fillText(fullText, x, barY + 56);
    }
  }

  _roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }
}
