const root = document.querySelector('#app');
const $ = (selector) => document.querySelector(selector);

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char]);

const fmt = (minor, currencyCode) =>
  new Intl.NumberFormat(currencyCode === 'INR' ? 'en-IN' : 'en-US', {
    style: 'currency',
    currency: currencyCode,
    maximumFractionDigits: 2,
  }).format(minor / 100);

const date = (iso) =>
  new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

const ICON_PATHS = {
  shield: 'M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11Z M9 12l2 2 4-4',
  home: 'M3 10l9-7 9 7v10H3Z M9 20v-7h6v7',
  file: 'M6 3h8l4 4v14H6Z M14 3v5h5 M9 12h6 M9 16h6',
  folder: 'M3 6h7l2 2h9v12H3Z',
  plug: 'M9 3v5 M15 3v5 M7 8h10v4a5 5 0 0 1-10 0Z M12 17v5',
  plus: 'M12 5v14 M5 12h14',
  arrow: 'M19 12H5 M12 19l-7-7 7-7',
  external: 'M13 5h6v6 M19 5l-9 9 M19 13v6H5V5h6',
  check: 'M5 12l4 4L19 6',
  refresh: 'M20 11a8 8 0 1 0-2 6 M20 4v7h-7',
};

const icon = (name) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="icon"><path d="${ICON_PATHS[name] || ICON_PATHS.file}"/></svg>`;

const brand = () => `<div class="brand">${icon('shield')}scopelock<span>.</span></div>`;

const statusBadge = (s) =>
  `<span class="status ${esc(s)}">${s === 'pending' ? 'Awaiting approval' : esc(s)}</span>`;

const SAMPLE_PROMPT =
  'Use ScopeLock to read the original scope of the Acme mobile app. The client now requests Google Sign-In, push notifications and an analytics dashboard. These are extra work. Create a draft change order using ₹1,500/hour with 4 hours for sign-in, 4 hours for notifications and 8 hours for analytics, adding 3 business days. Clearly label the estimates and return the review link. Do not publish.';

let state = null;
let view = 'overview';
let filter = 'all';
let currency = 'INR';
let current = null;
let editor = null;
let summaryMode = 'preview';
let refreshTimer;
let toastTimer;

/**
 * Format dense scope summaries or multi-line notes into scannable bullets
 * and a separate caveat callout for disclaimers.
 */
function formatScopeSummary(raw) {
  const text = String(raw || '').trim();
  if (!text) {
    return '<div class="scope-card"><p class="small muted">No scope description provided yet.</p></div>';
  }

  const lines = text
    .split(/\r?\n+/)
    .map((line) => line.replace(/^[-•*]\s*/, '').trim())
    .filter(Boolean);

  const chunks =
    lines.length > 1
      ? lines
      : text
          .split(/(?<=[.!?])\s+(?=[A-Z0-9])/)
          .map((s) => s.trim())
          .filter(Boolean);

  const caveatPattern =
    /^(planning estimates|draft only|subject to review|not published|note:|disclaimer:|assumptions:)/i;
  const mainPoints = [];
  const caveats = [];

  for (const chunk of chunks) {
    if (caveatPattern.test(chunk) || /not published or client-approved/i.test(chunk)) {
      caveats.push(chunk);
    } else {
      mainPoints.push(chunk);
    }
  }

  const formatPoint = (point) => {
    const colonIdx = point.indexOf(':');
    if (colonIdx > 0 && colonIdx <= 36) {
      const label = point.slice(0, colonIdx + 1);
      const rest = point.slice(colonIdx + 1).trim();
      return `<strong>${esc(label)}</strong> ${esc(rest)}`;
    }
    return esc(point);
  };

  return `
    <div class="scope-card">
      ${
        mainPoints.length
          ? `<ul class="scope-list">${mainPoints.map((p) => `<li>${formatPoint(p)}</li>`).join('')}</ul>`
          : ''
      }
      ${
        caveats.length
          ? `<div class="scope-note">${caveats.map((c) => esc(c)).join(' ')}</div>`
          : ''
      }
    </div>`;
}

function toast(message, isError = false) {
  const el = $('#toast');
  el.textContent = message;
  el.className = 'show' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = '';
  }, 4500);
}

async function api(path, method = 'GET', data) {
  const response = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-ScopeLock': '1' },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const payload = await response.json();
  if (!response.ok) {
    throw Object.assign(new Error(payload.error || 'Request failed'), { status: response.status });
  }
  return payload;
}

async function copy(value) {
  try {
    await navigator.clipboard.writeText(value);
    toast('Copied to clipboard');
  } catch {
    window.prompt('Copy this link', value);
  }
}

const actions = {};

function bindEvents() {
  root.onclick = async (e) => {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    try {
      await actions[el.dataset.action]?.(el.dataset);
    } catch (err) {
      toast(err.message, true);
    }
  };

  root.onchange = (e) => {
    if (e.target.id === 'currency') {
      currency = e.target.value;
      render();
    }
    if (e.target.id === 'project' && editor) {
      collect();
      editor.projectId = e.target.value;
      const project = state.projects.find((p) => p.id === editor.projectId);
      editor.currency = project.currency;
      editor.items.forEach((item) => {
        item.rate = project.rate;
      });
      renderEditor();
    }
  };

  root.oninput = (e) => {
    if (e.target.closest('.editable-item')) {
      calc();
    }
  };
}

function nav(targetView) {
  view = targetView;
  current = null;
  editor = null;
  history.replaceState(null, '', '/');
  render();
}

function shell(body) {
  const navItems = [
    ['overview', 'home', 'Overview'],
    ['orders', 'file', 'Change orders'],
    ['projects', 'folder', 'Projects'],
    ['connect', 'plug', 'Connect Claude'],
  ];

  const pageLabel = view === 'editor' ? 'Change order' : view[0].toUpperCase() + view.slice(1);

  return `
    <div class="shell">
      <aside class="side">
        <div class="sidehead">
          ${brand()}
          <div class="mobile-actions">
            <button class="sm" data-action="refresh" aria-label="Refresh">Refresh</button>
            <button class="sm ghost" data-action="logout">Sign out</button>
          </div>
        </div>
        <div class="workspace">
          <span class="avatar">S</span>
          <div>
            <b>Studio workspace</b>
            <p class="small">Agency · Demo</p>
          </div>
        </div>
        <nav class="nav">
          <span class="eyebrow">Workspace</span>
          ${navItems
            .map(
              ([v, iconName, label]) => `
            <button class="${view === v || (view === 'editor' && v === 'orders') ? 'active' : ''}" data-action="nav" data-view="${v}">
              ${icon(iconName)}${label}
            </button>`
            )
            .join('')}
        </nav>
        <div class="sidebottom">
          <div class="connection">
            <div class="small"><span class="dot"></span><b>MCP endpoint ready</b></div>
            <p class="small">Your intelligence. Our workflow.</p>
          </div>
          <button class="ghost" data-action="logout">Sign out</button>
        </div>
      </aside>
      <main class="main">
        <header class="topbar">
          <span class="muted small">Workspace / ${pageLabel}</span>
          <div class="row">
            <button data-action="refresh">${icon('refresh')} Refresh</button>
            <span class="avatar">SL</span>
          </div>
        </header>
        <div class="content">${body}</div>
      </main>
    </div>`;
}

function render() {
  if (!state) return;
  if (view === 'editor') return renderEditor();

  let body;
  if (view === 'connect') body = connectPage();
  else if (view === 'projects') body = projectPage();
  else body = dashboard(view === 'orders');

  root.innerHTML = shell(body);
}

function table(orders) {
  if (!orders.length) {
    return `
      <div class="empty">
        ${icon('file')}
        <h3>No change orders ${filter === 'all' ? 'yet' : 'in this view'}</h3>
        <p>Connect Claude to create your first draft, or create one manually.</p>
        <div class="row wrap">
          <button data-action="nav" data-view="connect">Connect Claude</button>
          <button class="primary" data-action="new">New draft</button>
        </div>
      </div>`;
  }

  return `
    <div class="tablewrap">
      <table>
        <thead>
          <tr>
            <th>Change order</th>
            <th>Status</th>
            <th class="right">Amount</th>
            <th>Origin</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${orders
            .map(
              (o) => `
            <tr class="clickable" data-action="open" data-id="${esc(o.id)}">
              <td>
                <button class="ghost" data-action="open" data-id="${esc(o.id)}">${esc(o.number)} · ${esc(o.title)}</button>
                <div class="small muted">${esc(o.client)} · +${o.days}d</div>
              </td>
              <td>${statusBadge(o.status)}</td>
              <td class="right"><b>${fmt(o.totalMinor, o.currency)}</b></td>
              <td><span class="small muted">${esc(o.source)}</span></td>
              <td class="muted">›</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`;
}

function dashboard(showAll) {
  const byCurrency = state.orders.filter((o) => o.currency === currency);
  const sumStatus = (s) =>
    byCurrency.filter((o) => o.status === s).reduce((total, o) => total + o.totalMinor, 0);

  const approved = sumStatus('approved');
  const pending = sumStatus('pending');
  const closed = byCurrency.filter((o) => ['approved', 'rejected'].includes(o.status));
  const approvalRate = closed.length
    ? `${Math.round((closed.filter((o) => o.status === 'approved').length / closed.length) * 100)}%`
    : '—';

  const rows = state.orders.filter((o) => filter === 'all' || o.status === filter);
  const filterTabs = ['all', 'draft', 'pending', 'approved', 'rejected'];

  return `
    <div class="pagehead">
      <div>
        <div class="eyebrow">Revenue operations</div>
        <h1>${showAll ? 'Change orders' : 'Revenue overview'}</h1>
        <p>${showAll ? 'Manage scope changes from request to decision.' : 'Protect your margins, one scope change at a time.'}</p>
      </div>
      <button class="primary" data-action="new">+ New change order</button>
    </div>

    ${
      showAll
        ? ''
        : `
      <div class="hero">
        <div>
          <div class="eyebrow">Built for the AI-native agency</div>
          <h2>From client request to approved revenue.</h2>
          <p>Let Claude prepare the draft. You control the commercial decision.</p>
        </div>
        <button data-action="nav" data-view="connect">Connect Claude ↗</button>
      </div>

      <div class="row between">
        <h3>Revenue pipeline</h3>
        <select class="input" id="currency" aria-label="Currency">
          <option ${currency === 'INR' ? 'selected' : ''}>INR</option>
          <option ${currency === 'USD' ? 'selected' : ''}>USD</option>
        </select>
      </div>

      <div class="metrics">
        <div class="metric">
          <div class="eyebrow">Approved extra work</div>
          <div class="value green">${fmt(approved, currency)}</div>
          <p class="small">Approved value, not cash received</p>
        </div>
        <div class="metric">
          <div class="eyebrow">Awaiting approval</div>
          <div class="value">${fmt(pending, currency)}</div>
          <p class="small">${byCurrency.filter((o) => o.status === 'pending').length} active client requests</p>
        </div>
        <div class="metric">
          <div class="eyebrow">Approval rate</div>
          <div class="value">${approvalRate}</div>
          <p class="small">${closed.length} recorded decisions</p>
        </div>
      </div>`
    }

    <div class="layout">
      <section class="panel">
        <div class="panelhead">
          <h2>${showAll ? 'All change orders' : 'Recent change orders'}</h2>
          <span class="small muted">${state.orders.length} total</span>
        </div>
        <div class="panelhead tabs">
          ${filterTabs
            .map(
              (f) => `
            <button class="${filter === f ? 'active' : ''}" data-action="filter" data-filter="${f}">
              ${f === 'all' ? 'All' : f === 'pending' ? 'Pending' : f[0].toUpperCase() + f.slice(1)}
            </button>`
            )
            .join('')}
        </div>
        ${table(showAll ? rows : rows.slice(0, 8))}
      </section>

      <section class="panel">
        <div class="panelhead"><h2>Activity</h2></div>
        <div class="panelbody activity">
          ${
            state.activity.length
              ? state.activity
                  .slice(0, 7)
                  .map(
                    (a) => `
                <div>
                  <b class="small">${esc(a.message)}</b>
                  <p class="small">${esc(state.orders.find((o) => o.id === a.orderId)?.number)} · ${esc(a.actor)}</p>
                  <p class="small">${date(a.at)}</p>
                </div>`
                  )
                  .join('')
              : '<p class="small">Activity appears as drafts are created and clients respond.</p>'
          }
        </div>
      </section>
    </div>`;
}

function projectPage() {
  return `
    <div class="pagehead">
      <div>
        <div class="eyebrow">Contract baseline</div>
        <h1>Projects</h1>
        <p>Original scopes provide context for Claude's estimates.</p>
      </div>
    </div>
    <div class="stack">
      ${state.projects
        .map(
          (p) => `
        <section class="panel">
          <div class="panelhead">
            <div>
              <h2>${esc(p.name)}</h2>
              <p>${esc(p.client)}</p>
            </div>
            <b>${fmt(p.rate * 100, p.currency)}/hr</b>
          </div>
          <div class="panelbody stack">
            <div>
              <div class="eyebrow">Agreed scope</div>
              <p class="preserve">${esc(p.scope)}</p>
            </div>
            <p class="small">Project ID: <code>${esc(p.id)}</code></p>
          </div>
        </section>`
        )
        .join('')}
    </div>`;
}

function connectPage() {
  return `
    <div class="pagehead">
      <div>
        <div class="eyebrow">Integrations</div>
        <h1>Connect Claude</h1>
        <p>Bring your own intelligence. ScopeLock never calls an AI API.</p>
      </div>
    </div>
    <div class="layout">
      <div class="stack">
        <section class="panel">
          <div class="panelhead">
            <h2>1. Add custom connector</h2>
            <span class="status approved">Endpoint ready</span>
          </div>
          <div class="panelbody stack">
            <p>Open Claude → Customize → Connectors → Add custom connector. Name it ScopeLock and paste the URL below. Select No sign in if offered.</p>
            <div class="notice">This is a secret, workspace-scoped capability URL for this demo. Share only with authorized reviewers. Production requires OAuth.</div>
            <div class="code">${esc(state.mcpUrl)}</div>
            <div class="row wrap">
              <button class="primary" data-action="copy-mcp">Copy MCP URL</button>
              <a href="https://claude.ai" target="_blank" rel="noopener noreferrer">Open Claude ↗</a>
            </div>
          </div>
        </section>

        <section class="panel">
          <div class="panelhead"><h2>2. Create a draft from Claude</h2></div>
          <div class="panelbody stack">
            <p>Enable ScopeLock in your conversation and paste this sample request.</p>
            <div class="code">${esc(SAMPLE_PROMPT)}</div>
            <div class="row wrap">
              <button data-action="copy-prompt">Copy prompt</button>
              <button class="primary" data-action="nav" data-view="orders">View change orders</button>
            </div>
          </div>
        </section>
      </div>

      <section class="panel">
        <div class="panelhead"><h2>Human control</h2></div>
        <div class="panelbody stack">
          <div><b>Claude can</b><p>Read contract scope, create drafts and update draft terms.</p></div>
          <div><b>Claude cannot</b><p>Publish an order, approve on behalf of a client or overwrite approved terms.</p></div>
          <div><b>ScopeLock handles</b><p>Persistent records, pricing, client links, decisions and activity history.</p></div>
        </div>
      </section>
    </div>`;
}

function collect() {
  if (!editor) return;
  if ($('#title')) editor.title = $('#title').value;
  if ($('#summary')) editor.summary = $('#summary').value;
  if ($('#days')) editor.days = Number($('#days').value);
  const rows = [...document.querySelectorAll('.editable-item')];
  if (rows.length) {
    editor.items = rows.map((row) => ({
      name: row.querySelector('.itemname').value,
      hours: Number(row.querySelector('.hours').value),
      rate: Number(row.querySelector('.rate').value),
    }));
  }
}

function calc() {
  if (!editor) return;
  collect();
  let total = 0;
  let totalHours = 0;
  editor.items.forEach((item, index) => {
    const value = Math.round(item.hours * Math.round(item.rate * 100));
    total += value;
    totalHours += Number(item.hours) || 0;
    const el = $(`#amount-${index}`);
    if (el) el.textContent = fmt(value, editor.currency);
  });
  if ($('#total')) $('#total').textContent = fmt(total, editor.currency);
  if ($('#total-meta')) {
    $('#total-meta').textContent = `${totalHours} hrs · +${editor.days || 0} business days · ${editor.currency}`;
  }
}

function renderStepper(orderStatus) {
  const s1 = orderStatus === 'draft' ? 'current' : 'done';
  const s2 = orderStatus === 'pending' ? 'current' : orderStatus === 'draft' ? '' : 'done';
  const s3 =
    orderStatus === 'approved' ? 'done' : orderStatus === 'rejected' ? 'rejected' : '';
  const s3Label = orderStatus === 'rejected' ? '3. Rejected' : '3. Approved';

  return `
    <div class="stepper">
      <div class="step ${s1}">1. Draft</div>
      <div class="step ${s2}">2. Client review</div>
      <div class="step ${s3}">${s3Label}</div>
    </div>`;
}

function renderEditor() {
  const o = editor;
  if (!o) return;

  const editable = o.status === 'draft';
  const readOnly = editable ? '' : 'disabled';
  const showPreview = !editable || summaryMode === 'preview';
  const project = state.projects.find((p) => p.id === o.projectId) || state.projects[0];
  const total = o.items.reduce(
    (sum, item) => sum + Math.round(item.hours * Math.round(item.rate * 100)),
    0
  );
  const totalHours = o.items.reduce((sum, item) => sum + (Number(item.hours) || 0), 0);
  const shareUrl = o.shareToken ? `${location.origin}/review/${o.shareToken}` : '';

  root.innerHTML = shell(`
    <div class="pagehead">
      <div>
        <button class="ghost" data-action="nav" data-view="orders">← Change orders</button>
        <div class="row wrap">
          <h1>${esc(o.number || 'New draft')}</h1>
          ${statusBadge(o.status)}
        </div>
        <p>${o.id ? `Created via ${esc(o.source)} · Version ${o.version}` : 'Prepare additional work for client approval.'}</p>
      </div>
      <div class="row wrap">
        ${
          editable
            ? `<button data-action="save">Save draft</button>
               <button class="primary" data-action="publish">Publish for approval ↗</button>`
            : ''
        }
      </div>
    </div>

    <div class="layout">
      <div class="stack">
        <section class="panel">
          <div class="panelhead"><h2>Change order details</h2></div>
          <div class="panelbody formgrid">
            <div class="field span2">
              <label for="project">Project</label>
              <select id="project" ${readOnly}>
                ${state.projects
                  .map(
                    (p) =>
                      `<option value="${esc(p.id)}" ${p.id === o.projectId ? 'selected' : ''}>${esc(p.name)} · ${esc(p.client)}</option>`
                  )
                  .join('')}
              </select>
            </div>
            <div class="field span2">
              <label for="title">Title</label>
              <input id="title" value="${esc(o.title)}" maxlength="150" placeholder="e.g., Phase 2 integrations" ${readOnly}>
            </div>
            <div class="field span2">
              <div class="row between">
                <label for="summary">Scope of additional work</label>
                ${
                  editable
                    ? `<div class="segmented" role="tablist" aria-label="Scope view">
                         <button type="button" class="${showPreview ? 'active' : ''}" data-action="scope-mode" data-mode="preview">Readable view</button>
                         <button type="button" class="${!showPreview ? 'active' : ''}" data-action="scope-mode" data-mode="edit">Edit text</button>
                       </div>`
                    : ''
                }
              </div>
              ${
                showPreview
                  ? formatScopeSummary(o.summary)
                  : `<textarea id="summary" maxlength="3000" placeholder="Describe the out-of-scope additions, assumptions, and timeline impact...">${esc(o.summary)}</textarea>`
              }
            </div>
            <div class="field">
              <label for="days">Additional business days</label>
              <input type="number" id="days" value="${o.days}" min="0" max="365" ${readOnly}>
            </div>
          </div>
        </section>

        <section class="panel">
          <div class="panelhead">
            <h2>Line items</h2>
            ${editable ? '<button data-action="add-item">+ Add item</button>' : ''}
          </div>
          <div class="panelbody stack">
            <div class="lineitem small muted">
              <span>Deliverable</span>
              <span>Hours</span>
              <span>Rate (${o.currency})</span>
              <span class="right">Amount</span>
              <span></span>
            </div>
            ${o.items
              .map(
                (item, index) => `
              <div class="lineitem editable-item">
                <input class="input itemname" aria-label="Deliverable ${index + 1}" value="${esc(item.name)}" maxlength="150" placeholder="Deliverable name" ${readOnly}>
                <input type="number" class="input hours" aria-label="Hours ${index + 1}" min="0.01" max="1000" step="0.01" value="${item.hours}" ${readOnly}>
                <input type="number" class="input rate" aria-label="Hourly rate ${index + 1}" min="0" max="1000000" step="0.01" value="${item.rate}" ${readOnly}>
                <span class="amount" id="amount-${index}">${fmt(Math.round(item.hours * Math.round(item.rate * 100)), o.currency)}</span>
                ${
                  editable
                    ? `<button aria-label="Remove item ${index + 1}" data-action="remove-item" data-index="${index}" ${o.items.length === 1 ? 'disabled' : ''}>×</button>`
                    : '<span></span>'
                }
              </div>`
              )
              .join('')}
            <div class="total">
              <div>
                <b>Total additional value</b>
                <p class="small" id="total-meta">${totalHours} hrs · +${o.days || 0} business days · ${o.currency}</p>
              </div>
              <strong id="total">${fmt(total, o.currency)}</strong>
            </div>
          </div>
        </section>
      </div>

      <div class="stack">
        <section class="panel">
          <div class="panelhead"><h2>Approval lifecycle</h2></div>
          <div class="panelbody stack">
            ${renderStepper(o.status)}
            <div class="notice">
              ${
                editable
                  ? 'Only humans can publish. Review all estimates before sharing.'
                  : 'Published terms are locked to preserve the decision record.'
              }
            </div>
            ${
              shareUrl
                ? `<div class="linkbox">
                     <b>Client review link</b>
                     <div class="code">${esc(shareUrl)}</div>
                     <button data-action="copy-share">Copy link</button>
                     <a href="${esc(shareUrl)}" target="_blank" rel="noopener">Open client view ↗</a>
                   </div>`
                : ''
            }
            ${
              o.decision
                ? `<div>
                     <b>Decision by ${esc(o.decision.name)}</b>
                     <p>${date(o.decision.at)}</p>
                     <p class="preserve">${esc(o.decision.note)}</p>
                   </div>`
                : ''
            }
          </div>
        </section>

        <section class="panel">
          <div class="panelhead">
            <h2>Contract baseline</h2>
            <span class="small muted">${fmt(project.rate * 100, project.currency)}/hr</span>
          </div>
          <div class="panelbody stack">
            <div class="eyebrow">${esc(project.name)}</div>
            <p class="small preserve">${esc(project.scope)}</p>
          </div>
        </section>

        <section class="panel">
          <div class="panelhead"><h2>Audit trail</h2></div>
          <div class="panelbody activity">
            ${
              state.activity
                .filter((a) => a.orderId === o.id)
                .map(
                  (a) => `
                <div>
                  <b class="small">${esc(a.message)}</b>
                  <p class="small">${esc(a.actor)} · ${date(a.at)}</p>
                </div>`
                )
                .join('') || '<p class="small">Save a draft to start its history.</p>'
            }
          </div>
        </section>
      </div>
    </div>`);
}

async function refresh(silent = false) {
  state = await api('/api/workspace');
  if (view === 'editor') {
    if (!editor || editor.status === 'draft') return;
    const fresh = state.orders.find((o) => o.id === editor.id);
    if (fresh) {
      editor = structuredClone(fresh);
      renderEditor();
    }
  } else if (!silent || view === 'overview' || view === 'orders') {
    render();
  }
}

async function save() {
  collect();
  const saved = await api(
    editor.id ? `/api/orders/${editor.id}` : '/api/orders',
    editor.id ? 'PUT' : 'POST',
    editor
  );
  editor = saved;
  current = saved.id;
  history.replaceState(null, '', `/?order=${saved.id}`);
  state = await api('/api/workspace');
  renderEditor();
  return saved;
}

Object.assign(actions, {
  nav: ({ view: v }) => nav(v),
  filter: ({ filter: f }) => {
    filter = f;
    render();
  },
  refresh: () => refresh(),
  logout: async () => {
    await api('/api/logout', 'POST', {});
    clearInterval(refreshTimer);
    state = null;
    login();
  },
  'copy-mcp': () => copy(state.mcpUrl),
  'copy-prompt': () => copy(SAMPLE_PROMPT),
  'copy-share': () => copy(`${location.origin}/review/${editor.shareToken}`),
  'scope-mode': ({ mode }) => {
    collect();
    summaryMode = mode;
    renderEditor();
  },
  new: () => {
    const project = state.projects[0];
    editor = {
      status: 'draft',
      projectId: project.id,
      currency: project.currency,
      title: '',
      summary: '',
      days: 0,
      items: [{ name: '', hours: 1, rate: project.rate }],
    };
    summaryMode = 'edit';
    view = 'editor';
    renderEditor();
  },
  open: async ({ id }) => {
    editor = await api(`/api/orders/${id}`);
    current = id;
    summaryMode = editor.summary?.trim() ? 'preview' : 'edit';
    view = 'editor';
    history.replaceState(null, '', `/?order=${id}`);
    renderEditor();
  },
  'add-item': () => {
    collect();
    if (editor.items.length >= 20) return toast('Maximum 20 line items', true);
    const project = state.projects.find((p) => p.id === editor.projectId);
    editor.items.push({ name: '', hours: 1, rate: project.rate });
    renderEditor();
  },
  'remove-item': ({ index }) => {
    collect();
    editor.items.splice(Number(index), 1);
    renderEditor();
  },
  save: async () => {
    await save();
    toast('Draft saved');
  },
  publish: async () => {
    if (!confirm('Publish these terms? They cannot be edited after publishing.')) return;
    const saved = await save();
    editor = await api(`/api/orders/${saved.id}/publish`, 'POST', { version: saved.version });
    state = await api('/api/workspace');
    renderEditor();
    toast('Published. Share the client review link.');
  },
});

function login() {
  root.innerHTML = `
    <div class="login">
      <div class="panel">
        ${brand()}
        <div class="eyebrow">Secure workspace</div>
        <h1>Welcome to ScopeLock.</h1>
        <p>Protect your project margins with a clear approval trail.</p>
        <form id="login">
          <div class="field">
            <label for="password">Workspace password</label>
            <input id="password" type="password" required autocomplete="current-password" placeholder="Enter your password">
          </div>
          <button class="primary" type="submit">Sign in to workspace</button>
          <p class="error-text small" id="error"></p>
        </form>
      </div>
    </div>`;

  $('#login').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/api/login', 'POST', { password: $('#password').value });
      await boot();
    } catch (err) {
      $('#error').textContent = err.message;
    }
  };
}

async function boot() {
  try {
    state = await api('/api/workspace');
    const orderId = new URLSearchParams(location.search).get('order');
    if (orderId && state.orders.some((o) => o.id === orderId)) {
      await actions.open({ id: orderId });
    } else {
      render();
    }

    clearInterval(refreshTimer);
    refreshTimer = setInterval(() => {
      if (document.visibilityState === 'visible' && view !== 'editor') {
        refresh(true).catch(() => {});
      }
    }, 5000);
  } catch (err) {
    if (err.status === 401) {
      login();
    } else {
      root.innerHTML = `<div class="loading">${esc(err.message)}. Reload to retry.</div>`;
    }
  }
}

async function review(shareToken) {
  try {
    const o = await api(`/api/share/${shareToken}`);
    root.innerHTML = `
      <main class="review">
        ${brand()}
        <section class="panel">
          <div class="panelhead">
            <span class="eyebrow">Client change request · ${esc(o.number)}</span>
            ${statusBadge(o.status)}
          </div>
          <div class="panelbody stack">
            <div>
              <p>${esc(o.client)}</p>
              <h1>${esc(o.title)}</h1>
              <p class="small">Prepared for your review · ${date(o.createdAt)}</p>
            </div>
            <div>
              <h3>Additional scope</h3>
              ${formatScopeSummary(o.summary)}
            </div>
            <div>
              <h3>Cost breakdown</h3>
              <div class="tablewrap">
                <table>
                  <thead>
                    <tr>
                      <th>Deliverable</th>
                      <th>Hours</th>
                      <th>Rate</th>
                      <th class="right">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${o.items
                      .map(
                        (item) => `
                      <tr>
                        <td>${esc(item.name)}</td>
                        <td>${item.hours}</td>
                        <td>${fmt(item.rate * 100, o.currency)}</td>
                        <td class="right">${fmt(item.amountMinor, o.currency)}</td>
                      </tr>`
                      )
                      .join('')}
                  </tbody>
                </table>
              </div>
            </div>
            <div class="total">
              <div>
                <b>Additional project cost</b>
                <p>+${o.days} business days</p>
              </div>
              <strong>${fmt(o.totalMinor, o.currency)}</strong>
            </div>
            ${
              o.status === 'pending'
                ? `<form id="decision" class="stack">
                     <div class="notice">Review the proposed scope, cost and timeline before recording your decision. This is an approval record, not a payment or verified digital signature.</div>
                     <div class="field">
                       <label for="name">Your name</label>
                       <input id="name" required maxlength="100" placeholder="Full name">
                     </div>
                     <div class="field">
                       <label for="note">Comments (optional)</label>
                       <textarea id="note" maxlength="1000" placeholder="Questions or notes"></textarea>
                     </div>
                     <div class="row wrap">
                       <button name="decision" value="rejected" type="submit" class="danger">Reject request</button>
                       <button name="decision" value="approved" type="submit" class="primary">Approve change order</button>
                     </div>
                   </form>`
                : `<div class="notice">
                     <b>${o.status === 'approved' ? 'Approval recorded' : 'Rejection recorded'}</b>
                     <p>By ${esc(o.decision.name)} · ${date(o.decision.at)}</p>
                     <p class="preserve">${esc(o.decision.note)}</p>
                   </div>`
            }
          </div>
        </section>
        <p class="small">Powered by ScopeLock · Review link grants access to this order only.</p>
      </main>`;

    if ($('#decision')) {
      $('#decision').onsubmit = async (e) => {
        e.preventDefault();
        const decision = e.submitter.value;
        if (!confirm(`Confirm ${decision === 'approved' ? 'approval' : 'rejection'}?`)) return;
        try {
          await api(`/api/share/${shareToken}`, 'POST', {
            decision,
            name: $('#name').value,
            note: $('#note').value,
          });
          await review(shareToken);
          toast('Decision recorded');
        } catch (err) {
          toast(err.message, true);
        }
      };
    }
  } catch (err) {
    root.innerHTML = `
      <div class="login">
        ${brand()}
        <div class="panel panelbody">
          <h2>Review unavailable</h2>
          <p>${esc(err.message)}</p>
        </div>
      </div>`;
  }
}

bindEvents();
const shareMatch = location.pathname.match(/^\/review\/([a-f0-9]{48})$/);
if (shareMatch) {
  review(shareMatch[1]);
} else {
  boot();
}
