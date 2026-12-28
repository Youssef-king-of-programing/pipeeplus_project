/* ==========================================================================
   PipePulse AI — canvas charts module
   ========================================================================== */
(function (PP) {
  'use strict';

  const { els, state, CHART, setText } = PP;
  const MONO = 'ui-monospace, "SF Mono", Menlo, Consolas, monospace';
  const C = {
    a: '#5AA9FF',
    b: '#FFA94D',
    grid: 'rgba(255,255,255,0.055)',
    gridSoft: 'rgba(255,255,255,0.04)',
    zero: 'rgba(255,255,255,0.14)',
    tick: '#7F8D9B',
    plot: 'rgba(255,255,255,0.012)',
    aTick: 'rgba(90,169,255,0.88)',
    bTick: 'rgba(255,169,77,0.88)',
  };

  const INFERNO_LUT = (function () {
    const stops = [
      [0.00,   0,   0,   4],
      [0.15,  27,  12,  65],
      [0.30,  74,  12, 107],
      [0.45, 120,  28, 109],
      [0.60, 165,  44,  96],
      [0.72, 207,  68,  70],
      [0.84, 237, 105,  37],
      [0.93, 251, 155,   6],
      [1.00, 252, 255, 164],
    ];
    const lut = new Uint8Array(256 * 3);
    for (let i = 0; i < 256; i++) {
      const t = i / 255;
      let s0 = stops[0], s1 = stops[stops.length - 1];
      for (let j = 0; j < stops.length - 1; j++) {
        if (t >= stops[j][0] && t <= stops[j + 1][0]) {
          s0 = stops[j];
          s1 = stops[j + 1];
          break;
        }
      }
      const span = s1[0] - s0[0];
      const f = span > 1e-6 ? (t - s0[0]) / span : 0;
      lut[i * 3]     = Math.round(s0[1] + (s1[1] - s0[1]) * f);
      lut[i * 3 + 1] = Math.round(s0[2] + (s1[2] - s0[2]) * f);
      lut[i * 3 + 2] = Math.round(s0[3] + (s1[3] - s0[3]) * f);
    }
    return lut;
  })();

  const cwtOffscreen = document.createElement('canvas');

  const buf = {
    wave: [],
    lastSeq: 0,
    headT: 0,
    displayT: 0,
    fftFreqs: null,
    fftTarget: null,
    fftDisplay: null,
    cwtFreqs: null,
    cwtTimes: null,
    cwtTarget: null,
    cwtDisplay: null,
    cwtMaxVal: 0,
    axis: { accel: 0.2, piezo: 200, fftP: null, fftAz: null, cwtMax: null },
  };

  function setFont(ctx, weight, size) {
    ctx.font = (weight ? weight + ' ' : '') + size + 'px ' + MONO;
  }

  function prepare(canvas) {
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas._w !== w || canvas._h !== h || canvas._dpr !== dpr) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas._w = w;
      canvas._h = h;
      canvas._dpr = dpr;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx: ctx, w: w, h: h };
  }

  function niceStep(raw) {
    if (!(raw > 0) || !isFinite(raw)) return 1;
    const exp = Math.floor(Math.log10(raw));
    const f = raw / Math.pow(10, exp);
    const steps = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
    let nf = 10;
    for (let i = 0; i < steps.length; i++) {
      if (f <= steps[i] + 1e-9) { nf = steps[i]; break; }
    }
    return nf * Math.pow(10, exp);
  }

  function niceCeil(v) {
    if (!(v > 0) || !isFinite(v)) return 1;
    const step = niceStep(v / 2);
    return Math.ceil(v / step - 1e-9) * step;
  }

  function ease(cur, target, dt, tau) {
    return cur + (target - cur) * (1 - Math.exp(-dt / tau));
  }

  function fmtAccelTick(v) {
    const r = Math.round(v * 100) / 100;
    return (Math.abs(r) < 1e-9 ? 0 : r).toFixed(2);
  }
  function fmtPiezoTick(v) {
    const r = Math.round(v);
    return String(Math.abs(r) < 1 ? 0 : r);
  }
  function fmtCounts(v) {
    const a = Math.abs(v);
    if (a < 1e-9) return '0';
    if (a >= 1000) {
      const k = v / 1000;
      return (Math.abs(k) >= 10 ? k.toFixed(0) : k.toFixed(1)) + 'k';
    }
    if (a >= 100) return String(Math.round(v));
    return (Math.round(v * 10) / 10).toFixed(1).replace(/\.0$/, '');
  }
  function fmtAzTick(v, axisMax) {
    if (Math.abs(v) < 1e-12) return '0';
    const d = axisMax < 0.05 ? 4 : (axisMax < 0.2 ? 3 : 2);
    return v.toFixed(d);
  }

  function drawWave(canvas, dt, cfg) {
    const p = prepare(canvas);
    const ctx = p.ctx, w = p.w, h = p.h;
    const padL = 54, padR = 14, padT = 12, padB = 24;
    const plotW = w - padL - padR, plotH = h - padT - padB;
    if (plotW < 40 || plotH < 30) return { peak: 0, hasData: false };

    const wave = buf.wave;
    const tEnd = buf.displayT, tStart = tEnd - CHART.windowS;
    const vis = [];
    let maxAbs = 0;
    for (let i = 0; i < wave.length; i++) {
      const pt = wave[i];
      if (pt.t < tStart - 0.001) continue;
      if (pt.t > tEnd + 0.001) break;
      vis.push(pt);
      for (let k = 0; k < cfg.keys.length; k++) {
        const a = Math.abs(pt[cfg.keys[k]]);
        if (a > maxAbs) maxAbs = a;
      }
    }

    const target = Math.max(cfg.minRange, niceCeil(maxAbs * 1.12));
    buf.axis[cfg.axisKey] = ease(buf.axis[cfg.axisKey], target, dt, 0.14);
    const axisMax = buf.axis[cfg.axisKey];

    ctx.fillStyle = C.plot;
    ctx.fillRect(padL, padT, plotW, plotH);
    const yMid = padT + plotH / 2;

    ctx.textBaseline = 'middle';
    setFont(ctx, '', 10);
    for (let k = -2; k <= 2; k++) {
      const v = (axisMax * k) / 2;
      const y = Math.round(yMid - (v / axisMax) * (plotH / 2)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.strokeStyle = k === 0 ? C.zero : C.grid;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = C.tick;
      ctx.textAlign = 'right';
      ctx.fillText(cfg.fmtTick(v), padL - 8, y);
    }

    ctx.textBaseline = 'alphabetic';
    setFont(ctx, '', 10);
    for (let k = 0; k <= 2; k++) {
      const frac = k / 2;
      const x = Math.round(padL + frac * plotW) + 0.5;
      if (k === 1) {
        ctx.beginPath();
        ctx.moveTo(x, padT);
        ctx.lineTo(x, padT + plotH);
        ctx.strokeStyle = C.gridSoft;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      const label = k === 0 ? '-' + CHART.windowS.toFixed(1) + ' s'
        : (k === 1 ? '-' + (CHART.windowS / 2).toFixed(1) + ' s' : 'now');
      ctx.fillStyle = C.tick;
      ctx.textAlign = k === 0 ? 'left' : (k === 1 ? 'center' : 'right');
      ctx.fillText(label, k === 0 ? padL : (k === 1 ? padL + plotW / 2 : padL + plotW), padT + plotH + 16);
    }

    if (vis.length >= 2) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, padT, plotW, plotH);
      ctx.clip();
      for (let s = 0; s < cfg.keys.length; s++) {
        const key = cfg.keys[s];
        ctx.beginPath();
        let prevT = null;
        for (let i = 0; i < vis.length; i++) {
          const pt = vis[i];
          const x = padL + ((pt.t - tStart) / CHART.windowS) * plotW;
          const y = yMid - (pt[key] / axisMax) * (plotH / 2);
          if (prevT === null || pt.t - prevT > 0.25) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
          prevT = pt.t;
        }
        ctx.strokeStyle = cfg.colors[s];
        ctx.lineWidth = 1.6;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.stroke();
      }
      ctx.restore();
    }
    return { peak: maxAbs, hasData: vis.length > 0 };
  }

  const ACCEL_CFG = { axisKey: 'accel', keys: ['azA', 'azB'], colors: [C.a, C.b], minRange: 0.1, fmtTick: fmtAccelTick };
  const PIEZO_CFG = { axisKey: 'piezo', keys: ['pA', 'pB'], colors: [C.a, C.b], minRange: 50, fmtTick: fmtPiezoTick };

  function drawFft(dt) {
    const p = prepare(els.piezoFftChart);
    const ctx = p.ctx, w = p.w, h = p.h;
    const padL = 56, padR = 56, padT = 26, padB = 24;
    const plotW = w - padL - padR, plotH = h - padT - padB;
    if (plotW < 60 || plotH < 30) return;

    const target = buf.fftTarget, disp = buf.fftDisplay, freqs = buf.fftFreqs || [];
    const xOf = (f) => padL + (Math.max(0, Math.min(200, f)) / 200) * plotW;
    const plotBottom = padT + plotH;

    let maxP = 0, maxAz = 0;
    if (target) {
      for (let i = 1; i < target.piezo.length; i++) {
        if (target.piezo[i] > maxP) maxP = target.piezo[i];
        if (target.az[i] > maxAz) maxAz = target.az[i];
      }
    }
    const tgtP = target ? Math.max(10, niceCeil(maxP * 1.08)) : 100;
    const tgtAz = target ? Math.max(0.01, niceCeil(maxAz * 1.08)) : 0.1;
    if (buf.axis.fftP === null || buf.axis.fftAz === null) {
      buf.axis.fftP = tgtP;
      buf.axis.fftAz = tgtAz;
    } else {
      buf.axis.fftP = ease(buf.axis.fftP, tgtP, dt, 0.2);
      buf.axis.fftAz = ease(buf.axis.fftAz, tgtAz, dt, 0.2);
    }
    const axisP = buf.axis.fftP, axisAz = buf.axis.fftAz;

    ctx.fillStyle = C.plot;
    ctx.fillRect(padL, padT, plotW, plotH);
    const lowX1 = xOf(15), lowX2 = xOf(35), highX1 = xOf(100), highX2 = xOf(200);
    ctx.fillStyle = 'rgba(255,178,36,0.07)';
    ctx.fillRect(lowX1, padT, lowX2 - lowX1, plotH);
    ctx.fillStyle = 'rgba(255,90,95,0.06)';
    ctx.fillRect(highX1, padT, highX2 - highX1, plotH);
    ctx.fillStyle = 'rgba(255,178,36,0.85)';
    ctx.fillRect(lowX1, padT, lowX2 - lowX1, 2);
    ctx.fillStyle = 'rgba(255,90,95,0.85)';
    ctx.fillRect(highX1, padT, highX2 - highX1, 2);

    setFont(ctx, 600, 9);
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(255,178,36,0.92)';
    ctx.fillText('LOW 15-35 Hz', lowX1 + 1, padT - 8);
    ctx.fillStyle = 'rgba(255,90,95,0.92)';
    ctx.fillText('HIGH 100-200 Hz', highX1 + 2, padT - 8);

    ctx.textBaseline = 'middle';
    setFont(ctx, '', 10);
    for (let k = 0; k <= 4; k++) {
      const frac = k / 4;
      const y = Math.round(plotBottom - frac * plotH) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.strokeStyle = k === 0 ? C.zero : C.grid;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.textAlign = 'right';
      ctx.fillStyle = C.bTick;
      ctx.fillText(fmtCounts(axisP * frac), padL - 8, y);
      ctx.textAlign = 'left';
      ctx.fillStyle = C.aTick;
      ctx.fillText(fmtAzTick(axisAz * frac, axisAz), padL + plotW + 8, y);
    }

    ctx.textBaseline = 'alphabetic';
    setFont(ctx, '', 10);
    for (let f = 0; f <= 200; f += 50) {
      const x = Math.round(xOf(f)) + 0.5;
      if (f > 0 && f < 200) {
        ctx.beginPath();
        ctx.moveTo(x, padT);
        ctx.lineTo(x, plotBottom);
        ctx.strokeStyle = C.gridSoft;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.fillStyle = C.tick;
      ctx.textAlign = f === 0 ? 'left' : (f === 200 ? 'right' : 'center');
      ctx.fillText(f === 200 ? '200 Hz' : String(f), f === 0 ? padL : x, plotBottom + 16);
    }

    if (disp && disp.piezo && disp.piezo.length) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, padT, plotW, plotH);
      ctx.clip();
      const xAt = (i) => xOf(freqs.length ? freqs[i] : i);
      const drawSeries = (arr, axisMax, color) => {
        ctx.beginPath();
        for (let i = 0; i < arr.length; i++) {
          const x = xAt(i);
          const ratio = Math.max(0, Math.min(1.1, arr[i] / axisMax));
          const y = plotBottom - ratio * plotH;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.6;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.stroke();
      };
      drawSeries(disp.piezo, axisP, C.b);
      drawSeries(disp.az, axisAz, C.a);
      ctx.restore();
    }
  }

  function drawCwt(dt) {
    if (!els.piezoCwtChart) return;
    const p = prepare(els.piezoCwtChart);
    const ctx = p.ctx, w = p.w, h = p.h;
    const padL = 54, padR = 54, padT = 14, padB = 24;
    const plotW = w - padL - padR, plotH = h - padT - padB;
    if (plotW < 60 || plotH < 30) return;

    const disp = buf.cwtDisplay;
    const freqs = buf.cwtFreqs || [10, 195];
    const minHz = freqs.length ? freqs[0] : 10;
    const maxHz = freqs.length ? freqs[freqs.length - 1] : 195;

    let currentMax = 0;
    if (disp && disp.length) {
      for (let r = 0; r < disp.length; r++) {
        const row = disp[r];
        for (let c = 0; c < row.length; c++) {
          if (row[c] > currentMax) currentMax = row[c];
        }
      }
    }
    const tgtMax = disp ? Math.max(15, niceCeil(Math.max(currentMax, buf.cwtMaxVal) * 1.05)) : 100;
    if (buf.axis.cwtMax === null) {
      buf.axis.cwtMax = tgtMax;
    } else {
      buf.axis.cwtMax = ease(buf.axis.cwtMax, tgtMax, dt, 0.2);
    }
    const scaleMax = buf.axis.cwtMax;
    const plotBottom = padT + plotH;

    ctx.fillStyle = C.plot;
    ctx.fillRect(padL, padT, plotW, plotH);

    if (disp && disp.length && disp[0].length) {
      const nFreqs = disp.length;
      const nTimes = disp[0].length;
      if (cwtOffscreen.width !== nTimes || cwtOffscreen.height !== nFreqs) {
        cwtOffscreen.width = nTimes;
        cwtOffscreen.height = nFreqs;
      }
      const octx = cwtOffscreen.getContext('2d');
      const img = octx.createImageData(nTimes, nFreqs);
      const data = img.data;
      const invMax = scaleMax > 1e-6 ? 255.0 / scaleMax : 0;

      for (let r = 0; r < nFreqs; r++) {
        const srcRow = disp[nFreqs - 1 - r];
        const rowOffset = r * nTimes * 4;
        for (let c = 0; c < nTimes; c++) {
          let idx = Math.round(srcRow[c] * invMax);
          if (idx < 0) idx = 0;
          else if (idx > 255) idx = 255;
          const lutIdx = idx * 3;
          const px = rowOffset + c * 4;
          data[px]     = INFERNO_LUT[lutIdx];
          data[px + 1] = INFERNO_LUT[lutIdx + 1];
          data[px + 2] = INFERNO_LUT[lutIdx + 2];
          data[px + 3] = 255;
        }
      }
      octx.putImageData(img, 0, 0);

      ctx.save();
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(cwtOffscreen, padL, padT, plotW, plotH);
      ctx.restore();
    }

    ctx.strokeStyle = C.zero;
    ctx.lineWidth = 1;
    ctx.strokeRect(padL + 0.5, padT + 0.5, plotW - 1, plotH - 1);

    const yTicks = [10, 50, 100, 150, 195];
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'right';
    setFont(ctx, '', 10);
    for (let i = 0; i < yTicks.length; i++) {
      const f = yTicks[i];
      const frac = (f - minHz) / Math.max(1, maxHz - minHz);
      const y = Math.round(plotBottom - frac * plotH) + 0.5;
      if (f > minHz && f < maxHz) {
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(padL + plotW, y);
        ctx.strokeStyle = 'rgba(255,255,255,0.08)';
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.fillStyle = C.tick;
      ctx.fillText(f === 195 ? '195 Hz' : String(f), padL - 8, y);
    }

    ctx.textBaseline = 'alphabetic';
    setFont(ctx, '', 10);
    for (let k = 0; k <= 2; k++) {
      const frac = k / 2;
      const x = Math.round(padL + frac * plotW) + 0.5;
      if (k === 1) {
        ctx.beginPath();
        ctx.moveTo(x, padT);
        ctx.lineTo(x, plotBottom);
        ctx.strokeStyle = 'rgba(255,255,255,0.08)';
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      const label = k === 0 ? '0.0 s' : (k === 1 ? '0.5 s' : '1.0 s');
      ctx.fillStyle = C.tick;
      ctx.textAlign = k === 0 ? 'left' : (k === 1 ? 'center' : 'right');
      ctx.fillText(label, k === 0 ? padL : (k === 1 ? padL + plotW / 2 : padL + plotW), plotBottom + 16);
    }

    const cbX = padL + plotW + 10;
    const cbW = 9;
    const grad = ctx.createLinearGradient(0, plotBottom, 0, padT);
    const stops = [0, 0.25, 0.5, 0.75, 1.0];
    for (let i = 0; i < stops.length; i++) {
      const s = stops[i];
      const idx = Math.round(s * 255) * 3;
      grad.addColorStop(s, 'rgb(' + INFERNO_LUT[idx] + ',' + INFERNO_LUT[idx + 1] + ',' + INFERNO_LUT[idx + 2] + ')');
    }
    ctx.fillStyle = grad;
    ctx.fillRect(cbX, padT, cbW, plotH);
    ctx.strokeStyle = C.zero;
    ctx.lineWidth = 1;
    ctx.strokeRect(cbX + 0.5, padT + 0.5, cbW - 1, plotH - 1);

    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = C.bTick;
    setFont(ctx, '', 9);
    ctx.fillText(fmtCounts(scaleMax), cbX + cbW + 5, padT + 4);
    ctx.fillStyle = C.tick;
    ctx.fillText(fmtCounts(scaleMax * 0.5), cbX + cbW + 5, padT + plotH * 0.5);
    ctx.fillText('0', cbX + cbW + 5, plotBottom - 3);
  }

  function resetSession() {
    buf.wave = [];
    buf.lastSeq = 0;
    buf.headT = 0;
    buf.displayT = 0;
    buf.fftFreqs = null;
    buf.fftTarget = null;
    buf.fftDisplay = null;
    buf.cwtFreqs = null;
    buf.cwtTimes = null;
    buf.cwtTarget = null;
    buf.cwtDisplay = null;
    buf.cwtMaxVal = 0;
    buf.axis.accel = 0.2;
    buf.axis.piezo = 200;
    buf.axis.fftP = null;
    buf.axis.fftAz = null;
    buf.axis.cwtMax = null;
  }

  function resetWave() {
    buf.wave = [];
    buf.headT = 0;
    buf.displayT = 0;
  }

  function pushSamples(samples) {
    if (!samples || !samples.length) return;
    const wave = buf.wave;
    const hadWave = wave.length > 0;
    let added = false;
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      if (!s || s.length < 6) continue;
      const seq = s[0];
      if (seq <= buf.lastSeq) continue;
      buf.lastSeq = seq;
      wave.push({ seq: seq, t: s[1], azA: s[2], azB: s[3], pA: s[4], pB: s[5] });
      added = true;
    }
    if (!added) return;
    buf.headT = wave[wave.length - 1].t;
    if (!hadWave || !state.streaming) buf.displayT = buf.headT;
  }

  function setFft(fft) {
    if (!fft || !Array.isArray(fft.piezo_b) || !fft.piezo_b.length) {
      buf.fftFreqs = null;
      buf.fftTarget = null;
      buf.fftDisplay = null;
      buf.axis.fftP = null;
      buf.axis.fftAz = null;
      return;
    }
    buf.fftFreqs = fft.freqs || [];
    buf.fftTarget = { piezo: fft.piezo_b, az: fft.az_b };
    if (!buf.fftDisplay || buf.fftDisplay.piezo.length !== fft.piezo_b.length) {
      buf.fftDisplay = { piezo: fft.piezo_b.slice(), az: fft.az_b.slice() };
    }
  }

  function setCwt(cwt) {
    if (!cwt || !Array.isArray(cwt.piezo_b) || !cwt.piezo_b.length || !Array.isArray(cwt.piezo_b[0])) {
      buf.cwtFreqs = null;
      buf.cwtTimes = null;
      buf.cwtTarget = null;
      buf.cwtDisplay = null;
      buf.cwtMaxVal = 0;
      buf.axis.cwtMax = null;
      return;
    }
    buf.cwtFreqs = cwt.freqs || [];
    buf.cwtTimes = cwt.times || [];
    buf.cwtTarget = cwt.piezo_b;
    buf.cwtMaxVal = Number(cwt.max_val) || 0;
    const nR = cwt.piezo_b.length;
    const nC = cwt.piezo_b[0].length;
    if (!buf.cwtDisplay || buf.cwtDisplay.length !== nR || buf.cwtDisplay[0].length !== nC) {
      buf.cwtDisplay = cwt.piezo_b.map((row) => row.slice());
    }
  }

  function stepFft(dt) {
    const tgt = buf.fftTarget, disp = buf.fftDisplay;
    if (!tgt || !disp) return;
    if (disp.piezo.length !== tgt.piezo.length || disp.az.length !== tgt.az.length) {
      buf.fftDisplay = { piezo: tgt.piezo.slice(), az: tgt.az.slice() };
      return;
    }
    const k = 1 - Math.exp(-dt / 0.1);
    for (let i = 0; i < disp.piezo.length; i++) disp.piezo[i] += (tgt.piezo[i] - disp.piezo[i]) * k;
    for (let i = 0; i < disp.az.length; i++) disp.az[i] += (tgt.az[i] - disp.az[i]) * k;
  }

  function stepCwt(dt) {
    const tgt = buf.cwtTarget, disp = buf.cwtDisplay;
    if (!tgt || !disp) return;
    if (disp.length !== tgt.length || disp[0].length !== tgt[0].length) {
      buf.cwtDisplay = tgt.map((row) => row.slice());
      return;
    }
    const k = 1 - Math.exp(-dt / 0.1);
    for (let r = 0; r < disp.length; r++) {
      const dRow = disp[r];
      const tRow = tgt[r];
      for (let c = 0; c < dRow.length; c++) {
        dRow[c] += (tRow[c] - dRow[c]) * k;
      }
    }
  }

  function pruneWave() {
    const wave = buf.wave;
    if (!wave.length) return;
    const cutoff = buf.displayT - CHART.windowS - 0.4;
    let cut = 0;
    while (cut < wave.length - 1 && wave[cut + 1].t < cutoff) cut++;
    if (cut > 0) wave.splice(0, cut);
    if (wave.length > CHART.maxPoints) wave.splice(0, wave.length - CHART.maxPoints);
  }

  let lastTs = 0;

  function frame(now) {
    requestAnimationFrame(frame);
    if (!lastTs) lastTs = now;
    const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
    lastTs = now;

    if (buf.wave.length) {
      if (state.streaming) {
        const k = 1 - Math.exp(-dt / 0.075);
        buf.displayT += (buf.headT - buf.displayT) * k;
        if (Math.abs(buf.headT - buf.displayT) < 0.0004) buf.displayT = buf.headT;
      } else {
        buf.displayT = buf.headT;
      }
      pruneWave();
    }
    stepFft(dt);
    stepCwt(dt);

    const acc = drawWave(els.accelChart, dt, ACCEL_CFG);
    setText(els.accelSpan, acc.hasData ? acc.peak.toFixed(3) + ' g pk' : '\u2014 g pk');

    if (state.activeTab === 'time') {
      const pz = drawWave(els.piezoTimeChart, dt, PIEZO_CFG);
      setText(els.piezoSpan, pz.hasData ? Math.round(pz.peak) + ' cnt pk' : '\u2014 cnt pk');
    } else if (state.activeTab === 'fft') {
      drawFft(dt);
    } else {
      drawCwt(dt);
    }
  }

  PP.Charts = {
    start: function () { if (!lastTs) requestAnimationFrame(frame); },
    resetSession: resetSession,
    resetWave: resetWave,
    pushSamples: pushSamples,
    setFft: setFft,
    setCwt: setCwt,
    hasWave: function () { return buf.wave.length > 0; },
    hasFft: function () { return !!buf.fftDisplay; },
    hasCwt: function () { return !!buf.cwtDisplay; },
  };
})(window.PP);