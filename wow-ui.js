/* AegisAI wow-factor UI — wiring for wow-engine.js (global AegisWow).
   Vanilla JS, no network calls. All telemetry is simulated locally;
   carbon/cost figures are labelled estimates. */
(function () {
  'use strict';

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function num(v, fb) { var n = Number(v); return isFinite(n) ? n : (fb || 0); }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function fmt(v, digits) {
    if (!isNum(v)) return '—';
    return v.toLocaleString('en-US', {
      minimumFractionDigits: digits || 0,
      maximumFractionDigits: digits == null ? 2 : digits
    });
  }
  /* Engine rates/health are 0..1 fractions; tolerate 0..100 too. */
  function pct(v, digits) {
    if (!isNum(v)) return '—';
    return (v <= 1 ? v * 100 : v).toFixed(digits == null ? 1 : digits) + '%';
  }
  function money(v) { return isNum(v) ? '$' + fmt(v, 0) : '—'; }
  function chip(value, label) {
    return '<div class="ai-chip-metric"><strong>' + esc(value) + '</strong><span>' +
      esc(label) + '</span></div>';
  }
  function pill(text, cls) { return '<span class="pill ' + cls + '">' + esc(text) + '</span>'; }
  function titleCase(id) {
    return String(id || '').replace(/[-_]+/g, ' ').replace(/\b\w/g, function (c) {
      return c.toUpperCase();
    });
  }

  var reducedMotion = !!(window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  var Wow = window.AegisWow || null;

  var SCENARIO_LABELS = {
    'db-connection-exhaustion': 'DB connection exhaustion',
    'bad-deploy': 'Bad deploy',
    'az-outage': 'AZ outage',
    'memory-leak': 'Memory leak',
    'cert-expiry': 'Certificate expiry'
  };

  function fillSelect(select, ids, selected) {
    if (!select) return;
    select.innerHTML = ids.map(function (id) {
      return '<option value="' + esc(id) + '"' + (id === selected ? ' selected' : '') + '>' +
        esc(SCENARIO_LABELS[id] || titleCase(id)) + '</option>';
    }).join('');
  }

  /* Generic multi-series SVG line chart. series: [{values, cls, dash}] */
  function lineChart(series, opts) {
    opts = opts || {};
    var W = 920, H = 300, x0 = 64, x1 = 896, y0 = 18, y1 = 258;
    var max = opts.max || 0, n = 0;
    series.forEach(function (s) {
      n = Math.max(n, (s.values || []).length);
      (s.values || []).forEach(function (v) { if (isNum(v) && v > max) max = v; });
    });
    if (!(max > 0)) max = 1;
    if (n < 2) n = 2;
    function X(i) { return x0 + (i / (n - 1)) * (x1 - x0); }
    function Y(v) { return y1 - (clamp(num(v), 0, max) / max) * (y1 - y0); }
    var out = ['<svg viewBox="0 0 ' + W + ' ' + H + '" aria-hidden="true">'];
    for (var g = 0; g <= 4; g++) {
      var gv = max * g / 4, gy = Y(gv);
      out.push('<line class="gridline" x1="' + x0 + '" y1="' + gy + '" x2="' + x1 + '" y2="' + gy + '"/>');
      out.push('<text x="' + (x0 - 8) + '" y="' + (gy + 4) + '" text-anchor="end">' +
        esc(opts.yFormat ? opts.yFormat(gv) : fmt(gv, 0)) + '</text>');
    }
    out.push('<line class="axis" x1="' + x0 + '" y1="' + y1 + '" x2="' + x1 + '" y2="' + y1 + '"/>');
    if (opts.xLabel) {
      out.push('<text x="' + x0 + '" y="' + (H - 8) + '">' + esc(opts.xLabel) + '</text>');
    }
    series.forEach(function (s) {
      var pts = (s.values || []).map(function (v, i) {
        return X(i).toFixed(1) + ',' + Y(v).toFixed(1);
      }).join(' ');
      if (s.area) {
        out.push('<polygon class="area-a" points="' + x0 + ',' + y1 + ' ' + pts + ' ' +
          X((s.values || []).length - 1).toFixed(1) + ',' + y1 + '"/>');
      }
      out.push('<polyline class="' + esc(s.cls || 'series-a') + '" points="' + pts + '"' +
        (s.dash ? ' stroke-dasharray="6 4"' : '') + '/>');
    });
    if (opts.cursor) {
      out.push('<line class="wow-cursor" x1="' + x0 + '" y1="' + y0 + '" x2="' + x0 +
        '" y2="' + y1 + '"/>');
    }
    out.push('</svg>');
    return { svg: out.join(''), x0: x0, x1: x1, n: n };
  }

  /* Pause an animation loop when its element scrolls offscreen / tab hides.
     state: {playing, visible, start(), stop()} — start/stop manage rAF. */
  function watchVisibility(el, state) {
    function sync() {
      if (state.playing && state.visible && !document.hidden) state.start();
      else state.stop();
    }
    state.sync = sync;
    if (el && typeof IntersectionObserver !== 'undefined') {
      new IntersectionObserver(function (entries) {
        state.visible = entries[0].isIntersecting;
        sync();
      }, { threshold: 0.05 }).observe(el);
    } else {
      state.visible = true;
    }
    document.addEventListener('visibilitychange', sync);
  }

  if (!Wow) {
    ['wow-war-status', 'wow-twin-status', 'wow-heal-status', 'wow-pred-status',
     'wow-attack-status', 'wow-carbon-status'].forEach(function (id) {
      var el = $(id);
      if (el) el.textContent = 'Wow engine (wow-engine.js) did not load — module unavailable.';
    });
    return;
  }

  /* ================================================================== */
  /* War Room replay (showpiece)                                        */
  /* ================================================================== */
  var STREAM_COLORS = {
    metrics: '#38bdf8', logs: '#f87171', traces: '#c084fc',
    agent: '#34d399', chaos: '#fbbf24', comms: '#f472b6'
  };
  var war = {
    data: null, t: 0, playing: false, visible: true, raf: 0, lastTs: 0,
    feedCount: -1, frameIdx: -1, geom: null, sync: null,
    start: function () {
      if (war.raf || reducedMotion) return;
      war.lastTs = 0;
      war.raf = requestAnimationFrame(warTick);
    },
    stop: function () {
      if (war.raf) cancelAnimationFrame(war.raf);
      war.raf = 0;
    }
  };

  function warFrameAt(t) {
    var frames = war.data.frames, f = frames[0];
    for (var i = 0; i < frames.length; i++) {
      if (frames[i].tMin <= t) f = frames[i]; else break;
    }
    return f;
  }

  function warGauge(health) {
    var h = clamp(isNum(health) ? (health <= 1 ? health : health / 100) : 0, 0, 1);
    var r = 78, cx = 110, cy = 104, arc = Math.PI * r;
    var color = h >= 0.95 ? '#34d399' : h >= 0.8 ? '#fbbf24' : '#f87171';
    return '<svg viewBox="0 0 220 128" aria-hidden="true">' +
      '<path class="wow-gauge-track" d="M ' + (cx - r) + ' ' + cy + ' A ' + r + ' ' + r +
        ' 0 0 1 ' + (cx + r) + ' ' + cy + '"/>' +
      '<path class="wow-gauge-fill" stroke="' + color + '" stroke-dasharray="' + arc +
        '" stroke-dashoffset="' + (arc * (1 - h)).toFixed(1) + '" d="M ' + (cx - r) + ' ' + cy +
        ' A ' + r + ' ' + r + ' 0 0 1 ' + (cx + r) + ' ' + cy + '"/>' +
      '<text x="' + cx + '" y="' + (cy - 14) + '" font-size="30">' + pct(h, 1) + '</text>' +
      '<text class="wow-gauge-sub" x="' + cx + '" y="' + (cy + 8) + '">system health</text></svg>';
  }

  function warRender() {
    if (!war.data) return;
    var d = war.data, dur = Math.max(1, num(d.summary && d.summary.durationMin, 1));
    var f = warFrameAt(war.t);
    var scrub = $('wow-war-scrub'), clock = $('wow-war-clock');
    if (scrub && document.activeElement !== scrub) scrub.value = String(war.t);
    if (clock) clock.textContent = 'T+' + war.t.toFixed(1) + ' / ' + dur + ' min';

    var idx = d.frames.indexOf(f);
    if (idx !== war.frameIdx) {
      war.frameIdx = idx;
      $('wow-war-metrics').innerHTML =
        chip(pct(f.errorRate, 2), 'error rate') +
        chip(fmt(f.p99Ms, 0) + ' ms', 'p99 latency') +
        chip(fmt(f.activeAgents, 0), 'active agents') +
        chip(fmt(f.logErrors, 0) + '/min', 'log errors') +
        chip(pct(f.health, 1), 'health');
      $('wow-war-gauge').innerHTML = warGauge(f.health);
      $('wow-war-gauge').setAttribute('aria-label',
        'System health gauge: ' + pct(f.health, 1));
    }
    var cursor = document.querySelector('#wow-war-chart .wow-cursor');
    if (cursor && war.geom) {
      var cx = war.geom.x0 + (war.t / dur) * (war.geom.x1 - war.geom.x0);
      cursor.setAttribute('x1', cx); cursor.setAttribute('x2', cx);
    }
    var shown = d.events.filter(function (e) { return e.tMin <= war.t; });
    if (shown.length !== war.feedCount) {
      war.feedCount = shown.length;
      var feed = $('wow-war-feed');
      feed.innerHTML = shown.length ? shown.map(function (e, i) {
        var color = STREAM_COLORS[e.stream] || '#38bdf8';
        var sev = e.severity === 'critical' ? pill('critical', 'bad')
          : e.severity === 'warn' ? pill('warn', 'warn') : pill('info', 'info');
        return '<li' + (i === shown.length - 1 ? ' class="wow-feed-latest"' : '') +
          ' style="--stream-color:' + color + '">' +
          '<div class="wow-feed-head"><span class="wow-feed-time">T+' + esc(e.tMin) + 'm</span>' +
          '<span class="wow-stream">' + esc(e.stream) + '</span>' + sev +
          '<strong>' + esc(e.title) + '</strong></div><p>' + esc(e.detail) + '</p></li>';
      }).join('') : '<li><p>No events yet — press Start War Room or scrub forward.</p></li>';
      feed.scrollTop = feed.scrollHeight;
    }
    var done = war.t >= dur;
    var summary = $('wow-war-summary');
    if (done && summary && !summary.innerHTML) {
      var s = d.summary || {};
      summary.innerHTML = '<div class="verdict"><strong>Incident resolved.</strong> ' +
        esc(s.rootCause || '') + '</div><div class="ai-metrics">' +
        chip(fmt(s.mttrMin, 0) + ' min', 'MTTR') +
        chip(pct(s.peakErrorRate, 1), 'peak error rate') +
        chip('T+' + fmt(s.onsetMin, 0) + 'm', 'onset') +
        chip('T+' + fmt(s.mitigationMin, 0) + 'm', 'mitigation') +
        chip(fmt(s.durationMin, 0) + ' min', 'replay duration') + '</div>';
      $('wow-war-status').textContent = 'Replay complete. MTTR ' + fmt(s.mttrMin, 0) +
        ' minutes, peak error rate ' + pct(s.peakErrorRate, 1) + '.';
    }
    if (!done && summary && summary.innerHTML) summary.innerHTML = '';
  }

  function warSetPlaying(on) {
    war.playing = on && !reducedMotion;
    var btn = $('wow-war-play');
    if (btn) {
      btn.textContent = war.playing ? 'Pause' : 'Play';
      btn.setAttribute('aria-pressed', String(war.playing));
    }
    if (war.sync) war.sync();
  }

  function warTick(ts) {
    war.raf = 0;
    if (!war.playing || !war.data) return;
    if (war.lastTs) {
      var dur = Math.max(1, num(war.data.summary && war.data.summary.durationMin, 1));
      war.t += ((ts - war.lastTs) / 1000) * (dur / 26); /* full replay ≈ 26s */
      if (war.t >= dur) { war.t = dur; warRender(); warSetPlaying(false); return; }
      warRender();
    }
    war.lastTs = ts;
    war.raf = requestAnimationFrame(warTick);
  }

  function warLoad(autoplay) {
    var scenario = $('wow-war-scenario').value || 'bad-deploy';
    var seed = Math.max(1, Math.round(num($('wow-war-seed').value, 42)));
    war.data = Wow.warRoomReplay(scenario, seed);
    war.t = 0; war.feedCount = -1; war.frameIdx = -1;
    $('wow-war-summary').innerHTML = '';
    var frames = war.data.frames;
    var maxP99 = Math.max.apply(null, frames.map(function (f) { return num(f.p99Ms); }).concat([1]));
    var maxErr = Math.max.apply(null, frames.map(function (f) { return num(f.errorRate); }).concat([0.01]));
    var chart = lineChart([
      { values: frames.map(function (f) { return num(f.errorRate) / maxErr; }), cls: 'wow-line-error', area: true },
      { values: frames.map(function (f) { return num(f.p99Ms) / maxP99; }), cls: 'wow-line-p99' }
    ], { max: 1, cursor: true, xLabel: 'incident time →',
         yFormat: function (v) { return pct(v * maxErr, 0); } });
    $('wow-war-chart').innerHTML = chart.svg;
    war.geom = chart;
    var scrub = $('wow-war-scrub');
    scrub.max = String(Math.max(1, num(war.data.summary && war.data.summary.durationMin, 1)));
    scrub.value = '0';
    $('wow-war-status').textContent = (war.data.title || titleCase(scenario)) +
      ' — simulated replay loaded (' + frames.length + ' frames, ' +
      war.data.events.length + ' events).' +
      (reducedMotion ? ' Reduced motion: use the scrubber to step through.' : '');
    warRender();
    warSetPlaying(!!autoplay);
  }

  /* ================================================================== */
  /* Digital twin                                                       */
  /* ================================================================== */
  var twin = {
    data: null, frame: 0, playing: false, visible: true, raf: 0, lastTs: 0,
    acc: 0, particles: [], selected: 'db', seed: 42, sync: null, lastFrameShown: -1,
    start: function () {
      if (twin.raf || reducedMotion) return;
      twin.lastTs = 0;
      twin.raf = requestAnimationFrame(twinTick);
    },
    stop: function () {
      if (twin.raf) cancelAnimationFrame(twin.raf);
      twin.raf = 0;
    }
  };
  var TWIN_W = 960, TWIN_H = 540;

  function healthColor(h) {
    h = clamp(isNum(h) ? h : 1, 0, 1);
    if (h >= 0.95) return '#34d399';
    if (h >= 0.8) return '#a3e635';
    if (h >= 0.6) return '#fbbf24';
    if (h >= 0.4) return '#fb923c';
    return '#f87171';
  }
  function nodePos(n) {
    return { x: 70 + (num(n.x) / 100) * (TWIN_W - 140),
             y: 46 + (num(n.y) / 100) * (TWIN_H - 92) };
  }
  function twinNode(id) {
    return (twin.data.nodes || []).filter(function (n) { return n.id === id; })[0];
  }

  function twinDraw(ts) {
    var canvas = $('wow-twin-canvas');
    if (!canvas || !canvas.getContext || !twin.data) return;
    var ctx = canvas.getContext('2d');
    if (!ctx) return;
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== TWIN_W * dpr) {
      canvas.width = TWIN_W * dpr; canvas.height = TWIN_H * dpr;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, TWIN_W, TWIN_H);
    var frame = twin.data.frames[twin.frame] || { services: {}, particlesHint: {} };
    var pos = {};
    twin.data.nodes.forEach(function (n) { pos[n.id] = nodePos(n); });

    /* edges */
    twin.data.edges.forEach(function (e) {
      var a = pos[e.from], b = pos[e.to];
      if (!a || !b) return;
      var target = frame.services[e.to] || {};
      ctx.strokeStyle = healthColor(target.health);
      ctx.globalAlpha = 0.28;
      ctx.lineWidth = 1 + Math.min(3, num(e.rps) / 800);
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    });
    ctx.globalAlpha = 1;

    /* particles */
    twin.particles.forEach(function (p) {
      var e = twin.data.edges[p.edge];
      if (!e) return;
      var a = pos[e.from], b = pos[e.to];
      var x = a.x + (b.x - a.x) * p.u, y = a.y + (b.y - a.y) * p.u;
      ctx.fillStyle = p.error ? '#f87171' : '#38bdf8';
      ctx.beginPath(); ctx.arc(x, y, p.error ? 3.2 : 2.4, 0, Math.PI * 2); ctx.fill();
    });

    /* nodes + health pulse rings */
    twin.data.nodes.forEach(function (n) {
      var p = pos[n.id], svc = frame.services[n.id] || {};
      var h = isNum(svc.health) ? svc.health : 1;
      var r = 17 + Math.min(10, num(n.replicas) * 1.4);
      var color = healthColor(h);
      if (!reducedMotion && twin.playing) {
        var phase = ((ts || 0) / 1400 + num(n.x) / 100) % 1;
        ctx.strokeStyle = color;
        ctx.globalAlpha = (1 - phase) * (h < 0.95 ? 0.85 : 0.35);
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(p.x, p.y, r + phase * 16, 0, Math.PI * 2); ctx.stroke();
        ctx.globalAlpha = 1;
      }
      ctx.fillStyle = '#16233d';
      ctx.strokeStyle = n.id === twin.selected ? '#f472b6' : color;
      ctx.lineWidth = n.id === twin.selected ? 4 : 2.5;
      ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = color;
      ctx.font = '700 12px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(pct(h, 0), p.x, p.y + 4);
      ctx.fillStyle = '#e6edf7';
      ctx.font = '600 13px system-ui, sans-serif';
      ctx.fillText(n.label || n.id, p.x, p.y + r + 17);
      ctx.fillStyle = '#a8b8d0';
      ctx.font = '11px system-ui, sans-serif';
      ctx.fillText((n.tier || '') + ' · ×' + fmt(n.replicas, 0), p.x, p.y + r + 32);
    });
  }

  function twinPanel() {
    var frame = twin.data.frames[twin.frame] || { services: {} };
    var node = twinNode(twin.selected) || twin.data.nodes[0];
    if (!node) return;
    var svc = frame.services[node.id] || {};
    $('wow-twin-node-panel').innerHTML =
      '<p><strong>' + esc(node.label || node.id) + '</strong> ' +
      pill(pct(svc.health, 1) + ' health',
        svc.health >= 0.95 ? 'ok' : svc.health >= 0.7 ? 'warn' : 'bad') + '</p>' +
      '<dl class="kv">' +
      '<dt>Error rate</dt><dd>' + pct(svc.errorRate, 2) + '</dd>' +
      '<dt>p99 latency</dt><dd>' + fmt(svc.p99Ms, 0) + ' ms</dd>' +
      '<dt>CPU</dt><dd>' + pct(svc.cpu, 0) + '</dd>' +
      '<dt>Throughput</dt><dd>' + fmt(svc.rps, 0) + ' rps</dd>' +
      '<dt>Replicas</dt><dd>' + fmt(node.replicas, 0) + '</dd>' +
      '<dt>Tier</dt><dd>' + esc(node.tier || '—') + '</dd></dl>';
    var btns = $('wow-twin-nodes').children;
    for (var i = 0; i < btns.length; i++) {
      var id = btns[i].getAttribute('data-node');
      var s = frame.services[id] || {};
      btns[i].setAttribute('aria-pressed', String(id === twin.selected));
      btns[i].className = 'wow-node-btn' +
        (s.health < 0.7 ? ' wow-node-bad' : s.health < 0.95 ? ' wow-node-warn' : '');
    }
  }

  function twinShowFrame() {
    var scrub = $('wow-twin-scrub'), clock = $('wow-twin-clock');
    if (scrub && document.activeElement !== scrub) scrub.value = String(twin.frame);
    var frame = twin.data.frames[twin.frame] || {};
    if (clock) {
      clock.textContent = 'tick ' + twin.frame + ' / ' + (twin.data.frames.length - 1) +
        (frame.faultActive ? ' · fault active' : '');
    }
    if (twin.frame !== twin.lastFrameShown) {
      twin.lastFrameShown = twin.frame;
      twinPanel();
    }
    twinDraw(performance.now ? performance.now() : 0);
  }

  function twinSummary() {
    var s = twin.data.summary || {};
    var labels = (s.blastRadius || []).map(function (id) {
      var n = twinNode(id); return n ? (n.label || id) : id;
    });
    $('wow-twin-summary').innerHTML =
      chip(pct(s.peakErrorRate, 1), 'peak error rate') +
      chip(fmt((s.blastRadius || []).length, 0) + ' services', 'blast radius') +
      chip(s.recoveredAt == null ? '—' : 'tick ' + fmt(s.recoveredAt, 0), 'recovered at') +
      chip(twin.data.mitigationAt == null ? '—' : 'tick ' + fmt(twin.data.mitigationAt, 0),
        'mitigation at') +
      '<div class="ai-chip-metric"><strong>' + esc(labels.join(', ') || 'none') +
      '</strong><span>blast radius services</span></div>';
  }

  function twinSetPlaying(on) {
    twin.playing = on && !reducedMotion;
    var btn = $('wow-twin-play');
    if (btn) {
      btn.textContent = twin.playing ? 'Pause' : 'Play';
      btn.setAttribute('aria-pressed', String(twin.playing));
    }
    if (twin.sync) twin.sync();
    twinDraw(performance.now ? performance.now() : 0);
  }

  function twinTick(ts) {
    twin.raf = 0;
    if (!twin.playing || !twin.data) return;
    var dt = twin.lastTs ? Math.min(100, ts - twin.lastTs) : 16;
    twin.lastTs = ts;
    var frame = twin.data.frames[twin.frame] || {};
    var hint = frame.particlesHint || {};
    /* advance simulation ~2.2 ticks/sec */
    twin.acc += dt;
    while (twin.acc >= 450) {
      twin.acc -= 450;
      if (twin.frame < twin.data.frames.length - 1) twin.frame++;
      else { twinShowFrame(); twinSetPlaying(false); return; }
    }
    /* particle pool sized/speeded/coloured from particlesHint */
    var want = clamp(Math.round(num(hint.count, 60)), 0, 220);
    while (twin.particles.length < want) {
      twin.particles.push({
        edge: Math.floor(Math.random() * twin.data.edges.length),
        u: Math.random(), v: 0.5 + Math.random(),
        error: Math.random() < num(hint.errorFraction)
      });
    }
    if (twin.particles.length > want) twin.particles.length = want;
    var speed = 0.12 + num(hint.speed, 0.8) * 0.35;
    twin.particles.forEach(function (p) {
      p.u += (dt / 1000) * speed * p.v;
      if (p.u >= 1) {
        p.u = 0;
        p.edge = Math.floor(Math.random() * twin.data.edges.length);
        p.error = Math.random() < num(hint.errorFraction);
      }
    });
    twinShowFrame();
    twin.raf = requestAnimationFrame(twinTick);
  }

  function twinLoad(autoplay) {
    var fault = $('wow-twin-fault').value || 'db';
    twin.data = Wow.digitalTwin({
      seed: twin.seed, ticks: 48, faultAt: 8, faultService: fault
    });
    twin.frame = 0; twin.acc = 0; twin.particles = []; twin.lastFrameShown = -1;
    twin.selected = fault;
    var scrub = $('wow-twin-scrub');
    scrub.max = String(twin.data.frames.length - 1);
    scrub.value = '0';
    $('wow-twin-nodes').innerHTML = twin.data.nodes.map(function (n) {
      return '<button type="button" class="wow-node-btn" data-node="' + esc(n.id) +
        '" aria-pressed="' + String(n.id === twin.selected) + '">' +
        esc(n.label || n.id) + '</button>';
    }).join('');
    var node = twinNode(fault);
    $('wow-twin-status').textContent = 'Fault injected into ' +
      (node ? (node.label || fault) : fault) + ' at tick 8 (simulated telemetry).' +
      (reducedMotion ? ' Reduced motion: static frame — use the tick scrubber.' : '');
    twinSummary();
    twinShowFrame();
    twinSetPlaying(!!autoplay);
  }

  /* ================================================================== */
  /* Self-healing loop                                                  */
  /* ================================================================== */
  var heal = { data: null, shown: 0, timer: 0 };

  function healRender() {
    var d = heal.data;
    if (!d) return;
    var events = d.events.slice(0, heal.shown);
    var current = events[events.length - 1];
    var seen = {};
    events.forEach(function (e) { seen[e.phase] = true; });
    var phaseEls = $('wow-heal-phases').children;
    for (var i = 0; i < phaseEls.length; i++) {
      var phase = phaseEls[i].getAttribute('data-phase');
      phaseEls[i].className = current && phase === current.phase ? 'wow-phase-active'
        : seen[phase] ? 'wow-phase-done' : '';
    }
    $('wow-heal-progress').style.width =
      (d.events.length ? (heal.shown / d.events.length) * 100 : 0) + '%';
    $('wow-heal-events').innerHTML = events.map(function (e) {
      var m = e.metric || {};
      var blocked = /blocked/i.test(e.title || '');
      var failed = /FAILED/.test(e.title || '');
      return '<li class="wow-event"><div class="wow-event-head">' +
        '<span class="wow-feed-time">T+' + esc(e.tMin) + 'm</span>' +
        pill(titleCase(e.phase), failed ? 'bad' : blocked ? 'warn' : 'info') +
        pill(e.actor || 'agent', 'info') +
        '<strong>' + esc(e.title) + '</strong></div><p>' + esc(e.detail) + '</p>' +
        (m.name ? '<p class="wow-event-metric">' + esc(m.name) + ': ' + esc(fmt(m.before, 2)) +
          ' → ' + esc(fmt(m.after, 2)) + '</p>' : '') + '</li>';
    }).join('');
    var done = heal.shown >= d.events.length;
    if (done) {
      $('wow-heal-guardrails').innerHTML = (d.guardrails || []).map(function (g) {
        var cls = g.status === 'blocked' ? 'warn' : g.status === 'pass' ? 'ok' : 'info';
        return '<li><strong>' + esc(g.name) + '</strong> ' + pill(g.status || '', cls) +
          '<p>' + esc(g.detail) + '</p></li>';
      }).join('');
      var r = d.result || {};
      $('wow-heal-metrics').innerHTML =
        chip(fmt(r.mttrMin, 0) + ' min', 'MTTR') +
        chip(pct(r.sloBudgetSavedPct, 0), 'SLO budget saved') +
        chip(fmt(r.actionsExecuted, 0), 'actions executed') +
        chip(fmt(r.actionsBlocked, 0), 'actions blocked by guardrails') +
        chip(pct(r.finalHealth, 1), 'final health');
      $('wow-heal-status').textContent = (d.title || 'Self-healing') + ' complete: MTTR ' +
        fmt(r.mttrMin, 0) + ' min, ' + fmt(r.actionsBlocked, 0) +
        ' unsafe action(s) blocked, final health ' + pct(r.finalHealth, 1) + '.';
    }
  }

  function healRun(showAll) {
    if (heal.timer) { clearInterval(heal.timer); heal.timer = 0; }
    var scenario = $('wow-heal-scenario').value || 'db-connection-exhaustion';
    heal.data = Wow.selfHealingLoop(scenario);
    heal.shown = 0;
    $('wow-heal-guardrails').innerHTML = '';
    $('wow-heal-metrics').innerHTML = '';
    $('wow-heal-status').textContent = (heal.data.title || titleCase(scenario)) +
      ' — guarded loop running on simulated telemetry.';
    if (showAll || reducedMotion) {
      heal.shown = heal.data.events.length;
      healRender();
      return;
    }
    healRender();
    heal.timer = setInterval(function () {
      heal.shown++;
      healRender();
      if (heal.shown >= heal.data.events.length) {
        clearInterval(heal.timer); heal.timer = 0;
      }
    }, 750);
  }

  /* ================================================================== */
  /* Predictive autoscaling                                             */
  /* ================================================================== */
  function predRun() {
    var seed = Math.max(1, Math.round(num($('wow-pred-seed').value, 7)));
    var minutes = clamp(Math.round(num($('wow-pred-minutes').value, 180)), 30, 360);
    var d = Wow.predictiveAutoscaling({ seed: seed, minutes: minutes });
    var cap = num(d.capacityPerReplicaRps, 100);
    var chart = lineChart([
      { values: d.traffic, cls: 'series-a', area: true },
      { values: d.forecast, cls: 'ai-line-forecast', dash: true },
      { values: d.reactive.replicas.map(function (r) { return r * cap; }), cls: 'wow-line-reactive' },
      { values: d.predictive.replicas.map(function (r) { return r * cap; }), cls: 'wow-line-predictive' }
    ], { max: d.chartMax, xLabel: 'minutes →',
         yFormat: function (v) { return fmt(v, 0) + ' rps'; } });
    $('wow-pred-chart').innerHTML = chart.svg;
    var s = d.savings || {};
    var costNote = isNum(s.costDeltaPct)
      ? (s.costDeltaPct < 0
          ? Math.abs(s.costDeltaPct).toFixed(1) + '% cheaper'
          : s.costDeltaPct.toFixed(1) + '% more expensive')
      : '—';
    $('wow-pred-callout').innerHTML = '<div class="verdict">Predictive pre-scaling cut SLO ' +
      'violations by <strong>' + pct(s.violationReductionPct, 1) + '</strong> and was <strong>' +
      esc(costNote) + '</strong> than reactive HPA over ' + fmt(minutes, 0) +
      ' simulated minutes.</div>';
    function row(label, a, b) {
      return '<tr><th scope="row">' + esc(label) + '</th><td>' + esc(a) + '</td><td>' +
        esc(b) + '</td></tr>';
    }
    $('wow-pred-table').innerHTML =
      row('SLO violation minutes', fmt(d.reactive.violations, 0), fmt(d.predictive.violations, 0)) +
      row('Unserved load (rps·min)', fmt(d.reactive.violationRpsMinutes, 0),
          fmt(d.predictive.violationRpsMinutes, 0)) +
      row('Replica-minutes', fmt(d.reactive.replicaMinutes, 0), fmt(d.predictive.replicaMinutes, 0)) +
      row('Peak replicas', fmt(d.reactive.peakReplicas, 0), fmt(d.predictive.peakReplicas, 0)) +
      row('Simulated cost', money(d.reactive.cost), money(d.predictive.cost));
    $('wow-pred-status').textContent = 'Compared over ' + fmt(minutes, 0) +
      ' minutes (seed ' + seed + ', simulated traffic).';
  }

  /* ================================================================== */
  /* Attack graph                                                       */
  /* ================================================================== */
  var attack = { data: null, selected: 'internet' };

  function attackLabel(id) {
    var n = (attack.data.nodes || []).filter(function (x) { return x.id === id; })[0];
    return n ? (n.label || id) : id;
  }

  function attackRender() {
    var d = attack.data;
    var blast = (d.blastRadiusByNode && d.blastRadiusByNode[attack.selected]) || [];
    var blastSet = {};
    blast.forEach(function (id) { blastSet[id] = true; });
    var W = 960, H = 540;
    function X(n) { return 64 + (num(n.x) / 100) * (W - 128); }
    function Y(n) { return 44 + (num(n.y) / 100) * (H - 88); }
    var byId = {};
    d.nodes.forEach(function (n) { byId[n.id] = n; });
    var out = ['<svg viewBox="0 0 ' + W + ' ' + H + '" aria-hidden="true">'];
    d.edges.forEach(function (e) {
      var a = byId[e.from], b = byId[e.to];
      if (!a || !b) return;
      var inBlast = (e.from === attack.selected || blastSet[e.from]) && blastSet[e.to];
      out.push('<line class="wow-edge wow-edge-' + esc(e.severity || 'medium') +
        (inBlast ? ' wow-edge-blast' : '') + '" x1="' + X(a) + '" y1="' + Y(a) +
        '" x2="' + X(b) + '" y2="' + Y(b) + '"><title>' + esc(attackLabel(e.from)) + ' → ' +
        esc(attackLabel(e.to)) + ': ' + esc(e.via) + '</title></line>');
    });
    d.nodes.forEach(function (n) {
      var cls = 'wow-anode wow-anode-' + esc(n.type || 'service') +
        (n.crownJewel ? ' wow-anode-crown' : '') +
        (n.id === attack.selected ? ' wow-anode-selected'
          : blastSet[n.id] ? ' wow-anode-blast' : '');
      out.push('<g tabindex="0" role="button" data-node="' + esc(n.id) +
        '" aria-label="Select ' + esc(n.label || n.id) + '">' +
        '<circle class="' + cls + '" cx="' + X(n) + '" cy="' + Y(n) + '" r="' +
        (n.crownJewel ? 30 : 24) + '"/>' +
        '<text x="' + X(n) + '" y="' + (Y(n) + 4) + '">' +
        esc((n.label || n.id).split(' ')[0]) + '</text>' +
        '<text class="wow-anode-sub" x="' + X(n) + '" y="' + (Y(n) + (n.crownJewel ? 46 : 40)) +
        '">' + esc(n.crownJewel ? '👑 crown jewel' : (n.type || '')) + '</text></g>');
    });
    out.push('</svg>');
    $('wow-attack-graph').innerHTML = out.join('');
    var groups = $('wow-attack-graph').querySelectorAll('g[data-node]');
    Array.prototype.forEach.call(groups, function (g) {
      g.addEventListener('click', function () { attackSelect(g.getAttribute('data-node')); });
      g.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          attackSelect(g.getAttribute('data-node'));
        }
      });
    });
    var btns = $('wow-attack-nodes').children;
    for (var i = 0; i < btns.length; i++) {
      btns[i].setAttribute('aria-pressed',
        String(btns[i].getAttribute('data-node') === attack.selected));
    }
    $('wow-attack-blast').innerHTML = '<div class="verdict' +
      (blast.length >= 6 ? ' critical' : blast.length >= 3 ? ' warning' : '') + '">' +
      '<strong>Blast radius from ' + esc(attackLabel(attack.selected)) + ':</strong> ' +
      (blast.length
        ? esc(blast.map(attackLabel).join(', ')) + ' (' + blast.length + ' nodes reachable)'
        : 'nothing further reachable — this is the end of the chain.') + '</div>';
  }

  function attackSelect(id) {
    attack.selected = id;
    attackRender();
  }

  function attackLoad() {
    attack.data = Wow.attackGraph();
    var d = attack.data;
    $('wow-attack-nodes').innerHTML = d.nodes.map(function (n) {
      return '<button type="button" class="wow-node-btn" data-node="' + esc(n.id) +
        '" aria-pressed="' + String(n.id === attack.selected) + '">' +
        esc(n.label || n.id) + (n.crownJewel ? ' 👑' : '') + '</button>';
    }).join('');
    Array.prototype.forEach.call($('wow-attack-nodes').children, function (btn) {
      btn.addEventListener('click', function () {
        attackSelect(btn.getAttribute('data-node'));
      });
    });
    $('wow-attack-paths').innerHTML = (d.paths || []).slice(0, 5).map(function (p) {
      var w = p.weakestLink || {};
      return '<tr><td>' + esc((p.nodes || []).map(attackLabel).join(' → ')) + '</td>' +
        '<td>' + fmt(p.hops, 0) + '</td><td>' + fmt(p.risk, 1) + '</td>' +
        '<td>' + pct(p.successProbability, 2) + '</td><td>' +
        esc(w.via ? attackLabel(w.from) + ' → ' + attackLabel(w.to) + ': ' + w.via : '—') +
        '</td></tr>';
    }).join('');
    var cs = d.cutSetSummary || {};
    $('wow-attack-summary').textContent = 'Greedy cut set: ' + fmt((d.cutSet || []).length, 0) +
      ' fix(es) remove ' + fmt(cs.pathsRemoved, 0) + ' of ' + fmt(cs.pathsBefore, 0) +
      ' attack paths (' + fmt(cs.pathsRemaining, 0) + ' remaining).';
    $('wow-attack-cut').innerHTML = (d.cutSet || []).map(function (c, i) {
      return '<div class="wow-card"><h4>Fix ' + (i + 1) + ': ' +
        esc(attackLabel(c.edge && c.edge.from)) + ' → ' + esc(attackLabel(c.edge && c.edge.to)) +
        '</h4><p class="wow-card-big">' + fmt(c.removesPaths, 0) + ' paths removed</p>' +
        '<p>' + pill('effort: ' + (c.effort || '—'),
          c.effort === 'low' ? 'ok' : c.effort === 'medium' ? 'warn' : 'bad') + '</p>' +
        '<p>' + esc(c.action) + '</p></div>';
    }).join('');
    $('wow-attack-status').textContent = fmt((d.paths || []).length, 0) +
      ' attack paths to the crown jewel found in the simulated graph.';
    attackRender();
  }

  /* ================================================================== */
  /* Carbon + cost optimizer                                            */
  /* ================================================================== */
  function carbonScatter(regions, paretoSet) {
    var W = 920, H = 340, x0 = 84, x1 = 880, y0 = 24, y1 = 292;
    var costs = regions.map(function (r) { return num(r.costMonthly); });
    var co2s = regions.map(function (r) { return num(r.co2KgMonthly); });
    var cMin = Math.min.apply(null, costs), cMax = Math.max.apply(null, costs);
    var kMin = Math.min.apply(null, co2s), kMax = Math.max.apply(null, co2s);
    if (cMax === cMin) cMax = cMin + 1;
    if (kMax === kMin) kMax = kMin + 1;
    function X(v) { return x0 + ((v - cMin) / (cMax - cMin)) * (x1 - x0); }
    function Y(v) { return y1 - ((v - kMin) / (kMax - kMin)) * (y1 - y0); }
    var out = ['<svg viewBox="0 0 ' + W + ' ' + H + '" aria-hidden="true">'];
    for (var g = 0; g <= 4; g++) {
      var gy = y0 + (y1 - y0) * g / 4;
      var gv = kMax - (kMax - kMin) * g / 4;
      out.push('<line class="gridline" x1="' + x0 + '" y1="' + gy + '" x2="' + x1 + '" y2="' + gy + '"/>');
      out.push('<text x="' + (x0 - 8) + '" y="' + (gy + 4) + '" text-anchor="end">' +
        fmt(gv, 0) + ' kg</text>');
    }
    out.push('<line class="axis" x1="' + x0 + '" y1="' + y1 + '" x2="' + x1 + '" y2="' + y1 + '"/>');
    out.push('<text x="' + x0 + '" y="' + (H - 10) + '">monthly cost ' + money(cMin) +
      ' → ' + money(cMax) + ' (estimates)</text>');
    /* pareto frontier polyline, sorted by cost */
    var frontier = regions.filter(function (r) { return paretoSet[r.region]; })
      .sort(function (a, b) { return a.costMonthly - b.costMonthly; });
    if (frontier.length > 1) {
      out.push('<polyline class="wow-line-predictive" stroke-dasharray="5 4" points="' +
        frontier.map(function (r) {
          return X(r.costMonthly).toFixed(1) + ',' + Y(r.co2KgMonthly).toFixed(1);
        }).join(' ') + '"/>');
    }
    regions.forEach(function (r) {
      var pareto = !!paretoSet[r.region];
      out.push('<circle class="' + (pareto ? 'wow-scatter-pareto' : 'wow-scatter-dot') +
        '" cx="' + X(r.costMonthly).toFixed(1) + '" cy="' + Y(r.co2KgMonthly).toFixed(1) +
        '" r="' + (pareto ? 8 : 6) + '"><title>' + esc(r.label || r.region) + ': ' +
        money(r.costMonthly) + '/mo, ' + fmt(r.co2KgMonthly, 0) + ' kg CO₂/mo</title></circle>');
      out.push('<text class="wow-scatter-label' + (pareto ? ' wow-scatter-label-pareto' : '') +
        '" x="' + (X(r.costMonthly) + 10).toFixed(1) + '" y="' +
        (Y(r.co2KgMonthly) + 4).toFixed(1) + '">' + esc(r.label || r.region) + '</text>');
    });
    out.push('</svg>');
    return out.join('');
  }

  function carbonRun() {
    var d = Wow.carbonCostOptimizer({
      requestsPerDay: Math.max(0, num($('wow-carbon-requests').value, 2000000)),
      computeHours: Math.max(0, num($('wow-carbon-compute').value, 730)),
      storageGb: Math.max(0, num($('wow-carbon-storage').value, 200))
    });
    var paretoSet = {};
    (d.pareto || []).forEach(function (id) { paretoSet[id] = true; });
    d.regions.forEach(function (r) { if (r.pareto) paretoSet[r.region] = true; });
    var rec = d.recommendation || {};
    function recCard(title, r) {
      if (!r) return '';
      return '<div class="wow-card"><h4>' + esc(title) + '</h4>' +
        '<p class="wow-card-big">' + esc(r.label || r.region) + '</p>' +
        '<p>' + money(r.costMonthly) + '/mo · ' + fmt(r.co2KgMonthly, 0) + ' kg CO₂/mo · ' +
        fmt(r.latencyMsFromIndia, 0) + ' ms from India · ' + fmt(r.renewablePct, 0) +
        '% renewable</p><p>' + esc(r.rationale || '') + '</p></div>';
    }
    $('wow-carbon-cards').innerHTML =
      recCard('💸 Cheapest', rec.cheapest) +
      recCard('🌱 Greenest', rec.greenest) +
      recCard('⚖️ Balanced (recommended)', rec.balanced);
    $('wow-carbon-scatter').innerHTML = carbonScatter(d.regions, paretoSet);
    $('wow-carbon-table').innerHTML = d.regions.slice()
      .sort(function (a, b) { return a.costMonthly - b.costMonthly; })
      .map(function (r) {
        return '<tr><th scope="row">' + esc(r.label || r.region) + '</th>' +
          '<td>' + money(r.costMonthly) + '</td><td>' + fmt(r.co2KgMonthly, 0) + '</td>' +
          '<td>' + fmt(r.kwhMonthly, 0) + '</td><td>' + fmt(r.carbonIntensityGPerKwh, 0) + '</td>' +
          '<td>' + fmt(r.renewablePct, 0) + '%</td><td>' + fmt(r.latencyMsFromIndia, 0) + ' ms</td>' +
          '<td>' + (paretoSet[r.region] ? pill('Pareto', 'ok') : '—') + '</td></tr>';
      }).join('');
    $('wow-carbon-status').textContent = fmt(d.regions.length, 0) + ' regions compared; ' +
      fmt(Object.keys(paretoSet).length, 0) +
      ' on the Pareto frontier. All figures are estimates.';
  }

  /* ================================================================== */
  /* Wiring + init                                                      */
  /* ================================================================== */
  function init() {
    fillSelect($('wow-war-scenario'),
      Wow.WAR_ROOM_SCENARIOS || Object.keys(SCENARIO_LABELS), 'bad-deploy');
    fillSelect($('wow-heal-scenario'),
      Wow.HEALING_SCENARIOS || Object.keys(SCENARIO_LABELS), 'db-connection-exhaustion');

    /* fault-service options come from the twin itself */
    var probe = Wow.digitalTwin({ seed: 1, ticks: 2, faultAt: 1, faultService: 'db' });
    $('wow-twin-fault').innerHTML = (probe.nodes || []).map(function (n) {
      return '<option value="' + esc(n.id) + '"' + (n.id === 'db' ? ' selected' : '') + '>' +
        esc(n.label || n.id) + '</option>';
    }).join('');

    $('wow-war-start').addEventListener('click', function () { warLoad(true); });
    $('wow-war-play').addEventListener('click', function () {
      if (!war.data) { warLoad(true); return; }
      var dur = Math.max(1, num(war.data.summary && war.data.summary.durationMin, 1));
      if (!war.playing && war.t >= dur) { war.t = 0; war.feedCount = -1; war.frameIdx = -1; }
      warSetPlaying(!war.playing);
      warRender();
    });
    $('wow-war-scrub').addEventListener('input', function (ev) {
      if (!war.data) warLoad(false);
      war.t = clamp(num(ev.target.value), 0,
        Math.max(1, num(war.data.summary && war.data.summary.durationMin, 1)));
      warRender();
    });
    $('wow-war-scenario').addEventListener('change', function () { warLoad(false); });

    $('wow-twin-inject').addEventListener('click', function () {
      twin.seed = (twin.seed % 997) + 1;
      twinLoad(true);
    });
    $('wow-twin-play').addEventListener('click', function () {
      if (!twin.playing && twin.frame >= twin.data.frames.length - 1) {
        twin.frame = 0; twin.lastFrameShown = -1;
      }
      twinSetPlaying(!twin.playing);
      twinShowFrame();
    });
    $('wow-twin-scrub').addEventListener('input', function (ev) {
      twin.frame = clamp(Math.round(num(ev.target.value)), 0, twin.data.frames.length - 1);
      twinShowFrame();
    });
    $('wow-twin-nodes').addEventListener('click', function (ev) {
      var btn = ev.target.closest ? ev.target.closest('[data-node]') : null;
      if (!btn) return;
      twin.selected = btn.getAttribute('data-node');
      twin.lastFrameShown = -1;
      twinShowFrame();
    });
    $('wow-twin-canvas').addEventListener('click', function (ev) {
      var rect = ev.target.getBoundingClientRect();
      var x = (ev.clientX - rect.left) / rect.width * TWIN_W;
      var y = (ev.clientY - rect.top) / rect.height * TWIN_H;
      var best = null, bestD = 60;
      twin.data.nodes.forEach(function (n) {
        var p = nodePos(n);
        var dist = Math.hypot(p.x - x, p.y - y);
        if (dist < bestD) { bestD = dist; best = n; }
      });
      if (best) {
        twin.selected = best.id;
        twin.lastFrameShown = -1;
        twinShowFrame();
      }
    });
    window.addEventListener('resize', function () { twinDraw(0); });

    $('wow-heal-run').addEventListener('click', function () { healRun(false); });
    $('wow-heal-showall').addEventListener('click', function () { healRun(true); });
    $('wow-pred-run').addEventListener('click', predRun);
    $('wow-carbon-run').addEventListener('click', carbonRun);

    watchVisibility($('wow-warroom'), war);
    watchVisibility($('wow-twin'), twin);

    warLoad(false);
    twinLoad(false);
    healRun(true);
    predRun();
    attackLoad();
    carbonRun();
    if (!reducedMotion) {
      /* Twin idles as a living backdrop once scrolled into view;
         war room waits for its one-click start. */
      twinSetPlaying(true);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
