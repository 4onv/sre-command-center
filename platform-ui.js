/* AegisOps platform UI — wiring for platform.js modules. */
(function () {
  'use strict';
  var P = window.AegisPlatform;
  if (!P) return;
  function $(id) { return document.getElementById(id); }
  function val(id) { return Number($(id).value); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function kv(el, rows) {
    el.innerHTML = rows.map(function (r) {
      return '<dt>' + esc(r[0]) + '</dt><dd>' + esc(r[1]) + '</dd>';
    }).join('');
  }
  function pill(text, cls) { return '<span class="pill ' + cls + '">' + esc(text) + '</span>'; }
  function healthPill(h) {
    return pill(h, h === 'healthy' ? 'ok' : h === 'degraded' ? 'warn' : 'bad');
  }
  function lineChart(points, series, yLabel) {
    var W = 880, H = 260, padL = 56, padR = 16, padT = 18, padB = 34;
    var maxX = Math.max.apply(null, points.map(function (p) { return p.x; }).concat([1]));
    var maxY = 0;
    series.forEach(function (s) {
      points.forEach(function (p) { maxY = Math.max(maxY, p[s.key] || 0); });
    });
    maxY = maxY * 1.15 || 1;
    function X(x) { return padL + (x / maxX) * (W - padL - padR); }
    function Y(y) { return H - padB - (y / maxY) * (H - padT - padB); }
    var out = ['<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(yLabel) + '">'];
    for (var i = 0; i <= 4; i++) {
      var gy = padT + i * (H - padT - padB) / 4;
      var gv = maxY * (1 - i / 4);
      out.push('<line class="gridline" x1="' + padL + '" y1="' + gy + '" x2="' + (W - padR) + '" y2="' + gy + '"/>');
      out.push('<text x="' + (padL - 8) + '" y="' + (gy + 4) + '" text-anchor="end">' + gv.toFixed(gv < 10 ? 1 : 0) + '</text>');
    }
    out.push('<line class="axis" x1="' + padL + '" y1="' + (H - padB) + '" x2="' + (W - padR) + '" y2="' + (H - padB) + '"/>');
    out.push('<text x="' + padL + '" y="14">' + esc(yLabel) + '</text>');
    series.forEach(function (s, si) {
      var d = points.map(function (p, i) {
        return (i === 0 ? 'M' : 'L') + X(p.x).toFixed(1) + ' ' + Y(p[s.key] || 0).toFixed(1);
      }).join(' ');
      if (si === 0) {
        out.push('<path class="area-a" d="' + d + ' L' + X(maxX) + ' ' + (H - padB) + ' L' + padL + ' ' + (H - padB) + ' Z"/>');
      }
      out.push('<path class="' + (si === 0 ? 'series-a' : 'series-b') + '" d="' + d + '"/>');
      out.push('<text x="' + (W - padR - 190) + '" y="' + (16 + si * 16) + '">' + esc(s.label) + '</text>');
    });
    out.push('<text x="' + (W - padR) + '" y="' + (H - 8) + '" text-anchor="end">time</text></svg>');
    return out.join('');
  }

  var serviceNames = (P.SERVICES || []).map(function (s) { return s.name; });
  ['topo-fail-service', 'chaos-target'].forEach(function (id) {
    $(id).innerHTML = serviceNames.map(function (n) {
      return '<option' + (n === 'orders' ? ' selected' : '') + '>' + esc(n) + '</option>';
    }).join('');
  });

  /* 5 topology */
  var POS = {
    'api-gateway': [110, 190], 'auth': [330, 60], 'orders': [330, 190], 'search': [330, 320],
    'payments': [560, 110], 'inventory': [560, 250], 'notifications': [790, 110], 'worker': [790, 290]
  };
  function renderTopology() {
    var failures = {};
    failures[$('topo-fail-service').value] = val('topo-severity') / 100;
    var r = P.simulateTopology({
      ticks: val('topo-ticks'), failures: failures, trafficMultiplier: val('topo-traffic')
    });
    var last = r.ticks[r.ticks.length - 1];
    kv($('topo-summary'), [
      ['Peak system error rate', (r.summary.peakErrorRate * 100).toFixed(2) + '%'],
      ['Minimum availability', r.summary.minAvailability + '%'],
      ['Services affected', r.summary.affectedCount + ' of ' + serviceNames.length],
      ['Blast radius (dependents)', r.blastRadius.length ? r.blastRadius.join(', ') : 'none']
    ]);
    $('topo-verdict').textContent = r.summary.verdict;
    var edges = '', nodes = '';
    (P.SERVICES || []).forEach(function (s) {
      (s.deps || []).forEach(function (d) {
        if (POS[s.name] && POS[d]) {
          edges += '<line class="edge" x1="' + POS[s.name][0] + '" y1="' + POS[s.name][1] +
            '" x2="' + POS[d][0] + '" y2="' + POS[d][1] + '"/>';
        }
      });
    });
    serviceNames.forEach(function (n) {
      var st = last.services[n] || {};
      var p = POS[n] || [450, 190];
      nodes += '<g><rect class="node ' + esc(st.health || 'healthy') + '" x="' + (p[0] - 78) +
        '" y="' + (p[1] - 30) + '" width="156" height="60" rx="12"/>' +
        '<text x="' + p[0] + '" y="' + (p[1] - 4) + '">' + esc(n) + '</text>' +
        '<text class="sub" x="' + p[0] + '" y="' + (p[1] + 16) + '">' + esc(st.health || '') +
        ' · err ' + esc((st.errorRate * 100).toFixed(2)) + '% · ' + esc(st.replicas) + ' pods</text></g>';
    });
    $('topo-graph').innerHTML = '<svg viewBox="0 0 900 390">' + edges + nodes + '</svg>';
    document.querySelector('#topo-table tbody').innerHTML = serviceNames.map(function (n) {
      var st = last.services[n] || {};
      return '<tr><td>' + esc(n) + '</td><td>' + healthPill(st.health || 'healthy') +
        '</td><td>' + esc(st.errorRate) + '%</td><td>' + esc(st.latencyMs) + ' ms</td><td>' +
        esc(st.cpu) + '%</td><td>' + esc(st.replicas) + '</td></tr>';
    }).join('');
    $('topo-chart').innerHTML = lineChart(
      r.ticks.map(function (t) { return { x: t.tick, err: t.systemErrorRate * 100 }; }),
      [{ key: 'err', label: 'system error rate %' }], 'System error rate % per tick');
  }

  /* 6 chaos */
  function renderChaos() {
    var r = P.chaosExperiment({
      fault: $('chaos-fault').value, target: $('chaos-target').value,
      durationMin: val('chaos-duration'), sloTarget: val('chaos-slo')
    });
    kv($('chaos-summary'), [
      ['Recovery time estimate', r.recoveryMin + ' min'],
      ['Downtime equivalent', r.sloImpact.downtimeEquivalentMin + ' min'],
      ['Error budget consumed (30d)', r.sloImpact.errorBudgetConsumedPct + '%'],
      ['Burn rate during experiment', r.sloImpact.burnRate + 'x']
    ]);
    $('chaos-verdict').textContent = r.verdict;
    $('chaos-timeline').innerHTML = r.timeline.map(function (e) {
      return '<li><strong>T+' + esc(e.tMin) + 'm</strong> ' + esc(e.event) +
        (e.detail ? ' — ' + esc(e.detail) : '') + '</li>';
    }).join('');
    $('chaos-mitigations').innerHTML = r.mitigations.map(function (m) {
      return '<li>' + esc(m) + '</li>';
    }).join('');
  }

  /* 7 HPA */
  function renderHpa() {
    var r = P.hpaSimulate({
      baseRps: val('hpa-base'), peakRps: val('hpa-peak'), rampMin: val('hpa-ramp'),
      durationMin: val('hpa-duration'), cpuTarget: val('hpa-cpu'), perPodRps: val('hpa-perpod'),
      minReplicas: val('hpa-min'), maxReplicas: val('hpa-max')
    });
    kv($('hpa-summary'), [
      ['Peak replicas', String(r.peakReplicas)],
      ['Average replicas', String(r.avgReplicas)],
      ['Estimated cost (window)', '$' + r.costUsd],
      ['Throttled traffic', r.throttledRps + ' req/s peak']
    ]);
    $('hpa-events').innerHTML = r.scaleEvents.length ? r.scaleEvents.map(function (e) {
      return '<li>T+' + esc(e.t) + 'm: ' + esc(e.from) + ' → ' + esc(e.to) +
        ' replicas (' + esc(e.reason) + ')</li>';
    }).join('') : '<li>No scale events in this window.</li>';
    var maxRps = Math.max.apply(null, r.points.map(function (p) { return p.rps; }).concat([1]));
    $('hpa-chart').innerHTML = lineChart(
      r.points.map(function (p) {
        return { x: p.t, replicas: p.replicas, rpsScaled: p.rps / maxRps * r.peakReplicas };
      }),
      [{ key: 'replicas', label: 'replicas' }, { key: 'rpsScaled', label: 'traffic (scaled)' }],
      'Replicas vs traffic');
  }

  /* 8 GitOps */
  function renderGitops() {
    var state = P.gitopsState();
    var r = P.gitopsDiff(state.desired, state.live);
    kv($('gitops-summary'), [
      ['Sync status', r.summary.syncStatus],
      ['Health', r.summary.health],
      ['Synced / OutOfSync', r.summary.synced + ' / ' + r.summary.outOfSync],
      ['Missing / Orphaned', r.summary.missing + ' / ' + r.summary.orphaned]
    ]);
    document.querySelector('#gitops-table tbody').innerHTML = r.resources.map(function (res) {
      var cls = res.status === 'Synced' ? 'ok' : res.status === 'OutOfSync' ? 'warn' : 'bad';
      var drift = (res.diffs || []).map(function (d) {
        return esc(d.field) + ': ' + esc(d.live) + ' → ' + esc(d.desired);
      }).join('<br>') || '—';
      return '<tr><td>' + esc(res.wave) + '</td><td>' + esc(res.kind) + '/' + esc(res.name) +
        '<br><small>' + esc(res.namespace) + '</small></td><td>' + pill(res.status, cls) +
        '</td><td>' + healthPill(String(res.health).toLowerCase()) + '</td><td>' + drift + '</td></tr>';
    }).join('');
    $('gitops-plan').innerHTML = r.syncPlan.map(function (step) {
      var text = typeof step === 'string' ? step :
        'Wave ' + step.wave + ': ' + (step.actions || []).map(function (a) { return typeof a === 'string' ? a : a.action + ' ' + a.kind + '/' + a.name + ' (' + a.reason + ')'; }).join('; ');
      return '<li>' + esc(text) + '</li>';
    }).join('');
    $('gitops-yaml').textContent = P.argocdApplicationYaml({});
  }

  /* 9 policy */
  function renderPolicy() {
    var resources = $('pol-resources').checked;
    var r = P.evaluatePolicy({
      image: $('pol-image').value, replicas: val('pol-replicas'),
      cpuRequest: resources ? '250m' : '', memRequest: resources ? '256Mi' : '',
      cpuLimit: resources ? '500m' : '', memLimit: resources ? '512Mi' : '',
      runAsRoot: $('pol-root').checked, privileged: $('pol-privileged').checked,
      publicIngress: $('pol-public').checked, tlsEnabled: $('pol-tls').checked,
      secretsInEnv: $('pol-secrets').checked, readOnlyRootFs: $('pol-readonly').checked,
      networkPolicy: $('pol-netpol').checked, probes: $('pol-probes').checked,
      serviceAccount: $('pol-sa').checked ? 'orders-api' : 'default'
    });
    var meter = $('policy-meter');
    meter.style.width = r.score + '%';
    meter.className = 'meter-fill' + (r.score < 60 ? ' danger' : r.score < 85 ? ' warn' : '');
    kv($('policy-summary'), [
      ['Policy score', r.score + ' / 100'],
      ['Rules passed', r.passed + ' of ' + (r.passed + r.failed)],
      ['Rules failed', String(r.failed)]
    ]);
    $('policy-verdict').textContent = r.verdict;
    document.querySelector('#policy-table tbody').innerHTML = r.results.map(function (x) {
      return '<tr><td>' + esc(x.name) + '<br><small>' + esc(x.id) + '</small></td><td>' +
        pill(x.severity, x.severity === 'critical' || x.severity === 'high' ? 'bad' :
          x.severity === 'medium' ? 'warn' : 'info') + '</td><td>' +
        pill(x.pass ? 'PASS' : 'FAIL', x.pass ? 'ok' : 'bad') + '</td><td>' +
        esc(x.pass ? '—' : x.remediation) + '</td></tr>';
    }).join('');
    $('policy-yaml').textContent = r.kyvernoYaml;
  }

  /* 10 cost */
  function costRows(el, side) {
    document.querySelector(el + ' tbody').innerHTML = side.lineItems.map(function (li) {
      return '<tr><td>' + esc(li.item) + '</td><td>' + esc(li.detail) + '</td><td>$' +
        esc(li.monthly) + '</td></tr>';
    }).join('') + '<tr><td><strong>Total</strong></td><td></td><td><strong>$' +
      esc(side.total) + '</strong></td></tr>';
  }
  function renderCost() {
    var r = P.cloudCost({
      nodes: val('cost-nodes'), nodeVcpu: val('cost-vcpu'), nodeMemGb: val('cost-mem'),
      requestsMillions: val('cost-requests'), logGb: val('cost-logs'),
      egressGb: val('cost-egress'), storageGb: 200
    });
    kv($('cost-summary'), [
      ['Azure monthly estimate', '$' + r.azure.total],
      ['AWS monthly estimate', '$' + r.aws.total],
      ['Cheaper cloud', r.cheaper],
      ['Saving', '$' + r.monthlySaving + '/mo · $' + r.annualSaving + '/yr']
    ]);
    $('cost-verdict').textContent = r.disclaimer;
    costRows('#cost-azure', r.azure);
    costRows('#cost-aws', r.aws);
    var max = Math.max(r.azure.total, r.aws.total, 1);
    function bar(y, label, total, cls) {
      var w = Math.max(8, total / max * 640);
      return '<text x="10" y="' + (y + 22) + '">' + label + '</text>' +
        '<rect class="' + cls + '" x="90" y="' + y + '" width="' + w + '" height="30" rx="6"/>' +
        '<text x="' + (100 + w) + '" y="' + (y + 20) + '">$' + total + '/mo</text>';
    }
    $('cost-chart').innerHTML = '<svg viewBox="0 0 880 130">' +
      bar(18, 'Azure', r.azure.total, 'bar-azure') + bar(68, 'AWS', r.aws.total, 'bar-aws') + '</svg>';
    $('cost-levers').innerHTML = r.levers.map(function (l) {
      return '<li><strong>' + esc(l.name) + '</strong> — save ~' + esc(l.savingPct) + '%: ' +
        esc(l.note) + '</li>';
    }).join('');
  }

  /* 11 incident */
  function renderIncident() {
    var r = P.incidentCommander({ rootCause: $('inc-cause').value });
    kv($('incident-summary'), [
      ['Raw alerts', String(r.alerts.length)],
      ['Duplicate alerts removed', String(r.dedupedCount)],
      ['Alert groups', String(r.groups.length)],
      ['Top probable cause', r.rootCauses[0] ? r.rootCauses[0].cause : '—']
    ]);
    document.querySelector('#incident-groups tbody').innerHTML = r.groups.map(function (g) {
      return '<tr><td>' + esc(g.key) + '<br><small>' + esc((g.services || []).join(', ')) +
        '</small></td><td>' + esc(g.count) + '</td><td>' +
        pill(g.severity, /crit|sev1|p1/i.test(g.severity) ? 'bad' : 'warn') + '</td></tr>';
    }).join('');
    $('incident-causes').innerHTML = r.rootCauses.map(function (c) {
      return '<li><strong>' + esc(c.cause) + '</strong> — ' + esc(Math.round(c.confidence <= 1 ? c.confidence * 100 : c.confidence)) + '% confidence' +
        '<div class="conf-bar"><div class="conf-fill" style="width:' + esc(c.confidence <= 1 ? c.confidence * 100 : c.confidence) + '%"></div></div>' +
        '<small>' + esc((c.evidence || []).join(' · ')) + '</small></li>';
    }).join('');
    $('incident-escalation').innerHTML = r.escalation.map(function (e) {
      return '<li>After ' + esc(e.afterMin) + ' min: ' + esc(e.who) + ' via ' + esc(e.channel) + '</li>';
    }).join('');
    $('incident-timeline').innerHTML = r.timeline.map(function (e) {
      return '<li><strong>T+' + esc(e.tMin) + 'm</strong> ' + esc(e.event) + '</li>';
    }).join('');
    $('incident-postmortem').textContent = r.postmortemMd;
  }

  [['topology-form', renderTopology], ['chaos-form', renderChaos], ['hpa-form', renderHpa],
   ['policy-form', renderPolicy], ['cost-form', renderCost], ['incident-form', renderIncident]
  ].forEach(function (pair) {
    $(pair[0]).addEventListener('input', pair[1]);
    $(pair[0]).addEventListener('change', pair[1]);
    $(pair[0]).addEventListener('submit', function (e) { e.preventDefault(); });
  });
  $('incident-download').addEventListener('click', function () {
    var blob = new Blob([$('incident-postmortem').textContent], { type: 'text/markdown' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'postmortem-' + $('inc-cause').value + '.md';
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    URL.revokeObjectURL(a.href);
  });
  renderTopology(); renderChaos(); renderHpa(); renderGitops();
  renderPolicy(); renderCost(); renderIncident();
})();
