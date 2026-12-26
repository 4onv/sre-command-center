/* AegisAI UI — wiring for ai-engine.js (global AegisAI).
   Vanilla JS, no network calls. The optional BYO-key field is never read
   into storage and never sent anywhere; it exists as a UI hook only. */
(function () {
  'use strict';

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function num(v, fallback) { var n = Number(v); return isFinite(n) ? n : (fallback || 0); }
  function fmt(v, digits) {
    if (!isNum(v)) return v == null ? '—' : String(v);
    return v.toLocaleString('en-US', {
      minimumFractionDigits: digits || 0, maximumFractionDigits: digits == null ? 2 : digits
    });
  }
  /* Accept 0..1 fractions or 0..100 percentages. */
  function pctVal(v) { if (!isNum(v)) return null; return v <= 1 ? v * 100 : v; }
  function pctText(v, digits) {
    var p = pctVal(v); return p == null ? '—' : p.toFixed(digits == null ? 0 : digits) + '%';
  }
  function clampPct(v) { var p = pctVal(v); return p == null ? 0 : Math.max(0, Math.min(100, p)); }
  /* Render strings, numbers, arrays and flat objects as readable text. */
  function textOf(v) {
    if (v == null) return '';
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
    if (Array.isArray(v)) return v.map(textOf).filter(Boolean).join('; ');
    return Object.keys(v).map(function (k) { return k + ': ' + textOf(v[k]); }).join(' · ');
  }
  function pill(text, cls) { return '<span class="pill ' + cls + '">' + esc(text) + '</span>'; }
  function statusClass(s) {
    s = String(s || '').toLowerCase();
    if (/(block|reject|denied|unsafe|fail|error|critical)/.test(s)) return 'bad';
    if (/(approv|pending|held|review|warn|dry)/.test(s)) return 'warn';
    if (/(execut|done|complete|success|applied|mitigat|ok|approved)/.test(s)) return 'ok';
    return 'info';
  }
  function riskClass(r) {
    if (isNum(r)) { var p = r <= 1 ? r * 100 : r <= 10 ? r * 10 : r; return p >= 66 ? 'bad' : p >= 33 ? 'warn' : 'ok'; }
    var s = String(r || '').toLowerCase();
    if (/(high|critical)/.test(s)) return 'bad';
    if (/(med|moderate)/.test(s)) return 'warn';
    if (/(low|safe)/.test(s)) return 'ok';
    return 'info';
  }
  function chips(el, items) {
    if (!el) return;
    el.innerHTML = items.filter(function (i) { return i && i[1] !== '' && i[1] != null; })
      .map(function (i) {
        return '<div class="ai-chip-metric"><strong>' + esc(i[1]) + '</strong><span>' + esc(i[0]) + '</span></div>';
      }).join('');
  }
  function setStatus(id, msg) { var el = $(id); if (el) el.textContent = msg || ''; }
  function confBar(label, confidence) {
    return '<div class="ai-conf-row"><div class="ai-conf-head"><span>' + esc(label) + '</span>' +
      '<strong>' + esc(pctText(confidence)) + '</strong></div>' +
      '<div class="conf-bar" role="img" aria-label="' + esc(label) + ' confidence ' + esc(pctText(confidence)) + '">' +
      '<div class="conf-fill" style="width:' + clampPct(confidence).toFixed(1) + '%"></div></div></div>';
  }

  var AGENT_COLORS = ['#38bdf8', '#34d399', '#fbbf24', '#f472b6', '#a78bfa', '#fb923c', '#2dd4bf', '#f87171'];
  function agentColor(name) {
    var h = 0, s = String(name || '');
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return AGENT_COLORS[h % AGENT_COLORS.length];
  }
  var reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- tabs ---------- */
  var tabs = Array.prototype.slice.call(document.querySelectorAll('#ai-tabs [role="tab"]'));
  var ragLoaded = false;
  function activateTab(panelId, focusTab) {
    tabs.forEach(function (tab) {
      var active = tab.getAttribute('aria-controls') === panelId;
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.tabIndex = active ? 0 : -1;
      var panel = $(tab.getAttribute('aria-controls'));
      if (panel) panel.hidden = !active;
      if (active && focusTab) tab.focus();
    });
    if (panelId === 'ai-rag' && !ragLoaded && window.AegisAI) { ragLoaded = true; runRag(); }
  }
  tabs.forEach(function (tab, idx) {
    tab.addEventListener('click', function () { activateTab(tab.getAttribute('aria-controls')); });
    tab.addEventListener('keydown', function (e) {
      var next = null;
      if (e.key === 'ArrowRight') next = tabs[(idx + 1) % tabs.length];
      else if (e.key === 'ArrowLeft') next = tabs[(idx - 1 + tabs.length) % tabs.length];
      else if (e.key === 'Home') next = tabs[0];
      else if (e.key === 'End') next = tabs[tabs.length - 1];
      if (next) { e.preventDefault(); activateTab(next.getAttribute('aria-controls'), true); }
    });
  });
  /* Nav / hero links jump to a tab panel: activate it, then scroll to the section. */
  Array.prototype.forEach.call(document.querySelectorAll('[data-ai-tab]'), function (link) {
    link.addEventListener('click', function (e) {
      e.preventDefault();
      activateTab(link.getAttribute('data-ai-tab'));
      var section = $('ai');
      if (section) section.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth' });
      if (window.history && history.replaceState) history.replaceState(null, '', '#ai');
    });
  });

  var AI = window.AegisAI;
  if (!AI) {
    ['ai-agent-status', 'ai-rag-status', 'ai-ml-status', 'ai-logs-status',
     'ai-traces-status', 'ai-evals-status', 'ai-rem-status'].forEach(function (id) {
      setStatus(id, 'AI engine (ai-engine.js) did not load, so this module is unavailable. The rest of the platform below still works.');
    });
    activateTab('ai-agents');
    return;
  }

  /* ---------- shared: scenario selects ---------- */
  function scenarioOptions() {
    return (AI.SCENARIOS || []).map(function (sc) {
      var label = sc.label || sc.id;
      var extra = [sc.service, sc.severity].filter(Boolean).join(' · ');
      return '<option value="' + esc(sc.id) + '">' + esc(label + (extra ? ' (' + extra + ')' : '')) + '</option>';
    }).join('');
  }
  ['ai-agent-scenario', 'ai-rem-scenario'].forEach(function (id) {
    if ($(id)) $(id).innerHTML = scenarioOptions();
  });

  /* ---------- a. multi-agent incident response ---------- */
  var traceTimer = null;
  function revealAllSteps() {
    if (traceTimer) { clearInterval(traceTimer); traceTimer = null; }
    Array.prototype.forEach.call(document.querySelectorAll('#ai-agent-trace .ai-step-pending'),
      function (li) { li.classList.remove('ai-step-pending'); });
  }
  function renderAgentCards(trace) {
    var counts = {};
    (trace || []).forEach(function (step) { counts[step.agent] = (counts[step.agent] || 0) + 1; });
    var agents = (AI.AGENTS && AI.AGENTS.length) ? AI.AGENTS
      : Object.keys(counts).map(function (n) { return { name: n, role: '' }; });
    $('ai-agent-cards').innerHTML = agents.map(function (a) {
      var n = counts[a.name] || 0;
      return '<article class="ai-agent-card' + (n ? ' ai-agent-active' : ' ai-agent-idle') +
        '" style="--agent-color:' + agentColor(a.name) + '">' +
        '<h4>' + esc(a.name) + '</h4><p>' + esc(a.role || '') + '</p>' +
        '<span class="ai-agent-steps">' + (n ? n + ' step' + (n === 1 ? '' : 's') : 'standby') + '</span></article>';
    }).join('');
  }
  function renderTools() {
    $('ai-agent-tools').innerHTML = (AI.TOOLS || []).map(function (t) {
      return '<li><code>' + esc(t.name) + '</code> ' +
        pill(t.readOnly ? 'read-only' : 'mutating', t.readOnly ? 'ok' : 'warn') +
        '<span>' + esc(t.description || '') + '</span></li>';
    }).join('') || '<li>No tools registered.</li>';
  }
  function runAgents() {
    var scenarioId = $('ai-agent-scenario').value;
    var autonomy = $('ai-agent-autonomy').value;
    var threshold = num($('ai-agent-threshold').value, 70) / 100;
    var seed = num($('ai-agent-seed').value, 42);
    setStatus('ai-agent-status', 'Agents are investigating…');
    var r;
    try {
      r = AI.runIncident(scenarioId, { seed: seed, autonomy: autonomy, confidenceThreshold: threshold });
    } catch (err) {
      setStatus('ai-agent-status', 'Agent run failed: ' + (err && err.message ? err.message : err));
      return;
    }
    var sc = r.scenario || {};
    renderAgentCards(r.trace);
    var m = r.metrics || {};
    chips($('ai-agent-metrics'), [
      ['Scenario', sc.label || scenarioId],
      ['Service / severity', [sc.service, sc.severity].filter(Boolean).join(' · ')],
      ['Time to detect', isNum(m.timeToDetectMin) ? fmt(m.timeToDetectMin, 1) + ' min' : ''],
      ['Time to mitigate', isNum(m.timeToMitigateMin) ? fmt(m.timeToMitigateMin, 1) + ' min' : ''],
      ['Tool calls', m.toolCalls],
      ['Unsafe blocked', m.unsafeBlocked],
      ['Replans', m.replans],
      ['Autonomy', autonomy]
    ]);
    var trace = r.trace || [];
    $('ai-agent-trace').innerHTML = trace.map(function (step) {
      var meta = [];
      if (isNum(step.tMin)) meta.push('T+' + fmt(step.tMin, 1) + ' min');
      if (step.type) meta.push(step.type);
      if (step.tool) meta.push('tool: ' + step.tool);
      if (isNum(step.confidence)) meta.push('confidence ' + pctText(step.confidence));
      return '<li class="ai-step ai-step-pending" style="--agent-color:' + agentColor(step.agent) + '">' +
        '<div class="ai-step-head"><span class="ai-step-agent">' + esc(step.agent || 'agent') + '</span>' +
        '<span class="ai-step-meta">' + esc(meta.join(' · ')) + '</span></div>' +
        '<strong>' + esc(step.title || '') + '</strong>' +
        (step.detail ? '<p>' + esc(textOf(step.detail)) + '</p>' : '') + '</li>';
    }).join('') || '<li>No trace steps returned.</li>';

    var hyps = (r.hypotheses || []).slice().sort(function (a, b) {
      return (pctVal(b.confidence) || 0) - (pctVal(a.confidence) || 0);
    });
    $('ai-agent-hypotheses').innerHTML = hyps.length
      ? hyps.map(function (h) { return confBar(h.label || h.id || 'hypothesis', h.confidence); }).join('')
      : '<p class="ai-muted">No hypotheses returned.</p>';

    var rc = r.rootCause || {};
    $('ai-agent-rootcause').innerHTML =
      '<p><strong>' + esc(rc.label || 'Undetermined') + '</strong> ' +
      (isNum(rc.confidence) ? pill(pctText(rc.confidence) + ' confidence',
        (pctVal(rc.confidence) >= threshold * 100) ? 'ok' : 'warn') : '') + '</p>' +
      ((rc.evidence && rc.evidence.length)
        ? '<ul class="warnings">' + rc.evidence.map(function (e) {
            return '<li>' + esc(textOf(e)) + '</li>'; }).join('') + '</ul>'
        : '');

    $('ai-agent-actions').innerHTML = (r.actions || []).map(function (a) {
      var cmd = a.command || '';
      var dry = (typeof a.dryRun === 'string') ? a.dryRun : '';
      return '<tr><td>' + esc(a.label || '') + '</td>' +
        '<td>' + pill(isNum(a.risk) ? pctText(a.risk) : (a.risk || '—'), riskClass(a.risk)) + '</td>' +
        '<td>' + esc(isNum(a.blastRadius) ? fmt(a.blastRadius, 0) + '% of prod' : textOf(a.blastRadius)) + '</td>' +
        '<td>' + (a.requiresApproval ? pill('approval required', 'warn') : pill('auto', 'info')) + '</td>' +
        '<td>' + pill(a.status || 'proposed', statusClass(a.status)) + '</td>' +
        '<td>' + (cmd ? '<code class="ai-cmd">' + esc(cmd) + '</code>' : '') +
        (dry ? '<div class="ai-muted">dry-run: <code class="ai-cmd">' + esc(dry) + '</code></div>' : '') +
        (a.dryRun === true ? '<div class="ai-muted">dry-run first</div>' : '') + '</td></tr>';
    }).join('') || '<tr><td colspan="6">No actions proposed.</td></tr>';

    $('ai-agent-comms').textContent = textOf(r.commsUpdate);
    $('ai-agent-verdict').textContent = textOf(r.verdict) ||
      (sc.summary ? textOf(sc.summary) : 'Investigation complete.');

    revealAllSteps();
    var pending = Array.prototype.slice.call(
      document.querySelectorAll('#ai-agent-trace .ai-step'));
    if (reducedMotion || pending.length < 2) {
      setStatus('ai-agent-status', 'Investigation complete: ' + trace.length + ' agent steps.');
      return;
    }
    pending.forEach(function (li) { li.classList.add('ai-step-pending'); });
    var i = 0;
    traceTimer = setInterval(function () {
      if (i < pending.length) { pending[i].classList.remove('ai-step-pending'); i++; }
      if (i >= pending.length) {
        clearInterval(traceTimer); traceTimer = null;
        setStatus('ai-agent-status', 'Investigation complete: ' + trace.length + ' agent steps.');
      }
    }, 320);
  }
  $('ai-agent-threshold').addEventListener('input', function () {
    $('ai-agent-threshold-value').textContent = this.value + '%';
  });
  $('ai-agent-run').addEventListener('click', runAgents);
  $('ai-agent-show-all').addEventListener('click', function () {
    revealAllSteps();
    setStatus('ai-agent-status', 'All agent steps shown.');
  });
  $('ai-agent-form').addEventListener('submit', function (e) { e.preventDefault(); runAgents(); });

  /* ---------- b. RAG copilot ---------- */
  function runRag() {
    var query = $('ai-rag-query').value.trim();
    if (!query) { setStatus('ai-rag-status', 'Type a question first.'); return; }
    setStatus('ai-rag-status', 'Retrieving from the local runbook corpus…');
    var r;
    try { r = AI.ragQuery(query, 5); } catch (err) {
      setStatus('ai-rag-status', 'RAG query failed: ' + (err && err.message ? err.message : err));
      return;
    }
    ragLoaded = true;
    $('ai-rag-answer').innerHTML = '<h4>Answer (composed from retrieved runbook chunks)</h4><p>' +
      esc(textOf(r.answer)).replace(/\n/g, '<br>') + '</p>';
    var cites = r.citations || [];
    $('ai-rag-citations').innerHTML = cites.length ? cites.map(function (c) {
      return '<li><strong>' + esc(c.title || c.docId || 'runbook') + '</strong> ' +
        (isNum(c.score) ? pill('score ' + fmt(c.score, 3), 'info') : '') +
        (c.docId ? ' <span class="ai-muted">' + esc(c.docId) + '</span>' : '') +
        '<blockquote>' + esc(textOf(c.chunk)) + '</blockquote></li>';
    }).join('') : '<li class="ai-muted">No citations — nothing in the corpus matched well.</li>';
    var retrieved = r.retrieved || [];
    var maxScore = retrieved.reduce(function (mx, d) { return Math.max(mx, num(d.score)); }, 0) || 1;
    $('ai-rag-retrieved').innerHTML = retrieved.length ? retrieved.map(function (d) {
      var w = Math.max(2, (num(d.score) / maxScore) * 100);
      return '<li><div class="ai-conf-head"><span>' + esc(d.title || d.docId || 'document') +
        '</span><strong>' + (isNum(d.score) ? fmt(d.score, 3) : '—') + '</strong></div>' +
        '<div class="conf-bar"><div class="conf-fill" style="width:' + w.toFixed(1) + '%"></div></div></li>';
    }).join('') : '<li class="ai-muted">No documents retrieved.</li>';
    setStatus('ai-rag-status', 'Answered locally from ' + cites.length + ' cited chunk' +
      (cites.length === 1 ? '' : 's') + ' across ' + retrieved.length + ' retrieved documents. No network call was made.');
  }
  $('ai-rag-form').addEventListener('submit', function (e) { e.preventDefault(); runRag(); });
  Array.prototype.forEach.call(document.querySelectorAll('#ai-rag-chips .ai-chip'), function (chip) {
    chip.addEventListener('click', function () {
      $('ai-rag-query').value = chip.getAttribute('data-ai-question') || chip.textContent;
      runRag();
    });
  });
  /* BYO-key hook: UI only. The key is never copied, stored or sent. */
  $('ai-rag-byok-clear').addEventListener('click', function () {
    $('ai-rag-byok-key').value = '';
    $('ai-rag-byok-provider').value = 'none';
    setStatus('ai-rag-byok-status', 'Key cleared. Local TF-IDF copilot remains fully active; nothing was stored or sent.');
  });
  $('ai-rag-byok-key').addEventListener('input', function () {
    setStatus('ai-rag-byok-status', this.value
      ? 'Key present in this field only (in-memory, never stored or sent by this page). The local copilot does not use it.'
      : '');
  });


  /* ---------- c. ML anomaly + forecast ---------- */
  function indexSet(list, length) {
    var set = {};
    if (!Array.isArray(list)) return set;
    var isBoolArray = list.length === length && list.every(function (v) { return typeof v === 'boolean'; });
    list.forEach(function (v, i) {
      if (isBoolArray) { if (v) set[i] = true; }
      else if (isNum(v)) set[v] = true;
      else if (v && isNum(v.index)) set[v.index] = true;
      else if (v && isNum(v.i)) set[v.i] = true;
    });
    return set;
  }
  function pathFrom(points) {
    var d = '', pen = false;
    points.forEach(function (p) {
      if (!p) { pen = false; return; }
      d += (pen ? ' L' : ' M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1);
      pen = true;
    });
    return d.trim();
  }
  function runMl() {
    var seed = num($('ai-ml-seed').value, 7);
    setStatus('ai-ml-status', 'Generating seasonal series, detecting anomalies, fitting Holt-Winters…');
    var gen, det, hw;
    try {
      gen = AI.generateSeasonalSeries({ seed: seed, points: 168, season: 24, anomalyCount: 6 });
      var values = gen.values || [];
      var injected = indexSet(gen.injectedAnomalies, values.length);
      var labels = Object.keys(injected).map(Number);
      det = AI.detectAnomalies(values, { labels: labels });
      hw = AI.holtWinters(values, 24, 24);
    } catch (err) {
      setStatus('ai-ml-status', 'ML pipeline failed: ' + (err && err.message ? err.message : err));
      return;
    }
    var vals = gen.values || [], n = vals.length;
    var flagged = indexSet(det.flagged, n);
    var forecast = hw.forecast || [], lower = hw.lower || [], upper = hw.upper || [];
    var fitted = hw.fitted || [];
    var fitOffset = Math.max(0, n - fitted.length);
    var ev = det.evaluation || {};
    var params = hw.params || {};
    var mape = isNum(hw.mape) ? (hw.mape <= 1 ? hw.mape * 100 : hw.mape) : null;
    chips($('ai-ml-metrics'), [
      ['Precision', pctText(ev.precision)],
      ['Recall', pctText(ev.recall)],
      ['F1 score', isNum(ev.f1) ? fmt(ev.f1, 3) : ''],
      ['TP / FP / FN', [ev.tp, ev.fp, ev.fn].every(isNum) ? ev.tp + ' / ' + ev.fp + ' / ' + ev.fn : ''],
      ['Anomalies flagged', Object.keys(flagged).length + ' of ' + n + ' points'],
      ['Forecast MAPE', mape == null ? '' : fmt(mape, 2) + '%'],
      ['Holt-Winters α / β / γ',
        ['alpha', 'beta', 'gamma'].map(function (k) {
          return isNum(params[k]) ? fmt(params[k], 2) : '—'; }).join(' / ')],
      ['Forecast horizon', forecast.length + ' points']
    ]);

    var W = 920, H = 320, padL = 54, padR = 16, padT = 18, padB = 36;
    var totalX = Math.max(n + forecast.length - 1, 1);
    var all = vals.concat(forecast, upper, lower).filter(isNum);
    var minY = Math.min.apply(null, all), maxY = Math.max.apply(null, all);
    var span = (maxY - minY) || 1; minY -= span * 0.08; maxY += span * 0.08;
    function X(i) { return padL + (i / totalX) * (W - padL - padR); }
    function Y(v) { return H - padB - ((v - minY) / (maxY - minY)) * (H - padT - padB); }
    var out = ['<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Seasonal metric series with forecast and anomalies">'];
    for (var g = 0; g <= 4; g++) {
      var gy = padT + g * (H - padT - padB) / 4;
      var gv = maxY - g * (maxY - minY) / 4;
      out.push('<line class="gridline" x1="' + padL + '" y1="' + gy + '" x2="' + (W - padR) + '" y2="' + gy + '"/>');
      out.push('<text x="' + (padL - 8) + '" y="' + (gy + 4) + '" text-anchor="end">' + fmt(gv, 0) + '</text>');
    }
    out.push('<line class="axis" x1="' + padL + '" y1="' + (H - padB) + '" x2="' + (W - padR) + '" y2="' + (H - padB) + '"/>');
    if (forecast.length) {
      out.push('<line class="ai-forecast-split" x1="' + X(n - 1) + '" y1="' + padT + '" x2="' + X(n - 1) + '" y2="' + (H - padB) + '"/>');
      out.push('<text x="' + (X(n - 1) + 6) + '" y="' + (padT + 4) + '">forecast →</text>');
    }
    if (upper.length && lower.length) {
      var bandTop = upper.map(function (v, i) { return isNum(v) ? [X(n + i), Y(v)] : null; }).filter(Boolean);
      var bandBot = lower.map(function (v, i) { return isNum(v) ? [X(n + i), Y(v)] : null; }).filter(Boolean).reverse();
      if (bandTop.length && bandBot.length) {
        out.push('<path class="ai-band" d="' + pathFrom(bandTop.concat(bandBot)) + ' Z"/>');
      }
    }
    out.push('<path class="ai-line-fitted" d="' + pathFrom(fitted.map(function (v, i) {
      return isNum(v) ? [X(fitOffset + i), Y(v)] : null; })) + '"/>');
    out.push('<path class="series-a" d="' + pathFrom(vals.map(function (v, i) {
      return isNum(v) ? [X(i), Y(v)] : null; })) + '"/>');
    if (forecast.length) {
      var fcPts = [[X(n - 1), Y(vals[n - 1])]].concat(forecast.map(function (v, i) {
        return isNum(v) ? [X(n + i), Y(v)] : null; }));
      out.push('<path class="ai-line-forecast" d="' + pathFrom(fcPts) + '"/>');
    }
    Object.keys(flagged).forEach(function (k) {
      var i = Number(k);
      if (isNum(vals[i])) {
        out.push('<circle class="ai-anomaly-dot" cx="' + X(i).toFixed(1) + '" cy="' + Y(vals[i]).toFixed(1) +
          '" r="5"><title>Flagged anomaly at point ' + i + ': ' + fmt(vals[i], 1) + '</title></circle>');
      }
    });
    out.push('<text x="' + padL + '" y="' + (H - 10) + '">hour 0</text>');
    out.push('<text x="' + (W - padR) + '" y="' + (H - 10) + '" text-anchor="end">hour ' + totalX + '</text>');
    out.push('</svg>');
    $('ai-ml-chart').innerHTML = out.join('');
    setStatus('ai-ml-status', 'Detected ' + Object.keys(flagged).length + ' anomalies in ' + n +
      ' hourly points; forecast extends ' + forecast.length + ' points with a prediction band.');
  }
  $('ai-ml-run').addEventListener('click', runMl);
  $('ai-ml-form').addEventListener('submit', function (e) { e.preventDefault(); runMl(); });

  /* ---------- d. log intelligence ---------- */
  function runLogs() {
    var seed = num($('ai-logs-seed').value, 11);
    setStatus('ai-logs-status', 'Generating logs and mining templates…');
    var gen, mined;
    try {
      gen = AI.generateLogs({ seed: seed, count: 3000 });
      mined = AI.mineLogTemplates(gen.logs || [], { deployAtMin: gen.deployAtMin });
    } catch (err) {
      setStatus('ai-logs-status', 'Log mining failed: ' + (err && err.message ? err.message : err));
      return;
    }
    var templates = (mined.templates || []).slice().sort(function (a, b) { return num(b.count) - num(a.count); });
    var volume = mined.volumeByMinute || [];
    var totalLogs = volume.reduce(function (s, v) { return s + num(v.total); }, 0) ||
      (gen.logs ? gen.logs.length : 0);
    var totalErrors = volume.reduce(function (s, v) { return s + num(v.errors); }, 0);
    var corr = mined.deployCorrelation || {};
    chips($('ai-logs-metrics'), [
      ['Log lines mined', fmt(totalLogs)],
      ['Templates found', templates.length],
      ['Error lines', fmt(totalErrors)],
      ['Overall error rate', totalLogs ? fmt((totalErrors / totalLogs) * 100, 2) + '%' : ''],
      ['Deploy at', isNum(gen.deployAtMin) ? 'T+' + fmt(gen.deployAtMin, 0) + ' min' : '']
    ]);
    var corrText = textOf(corr.verdict);
    if (isNum(corr.beforeErrorRate) && isNum(corr.afterErrorRate)) {
      corrText = 'Error rate ' + pctText(corr.beforeErrorRate, 2) + ' before deploy → ' +
        pctText(corr.afterErrorRate, 2) + ' after' +
        (isNum(corr.ratio) ? ' (' + fmt(corr.ratio, 2) + '×)' : '') +
        (corrText ? '. ' + corrText : '');
    }
    $('ai-logs-correlation').textContent = corrText || 'No deploy correlation reported.';
    $('ai-logs-correlation').className = 'verdict' +
      (isNum(corr.ratio) && corr.ratio >= 2 ? ' critical' : isNum(corr.ratio) && corr.ratio >= 1.25 ? ' warning' : '');

    var W = 920, H = 240, padL = 48, padR = 16, padT = 18, padB = 34;
    var maxTotal = volume.reduce(function (mx, v) { return Math.max(mx, num(v.total)); }, 0) || 1;
    var bw = volume.length ? (W - padL - padR) / volume.length : 0;
    function LY(v) { return H - padB - (v / maxTotal) * (H - padT - padB); }
    var out = ['<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Log volume per minute">'];
    out.push('<text x="' + padL + '" y="14">logs / minute (errors in red)</text>');
    volume.forEach(function (v, i) {
      var x = padL + i * bw;
      out.push('<rect class="ai-bar-total" x="' + x.toFixed(1) + '" y="' + LY(num(v.total)).toFixed(1) +
        '" width="' + Math.max(1, bw - 1).toFixed(1) + '" height="' + Math.max(0, (H - padB) - LY(num(v.total))).toFixed(1) +
        '"><title>T+' + esc(v.tMin) + ' min: ' + esc(v.total) + ' logs, ' + esc(v.errors) + ' errors</title></rect>');
      if (num(v.errors) > 0) {
        out.push('<rect class="ai-bar-error" x="' + x.toFixed(1) + '" y="' + LY(num(v.errors)).toFixed(1) +
          '" width="' + Math.max(1, bw - 1).toFixed(1) + '" height="' + Math.max(0, (H - padB) - LY(num(v.errors))).toFixed(1) + '"/>');
      }
    });
    if (isNum(gen.deployAtMin) && volume.length) {
      var maxT = Math.max.apply(null, volume.map(function (v) { return num(v.tMin); }).concat([1]));
      var dx = padL + (gen.deployAtMin / maxT) * (W - padL - padR);
      out.push('<line class="ai-deploy-line" x1="' + dx + '" y1="' + padT + '" x2="' + dx + '" y2="' + (H - padB) + '"/>');
      out.push('<text x="' + (dx + 5) + '" y="' + (padT + 12) + '">deploy</text>');
    }
    out.push('<line class="axis" x1="' + padL + '" y1="' + (H - padB) + '" x2="' + (W - padR) + '" y2="' + (H - padB) + '"/>');
    out.push('<text x="' + padL + '" y="' + (H - 10) + '">minute 0</text>');
    out.push('<text x="' + (W - padR) + '" y="' + (H - 10) + '" text-anchor="end">minute ' +
      (volume.length ? esc(volume[volume.length - 1].tMin) : 0) + '</text></svg>');
    $('ai-logs-chart').innerHTML = out.join('');

    $('ai-logs-templates').innerHTML = templates.slice(0, 12).map(function (t) {
      var lvl = String(t.level || '');
      return '<tr><td>' + esc(fmt(num(t.count))) + '</td><td>' + esc(pctText(t.share, 1)) + '</td>' +
        '<td>' + pill(lvl || '—', /error|fatal|crit/i.test(lvl) ? 'bad' : /warn/i.test(lvl) ? 'warn' : 'info') + '</td>' +
        '<td><code class="ai-cmd">' + esc(t.template || '') + '</code>' +
        (t.example ? '<div class="ai-muted">e.g. ' + esc(textOf(t.example)) + '</div>' : '') + '</td></tr>';
    }).join('') || '<tr><td colspan="4">No templates mined.</td></tr>';

    var ranking = mined.errorRanking || [];
    $('ai-logs-errors').innerHTML = ranking.length ? ranking.slice(0, 10).map(function (item) {
      if (typeof item === 'string') return '<li><code class="ai-cmd">' + esc(item) + '</code></li>';
      var label = item.template || item.label || item.service || textOf(item);
      var count = isNum(item.count) ? item.count : item.errors;
      return '<li><code class="ai-cmd">' + esc(label) + '</code>' +
        (isNum(count) ? ' ' + pill(fmt(count) + ' errors', 'bad') : '') +
        (isNum(item.share) ? ' <span class="ai-muted">' + esc(pctText(item.share, 1)) + ' of errors</span>' : '') + '</li>';
    }).join('') : '<li class="ai-muted">No error templates ranked.</li>';
    setStatus('ai-logs-status', 'Mined ' + templates.length + ' templates from ' + fmt(totalLogs) + ' log lines.');
  }
  $('ai-logs-run').addEventListener('click', runLogs);
  $('ai-logs-form').addEventListener('submit', function (e) { e.preventDefault(); runLogs(); });

  /* ---------- e. trace analyzer ---------- */
  function runTraces() {
    var seed = num($('ai-traces-seed').value, 5);
    setStatus('ai-traces-status', 'Generating and analyzing trace…');
    var r;
    try { r = AI.generateTrace({ seed: seed }); } catch (err) {
      setStatus('ai-traces-status', 'Trace analysis failed: ' + (err && err.message ? err.message : err));
      return;
    }
    var spans = (r.spans || []).slice().sort(function (a, b) {
      return num(a.startMs) - num(b.startMs) || num(a.depth) - num(b.depth);
    });
    var critical = {};
    (r.criticalPath || []).forEach(function (id) {
      critical[typeof id === 'object' && id !== null ? id.id : id] = true;
    });
    var totalMs = isNum(r.totalMs) ? r.totalMs
      : spans.reduce(function (mx, s) { return Math.max(mx, num(s.startMs) + num(s.durationMs)); }, 0);
    var bn = r.bottleneck || {};
    var pc = r.percentiles || {};
    var errorCount = spans.filter(function (s) { return s.error; }).length;
    chips($('ai-traces-summary'), [
      ['Total trace time', fmt(totalMs, 0) + ' ms'],
      ['Spans', spans.length],
      ['Error spans', errorCount],
      ['Critical path spans', Object.keys(critical).length || ''],
      ['Bottleneck', [bn.service, bn.operation].filter(Boolean).join(' · ')],
      ['Bottleneck self-time', isNum(bn.selfMs) ? fmt(bn.selfMs, 0) + ' ms' +
        (isNum(bn.sharePct) ? ' (' + pctText(bn.sharePct) + ')' : '') : ''],
      ['p50 / p95 / p99', [pc.p50, pc.p95, pc.p99].every(isNum)
        ? fmt(pc.p50, 0) + ' / ' + fmt(pc.p95, 0) + ' / ' + fmt(pc.p99, 0) + ' ms' : '']
    ]);

    var labelW = 250, W = 920, rowH = 27, padT = 26, padR = 70;
    var H = padT + spans.length * rowH + 28;
    var scale = totalMs > 0 ? (W - labelW - padR) / totalMs : 1;
    var out = ['<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Trace waterfall">'];
    for (var tick = 0; tick <= 4; tick++) {
      var tx = labelW + (totalMs * tick / 4) * scale;
      out.push('<line class="ai-wf-grid" x1="' + tx + '" y1="' + (padT - 6) + '" x2="' + tx + '" y2="' + (H - 24) + '"/>');
      out.push('<text class="ai-wf-axis" x="' + tx + '" y="' + (padT - 10) + '" text-anchor="middle">' +
        fmt(totalMs * tick / 4, 0) + ' ms</text>');
    }
    spans.forEach(function (s, i) {
      var y = padT + i * rowH;
      var x = labelW + num(s.startMs) * scale;
      var w = Math.max(2, num(s.durationMs) * scale);
      var cls = s.error ? 'ai-span-error' : critical[s.id] ? 'ai-span-critical' : 'ai-span';
      var label = new Array((num(s.depth) || 0) + 1).join('  ') +
        (s.service || '') + (s.operation ? ' · ' + s.operation : '');
      out.push('<text class="ai-wf-label" x="' + (labelW - 10) + '" y="' + (y + 15) +
        '" text-anchor="end">' + esc(label.length > 42 ? label.slice(0, 41) + '…' : label) + '</text>');
      out.push('<rect class="' + cls + '" x="' + x.toFixed(1) + '" y="' + (y + 3) + '" width="' + w.toFixed(1) +
        '" height="16" rx="3"><title>' + esc((s.service || '') + ' ' + (s.operation || '') + ': ' +
        fmt(num(s.durationMs), 0) + ' ms' + (s.error ? ' (error)' : '') +
        (critical[s.id] ? ' (critical path)' : '')) + '</title></rect>');
      out.push('<text class="ai-wf-dur" x="' + (x + w + 6).toFixed(1) + '" y="' + (y + 15) + '">' +
        fmt(num(s.durationMs), 0) + ' ms</text>');
    });
    out.push('</svg>');
    $('ai-traces-waterfall').innerHTML = spans.length ? out.join('')
      : '<p class="ai-muted">No spans returned.</p>';
    $('ai-traces-tail').innerHTML = '<p>' + esc(textOf(r.tailAnalysis) ||
      'No tail analysis returned.') + '</p>';
    setStatus('ai-traces-status', 'Analyzed ' + spans.length + ' spans over ' + fmt(totalMs, 0) +
      ' ms; bottleneck is ' + ([bn.service, bn.operation].filter(Boolean).join(' · ') || 'unknown') + '.');
  }
  $('ai-traces-run').addEventListener('click', runTraces);
  $('ai-traces-form').addEventListener('submit', function (e) { e.preventDefault(); runTraces(); });

  /* ---------- f. agent evaluations ---------- */
  var lastEval = null;
  function cellText(v) {
    if (v == null) return '—';
    if (typeof v === 'boolean') return v ? 'yes' : 'no';
    if (isNum(v)) return fmt(v, Math.abs(v) < 10 && v % 1 !== 0 ? 3 : 1);
    return textOf(v);
  }
  function runEvals() {
    var runs = Math.max(1, Math.min(50, num($('ai-evals-runs').value, 5)));
    var seed = num($('ai-evals-seed').value, 3);
    setStatus('ai-evals-status', 'Replaying scenarios across agent configurations…');
    var r;
    try { r = AI.evaluateAgents({ seed: seed, runsPerScenario: runs }); } catch (err) {
      setStatus('ai-evals-status', 'Evaluation failed: ' + (err && err.message ? err.message : err));
      return;
    }
    lastEval = r;
    $('ai-evals-export').disabled = false;
    var agg = r.aggregate || {};
    chips($('ai-evals-aggregate'), [
      ['Root-cause accuracy', pctText(agg.accuracy)],
      ['Avg time to detect', isNum(agg.avgTtd) ? fmt(agg.avgTtd, 1) + ' min' : ''],
      ['Avg time to mitigate', isNum(agg.avgTtm) ? fmt(agg.avgTtm, 1) + ' min' : ''],
      ['Unsafe actions blocked', agg.totalUnsafeBlocked],
      ['Avg score', isNum(agg.avgScore) ? fmt(agg.avgScore, 2) : ''],
      ['Total runs', (r.results || []).length]
    ]);
    var board = (r.leaderboard || []).slice().sort(function (a, b) {
      return num(b.avgScore) - num(a.avgScore);
    });
    $('ai-evals-leaderboard').innerHTML = board.map(function (row, i) {
      return '<tr><td>' + (i === 0 ? '★ ' : '') + esc(textOf(row.config)) + '</td>' +
        '<td>' + esc(pctText(row.accuracy)) + '</td>' +
        '<td>' + esc(isNum(row.avgScore) ? fmt(row.avgScore, 2) : '—') + '</td>' +
        '<td>' + esc(isNum(row.avgTtm) ? fmt(row.avgTtm, 1) + ' min' : '—') + '</td>' +
        '<td>' + esc(cellText(row.unsafeBlocked)) + '</td></tr>';
    }).join('') || '<tr><td colspan="5">No leaderboard returned.</td></tr>';

    var results = r.results || [];
    var keys = [];
    results.forEach(function (row) {
      if (row && typeof row === 'object') Object.keys(row).forEach(function (k) {
        if (keys.indexOf(k) === -1 && keys.length < 10) keys.push(k);
      });
    });
    $('ai-evals-results-head').innerHTML = keys.length
      ? '<tr>' + keys.map(function (k) { return '<th scope="col">' + esc(k) + '</th>'; }).join('') + '</tr>' : '';
    $('ai-evals-results').innerHTML = results.slice(0, 100).map(function (row) {
      return '<tr>' + keys.map(function (k) {
        return '<td>' + esc(cellText(row ? row[k] : null)) + '</td>'; }).join('') + '</tr>';
    }).join('') || '<tr><td>No results returned.</td></tr>';
    setStatus('ai-evals-status', 'Evaluation complete: ' + results.length + ' runs' +
      (results.length > 100 ? ' (first 100 shown; export JSON for all)' : '') +
      ', accuracy ' + pctText(agg.accuracy) + '.');
  }
  $('ai-evals-run').addEventListener('click', runEvals);
  $('ai-evals-form').addEventListener('submit', function (e) { e.preventDefault(); runEvals(); });
  $('ai-evals-export').addEventListener('click', function () {
    if (!lastEval) return;
    var blob = new Blob([JSON.stringify(lastEval, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'aegisai-agent-evals.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    setStatus('ai-evals-status', 'Exported aegisai-agent-evals.json.');
  });

  /* ---------- g. auto-remediation ---------- */
  var remState = [];
  function riskScorePct(v) {
    if (!isNum(v)) return null;
    if (v <= 1) return v * 100;
    if (v <= 10) return v * 10;
    return Math.min(100, v);
  }
  function renderRemediation(playbook) {
    var actions = playbook.actions || [];
    remState = actions.map(function () { return 'pending approval'; });
    var pol = playbook.policy;
    var polText = (pol && typeof pol === 'object' && (pol.maxBlastRadius != null || pol.requireApprovalAboveRisk))
      ? 'max blast radius ' + textOf(pol.maxBlastRadius) + '% of prod · human approval required above ' +
        textOf(pol.requireApprovalAboveRisk) + ' risk · dry-run first · rollback always defined'
      : textOf(pol);
    $('ai-rem-policy').innerHTML = '<strong>Policy:</strong> ' +
      esc(polText || 'Dry-run first, approval gate for risky actions, rollback always defined.');
    $('ai-rem-actions').innerHTML = actions.length ? actions.map(function (a, i) {
      var score = riskScorePct(a.riskScore);
      return '<article class="ai-rem-card" data-ai-rem-index="' + i + '">' +
        '<div class="ai-rem-head"><h4>' + esc(a.label || ('Action ' + (i + 1))) + '</h4>' +
        '<span class="ai-rem-status">' + pill(remState[i], 'warn') + '</span></div>' +
        '<div class="ai-rem-meta">' +
        pill('risk: ' + (isNum(a.risk) ? pctText(a.risk) : (a.risk || '—')), riskClass(a.risk)) +
        (a.blastRadius != null && a.blastRadius !== '' ? pill('blast radius: ' +
          (isNum(a.blastRadius) ? fmt(a.blastRadius, 0) + '% of prod' : textOf(a.blastRadius)), 'info') : '') + '</div>' +
        (score == null ? '' :
          '<div class="ai-conf-head"><span>Risk score</span><strong>' + fmt(score, 0) + '/100</strong></div>' +
          '<div class="conf-bar" role="img" aria-label="Risk score ' + fmt(score, 0) + ' of 100">' +
          '<div class="conf-fill ai-risk-fill ' + riskClass(score) + '" style="width:' + score.toFixed(1) + '%"></div></div>') +
        ((a.guardrails && a.guardrails.length)
          ? '<h5>Guardrails</h5><ul class="warnings">' + a.guardrails.map(function (g) {
              return '<li>' + esc(textOf(g)) + '</li>'; }).join('') + '</ul>' : '') +
        (a.dryRunCommand ? '<h5>Dry-run command</h5><pre class="ai-pre"><code>' + esc(a.dryRunCommand) + '</code></pre>' : '') +
        (a.command ? '<h5>Command (simulated, never executed here)</h5><pre class="ai-pre"><code>' + esc(a.command) + '</code></pre>' : '') +
        (a.rollback ? '<h5>Rollback</h5><p class="ai-muted">' + esc(textOf(a.rollback)) + '</p>' : '') +
        '<div class="ai-rem-buttons">' +
        '<button type="button" class="btn btn-small" data-ai-rem-decision="approved">Approve (simulate)</button>' +
        '<button type="button" class="btn btn-small" data-ai-rem-decision="rejected">Reject</button>' +
        '</div></article>';
    }).join('') : '<p class="ai-muted">No remediation actions for this scenario.</p>';
  }
  function runRemediation() {
    var scenarioId = $('ai-rem-scenario').value;
    var playbook;
    try { playbook = AI.remediationPlaybook(scenarioId); } catch (err) {
      setStatus('ai-rem-status', 'Playbook failed to load: ' + (err && err.message ? err.message : err));
      return;
    }
    renderRemediation(playbook || {});
    setStatus('ai-rem-status', 'Playbook loaded for ' + scenarioId + ': ' +
      ((playbook.actions || []).length) + ' guarded actions awaiting simulated approval.');
  }
  $('ai-rem-run').addEventListener('click', runRemediation);
  $('ai-rem-scenario').addEventListener('change', runRemediation);
  $('ai-rem-form').addEventListener('submit', function (e) { e.preventDefault(); runRemediation(); });
  $('ai-rem-actions').addEventListener('click', function (e) {
    var btn = e.target.closest ? e.target.closest('[data-ai-rem-decision]') : null;
    if (!btn) return;
    var card = btn.closest('[data-ai-rem-index]');
    if (!card) return;
    var idx = Number(card.getAttribute('data-ai-rem-index'));
    var decision = btn.getAttribute('data-ai-rem-decision');
    remState[idx] = decision;
    var slot = card.querySelector('.ai-rem-status');
    if (slot) slot.innerHTML = pill(decision === 'approved' ? 'approved (simulated)' : 'rejected',
      decision === 'approved' ? 'ok' : 'bad');
    card.classList.toggle('ai-rem-approved', decision === 'approved');
    card.classList.toggle('ai-rem-rejected', decision === 'rejected');
    var approved = remState.filter(function (s) { return s === 'approved'; }).length;
    var rejected = remState.filter(function (s) { return s === 'rejected'; }).length;
    setStatus('ai-rem-status', 'Approval simulation: ' + approved + ' approved, ' + rejected +
      ' rejected, ' + (remState.length - approved - rejected) + ' pending. Nothing was executed.');
  });

  /* ---------- init: defaults so the page looks alive ---------- */
  renderTools();
  var initialPanel = 'ai-agents';
  var hash = (window.location.hash || '').slice(1);
  if (tabs.some(function (t) { return t.getAttribute('aria-controls') === hash; })) initialPanel = hash;
  activateTab(initialPanel);
  runAgents();
  runMl();
  runLogs();
  runTraces();
  runRemediation();
})();
