// Config (owner only): GET/PUT /api/agent-config + pause/resume. The token is kept in sessionStorage only.
import { apiGet, apiLabel, apiSend, discover, getToken, setToken } from '../api.js';
import { append, clear, h, panel, tag } from '../dom.js';
import { DASH, dateTime } from '../fmt.js';
import { lineIcon, pageHeader } from '../ui.js';
import { connectBox } from './live.js';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const clone = (x) => JSON.parse(JSON.stringify(x ?? null));

const LABELS = {
  paused: 'Paused',
  appetite: 'Risk appetite',
  mandate: 'Mandate',
  usdTarget: 'USD share target',
  usdBand: 'USD band (±)',
  sauceCap: 'SAUCE cap',
  maxSessionsPerDay: 'Max LLM sessions per day',
  ownerSigning: 'Owner signing',
  llmProfile: 'LLM profile',
};
const HELP = {
  paused: 'Paused: the agent keeps marking the pot but takes no new decisions.',
  appetite: 'Sets the weekly risk budget the engine enforces on every proposal.',
  usdTarget: 'Target share of NAV held in USD (USDC).',
  usdBand: 'Allowed drift around the USD target before the mandate gate blocks a move.',
  sauceCap: 'Maximum share of NAV in SAUCE.',
  maxSessionsPerDay: 'Upper bound on LLM sessions per day (cost control); heartbeats still mark the pot.',
  ownerSigning: 'manual: moves above the autonomy cap wait for your co-sign. auto: the agent signs alone.',
  llmProfile: 'Which LLM adapter / model profile the agent uses.',
};
const ORDER = ['paused', 'appetite', 'mandate', 'maxSessionsPerDay', 'ownerSigning', 'llmProfile'];
const labelOf = (key) => LABELS[key] ?? key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());

const get = (obj, path) => path.reduce((a, k) => (isObj(a) ? a[k] : undefined), obj);
function set(obj, path, v) {
  let a = obj;
  for (const k of path.slice(0, -1)) {
    if (!isObj(a[k])) a[k] = {};
    a = a[k];
  }
  a[path[path.length - 1]] = v;
}
const isRange = (l) => isObj(l) && isNum(l.min) && isNum(l.max);
const isOptions = (l) => isObj(l) && Array.isArray(l.options);
/** Fractions (max ≤ 1) are shown as percent. */
const asPct = (l) => isRange(l) && l.max <= 1;
const show = (v, l) => (v === null ? 'server default' : v === undefined ? DASH : typeof v === 'boolean' ? (v ? 'yes' : 'no') : isNum(v) && l && asPct(l) ? `${+(v * 100).toFixed(4)}%` : isNum(v) && l && /usd|sauce/i.test(l._key ?? '') && l.max <= 100 ? `${v}%` : String(v));

/** Leaf fields from limits (+ booleans of the config without limits). */
function fieldsOf(config, limits) {
  const out = [];
  const walk = (lim, path) => {
    for (const [k, l] of Object.entries(lim ?? {})) {
      const p = [...path, k];
      if (isRange(l) || isOptions(l)) out.push({ path: p, key: k, limit: { ...l, _key: k } });
      else if (isObj(l) && !('budgets' in l)) walk(l, p);
    }
  };
  walk(limits, []);
  for (const [k, v] of Object.entries(config ?? {})) if (typeof v === 'boolean' && !out.some((f) => f.path[0] === k)) out.push({ path: [k], key: k, limit: { bool: true } });
  out.sort((a, b) => {
    const ia = ORDER.indexOf(a.path[0]);
    const ib = ORDER.indexOf(b.path[0]);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  return out;
}

function validate(field, v) {
  const l = field.limit;
  if (l.bool) return typeof v === 'boolean' ? null : 'must be on or off';
  if (isOptions(l)) return l.options.some((x) => x === v) ? null : `must be one of ${l.options.map((x) => (x === null ? 'default' : x)).join(', ')}`;
  if (isRange(l)) {
    if (!isNum(v)) return 'must be a number';
    if (v < l.min - 1e-9 || v > l.max + 1e-9) return `must be between ${show(l.min, l)} and ${show(l.max, l)}`;
    if (isNum(l.step) && l.step > 0) {
      const q = (v - l.min) / l.step;
      if (Math.abs(q - Math.round(q)) > 1e-6) return `must be in steps of ${show(l.step, l)}`;
    }
  }
  return null;
}

export async function render(root, ctx) {
  root.append(
    pageHeader({
      eyebrow: 'Owner',
      title: 'Agent settings.',
      sub: 'Change the running agent’s risk appetite, mandate and limits. Reading needs no token; saving, pause and resume need the owner token, kept in this browser tab only.',
    }),
  );
  const conn = await discover();
  if (!ctx.alive()) return;
  if (!conn.ok) {
    root.append(
      h(
        'section',
        { class: 'card offline', 'aria-labelledby': 'cfg-offline' },
        h('div', { class: 'offline-icon', 'aria-hidden': 'true' }, lineIcon('plug', '')),
        h('div', null, h('h2', { id: 'cfg-offline' }, 'Needs the running agent'), h('p', null, 'Settings only make sense with a live agent. This static site cannot change anything.'), connectBox(conn)),
      ),
    );
    return;
  }

  const tokenBox = tokenPanel();
  const controls = h('div');
  const formHost = h('div', null, h('div', { class: 'loading' }, 'Loading config…'));
  root.append(h('div', { class: 'grid-config' }, h('div', null, tokenBox, controls), formHost));

  const [cfg, st] = await Promise.all([apiGet(conn.base, 'api/agent-config'), apiGet(conn.base, 'api/state?run=live')]);
  if (!ctx.alive()) return;
  controls.append(controlPanel(conn, st.ok ? st.data?.paused === true : null));

  clear(formHost);
  if (cfg.status === 404) {
    formHost.append(panel('Configuration', h('div', { class: 'empty' }, `GET /api/agent-config is not available on this server (${apiLabel(conn.base)}). Pause / resume still work if the server has a control token.`)));
    return;
  }
  if (!cfg.ok || !isObj(cfg.data?.config)) {
    formHost.append(h('div', { class: 'banner error' }, `Could not read the config: ${cfg.error ?? `HTTP ${cfg.status}`}`));
    return;
  }
  configForm(formHost, conn, cfg.data);
}

function tokenPanel() {
  const input = h('input', { type: 'password', id: 'owner-token', autocomplete: 'off', spellcheck: 'false', placeholder: 'Bearer token', value: getToken() });
  const state = h('span', { class: 'dim small', role: 'status' }, getToken() ? 'Token set for this tab' : 'No token');
  input.addEventListener('input', () => {
    setToken(input.value.trim());
    state.textContent = input.value.trim() ? 'Token set for this tab' : 'No token';
  });
  return panel(
    'Owner token',
    [
      h('label', { for: 'owner-token', class: 'field-label' }, 'Control token'),
      // a form (never submitted) so browsers treat the password field normally
      h('form', { class: 'row', onsubmit: (e) => e.preventDefault() }, input, h('button', { type: 'button', class: 'btn small outline', onclick: () => ((input.value = ''), setToken(''), (state.textContent = 'No token')) }, 'Forget')),
      h('p', { style: 'margin-top:10px' }, state),
      h('p', { class: 'card-note' }, 'Sent only as an Authorization: Bearer header to the agent API. Stored in sessionStorage (this tab), never in localStorage or the URL.'),
    ],
    { class: 'token' },
  );
}

function errorText(res, what) {
  if (res.status === 0) return `${what}: request blocked (network or CORS). The API must allow ${what.startsWith('Save') ? 'PUT' : 'POST'} with an Authorization header from this origin.`;
  if (res.status === 401) return `${what}: the token was rejected (401).`;
  if (res.status === 403) return `${what}: forbidden — ${res.data?.error ?? 'the control API is disabled on this server'}.`;
  if (res.status === 404) return `${what}: not available on this server (404).`;
  return `${what}: ${res.data?.error ?? `HTTP ${res.status}`}`;
}

function controlPanel(conn, paused) {
  const msg = h('p', { class: 'small', role: 'status' });
  const pillState = (p) => (p === true ? 'paused' : p === false ? 'on' : 'wait');
  const pillText = (p) => (p === true ? 'Paused' : p === false ? 'Running' : 'State unknown');
  const pillLabel = h('span', null, pillText(paused));
  const pill = h('span', { class: `status-pill ${pillState(paused)}` }, h('i', { class: 'dot', 'aria-hidden': 'true' }), pillLabel);
  // one button that does the opposite of the current state (both when the state is unknown)
  const pauseBtn = h('button', { type: 'button', class: 'btn small outline', onclick: () => act('pause') }, 'Pause');
  const resumeBtn = h('button', { type: 'button', class: 'btn small primary', onclick: () => act('resume') }, 'Resume');
  const sync = (p) => {
    pauseBtn.hidden = p === true;
    resumeBtn.hidden = p === false;
  };
  sync(paused);
  const act = async (which) => {
    const token = getToken();
    if (!token) {
      msg.className = 'small neg';
      msg.textContent = 'Enter the owner token first.';
      return;
    }
    msg.className = 'small dim';
    msg.textContent = `${which === 'pause' ? 'Pausing' : 'Resuming'}…`;
    const res = await apiSend(conn.base, 'POST', `api/control/${which}`, undefined, token);
    if (res.ok) {
      const p = res.data?.paused === true;
      pill.className = `status-pill ${pillState(p)}`;
      pillLabel.textContent = pillText(p);
      sync(p);
      msg.className = 'small pos';
      msg.textContent = p ? 'Agent paused.' : 'Agent resumed.';
    } else {
      msg.className = 'small neg';
      msg.textContent = errorText(res, which === 'pause' ? 'Pause' : 'Resume');
    }
  };
  return panel(
    'Pause / resume',
    [
      h('div', { class: 'row' }, pill, h('span', { class: 'grow' }), pauseBtn, resumeBtn),
      msg,
      h('p', { class: 'card-note' }, `Takes effect on the next cycle. Sent to ${apiLabel(conn.base)} with the owner token.`),
    ],
  );
}

function configForm(host, conn, payload) {
  let current = clone(payload.config);
  let version = payload.version;
  const limits = payload.limits ?? {};
  const fields = fieldsOf(current, limits);
  let draft = clone(current);
  let serverErrors = {};
  let ack = false;

  const diffHost = h('div', { class: 'diff' });
  const status = h('div', { role: 'status', class: 'save-status' });
  const saveBtn = h('button', { type: 'submit', class: 'btn primary' }, 'Save changes');
  const resetBtn = h('button', { type: 'button', class: 'btn outline', onclick: () => ((draft = clone(current)), (serverErrors = {}), rebuild()) }, 'Discard');
  const formBody = h('div', { class: 'cfg-fields' });
  const meta = h('p', { class: 'cfg-meta' });

  const changes = () =>
    fields
      .map((f) => ({ f, from: get(current, f.path), to: get(draft, f.path) }))
      .filter((c) => JSON.stringify(c.from) !== JSON.stringify(c.to));
  const errors = () => Object.fromEntries(fields.map((f) => [f.path.join('.'), validate(f, get(draft, f.path))]).filter(([, e]) => e));

  function update() {
    const ch = changes();
    const errs = errors();
    const autoOn = get(draft, ['ownerSigning']) === 'auto' && get(current, ['ownerSigning']) !== 'auto';
    clear(diffHost);
    if (!ch.length) diffHost.append(h('p', { class: 'dim small' }, 'No changes yet.'));
    else
      append(
        diffHost,
        h('div', { class: 'card-sub', style: 'margin-top:0' }, 'You are changing'),
        h(
          'ul',
          null,
          ch.map((c) => h('li', null, h('b', null, c.f.path.map(labelOf).join(' › ')), ' from ', h('code', null, show(c.from, c.f.limit)), ' to ', h('code', null, show(c.to, c.f.limit)))),
        ),
        autoOn
          ? h(
              'label',
              { class: 'ack' },
              h('input', {
                type: 'checkbox',
                checked: ack ? true : null,
                onchange: (e) => {
                  ack = e.target.checked;
                  update();
                },
              }),
              h('span', null, 'I understand: auto signing lets the agent execute without my co-signature. Use on TESTNET only.'),
            )
          : null,
      );
    for (const f of fields) {
      const key = f.path.join('.');
      const el = formBody.querySelector(`[data-err="${CSS.escape(key)}"]`);
      if (el) el.textContent = errs[key] ?? serverErrors[key] ?? '';
      const row = formBody.querySelector(`[data-field="${CSS.escape(key)}"]`);
      if (row) {
        row.classList.toggle('invalid', Boolean(errs[key] ?? serverErrors[key]));
        row.classList.toggle('changed', ch.some((c) => c.f === f));
      }
    }
    const token = getToken();
    saveBtn.disabled = !ch.length || Object.keys(errs).length > 0 || !token || (autoOn && !ack);
    saveBtn.title = !token ? 'Enter the owner token first' : !ch.length ? 'Nothing to save' : '';
  }

  function fieldRow(f) {
    const key = f.path.join('.');
    const l = f.limit;
    const v = get(draft, f.path);
    const id = `cfg-${key.replace(/\W/g, '-')}`;
    let control;
    if (l.bool) {
      control = h('label', { class: 'switch' }, h('input', { type: 'checkbox', role: 'switch', id, checked: v ? true : null, onchange: (e) => (set(draft, f.path, e.target.checked), update()) }), h('span', null, v ? 'On' : 'Off'));
      control.querySelector('input').addEventListener('change', (e) => (control.querySelector('span').textContent = e.target.checked ? 'On' : 'Off'));
    } else if (isOptions(l)) {
      const budgets = isObj(l.budgets) ? l.budgets : null;
      if (l.options.length <= 4) {
        control = h(
          'div',
          { class: 'radios', role: 'radiogroup', 'aria-labelledby': `${id}-l` },
          l.options.map((opt, i) => {
            const b = budgets && opt !== null ? budgets[opt] : null;
            return h(
              'label',
              { class: `radio-card ${opt === 'auto' ? 'danger' : ''}` },
              h('input', { type: 'radio', name: id, id: i === 0 ? id : null, value: String(opt), checked: v === opt ? true : null, onchange: () => (set(draft, f.path, opt), update()) }),
              h('span', { class: 'rc-title' }, opt === null ? 'server default' : String(opt)),
              b ? h('small', null, `worst week ≤ ${b.worstWeekPctNav}% · stress ≤ ${b.stressPctNav}%`) : null,
              opt === 'auto' ? h('small', { class: 'warn-text' }, 'Testnet only') : null,
            );
          }),
        );
      } else {
        control = h(
          'select',
          { id, onchange: (e) => (set(draft, f.path, l.options[Number(e.target.value)]), update()) },
          l.options.map((opt, i) => h('option', { value: String(i), selected: v === opt ? true : null }, opt === null ? 'server default' : String(opt))),
        );
      }
    } else {
      const pctMode = asPct(l);
      const k = pctMode ? 100 : 1;
      const num = h('input', { type: 'number', id, min: l.min * k, max: l.max * k, step: isNum(l.step) ? l.step * k : 'any', value: isNum(v) ? +(v * k).toFixed(6) : '' });
      const range = h('input', { type: 'range', min: l.min * k, max: l.max * k, step: isNum(l.step) ? l.step * k : 'any', value: isNum(v) ? v * k : l.min * k, 'aria-label': labelOf(f.key) });
      const fill = () => {
        const span = l.max * k - l.min * k;
        const p = span > 0 ? ((Number(range.value) - l.min * k) / span) * 100 : 0;
        range.style.setProperty('--p', `${Math.max(0, Math.min(100, p))}%`);
      };
      const apply = (raw) => {
        const n = raw === '' ? Number.NaN : Number(raw) / k;
        set(draft, f.path, Number.isFinite(n) ? +n.toFixed(10) : null);
        update();
      };
      num.addEventListener('input', () => {
        range.value = num.value;
        fill();
        apply(num.value);
      });
      range.addEventListener('input', () => {
        num.value = range.value;
        fill();
        apply(range.value);
      });
      fill();
      control = h('div', { class: 'range-row' }, range, num, h('span', { class: 'unit dim small' }, pctMode || /usd|sauce/i.test(f.key) ? '%' : ''), h('span', { class: 'dim tiny' }, `${show(l.min, l)} – ${show(l.max, l)}`));
    }
    return h(
      'div',
      { class: 'cfg-field', 'data-field': key },
      h('label', { class: 'field-label', for: id, id: `${id}-l` }, f.path.map(labelOf).join(' › ')),
      control,
      HELP[f.key] ? h('p', { class: 'dim tiny help' }, HELP[f.key]) : null,
      f.key === 'ownerSigning' ? h('p', { class: 'warn-text tiny', style: 'margin-top:6px' }, 'Auto is for TESTNET only. Never enable it on mainnet funds.') : null,
      h('p', { class: 'err', 'data-err': key, role: 'alert' }),
    );
  }

  function rebuild() {
    clear(formBody).append(...fields.map(fieldRow));
    const saved = payload.updatedAt ? `Version ${version ?? DASH}, saved ${dateTime(Date.parse(payload.updatedAt))}${payload.updatedBy ? ` by ${payload.updatedBy}` : ''}.` : 'Defaults, never saved.';
    const applies = formatApplies(payload.appliesAt);
    meta.textContent = applies !== DASH ? `${saved} Changes apply ${applies}.` : saved;
    update();
  }

  const form = h(
    'form',
    {
      class: 'cfg-form',
      novalidate: true,
      onsubmit: async (e) => {
        e.preventDefault();
        const ch = changes();
        if (!ch.length || Object.keys(errors()).length) return;
        const partial = {};
        for (const c of ch) {
          const top = c.f.path[0];
          if (c.f.path.length > 1) partial[top] = clone(get(draft, [top]));
          else partial[top] = clone(c.to);
        }
        saveBtn.disabled = true;
        status.className = 'save-status dim';
        status.textContent = 'Saving…';
        const res = await apiSend(conn.base, 'PUT', 'api/agent-config', { config: partial, expectedVersion: version }, getToken());
        serverErrors = {};
        if (res.ok && res.data?.ok !== false) {
          current = clone(res.data?.config ?? draft);
          version = res.data?.version ?? version;
          payload.version = version;
          payload.updatedAt = new Date().toISOString();
          draft = clone(current);
          ack = false;
          status.className = 'save-status pos';
          status.textContent = `Saved (version ${version}). ${formatApplies(payload.appliesAt) !== DASH ? `Applies ${formatApplies(payload.appliesAt)}.` : ''}`;
          rebuild();
          return;
        }
        if (res.status === 400) {
          for (const v of Array.isArray(res.data?.violations) ? res.data.violations : []) serverErrors[String(v.field)] = String(v.message ?? 'invalid');
          const unmatched = Object.keys(serverErrors).filter((k) => !fields.some((f) => f.path.join('.') === k));
          status.className = 'save-status neg';
          status.textContent = `Rejected by the server: ${res.data?.error ?? 'invalid config'}${unmatched.length ? ` — ${unmatched.map((k) => `${k}: ${serverErrors[k]}`).join('; ')}` : ''}`;
        } else if (res.status === 409) {
          clear(status).append(
            h('span', { class: 'neg' }, 'The config changed on the server since you loaded it (version conflict). '),
            h(
              'button',
              {
                type: 'button',
                class: 'btn small',
                onclick: async () => {
                  const fresh = await apiGet(conn.base, 'api/agent-config');
                  if (fresh.ok && isObj(fresh.data?.config)) {
                    clear(host);
                    configForm(host, conn, fresh.data);
                  }
                },
              },
              'Reload current config',
            ),
          );
          status.className = 'save-status';
        } else {
          status.className = 'save-status neg';
          status.textContent = errorText(res, 'Save');
        }
        update();
      },
    },
    formBody,
    h('div', { class: 'cfg-foot' }, diffHost, h('div', { class: 'row' }, saveBtn, resetBtn), status),
  );
  document.getElementById('owner-token')?.addEventListener('input', update);
  host.append(panel('Agent configuration', [meta, form], { aside: tag('Live · testnet', 'testnet') }));
  rebuild();
}

function formatApplies(a) {
  if (!a) return DASH;
  const t = Date.parse(a);
  return Number.isFinite(t) && /\d{4}-\d{2}-\d{2}/.test(a) ? `at ${dateTime(t)}` : String(a);
}
