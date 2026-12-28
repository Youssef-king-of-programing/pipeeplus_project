/* ==========================================================================
   PipePulse AI — core client module
   Shared constants, DOM references, state, formatting, alerts, event log, API.
   ========================================================================== */
window.PP = window.PP || {};

(function (PP) {
  'use strict';

  const CLASS_META = {
    normal: { label: 'NORMAL', logText: 'NORMAL', abbrev: 'N', kind: 'normal' },
    leak: { label: 'LEAK DETECTED', logText: 'LEAK', abbrev: 'L', kind: 'leak' },
    blockage: { label: 'BLOCKAGE DETECTED', logText: 'BLOCKAGE', abbrev: 'B', kind: 'blockage' },
  };
  const DEFAULT_CLASSES = ['normal', 'leak', 'blockage'];
  const CHART = { windowS: 1.2, maxPoints: 2400 };
  const LOG_MAX = 300;
  const WS_URL = (location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host + '/ws/telemetry';

  const $ = (id) => document.getElementById(id);
  const els = {
    statusPill: $('statusPill'), statusText: $('statusText'), modeToggle: $('modeToggle'),
    liveFields: $('liveFields'), simFields: $('simFields'), pwmField: $('pwmField'),
    portSelect: $('portSelect'), refreshPortsBtn: $('refreshPortsBtn'),
    pwmSlider: $('pwmSlider'), pwmValue: $('pwmValue'), datasetSelect: $('datasetSelect'),
    startStopBtn: $('startStopBtn'), startStopIcon: $('startStopIcon'), startStopLabel: $('startStopLabel'),
    alertBar: $('alertBar'), alertText: $('alertText'), alertDismiss: $('alertDismiss'),

    verdictCard: $('verdictCard'), verdictMeta: $('verdictMeta'), verdictEyebrow: $('verdictEyebrow'),
    verdictLabel: $('verdictLabel'), verdictConfidenceWrap: $('verdictConfidenceWrap'),
    verdictConfidence: $('verdictConfidence'), verdictCaption: $('verdictCaption'),
    votePips: $('votePips'), probBars: $('probBars'),
    verdictWindow: $('verdictWindow'), verdictRaw: $('verdictRaw'),

    kpiTemp: $('kpiTemp'), kpiTempNote: $('kpiTempNote'),
    kpiRate: $('kpiRate'), kpiRateNote: $('kpiRateNote'),
    kpiTrans: $('kpiTrans'), kpiTransNote: $('kpiTransNote'),
    kpiPwm: $('kpiPwm'), kpiPwmNote: $('kpiPwmNote'), kpiMotorCard: $('kpiMotorCard'),

    accelChart: $('accelChart'), accelEmpty: $('accelEmpty'), accelSpan: $('accelSpan'),
    tabTime: $('tabTime'), tabFft: $('tabFft'), tabCwt: $('tabCwt'),
    timeWrap: $('timeWrap'), fftWrap: $('fftWrap'), cwtWrap: $('cwtWrap'),
    piezoTimeChart: $('piezoTimeChart'), piezoFftChart: $('piezoFftChart'), piezoCwtChart: $('piezoCwtChart'),
    piezoTimeEmpty: $('piezoTimeEmpty'), fftEmpty: $('fftEmpty'), cwtEmpty: $('cwtEmpty'),
    piezoLegend: $('piezoLegend'), fftLegend: $('fftLegend'), cwtLegend: $('cwtLegend'),
    timeFoot: $('timeFoot'), fftFoot: $('fftFoot'), cwtFoot: $('cwtFoot'),
    piezoSpan: $('piezoSpan'), cwtPeakSpan: $('cwtPeakSpan'),
    fftHighPct: $('fftHighPct'), fftLowPct: $('fftLowPct'), fftPeakHz: $('fftPeakHz'), fftMeta: $('fftMeta'),

    logList: $('logList'), logEmpty: $('logEmpty'), logCount: $('logCount'),
    clearLogBtn: $('clearLogBtn'), exportBtn: $('exportBtn'),

    footerModel: $('footerModel'), linkDot: $('linkDot'), linkText: $('linkText'),
  };

  const state = {
    classes: DEFAULT_CLASSES.slice(),
    modelLoaded: false,
    modelInfo: null,
    mode: 'live',
    pwm: 200,
    running: false,
    pendingAction: null,
    ports: [],
    datasets: {},
    status: 'idle',
    phase: 'idle',
    session: null,
    wasActive: false,
    seenSessionId: null,
    streaming: false,
    streamingLogged: false,
    lastLoggedLabel: null,
    lastPrediction: null,
    lastFft: null,
    lastCwt: null,
    lastKpi: null,
    lastTemp: null,
    lastStreamError: null,
    rateHz: 0,
    windowCount: 0,
    probRows: {},
    ws: null,
    wsConnected: false,
    wsRetry: 0,
    wsTimer: null,
    linkLogged: false,
    alert: null,
    logs: [],
    activeTab: 'time',
  };

  function setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  function fmtNum(value, decimals) {
    if (value === null || value === undefined || value === '') return '\u2014';
    const n = Number(value);
    if (!isFinite(n)) return '\u2014';
    return n.toFixed(decimals);
  }

  function getMeta(cls) {
    return CLASS_META[cls] || {
      label: String(cls).toUpperCase(),
      logText: String(cls).toUpperCase(),
      abbrev: String(cls).slice(0, 1).toUpperCase(),
      kind: 'other',
    };
  }

  function pad2(n) { return String(n).padStart(2, '0'); }
  function fmtClock(tMs) {
    const d = new Date(tMs);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function plainParts(parts) {
    return parts.map((p) => (typeof p === 'string' ? p : p.text)).join('');
  }

  function setAlert(message, kind, source) {
    state.alert = { message: message, kind: kind || 'error', source: source || 'api' };
    els.alertBar.hidden = false;
    els.alertBar.dataset.kind = state.alert.kind;
    els.alertText.textContent = message;
  }
  function hideAlert() {
    state.alert = null;
    els.alertBar.hidden = true;
    els.alertText.textContent = '';
  }
  function hideAlertIf(source) {
    if (state.alert && state.alert.source === source) hideAlert();
  }

  function setLink(on, text) {
    els.linkDot.classList.toggle('is-on', on === true);
    els.linkDot.classList.toggle('is-off', on === false);
    const label = text || (on ? 'Telemetry link live' : 'Telemetry link offline \u2014 reconnecting\u2026');
    els.linkText.textContent = label;
    els.linkText.parentElement.title = label;
  }

  function updateLogCount() {
    const n = state.logs.length;
    setText(els.logCount, n + (n === 1 ? ' EVENT' : ' EVENTS'));
  }

  function buildLogRow(entry) {
    const li = document.createElement('li');
    li.className = 'log-row';
    li.dataset.kind = entry.kind;

    const time = document.createElement('span');
    time.className = 'log-row__time';
    time.textContent = fmtClock(entry.t);

    const dot = document.createElement('span');
    dot.className = 'log-row__dot';
    dot.setAttribute('aria-hidden', 'true');

    const msg = document.createElement('span');
    msg.className = 'log-row__msg';
    for (const part of entry.parts) {
      if (part.cls) {
        const span = document.createElement('span');
        span.className = part.cls;
        span.textContent = part.text;
        msg.appendChild(span);
      } else {
        msg.appendChild(document.createTextNode(part.text));
      }
    }
    li.append(time, dot, msg);
    return li;
  }

  function addLog(kind, parts, tMs) {
    const t = (typeof tMs === 'number' && isFinite(tMs) && tMs > 0) ? tMs : Date.now();
    const list = Array.isArray(parts) ? parts : [parts];
    const entry = {
      t: t,
      kind: kind || 'info',
      parts: list.map((p) => (typeof p === 'string'
        ? { text: p, cls: '' }
        : { text: String(p.text), cls: p.cls || '' })),
    };
    state.logs.push(entry);
    if (state.logs.length > LOG_MAX) state.logs.splice(0, state.logs.length - LOG_MAX);

    const container = els.logList;
    const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 28;
    container.appendChild(buildLogRow(entry));
    while (container.children.length > LOG_MAX) container.removeChild(container.firstElementChild);
    els.logEmpty.hidden = true;
    updateLogCount();
    if (nearBottom) container.scrollTop = container.scrollHeight;
  }

  function clearLog() {
    state.logs = [];
    els.logList.textContent = '';
    updateLogCount();
    els.logEmpty.hidden = false;
  }

  async function fetchJSON(url, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || 8000);
    try {
      const res = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
      let data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      if (!res.ok) {
        const msg = data && typeof data.detail === 'string' ? data.detail : 'Request failed (' + res.status + ')';
        return { ok: false, error: msg, data: data };
      }
      return { ok: true, data: data };
    } catch (err) {
      const msg = err && err.name === 'AbortError' ? 'Request timed out.' : 'Cannot reach the dashboard server.';
      return { ok: false, error: msg };
    } finally {
      clearTimeout(timer);
    }
  }

  async function postJSON(url, body, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || 8000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
        signal: ctrl.signal,
      });
      let data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      if (!res.ok) {
        let msg = 'Request failed (' + res.status + ')';
        if (data) {
          if (typeof data.detail === 'string') msg = data.detail;
          else if (Array.isArray(data.detail) && data.detail.length) {
            msg = data.detail.map((d) => (d && d.msg ? d.msg : String(d))).join('; ');
          } else if (typeof data.error === 'string') msg = data.error;
        }
        return { ok: false, error: msg };
      }
      return { ok: true, data: data };
    } catch (err) {
      const msg = err && err.name === 'AbortError' ? 'Request timed out.' : 'Cannot reach the dashboard server.';
      return { ok: false, error: msg };
    } finally {
      clearTimeout(timer);
    }
  }

  PP.CLASS_META = CLASS_META;
  PP.DEFAULT_CLASSES = DEFAULT_CLASSES;
  PP.CHART = CHART;
  PP.WS_URL = WS_URL;
  PP.els = els;
  PP.state = state;
  PP.setText = setText;
  PP.fmtNum = fmtNum;
  PP.getMeta = getMeta;
  PP.fmtClock = fmtClock;
  PP.plainParts = plainParts;
  PP.setAlert = setAlert;
  PP.hideAlert = hideAlert;
  PP.hideAlertIf = hideAlertIf;
  PP.setLink = setLink;
  PP.addLog = addLog;
  PP.clearLog = clearLog;
  PP.fetchJSON = fetchJSON;
  PP.postJSON = postJSON;
})(window.PP);