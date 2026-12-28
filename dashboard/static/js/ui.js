/* ==========================================================================
   PipePulse AI — UI rendering module
   ========================================================================== */
(function (PP) {
  'use strict';

  const { els, state, setText, fmtNum, getMeta, addLog } = PP;
  const DASH = '\u2014';
  const pct1 = (v) => (Math.max(0, Math.min(1, v)) * 100).toFixed(1) + '%';

  function buildProbBars() {
    els.probBars.textContent = '';
    state.probRows = {};
    state.classes.forEach((cls) => {
      const meta = getMeta(cls);
      const row = document.createElement('div');
      row.className = 'prob-row';
      row.dataset.label = cls;

      const name = document.createElement('span');
      name.className = 'prob-row__name';
      const marker = document.createElement('i');
      marker.setAttribute('aria-hidden', 'true');
      name.append(marker, document.createTextNode(meta.logText));

      const track = document.createElement('span');
      track.className = 'prob-row__track';
      track.setAttribute('role', 'progressbar');
      track.setAttribute('aria-label', meta.logText + ' probability');
      track.setAttribute('aria-valuemin', '0');
      track.setAttribute('aria-valuemax', '100');
      track.setAttribute('aria-valuenow', '0');
      const fill = document.createElement('span');
      fill.className = 'prob-row__fill';
      track.appendChild(fill);

      const pct = document.createElement('span');
      pct.className = 'prob-row__pct mono';
      pct.textContent = DASH;

      row.append(name, track, pct);
      els.probBars.appendChild(row);
      state.probRows[cls] = { row: row, fill: fill, pct: pct, track: track };
    });
  }

  function resetProbBars() {
    Object.keys(state.probRows).forEach((cls) => {
      const r = state.probRows[cls];
      r.fill.style.width = '0%';
      r.pct.textContent = DASH;
      r.track.setAttribute('aria-valuenow', '0');
      r.row.classList.remove('is-lead');
    });
  }

  function updateProbBars(probs, leadLabel) {
    state.classes.forEach((cls) => {
      const r = state.probRows[cls];
      if (!r) return;
      const raw = probs && probs[cls] !== undefined ? Number(probs[cls]) : 0;
      const p = isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0;
      const pct = p * 100;
      r.fill.style.width = pct.toFixed(2) + '%';
      r.pct.textContent = pct1(p);
      r.track.setAttribute('aria-valuenow', pct.toFixed(1));
      r.row.classList.toggle('is-lead', cls === leadLabel);
    });
  }

  function renderVotes(votes) {
    els.votePips.textContent = '';
    const list = Array.isArray(votes) ? votes : [];
    for (let i = 0; i < 3; i++) {
      const pip = document.createElement('span');
      pip.className = 'vote-pip';
      if (i < list.length && list[i]) {
        const meta = getMeta(list[i]);
        pip.dataset.label = list[i];
        pip.textContent = meta.abbrev;
        pip.title = 'Raw window ' + (i + 1) + ': ' + meta.logText;
      } else {
        pip.dataset.empty = 'true';
        pip.textContent = '\u00b7';
        pip.title = 'Awaiting vote';
      }
      els.votePips.appendChild(pip);
    }
  }

  function resetVerdict(kind) {
    const card = els.verdictCard;
    card.dataset.state = kind === 'acquiring' ? 'acquiring' : 'standby';
    card.classList.remove('is-held');
    setText(els.verdictEyebrow, kind === 'acquiring' ? 'ACQUIRING SIGNAL' : 'SYSTEM STATUS');
    setText(els.verdictLabel, kind === 'acquiring' ? 'ACQUIRING' : 'STANDBY');
    setText(els.verdictConfidence, DASH);
    els.verdictConfidenceWrap.classList.add('is-empty');
    setText(els.verdictCaption, kind === 'acquiring'
      ? 'Waiting for the first 400-sample window'
      : 'Start an inspection to begin inference');
    setText(els.verdictWindow, 'Window ' + DASH);
    setText(els.verdictRaw, 'Raw window ' + DASH);
    renderVotes([]);
    resetProbBars();
  }

  function updateAcquiringCaption(phase, mode) {
    if (els.verdictCard.dataset.state !== 'acquiring') return;
    let text;
    if (mode === 'live') {
      if (phase === 'warming') text = 'Motor warm-up \u00b7 skipping first 1.0 s transient';
      else if (phase === 'starting') text = 'Opening serial port \u00b7 sending START';
      else text = 'Waiting for the first 400-sample window';
    } else {
      text = phase === 'streaming' ? 'Filling 400-sample window at 400 Hz' : 'Opening CSV recording';
    }
    setText(els.verdictCaption, text);
  }

  function applyPrediction(pred, active) {
    state.lastPrediction = pred;
    const label = pred.label;
    const meta = getMeta(label);
    const card = els.verdictCard;
    const confPct = (Number(pred.confidence) * 100).toFixed(1);

    card.dataset.state = meta.kind;
    card.classList.toggle('is-held', !active);
    setText(els.verdictEyebrow, active ? 'CURRENT DIAGNOSIS' : 'LAST KNOWN DIAGNOSIS \u00b7 HELD');
    setText(els.verdictLabel, meta.label);
    setText(els.verdictConfidence, confPct);
    els.verdictConfidenceWrap.classList.remove('is-empty');
    setText(els.verdictCaption, active
      ? 'Stabilised confidence \u00b7 3-window majority'
      : 'Stream stopped \u00b7 start a new inspection');

    updateProbBars(pred.probs, label);
    renderVotes(pred.recent_raw);

    setText(els.verdictWindow, 'Window #' + pred.window_index + ' \u00b7 ' + fmtNum(pred.temp_c, 2) + ' \u00b0C');
    const rawMeta = getMeta(pred.raw_label);
    const rawPct = (Number(pred.raw_confidence) * 100).toFixed(1);
    setText(els.verdictRaw, 'Raw window ' + rawMeta.logText + ' (' + rawPct + '%)' + (pred.stabilized ? '' : ' \u00b7 vote holds'));

    if (active && state.session && state.session.id === state.seenSessionId) {
      const tMs = (pred.ts || 0) * 1000;
      if (state.lastLoggedLabel === null) {
        addLog(meta.kind, [
          { text: 'Initial verdict: ' },
          { text: meta.logText, cls: 'lbl lbl--' + meta.kind },
          { text: ' (' + confPct + '%)' },
        ], tMs);
        state.lastLoggedLabel = label;
      } else if (state.lastLoggedLabel !== label) {
        addLog(meta.kind, [
          { text: 'State changed to ' },
          { text: meta.logText, cls: 'lbl lbl--' + meta.kind },
          { text: ' (' + confPct + '%)' },
        ], tMs);
        state.lastLoggedLabel = label;
      }
    } else if (state.lastLoggedLabel === null) {
      state.lastLoggedLabel = label;
    }
  }

  function applyFft(fft) {
    PP.Charts.setFft(fft);
    if (!fft || !Array.isArray(fft.piezo_b) || !fft.piezo_b.length) {
      state.lastFft = null;
      setText(els.fftHighPct, DASH);
      setText(els.fftLowPct, DASH);
      setText(els.fftPeakHz, DASH);
      return;
    }
    state.lastFft = fft;
    const b = fft.bands || {};
    setText(els.fftHighPct, fmtNum(b.piezo_high_pct, 1) + '%');
    setText(els.fftLowPct, fmtNum(b.piezo_low_pct, 1) + '%');
    setText(els.fftPeakHz, fmtNum(b.piezo_peak_hz, 0) + ' Hz');

    const highChip = els.fftHighPct.closest('.band-chip');
    if (highChip) {
      highChip.title = 'Spectral energy share 100\u2013200 Hz \u00b7 Piezo B ' + fmtNum(b.piezo_high_pct, 1) +
        '% \u00b7 ADXL B Z ' + fmtNum(b.az_high_pct, 1) + '%';
    }
    const lowChip = els.fftLowPct.closest('.band-chip');
    if (lowChip) {
      lowChip.title = 'Spectral energy share 15\u201335 Hz \u00b7 Piezo B ' + fmtNum(b.piezo_low_pct, 1) +
        '% \u00b7 ADXL B Z ' + fmtNum(b.az_low_pct, 1) + '%';
    }
    const peakChip = els.fftPeakHz.closest('.band-chip');
    if (peakChip) peakChip.title = 'Dominant Piezo B frequency (ADXL B Z peak ' + fmtNum(b.az_peak_hz, 0) + ' Hz)';
  }

  function applyCwt(cwt) {
    PP.Charts.setCwt(cwt);
    if (!cwt || !Array.isArray(cwt.piezo_b) || !cwt.piezo_b.length) {
      state.lastCwt = null;
      setText(els.cwtPeakSpan, 'peak ' + DASH);
      return;
    }
    state.lastCwt = cwt;
    setText(els.cwtPeakSpan, 'peak ' + fmtNum(cwt.max_val, 1));
  }

  function updateMotorKpi() {
    const active = state.running;
    const session = state.session;
    const mode = session && session.mode ? session.mode : state.mode;
    let value = DASH, note = '', dim = false, muted = false;

    if (active && mode === 'live') {
      const pwm = session && typeof session.pwm === 'number' ? session.pwm : Number(els.pwmSlider.value);
      value = String(pwm);
      note = 'Duty ' + ((pwm / 255) * 100).toFixed(1) + '% \u00b7 motor running';
    } else if (mode === 'simulation') {
      dim = true;
      muted = true;
      note = active ? 'Inactive during CSV replay' : 'Live hardware mode only';
    } else {
      const pwm = Number(els.pwmSlider.value);
      value = String(pwm);
      if (state.status === 'error') note = 'Setpoint \u00b7 stream fault';
      else if (active) note = 'Duty ' + ((pwm / 255) * 100).toFixed(1) + '% \u00b7 starting motor';
      else note = 'Setpoint \u00b7 idle';
    }
    setText(els.kpiPwm, value);
    setText(els.kpiPwmNote, note);
    els.kpiPwm.classList.toggle('is-muted', muted);
    els.kpiMotorCard.classList.toggle('is-dim', dim);
  }

  function applyKpis(frame) {
    const active = state.status === 'live' || state.status === 'simulation';

    if (frame.temp_c !== null && frame.temp_c !== undefined) {
      setText(els.kpiTemp, fmtNum(frame.temp_c, 2));
      setText(els.kpiTempNote, active ? 'Latest DS18B20 reading' : 'Held reading from last session');
    } else {
      setText(els.kpiTemp, DASH);
      setText(els.kpiTempNote, 'Latest sensor reading');
    }

    if (typeof frame.rate_hz === 'number' && frame.rate_hz > 0) {
      setText(els.kpiRate, Number(frame.rate_hz).toFixed(1));
      setText(els.kpiRateNote, 'Measured over recent arrivals');
    } else {
      setText(els.kpiRate, DASH);
      setText(els.kpiRateNote, active ? 'Waiting for samples \u00b7 nominal 400 Hz' : 'Stream idle \u00b7 nominal 400 Hz');
    }

    const k = frame.kpi;
    if (k && typeof k.transmission_pct === 'number') {
      setText(els.kpiTrans, Number(k.transmission_pct).toFixed(1));
      setText(els.kpiTransNote, 'Ref A ' + Number(k.rms_ref_g).toFixed(3) + ' g \u00b7 Meas B ' + Number(k.rms_meas_g).toFixed(3) + ' g');
    } else {
      setText(els.kpiTrans, DASH);
      setText(els.kpiTransNote, 'Ref A ' + DASH + ' g \u00b7 Meas B ' + DASH + ' g');
    }

    updateMotorKpi();
    updateEmptyStates();
  }

  function updateEmptyStates() {
    const active = state.status === 'live' || state.status === 'simulation';
    const warming = active && state.phase === 'warming';
    const noWaveText = active
      ? (warming ? 'ACQUIRING SIGNAL \u00b7 MOTOR WARM-UP' : 'ACQUIRING SIGNAL')
      : 'AWAITING SIGNAL \u2014 START INSPECTION';
    const hasWave = PP.Charts.hasWave();
    els.accelEmpty.hidden = hasWave;
    els.piezoTimeEmpty.hidden = hasWave;
    setText(els.accelEmpty, noWaveText);
    setText(els.piezoTimeEmpty, noWaveText);

    const hasFft = PP.Charts.hasFft();
    els.fftEmpty.hidden = hasFft;
    setText(els.fftEmpty, active ? 'ACQUIRING SPECTRUM' : 'AWAITING SIGNAL \u2014 START INSPECTION');

    if (els.cwtEmpty) {
      const hasCwt = PP.Charts.hasCwt();
      els.cwtEmpty.hidden = hasCwt;
      setText(els.cwtEmpty, active ? 'ACQUIRING SCALOGRAM' : 'AWAITING SIGNAL \u2014 START INSPECTION');
    }
  }

  function updateStatusPill(status, phase) {
    const labels = { idle: 'IDLE', live: 'LIVE ESP32', simulation: 'SIMULATION', error: 'ERROR' };
    const key = labels[status] ? status : 'idle';
    els.statusPill.dataset.status = key;
    setText(els.statusText, labels[key]);
    els.statusPill.title = 'Stream status: ' + status + (phase && phase !== status ? ' (' + phase + ')' : '');
  }

  function renderControls() {
    const active = state.running;
    const pending = state.pendingAction;
    const modelOk = state.modelLoaded;
    const lockInputs = active || !!pending || !modelOk;

    els.modeToggle.querySelectorAll('.segmented__btn').forEach((b) => { b.disabled = lockInputs; });
    els.portSelect.disabled = lockInputs;
    els.refreshPortsBtn.disabled = lockInputs;
    els.pwmSlider.disabled = lockInputs;
    els.datasetSelect.disabled = lockInputs;

    const btn = els.startStopBtn;
    btn.classList.remove('is-running', 'is-busy');

    if (!modelOk) {
      btn.disabled = true;
      setText(els.startStopIcon, '\u25B6');
      setText(els.startStopLabel, 'Model Not Loaded');
      btn.setAttribute('aria-label', 'Start inspection (model not loaded)');
    } else if (pending === 'start') {
      btn.disabled = true;
      btn.classList.add('is-busy');
      setText(els.startStopIcon, '\u25B6');
      setText(els.startStopLabel, 'Starting\u2026');
      btn.setAttribute('aria-label', 'Starting inspection');
    } else if (pending === 'stop') {
      btn.disabled = true;
      btn.classList.add('is-busy', 'is-running');
      setText(els.startStopIcon, '\u25A0');
      setText(els.startStopLabel, 'Stopping\u2026');
      btn.setAttribute('aria-label', 'Stopping inspection');
    } else if (active) {
      btn.disabled = false;
      btn.classList.add('is-running');
      setText(els.startStopIcon, '\u25A0');
      setText(els.startStopLabel, 'Stop Inspection');
      btn.setAttribute('aria-label', 'Stop inspection');
    } else {
      btn.disabled = false;
      setText(els.startStopIcon, '\u25B6');
      setText(els.startStopLabel, 'Start Inspection');
      btn.setAttribute('aria-label', 'Start inspection');
    }
  }

  function updateSliderFill() {
    const v = Number(els.pwmSlider.value) || 0;
    els.pwmSlider.style.setProperty('--fill', ((v / 255) * 100).toFixed(1) + '%');
    setText(els.pwmValue, String(v));
  }

  function setActiveTab(tab) {
    const valid = (tab === 'fft' || tab === 'cwt') ? tab : 'time';
    state.activeTab = valid;
    const isTime = valid === 'time';
    const isFft = valid === 'fft';
    const isCwt = valid === 'cwt';

    els.tabTime.classList.toggle('is-active', isTime);
    els.tabFft.classList.toggle('is-active', isFft);
    if (els.tabCwt) els.tabCwt.classList.toggle('is-active', isCwt);

    els.tabTime.setAttribute('aria-selected', isTime ? 'true' : 'false');
    els.tabFft.setAttribute('aria-selected', isFft ? 'true' : 'false');
    if (els.tabCwt) els.tabCwt.setAttribute('aria-selected', isCwt ? 'true' : 'false');

    els.timeWrap.hidden = !isTime;
    els.fftWrap.hidden = !isFft;
    if (els.cwtWrap) els.cwtWrap.hidden = !isCwt;

    els.piezoLegend.hidden = !isTime;
    els.fftLegend.hidden = !isFft;
    if (els.cwtLegend) els.cwtLegend.hidden = !isCwt;

    els.timeFoot.hidden = !isTime;
    els.fftFoot.hidden = !isFft;
    if (els.cwtFoot) els.cwtFoot.hidden = !isCwt;
  }

  PP.UI = {
    buildProbBars: buildProbBars,
    resetVerdict: resetVerdict,
    updateAcquiringCaption: updateAcquiringCaption,
    applyPrediction: applyPrediction,
    applyFft: applyFft,
    applyCwt: applyCwt,
    applyKpis: applyKpis,
    updateMotorKpi: updateMotorKpi,
    updateStatusPill: updateStatusPill,
    updateEmptyStates: updateEmptyStates,
    renderControls: renderControls,
    updateSliderFill: updateSliderFill,
    setActiveTab: setActiveTab,
  };
})(window.PP);