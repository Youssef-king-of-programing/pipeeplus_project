/* ==========================================================================
   PipePulse AI — application module
   ========================================================================== */
(function (PP) {
  'use strict';

  const { els, state, UI, Charts, addLog, setAlert, hideAlert, hideAlertIf, setLink, setText, getMeta, fetchJSON, postJSON, WS_URL } = PP;

  function logSessionStart(session) {
    const tMs = (session.started_at || 0) * 1000;
    if (session.mode === 'live') {
      const pwm = Number(session.pwm) || 0;
      addLog('session', 'Live inspection started \u2014 ' + session.source + ' \u00b7 PWM ' + pwm + ' (' + ((pwm / 255) * 100).toFixed(1) + '%)', tMs);
    } else {
      const parts = [{ text: 'CSV replay started \u2014 ' + session.source }];
      if (session.ground_truth) {
        const gt = getMeta(session.ground_truth);
        parts.push({ text: ' \u00b7 ground truth ' }, { text: gt.logText, cls: 'lbl lbl--' + gt.kind });
      }
      addLog('session', parts, tMs);
    }
  }

  function handleFrame(frame) {
    const status = frame.status || 'idle';
    const phase = frame.phase || 'idle';
    const session = frame.session || null;
    const active = status === 'live' || status === 'simulation';
    const wasActive = state.wasActive;
    const sid = session ? session.id : null;

    if (sid !== state.seenSessionId) {
      state.seenSessionId = sid;
      state.lastLoggedLabel = null;
      state.streamingLogged = false;
      state.lastStreamError = null;
      state.lastPrediction = null;
      state.lastFft = null;
      state.lastCwt = null;
      Charts.resetSession();
      UI.resetVerdict('standby');
      UI.applyFft(null);
      UI.applyCwt(null);
      if (session && active) logSessionStart(session);
      else if (session) addLog('info', 'Viewing last completed session \u2014 verdict shown as held reading');
    }

    if (active && session && session.mode && session.mode !== state.mode) setMode(session.mode, { silent: true });

    state.status = status;
    state.phase = phase;
    state.session = session;
    state.running = active;
    state.streaming = active && phase === 'streaming';
    const mode = session && session.mode ? session.mode : state.mode;

    if (state.pendingAction === 'start' && active) state.pendingAction = null;
    if (state.pendingAction === 'stop' && !active) state.pendingAction = null;

    UI.updateStatusPill(status, phase);
    UI.renderControls();

    if (status === 'error') {
      const msg = frame.message || 'Stream error.';
      if (state.lastStreamError !== msg) {
        state.lastStreamError = msg;
        addLog('error', 'Stream error \u2014 ' + msg);
      }
      setAlert(msg, 'error', 'stream');
    } else if (state.alert && state.alert.source === 'stream') {
      hideAlert();
    }

    if (wasActive && !active && status === 'idle') {
      addLog('session', mode === 'live' ? 'Inspection stopped \u2014 motor STOP sent' : 'CSV replay stopped');
    }
    state.wasActive = active;

    if (active && phase === 'streaming' && !state.streamingLogged) {
      state.streamingLogged = true;
      if (mode === 'live' && wasActive) addLog('session', 'Motor spin-up complete \u2014 live telemetry streaming');
    }

    if (frame.wave_reset) Charts.resetWave();
    if (frame.samples && frame.samples.length) Charts.pushSamples(frame.samples);

    if (Object.prototype.hasOwnProperty.call(frame, 'prediction')) {
      if (frame.prediction === null) {
        state.lastPrediction = null;
        UI.resetVerdict(active ? 'acquiring' : 'standby');
        if (active) UI.updateAcquiringCaption(phase, mode);
      } else {
        UI.applyPrediction(frame.prediction, active);
      }
    }
    if (state.lastPrediction) {
      els.verdictCard.classList.toggle('is-held', !active);
      if (!active) {
        setText(els.verdictEyebrow, status === 'error' ? 'LAST KNOWN DIAGNOSIS \u00b7 STREAM FAULT' : 'LAST KNOWN DIAGNOSIS \u00b7 HELD');
        setText(els.verdictCaption, status === 'error' ? 'Last reading before error' : 'Stream stopped \u00b7 start a new inspection');
      }
    } else if (active) {
      UI.updateAcquiringCaption(phase, mode);
    }

    if (Object.prototype.hasOwnProperty.call(frame, 'fft')) UI.applyFft(frame.fft);
    if (Object.prototype.hasOwnProperty.call(frame, 'cwt')) UI.applyCwt(frame.cwt);

    state.rateHz = typeof frame.rate_hz === 'number' ? frame.rate_hz : 0;
    state.windowCount = frame.window_count || 0;
    state.lastKpi = frame.kpi || null;
    state.lastTemp = frame.temp_c !== undefined ? frame.temp_c : null;
    UI.applyKpis(frame);
  }

  function scheduleReconnect() {
    clearTimeout(state.wsTimer);
    const delay = Math.min(2000, Math.round(400 * Math.pow(1.5, Math.min(state.wsRetry, 5))));
    state.wsRetry += 1;
    state.wsTimer = setTimeout(connectWS, delay);
  }

  function connectWS() {
    clearTimeout(state.wsTimer);
    let ws;
    try {
      ws = new WebSocket(WS_URL);
    } catch (err) {
      setLink(false);
      scheduleReconnect();
      return;
    }
    state.ws = ws;
    ws.onopen = function () {
      if (state.ws !== ws) return;
      const reconnected = state.linkLogged;
      state.wsConnected = true;
      state.wsRetry = 0;
      setLink(true);
      addLog('system', reconnected ? 'Telemetry link restored' : 'Telemetry link established');
      state.linkLogged = true;
      Charts.resetSession();
      if (state.lastPrediction) {
        state.lastPrediction = null;
      }
    };
    ws.onmessage = function (ev) {
      if (state.ws !== ws) return;
      let frame;
      try { frame = JSON.parse(ev.data); } catch (err) { return; }
      if (frame && frame.type === 'telemetry') handleFrame(frame);
    };
    ws.onerror = function () { try { ws.close(); } catch (err) { /* ignore */ } };
    ws.onclose = function () {
      if (state.ws !== ws) return;
      const wasConnected = state.wsConnected;
      state.wsConnected = false;
      state.ws = null;
      setLink(false);
      if (wasConnected) addLog('error', 'Telemetry link lost \u2014 reconnecting\u2026');
      scheduleReconnect();
    };
  }

  function setMode(mode, opts) {
    opts = opts || {};
    state.mode = mode === 'simulation' ? 'simulation' : 'live';
    els.modeToggle.querySelectorAll('.segmented__btn').forEach(function (btn) {
      const on = btn.dataset.mode === state.mode;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const live = state.mode === 'live';
    els.liveFields.hidden = !live;
    els.pwmField.hidden = !live;
    els.simFields.hidden = live;
    if (!opts.silent) hideAlertIf('api');
    UI.updateMotorKpi();
    UI.renderControls();
  }

  function populatePorts() {
    const select = els.portSelect;
    const previous = select.value;
    select.textContent = '';
    if (!state.ports.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No USB serial port found';
      select.appendChild(opt);
      return;
    }
    state.ports.forEach(function (p) {
      const opt = document.createElement('option');
      opt.value = p.device;
      opt.textContent = p.device + (p.description ? '  \u2014  ' + p.description : '');
      select.appendChild(opt);
    });
    const keep = state.ports.some(function (p) { return p.device === previous; });
    select.value = keep ? previous : state.ports[0].device;
  }

  async function refreshPorts(manual) {
    if (els.refreshPortsBtn.classList.contains('is-spinning')) return;
    els.refreshPortsBtn.classList.add('is-spinning');
    const res = await fetchJSON('/api/ports', 5000);
    els.refreshPortsBtn.classList.remove('is-spinning');
    if (!res.ok || !res.data) {
      if (manual) setAlert('Could not refresh serial ports: ' + res.error, 'error', 'api');
      return;
    }
    state.ports = Array.isArray(res.data.ports) ? res.data.ports : [];
    populatePorts();
    if (manual) {
      addLog('info', state.ports.length
        ? 'Serial port scan \u2014 ' + state.ports.length + ' ESP32 candidate' + (state.ports.length === 1 ? '' : 's') + ' found'
        : 'Serial port scan \u2014 no ESP32 USB serial port found');
    }
  }

  function populateDatasets() {
    const select = els.datasetSelect;
    const previous = select.value;
    select.textContent = '';
    const classes = state.classes.length ? state.classes : PP.DEFAULT_CLASSES;
    let count = 0;
    classes.forEach(function (cls) {
      const items = state.datasets[cls] || [];
      if (!items.length) return;
      const group = document.createElement('optgroup');
      group.label = getMeta(cls).logText + '  (' + items.length + ')';
      items.forEach(function (item) {
        const opt = document.createElement('option');
        opt.value = item.path;
        opt.textContent = item.filename + '  \u00b7  ' + Number(item.duration_s).toFixed(1) + ' s';
        group.appendChild(opt);
        count += 1;
      });
      select.appendChild(group);
    });
    if (!count) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No CSV recordings found in dataset/';
      select.appendChild(opt);
      return;
    }
    let keep = false;
    Array.prototype.forEach.call(select.options, function (o) { if (o.value === previous) keep = true; });
    if (keep) select.value = previous;
  }

  async function loadDatasets() {
    const res = await fetchJSON('/api/datasets', 8000);
    state.datasets = (res.ok && res.data && res.data.datasets) ? res.data.datasets : {};
    populateDatasets();
  }

  async function loadStatus() {
    const res = await fetchJSON('/api/status', 8000);
    if (!res.ok || !res.data) {
      addLog('error', 'Cannot reach server status API \u2014 ' + res.error);
      setAlert('Cannot reach the dashboard server. Is run_dashboard.py running?', 'error', 'api');
      UI.renderControls();
      return;
    }
    const d = res.data;
    state.modelInfo = d;
    state.modelLoaded = !!d.model_loaded;
    if (Array.isArray(d.classes) && d.classes.length) state.classes = d.classes.slice();
    UI.buildProbBars();
    UI.resetVerdict('standby');
    setText(els.footerModel, 'PipePulse AI v' + (d.version || '1.0.0') + ' \u00b7 1D CNN \u00b7 ' + state.classes.length + ' classes (' +
      state.classes.join(' / ') + ') \u00b7 ' + (d.fs || 400) + ' Hz \u00b7 ' + (d.window_size || 400) + '-sample window \u00b7 majority vote n=' + (d.vote_window || 3));
    if (state.modelLoaded) {
      addLog('system', 'System ready \u2014 1D CNN loaded \u00b7 ' + state.classes.length + ' classes \u00b7 ' + d.fs + ' Hz sampling \u00b7 ' + d.window_size + '-sample window');
    } else {
      const err = d.model_error || 'unknown error';
      addLog('error', 'Model failed to load \u2014 ' + err);
      setAlert('Model failed to load: ' + err, 'error', 'api');
    }
    UI.updateMotorKpi();
    UI.renderControls();
  }

  async function startInspection() {
    if (state.pendingAction || state.running) return;
    if (!state.modelLoaded) {
      setAlert('Model is not loaded. Check the server log and model files.', 'error', 'api');
      return;
    }
    hideAlertIf('api');
    const mode = state.mode;
    const body = { mode: mode, pwm: Number(els.pwmSlider.value) };
    if (mode === 'live') {
      const port = els.portSelect.value;
      if (!port) {
        setAlert('No ESP32 serial port detected. Connect the board and press Refresh, or switch to CSV Simulation.', 'error', 'api');
        return;
      }
      body.port = port;
    } else {
      const csv = els.datasetSelect.value;
      if (!csv) {
        setAlert('No CSV recording selected. Add recordings under dataset/<class>/ and reload.', 'error', 'api');
        return;
      }
      body.csv_path = csv;
    }
    state.pendingAction = 'start';
    UI.renderControls();
    const res = await postJSON('/api/start', body, 10000);
    if (state.pendingAction === 'start') state.pendingAction = null;
    if (!res.ok) setAlert(res.error || 'Could not start inspection.', 'error', 'api');
    UI.renderControls();
  }

  async function stopInspection() {
    if (state.pendingAction) return;
    state.pendingAction = 'stop';
    UI.renderControls();
    const res = await postJSON('/api/stop', {}, 8000);
    if (state.pendingAction === 'stop') state.pendingAction = null;
    if (!res.ok) setAlert(res.error || 'Could not stop inspection.', 'error', 'api');
    UI.renderControls();
  }

  function isoAt(ms) { return new Date(ms).toISOString(); }

  function buildReport() {
    const info = state.modelInfo || {};
    const pred = state.lastPrediction;
    const fft = state.lastFft;
    const kpi = state.lastKpi;
    const session = state.session;
    return {
      report: 'PipePulse AI Diagnostic Report',
      report_version: '1.0',
      generated_at: new Date().toISOString(),
      application: { name: 'PipePulse AI', version: info.version || '1.0.0', origin: location.origin },
      model: {
        path: info.model_path || 'models/pipepulse_model.keras',
        loaded: !!state.modelLoaded,
        classes: state.classes,
        sampling_rate_hz: info.fs || 400,
        window_size: info.window_size || 400,
        prediction_step_samples: info.step || 200,
        vote_window: info.vote_window || 3,
        fft: info.fft || { max_hz: 200, resolution_hz: 1, window: 'hann', low_band_hz: [15, 35], high_band_hz: [100, 200] },
      },
      session: session ? {
        id: session.id,
        mode: session.mode,
        source: session.source,
        port: session.port || null,
        pwm: session.pwm,
        ground_truth: session.ground_truth || null,
        started_at: session.started_at ? isoAt(session.started_at * 1000) : null,
        active: !!session.active,
      } : null,
      latest_verdict: pred ? {
        label: pred.label,
        raw_label: pred.raw_label,
        stabilised_confidence: pred.confidence,
        raw_confidence: pred.raw_confidence,
        probabilities: pred.probs,
        window_votes: pred.recent_raw,
        window_index: pred.window_index,
        window_temperature_c: pred.temp_c,
        timestamp: pred.ts ? isoAt(pred.ts * 1000) : null,
      } : null,
      signal_metrics: {
        temperature_c: state.lastTemp,
        sample_rate_hz: state.rateHz,
        window_count: state.windowCount,
        rms_reference_g: kpi ? kpi.rms_ref_g : null,
        rms_measurement_g: kpi ? kpi.rms_meas_g : null,
        transmission_ratio_pct: kpi ? kpi.transmission_pct : null,
        fft_bands: fft ? fft.bands : null,
        fft_window_index: fft ? fft.window_index : null,
      },
      events: state.logs.map(function (e) {
        return { timestamp: isoAt(e.t), kind: e.kind, message: PP.plainParts(e.parts) };
      }),
    };
  }

  function exportReport() {
    let url = null;
    try {
      const report = buildReport();
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
      url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const d = new Date();
      const pad = function (n) { return String(n).padStart(2, '0'); };
      const stamp = '' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '_' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
      a.href = url;
      a.download = 'pipepulse_report_' + stamp + '.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      addLog('info', 'JSON report exported \u2014 ' + report.events.length + ' event' + (report.events.length === 1 ? '' : 's'));
    } catch (err) {
      setAlert('Could not export report: ' + (err && err.message ? err.message : 'unknown error'), 'error', 'api');
    } finally {
      if (url) setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
    }
  }

  function bindEvents() {
    els.modeToggle.addEventListener('click', function (ev) {
      const btn = ev.target.closest('.segmented__btn');
      if (!btn || btn.disabled) return;
      setMode(btn.dataset.mode);
    });
    els.refreshPortsBtn.addEventListener('click', function () { refreshPorts(true); });
    els.portSelect.addEventListener('change', function () { hideAlertIf('api'); });
    els.datasetSelect.addEventListener('change', function () { hideAlertIf('api'); });
    els.pwmSlider.addEventListener('input', function () {
      state.pwm = Number(els.pwmSlider.value);
      UI.updateSliderFill();
      UI.updateMotorKpi();
    });
    els.startStopBtn.addEventListener('click', function () {
      if (state.pendingAction) return;
      if (state.running) stopInspection(); else startInspection();
    });
    els.alertDismiss.addEventListener('click', hideAlert);

    const tabs = [els.tabTime, els.tabFft, els.tabCwt].filter(Boolean);
    tabs.forEach(function (tab, idx) {
      tab.addEventListener('click', function () { UI.setActiveTab(tab.dataset.tab); });
      tab.addEventListener('keydown', function (ev) {
        if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
        ev.preventDefault();
        const dir = ev.key === 'ArrowRight' ? 1 : -1;
        const next = tabs[(idx + dir + tabs.length) % tabs.length];
        UI.setActiveTab(next.dataset.tab);
        next.focus();
      });
    });

    els.clearLogBtn.addEventListener('click', function () { PP.clearLog(); });
    els.exportBtn.addEventListener('click', exportReport);

    window.addEventListener('beforeunload', function () {
      if (state.running && state.ws) {
        try { state.ws.close(); } catch (err) { /* ignore */ }
      }
    });
  }

  async function boot() {
    UI.buildProbBars();
    UI.updateSliderFill();
    UI.setActiveTab('time');
    UI.resetVerdict('standby');
    UI.updateStatusPill('idle', 'idle');
    UI.renderControls();
    setLink(null, 'Connecting to server\u2026');
    bindEvents();
    Charts.start();

    await loadStatus();
    await Promise.all([loadDatasets(), refreshPorts(false)]);
    setMode(state.mode, { silent: true });
    connectWS();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})(window.PP);