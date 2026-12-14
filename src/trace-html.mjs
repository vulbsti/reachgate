// Self-contained interactive HTML trace viewer (.reachgate/trace.html).
// Zero external CDNs or dependencies: renders concurrent task swimlanes, step scrubbing,
// fault badges, context-switch highlights, and a 1-click replay command copy button.
import { diagnoseFailure } from './sim.mjs';

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderTraceHtml(results, { title = 'reachgate trace viewer' } = {}) {
  const failing = results.filter((r) => r.failure);
  const payload = failing.map((r) => ({
    name: r.name,
    ms: r.ms,
    error: String(r.failure.error?.message ?? r.failure.error),
    hint: diagnoseFailure(r.failure.run),
    reproducible: r.failure.reproducible,
    replayToken: r.replayToken ?? null,
    tasks: [...new Set((r.failure.run.trace ?? []).map((e) => e.task))],
    trace: (r.failure.run.trace ?? []).map((e, idx) => ({
      step: idx + 1,
      task: e.task,
      op: e.op,
      text: e.text,
      key: e.key ?? null,
      postEffectTimeout: !!e.postEffectTimeout,
      eventSeq: e.eventSeq ?? '',
    })),
  }));

  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(title)}</title>
<style>
  :root {
    --bg: #0d1117; --panel: #161b22; --border: #30363d; --text: #e6edf3;
    --muted: #8b949e; --red: #f85149; --red-bg: rgba(248,81,73,.14);
    --amber: #d29922; --blue: #58a6ff; --green: #3fb950; --purple: #bc8cff;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f6f8fa; --panel: #ffffff; --border: #d0d7de; --text: #1f2328;
      --muted: #656d76; --red: #cf222e; --red-bg: rgba(207,34,46,.10);
      --amber: #9a6700; --blue: #0969da; --green: #1a7f37; --purple: #8250df;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); }
  header { padding: 16px 24px; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center; gap: 16px; background: var(--panel); }
  header h1 { margin: 0; font-size: 16px; font-weight: 600; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--red-bg); color: var(--red); }
  .main { display: grid; grid-template-columns: 1fr 340px; min-height: calc(100vh - 57px); }
  @media (max-width: 900px) { .main { grid-template-columns: 1fr; } }
  .timeline { padding: 20px 24px; overflow-x: auto; }
  .sidebar { border-left: 1px solid var(--border); background: var(--panel); padding: 20px; }
  .card { border: 1px solid var(--border); border-radius: 8px; padding: 14px 16px; margin-bottom: 16px; background: var(--panel); }
  .rule { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 13px; color: var(--red); white-space: pre-wrap; margin: 6px 0 0; }
  .hint { font-size: 13px; color: var(--amber); margin-top: 8px; }
  .controls { display: flex; align-items: center; gap: 8px; margin-bottom: 14px; flex-wrap: wrap; }
  button { background: var(--panel); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 12px; cursor: pointer; font-size: 13px; }
  button:hover { border-color: var(--blue); }
  select { background: var(--panel); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; font-size: 13px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th { text-align: left; padding: 8px 10px; border-bottom: 2px solid var(--border); color: var(--muted); font-weight: 600; font-family: ui-monospace, monospace; }
  td { padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
  tr.step-row { cursor: pointer; }
  tr.step-row:hover { background: rgba(88,166,255,.07); }
  tr.step-row.active { background: rgba(88,166,255,.16); outline: 1px solid var(--blue); }
  .pill { display: inline-block; padding: 3px 8px; border-radius: 6px; font-family: ui-monospace, monospace; font-size: 12px; border: 1px solid var(--border); }
  .op-read { border-color: var(--blue); }
  .op-write { border-color: var(--purple); }
  .op-service { border-color: var(--green); }
  .op-fault { border-color: var(--red); background: var(--red-bg); color: var(--red); }
  .op-timer { border-color: var(--amber); color: var(--amber); }
  .switch-tag { font-size: 11px; color: var(--amber); margin-left: 6px; }
  .mono { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; word-break: break-all; }
  .label { font-size: 11px; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); margin: 14px 0 4px; }
</style>
</head>
<body>
<header>
  <div><span class="badge">FAIL</span> <h1 style="display:inline;margin-left:8px">${escHtml(title)}</h1></div>
  <div id="picker-wrap"></div>
</header>
<div class="main">
  <div class="timeline">
    <div class="card" id="summary"></div>
    <div class="controls">
      <button id="prev">← Prev</button>
      <button id="next">Next →</button>
      <span id="counter" class="mono" style="color:var(--muted)"></span>
      <button id="copy" style="margin-left:auto">Copy replay command</button>
    </div>
    <div id="grid"></div>
  </div>
  <aside class="sidebar" id="inspector"></aside>
</div>
<script>
const CASES = ${safeJson};
let caseIdx = 0;
let stepIdx = 0;

function render() {
  if (!CASES.length) {
    document.getElementById('summary').innerHTML = 'No failing traces recorded.';
    return;
  }
  const c = CASES[caseIdx];
  stepIdx = Math.max(0, Math.min(stepIdx, Math.max(0, c.trace.length - 1)));

  const pw = document.getElementById('picker-wrap');
  if (CASES.length > 1) {
    pw.innerHTML = '<select id="case-sel">' + CASES.map((x, i) => '<option value="' + i + '"' + (i === caseIdx ? ' selected' : '') + '>' + esc(x.name) + '</option>').join('') + '</select>';
    document.getElementById('case-sel').onchange = (e) => { caseIdx = Number(e.target.value); stepIdx = 0; render(); };
  } else {
    pw.innerHTML = '<span class="mono" style="color:var(--muted)">' + esc(c.name) + '</span>';
  }

  document.getElementById('summary').innerHTML =
    '<div style="font-weight:600">' + esc(c.name) + ' (' + c.ms + 'ms)</div>' +
    '<pre class="rule">' + esc(c.error) + '</pre>' +
    (c.hint ? '<div class="hint">Why it happened: ' + esc(c.hint) + '</div>' : '');

  document.getElementById('counter').textContent = c.trace.length ? ('Step ' + (stepIdx + 1) + ' / ' + c.trace.length) : '0 steps';

  let html = '<table><thead><tr><th style="width:46px">#</th>';
  for (const t of c.tasks) html += '<th>' + esc(t === 'clock' ? '[clock]' : t + '()') + '</th>';
  html += '</tr></thead><tbody>';

  c.trace.forEach((e, i) => {
    const switched = i > 0 && c.trace[i - 1].task !== e.task;
    html += '<tr class="step-row' + (i === stepIdx ? ' active' : '') + '" data-i="' + i + '">';
    html += '<td class="mono" style="color:var(--muted)">' + e.step + '</td>';
    for (const t of c.tasks) {
      if (t === e.task) {
        html += '<td><span class="pill op-' + esc(e.op) + '">' + esc(e.text) + '</span>' + (switched ? '<span class="switch-tag">⇄ switch</span>' : '') + '</td>';
      } else {
        html += '<td></td>';
      }
    }
    html += '</tr>';
  });
  html += '</tbody></table>';
  document.getElementById('grid').innerHTML = html;
  document.querySelectorAll('.step-row').forEach((row) => {
    row.onclick = () => { stepIdx = Number(row.dataset.i); render(); };
  });

  const cur = c.trace[stepIdx];
  const insp = document.getElementById('inspector');
  if (!cur) {
    insp.innerHTML = '<div class="muted">No trace steps.</div>';
  } else {
    insp.innerHTML =
      '<div style="font-weight:600;margin-bottom:8px">Step ' + cur.step + ' Inspector</div>' +
      '<div class="label">Task</div><div class="mono">' + esc(cur.task === 'clock' ? '[clock]' : cur.task + '()') + '</div>' +
      '<div class="label">Operation</div><div class="mono">' + esc(cur.op) + (cur.key ? ' · key "' + esc(cur.key) + '"' : '') + '</div>' +
      '<div class="label">Detail</div><div class="mono" style="margin-top:4px">' + esc(cur.text) + '</div>' +
      (cur.eventSeq ? '<div class="label">Event Sequence So Far</div><div class="mono">' + esc(cur.eventSeq) + '</div>' : '') +
      (c.replayToken ? '<div class="label">Replay Command</div><div class="mono">REACHGATE_REPLAY=' + esc(c.replayToken) + '</div>' : '');
  }
}

function esc(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

document.getElementById('prev').onclick = () => { stepIdx--; render(); };
document.getElementById('next').onclick = () => { stepIdx++; render(); };
document.getElementById('copy').onclick = () => {
  const c = CASES[caseIdx];
  if (c?.replayToken && navigator.clipboard) {
    navigator.clipboard.writeText('REACHGATE_REPLAY=' + c.replayToken);
  }
};
window.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { stepIdx--; render(); }
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { stepIdx++; render(); }
});
render();
</script>
</body>
</html>
`;
}
