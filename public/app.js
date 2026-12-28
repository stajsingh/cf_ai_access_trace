const $ = (q) => document.querySelector(q);
const input = $('input');
let state,
  busy = false;
let flow = location.hash === '#xjwt' ? 'xjwt' : 'atx';
const actor = () => $('#actor').value;
const utc = (seconds) => new Date(seconds * 1000).toISOString().slice(11, 19);
const node = (tag, value, cls = '') => {
  const el = document.createElement(tag);
  el.className = cls;
  el.textContent = value;
  return el;
};
function button(parent, label, handler, primary = false) {
  const b = node('button', label, primary ? 'primary' : '');
  b.onclick = handler;
  parent.append(b);
}

async function api(route, body = {}) {
  const response = await fetch('/api/' + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ flow, actor: actor(), revision: state?.revision, ...body }),
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error || 'Request failed.');
  return data;
}

async function run(route, body = {}) {
  if (busy) return;
  busy = true;
  $('#error').textContent = '';
  $('main').inert = true;
  $('#ai').textContent = route === 'chat' ? 'Analyzing…' : 'Checking…';
  try {
    state = await api(route, body);
    if (route === 'chat') input.value = '';
    render();
  } catch (err) {
    $('#error').textContent = err.message;
    try {
      state = await api('state');
      render();
    } catch {
      $('#ai').textContent = 'Offline';
    }
  } finally {
    $('main').inert = false;
    busy = false;
  }
}
function bubble(name, message, user = false) {
  const box = node('div', '', user ? 'bubble user' : 'bubble');
  box.append(node('small', name), node('div', message));
  $('#chat').append(box);
}
function render() {
  const atx = flow === 'atx';
  const trace = state.traces[flow];
  const grant = state.grant;
  const phase = state.phase;
  const ok = trace.status === 200;
  const rotated = state.generation !== state.bound;
  $('#ai').textContent = state.ai ? 'Pi / Workers AI configured' : 'Local · Rules';
  for (const b of document.querySelectorAll('nav button'))
    b.setAttribute('aria-pressed', b.dataset.flow === flow);
  $('#title').textContent = atx ? 'Can release-bot deploy?' : 'Does the token match the key?';
  $('#intro').textContent = atx
    ? 'Exchange a GitHub workflow identity for an API token. Test a temporary grant against staging and production.'
    : 'Rotate a checkout workload’s signing key. Compare its proof of possession with the binding in its access token.';
  $('#chat').replaceChildren();
  bubble(
    'Access Trace',
    atx
      ? 'Start with a staging deploy. GitHub authenticated the workflow. Check which permission the deploy API requires.'
      : 'Checkout starts with a matching key and token. Rotate the workload key to reproduce an authentication failure.',
  );
  for (const h of state.history.filter((h) => h.flow === flow && h.event !== 'start')) {
    bubble(h.actor + ' · ' + utc(h.time), h.question || labels[h.event], true);
    bubble(h.mode, h.detail);
    if (h.agentTools?.length) {
      const reads = node('details', '', 'reads');
      reads.append(node('summary', 'View tool calls · ' + h.agentTools.length));
      for (const name of h.agentTools) reads.append(node('code', name + ' · read only'));
      $('#chat').append(reads);
    }
  }
  $('#chat').scrollTop = $('#chat').scrollHeight;
  $('#suggestions').replaceChildren();
  const suggestions = atx
    ? ['Why did the API return ' + trace.status + '?', 'What is the approval status?', 'Check staging']
    : ['Explain the key binding', 'What should I do next?', 'Check checkout'];
  suggestions.push(atx ? 'Compare staging and production' : 'Why is replay denied?');
  for (const q of suggestions) button($('#suggestions'), q, () => run('chat', { message: q }));
  const checks = state.checks?.[flow] || [];
  const prior = checks.at(-2);
  $('#delta').textContent = prior ? 'Previous check: ' + prior.status + ' · ' + prior.reason : '';
  $('#boundary').replaceChildren();
  for (const item of trace.boundary || []) {
    const box = node('div', '', 'probe');
    box.append(node('span', item.target), node('b', item.status, item.status === 200 ? 'green' : 'red'));
    $('#boundary').append(box);
  }
  const repaired = !atx && state.generation === 2 && !rotated;
  const verified = atx
    ? phase === 'approved' &&
      checks.some((t) => t.environment === 'staging' && t.status === 200 && t.time >= grant.reviewed)
    : repaired && ok;
  const stages = atx
    ? [
        ['Diagnose', true],
        ['Request', phase === 'pending' || phase === 'approved'],
        ['Review', phase === 'approved'],
        ['Verify staging', verified],
      ]
    : [
        ['Baseline', true],
        ['Rotate key', state.generation === 2],
        ['Exchange token', repaired],
        ['Verify binding', verified],
      ];
  $('#milestones').replaceChildren();
  for (const [label, done] of stages)
    $('#milestones').append(node('span', (done ? '✓ ' : '○ ') + label, done ? 'done' : ''));
  $('#progress').textContent = stages.filter((x) => x[1]).length + ' of ' + stages.length + ' checks';
  $('#next').textContent = atx
    ? phase === 'pending'
      ? 'Sam reviews the request. Jordan cannot self-approve.'
      : phase === 'approved'
        ? verified
          ? 'Staging allowed. The same token still fails in production.'
          : 'Run Check staging to verify the current grant.'
        : 'Request staging access as Jordan. Production stays out of scope.'
    : rotated
      ? 'Exchange the token to bind it to the new key.'
      : repaired
        ? 'Checkout recovered. The same proof still fails on replay.'
        : 'Rotate the checkout key to reproduce a stale token.';
  $('#result').textContent = trace.status + (ok ? ' ALLOW' : ' DENY');
  $('#result').className = ok ? 'green' : 'red';
  $('#reason').textContent = trace.reason + ' · ' + utc(trace.time) + ' UTC';
  $('#steps').replaceChildren();
  for (const [name, desc, pass] of trace.steps) {
    const li = node('li', '', pass ? 'pass' : 'fail');
    li.append(node('strong', name), node('div', desc));
    $('#steps').append(li);
  }
  $('#claims').textContent = JSON.stringify(trace.claims, null, 2);
  $('#stateTitle').textContent = atx ? 'Staging request' : 'Key binding';
  $('#phase').textContent = atx
    ? phase === 'none'
      ? 'No request'
      : phase
    : rotated
      ? 'Stale'
      : 'Matched';
  $('#state').replaceChildren();
  $('#controls').replaceChildren();
  function act(action, primary = false) {
    button(
      $('#controls'),
      labels[action],
      () => run('action', { action, requestId: grant?.id }),
      primary,
    );
  }
  if (atx) {
    $('#state').append(node('p', 'release-bot · acme/storefront · deploy:write'));
    if (
      (phase === 'approved' && grant.reviewed >= trace.time && trace.status !== 200) ||
      (phase === 'expired' && trace.status === 200)
    ) {
      $('#state').append(node('p', 'Access changed since the last check. Check staging again.'));
    }
    if (grant) {
      $('#state').append(
        node(
          'p',
          'Jordan requested · ' +
            utc(grant.requested) +
            ' UTC' +
            (grant.reviewer ? ' · Sam reviewed at ' + utc(grant.reviewed) + ' UTC' : ''),
        ),
      );
      if (phase === 'pending' || phase === 'approved')
        $('#state').append(node('p', 'Expires at ' + utc(grant.expires) + ' UTC'));
    }
    if (phase === 'pending') {
      if (actor() === 'sam') {
        act('approve', true);
        act('reject');
      } else
        button(
          $('#controls'),
          'Switch to Sam to review',
          () => {
            $('#actor').value = 'sam';
            render();
          },
          true,
        );
    } else if (phase !== 'approved' && actor() === 'jordan') act('request', true);
    else if (phase !== 'approved')
      button($('#controls'), 'Switch to Jordan', () => {
        $('#actor').value = 'jordan';
        render();
      });
    act('staging', phase === 'approved');
    act('production');
  } else {
    $('#state').append(
      node('p', 'Workload key v' + state.generation + ' · Token bound to v' + state.bound),
    );
    if (actor() !== 'jordan')
      button($('#controls'), 'Switch to Jordan', () => {
        $('#actor').value = 'jordan';
        render();
      });
    else if (rotated) act('exchange', true);
    else if (state.generation === 1) act('rotate', true);
    act('check');
  }
  $('#events').replaceChildren();
  for (const e of state.audit) {
    const row = node('div', '', 'event');
    row.append(
      node('span', utc(e.ts)),
      node('strong', e.actor),
      node('span', e.flow.toUpperCase() + ' / ' + e.action),
      node('span', e.detail),
    );
    $('#events').append(row);
  }
}
const labels = {
  request: 'Request 15 min',
  approve: 'Approve staging',
  reject: 'Reject',
  staging: 'Check staging',
  production: 'Check production',
  rotate: 'Rotate key',
  exchange: 'Exchange token',
  check: 'Check checkout',
};
for (const b of document.querySelectorAll('nav button'))
  b.onclick = () => {
    flow = b.dataset.flow;
    location.hash = flow;
    input.value = '';
    if (state) render();
  };
$('#actor').onchange = () => {
  if (state) render();
};
$('#reset').onclick = () => {
  if (state && confirm('Clear both scenarios and their audit history?')) run('reset');
};
$('form').onsubmit = (e) => {
  e.preventDefault();
  run('chat', { message: input.value });
};
$('#export').onclick = () => {
  if (!state) return;
  const receipt = {
    scenario: flow,
    revision: state.revision,
    exported: new Date().toISOString(),
    synthetic: true,
    lastCheck: state.traces[flow],
    checks: state.checks?.[flow],
    phase: flow === 'atx' ? state.phase : undefined,
    audit: state.audit.filter((e) => e.flow === flow || e.action === 'start'),
  };
  const link = node('a', '');
  link.href = URL.createObjectURL(
    new Blob([JSON.stringify(receipt, null, 2)], { type: 'application/json' }),
  );
  link.download = 'access-trace-' + flow + '-' + state.revision + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
};
await run('state');
setInterval(async () => {
  if (busy || !state || document.hidden) return;
  const rev = state.revision;
  try {
    const fresh = await api('state');
    if (!busy && state.revision === rev && (rev !== fresh.revision || state.phase !== fresh.phase)) {
      state = fresh;
      render();
    }
  } catch {
    $('#ai').textContent = 'Reconnecting…';
  }
}, 5000);
