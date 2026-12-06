// Live: the running agent's API (polled every 30 s); falls back to the exported testnet evidence (index.live).
import { apiGet, apiLabel, discover, normBase } from '../api.js';
import { gauge, timeChart } from '../charts.js';
import { append, clear, ext, h, panel, tag } from '../dom.js';
import { DASH, ago, compact, dateTime, int, money, shortDateTime, shortId, signCls, toSec, usd } from '../fmt.js';
import { DEFAULT_TOPIC, accountUrl, runHref, topicUrl, txUrl } from '../links.js';
import { COLORS, modelColor } from '../theme.js';
import { joinDot, lineIcon, pageHeader, stat } from '../ui.js';
import { windowExcessChart } from './shared.js';

const POLL_MS = 30_000;
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const o = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
const arr = (x) => (Array.isArray(x) ? x : []);
const pretty = (s) => String(s).replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase());

/** Small form to set the API URL (written to ?api= so it is saved and survives reloads). */
export function connectBox(conn) {
  const input = h('input', { type: 'url', id: 'api-url', placeholder: 'http://localhost:8787', value: conn?.base || '', spellcheck: 'false', autocomplete: 'off' });
  const msg = h('span', { class: 'dim small', role: 'status' });
  const go = (value) => {
    const u = new URL(location.href);
    if (value === null) u.searchParams.set('api', 'off');
    else u.searchParams.set('api', value);
    location.replace(u.toString());
  };
  return h(
    'form',
    {
      class: 'connect',
      onsubmit: (e) => {
        e.preventDefault();
        const v = input.value.trim();
        if (normBase(v) === null) {
          msg.textContent = 'Enter an http(s) URL, for example http://localhost:8787';
          return;
        }
        go(v);
      },
    },
    h('label', { for: 'api-url' }, 'Agent API address'),
    input,
    h('button', { class: 'btn primary', type: 'submit' }, 'Connect'),
    conn?.base ? h('button', { class: 'btn outline', type: 'button', onclick: () => go(null) }, 'Forget saved address') : null,
    msg,
  );
}

const pill = (state, text) => h('span', { class: `status-pill ${state}` }, h('i', { class: 'dot', 'aria-hidden': 'true' }), text);

export async function render(root, ctx) {
  const { index } = ctx;
  const status = h('div', { class: 'statusbar', role: 'status' }, pill('wait', 'Connecting…'));
  const body = h('div', { class: 'live-body' });
  root.append(
    pageHeader({
      eyebrow: 'Live',
      title: 'The agent, right now.',
      sub: 'A $2,000 paper pot priced on Hedera mainnet. Every executed decision is mirrored as real Hedera testnet transactions, with a receipt on Hedera Consensus Service.',
    }),
    status,
    body,
  );

  const conn = await discover();
  if (!ctx.alive()) return;
  if (!conn.ok) {
    clear(status).append(pill('off', 'Live API not connected'), h('span', null, 'Showing the testnet evidence exported with the data.'));
    const charts = [];
    offline(body, ctx, conn, charts);
    return () => charts.forEach((c) => c.destroy());
  }

  let chart = null;
  let timer = null;
  let tick = null;
  let nextAt = Date.now() + POLL_MS;
  let lastOk = null;

  const refresh = async () => {
    const [st, sess, dec, marks, rec, act] = await Promise.all([
      apiGet(conn.base, 'api/state?run=live'),
      apiGet(conn.base, 'api/sessions?run=live&limit=20'),
      apiGet(conn.base, 'api/decisions?run=live&limit=20'),
      apiGet(conn.base, 'api/marks?run=live&limit=800'),
      apiGet(conn.base, 'api/receipts?limit=15'),
      apiGet(conn.base, 'api/actions?limit=15'),
    ]);
    if (!ctx.alive()) return;
    nextAt = Date.now() + POLL_MS;
    if (!st.ok) {
      renderStatus(status, conn, null, `API error: ${st.error ?? `HTTP ${st.status}`} (retrying every 30 s)`, lastOk);
      return;
    }
    lastOk = Date.now();
    renderStatus(status, conn, st.data, null, lastOk);
    chart?.destroy();
    chart = null;
    clear(body);
    chart = renderLive(body, index, conn, st.data, sess.data, dec.data, marks.data, rec.data, act.data);
  };
  await refresh();
  if (!ctx.alive()) return;
  timer = setInterval(refresh, POLL_MS);
  tick = setInterval(() => {
    const el = status.querySelector('.countdown');
    if (el) el.textContent = `refresh in ${Math.max(0, Math.round((nextAt - Date.now()) / 1000))} s`;
    const up = status.querySelector('.updated');
    if (up && lastOk) up.textContent = `updated ${ago(lastOk)}`;
  }, 1000);
  return () => {
    clearInterval(timer);
    clearInterval(tick);
    chart?.destroy();
  };
}

function renderStatus(el, conn, st, err, lastOk) {
  clear(el);
  const s = o(st);
  const acc = o(s.accounts);
  const run = o(s.run);
  append(
    el,
    s.paused === true ? pill('paused', 'Paused') : st ? pill('on', 'Running') : pill('off', 'Unreachable'),
    h(
      'span',
      null,
      ...joinDot([
        String(acc.network ?? 'testnet').replace(/^./, (c) => c.toUpperCase()),
        run.model ? run.model : null,
        s.decider ? `decider ${s.decider}` : null,
        s.appetite ? `${s.appetite} appetite` : null,
        s.ownerSigning ? h('span', { class: s.ownerSigning === 'auto' ? 'warn-text' : '' }, `owner signing ${s.ownerSigning}`) : null,
      ]),
    ),
    h('span', { class: 'grow' }),
    err ? h('span', { class: 'neg' }, err) : null,
    h('span', { class: 'dim updated' }, lastOk ? `updated ${ago(lastOk)}` : ''),
    h('span', { class: 'dim countdown' }, ''),
    h('span', { class: 'dim', title: run.id ?? '' }, `API ${apiLabel(conn.base)}`),
  );
}

function describeTarget(t) {
  if (t === null || t === undefined) return null;
  if (typeof t === 'string') return t;
  if (typeof t !== 'object') return String(t);
  const x = o(t);
  if (Array.isArray(x.legs) && x.legs.length) return x.legs.map((l) => describeTarget(l)).join(' + ');
  const pool = x.pool ?? x.poolLabel ?? x.poolId ?? x.venue ?? null;
  const width = x.widthPct ?? x.width ?? null;
  const frac = x.fraction ?? x.fracNav ?? x.navFraction ?? x.sharePct ?? null;
  if (pool && typeof pool === 'string' && /^v\d:\d+$/i.test(pool) && isNum(width) && isNum(frac)) return `Pool ${pool} ±${width}% · ${frac <= 1 ? Math.round(frac * 100) : frac}% of the pot${x.rule ? ' + rule' : ''}`;
  if (pool) {
    const w = isNum(width) ? ` ±${width}%` : '';
    const f = isNum(frac) ? ` ${frac <= 1 ? Math.round(frac * 100) : frac}%` : '';
    return `${pool}${w}${f}${x.rule ? ' + rule' : ''}`;
  }
  const j = JSON.stringify(t);
  return j.length > 90 ? `${j.slice(0, 88)}…` : j;
}

function renderLive(body, index, conn, st, sessD, decD, marksD, recD, actD) {
  const s = o(st);
  const nav = o(s.nav);
  const agent = o(s.agent);
  const rb = o(agent.riskBudget);
  const llm = o(s.llm);
  const pos = o(s.position);
  const counters = o(agent.counters);
  const dev7 = o(o(agent.deviation).day7);
  const runId = o(s.run).id;
  const liveRun = index.runs.find((r) => r.kind === 'live' && r.runId === runId) ?? index.runs.find((r) => r.kind === 'live');

  body.append(
    h(
      'div',
      { class: 'stats' },
      stat('Paper NAV', money(nav.navUsd), nav.asOf ? `as of ${shortDateTime(toSec(nav.asOf))} UTC` : 'no marks yet', 'hero'),
      stat('Above holding', h('span', { class: signCls(nav.vsHoldUsd) }, usd(nav.vsHoldUsd)), isNum(nav.startUsd) ? `started at ${money(nav.startUsd)}` : null),
      stat('vs passive pool', h('span', { class: signCls(nav.vsUnmanagedUsd) }, usd(nav.vsUnmanagedUsd)), null),
      stat('Risk budget used', gauge(rb.usedWorstWeekPctNav ?? null, rb.limitWorstWeekPctNav ?? null, { compact: true }), 'simulated worst week of the pot'),
      stat('Sessions', int(counters.sessions ?? o(s.stats).cycles), `${int(o(s.stats).executed)} executed · ${int(dev7.deviations)} overruled${isNum(dev7.deviationValueUsd) ? ` (day 7 ${usd(dev7.deviationValueUsd)})` : ''}`),
      stat('LLM spend today', money(llm.spentTodayUsd), isNum(llm.dailyBudgetUsd) ? `of ${money(llm.dailyBudgetUsd)} · ${int(llm.callsToday)} calls` : `${int(llm.callsToday)} calls`),
    ),
  );
  if (pos.description || pos.kind)
    body.append(h('p', { class: 'position' }, h('span', null, 'Position'), h('b', null, pos.description ?? pos.kind), pos.inRange === false ? tag('Out of range', 'bad') : pos.inRange === true ? tag('In range', 'good') : null));

  // chart from marks
  const pts = arr(o(marksD).points).filter((p) => isNum(p?.ts));
  const chartEl = h('div', { class: 'chart' });
  body.append(panel('Value above holding', chartEl, { aside: `${int(o(marksD).total)} marks${runId ? ` · ${shortId(runId, 20)}` : ''}` }));
  let chart = null;
  if (pts.length > 1) {
    const t = pts.map((p) => toSec(p.ts));
    const ex = pts.map((p) => (isNum(p.navUsd) && isNum(p.holdNavUsd) ? p.navUsd - p.holdNavUsd : null));
    const um = pts.map((p) => (isNum(p.unmanagedNavUsd) && isNum(p.holdNavUsd) ? p.unmanagedNavUsd - p.holdNavUsd : null));
    const events = arr(o(marksD).events).map((e) => toSec(e?.ts)).filter(isNum);
    const draw = (u) => {
      const c = u.ctx;
      const dpr = devicePixelRatio || 1;
      c.save();
      c.strokeStyle = 'rgba(179,135,232,0.45)';
      c.setLineDash([3 * dpr, 4 * dpr]);
      c.lineWidth = dpr;
      for (const e of events) {
        const x = u.valToPos(e, 'x', true);
        if (x < u.bbox.left || x > u.bbox.left + u.bbox.width) continue;
        c.beginPath();
        c.moveTo(x, u.bbox.top);
        c.lineTo(x, u.bbox.top + u.bbox.height);
        c.stroke();
      }
      c.restore();
    };
    chart = timeChart(chartEl, {
      t,
      height: 280,
      hooks: { draw: [draw] },
      series: [
        { label: 'Agent (live)', color: modelColor(o(o(st).run).model, index), values: ex, width: 2.25 },
        ...(um.some(isNum) ? [{ label: 'Passive pool', color: COLORS.unmanaged, values: um, width: 1.25 }] : []),
        { label: 'Holding', color: COLORS.hold, values: t.map(() => 0), width: 1 },
      ],
    });
    chartEl.append(h('p', { class: 'card-note' }, 'Dashed vertical lines mark executed decisions.'));
  } else chartEl.append(h('div', { class: 'empty' }, 'No marks yet for the live run.'));

  // sessions + decisions
  const sessions = arr(o(sessD).items);
  const cycles = arr(o(decD).items);
  body.append(
    h(
      'div',
      { class: 'grid2' },
      panel(
        'Latest agent sessions',
        sessions.length
          ? h(
              'ul',
              { class: 'feed' },
              sessions.map((x) =>
                h(
                  'li',
                  null,
                  h(
                    'div',
                    { class: 'feed-top' },
                    h('span', { class: 'tnum' }, shortDateTime(toSec(x.ts))),
                    h('span', { class: `dec ${x.decision === 'PROPOSE' ? 'prop' : 'hold'}` }, pretty(x.decision ?? x.end ?? '?')),
                    x.executed ? tag('Executed', 'good') : x.blockedBy ? tag(`Blocked: ${x.blockedBy}`, 'bad') : null,
                    arr(x.trigger).length ? h('span', null, arr(x.trigger).map(pretty).join(', ')) : null,
                  ),
                  h('div', { class: 'feed-main' }, describeTarget(x.target) ?? (x.decision === 'HOLD' ? 'Hold' : DASH)),
                  h(
                    'div',
                    { class: 'feed-sub' },
                    `${arr(x.toolCalls).length} tool calls${arr(x.toolCalls).length ? ` (${[...new Set(arr(x.toolCalls))].join(', ')})` : ''} · ${money(x.costUsd, 4)} · ${compact(x.inputTokens)} in / ${compact(x.outputTokens)} out`,
                    x.sessionId ? [' · ', ext(`${conn.base}api/sessions/${encodeURIComponent(x.sessionId)}`, 'transcript')] : null,
                  ),
                ),
              ),
            )
          : h('div', { class: 'empty' }, 'No agent sessions yet.'),
        { aside: `${sessions.length}` },
      ),
      panel(
        'Latest decisions',
        cycles.length
          ? h(
              'ul',
              { class: 'feed' },
              cycles.map((c) => {
                const d = o(c.decision);
                return h(
                  'li',
                  null,
                  h(
                    'div',
                    { class: 'feed-top' },
                    h('span', { class: 'tnum' }, shortDateTime(toSec(c.ts))),
                    h('span', { class: `dec ${c.action === 'EXECUTE' ? 'prop' : 'hold'}` }, pretty(c.action ?? '?')),
                    d.source ? h('span', null, d.source) : null,
                    o(c.policy).status ? tag(`Policy ${o(c.policy).status}`, o(c.policy).status === 'PASS' ? 'good' : 'bad') : null,
                    isNum(c.receiptSeq) ? tag(`HCS #${c.receiptSeq}`, 'testnet') : null,
                  ),
                  h('div', { class: 'feed-main' }, c.chosen ?? DASH, h('span', { class: `num ${signCls(c.vsHoldUsd)}` }, `${usd(c.vsHoldUsd)} vs holding`)),
                  d.justification ? h('div', { class: 'feed-sub' }, d.justification.length > 220 ? `${d.justification.slice(0, 218)}…` : d.justification) : null,
                );
              }),
            )
          : h('div', { class: 'empty' }, 'No decisions yet.'),
        { aside: `${cycles.length} of ${int(o(decD).total)}` },
      ),
    ),
  );

  // evidence
  body.append(h('div', { class: 'grid-evidence' }, accountsPanel(o(st).accounts, index), receiptsPanel(arr(o(recD).items), o(recD).topic, o(recD).total)));
  body.append(h('div', { class: 'grid2', style: 'grid-template-columns:minmax(0,1fr)' }, actionsPanel(o(actD))));
  if (liveRun) body.append(h('p', { class: 'lp-foot', style: 'text-align:left' }, h('a', { class: 'more', href: runHref(liveRun.runId) }, 'Every session of the live run in the explorer')));
  return chart;
}

function accountsPanel(accounts, index) {
  const a = o(accounts);
  const L = index.live ?? {};
  const rows = [
    ['Agent (hot account)', o(a.hot).id ?? L.hotAccount],
    ['Treasury (2-of-2: agent + owner)', o(a.treasury).id ?? L.treasuryAccount],
    ['Owner', o(a.owner).id ?? null],
  ].filter(([, id]) => id);
  const topic = o(a.hcsTopic).id ?? L.hcsTopic ?? DEFAULT_TOPIC;
  return panel(
    'Testnet accounts',
    h(
      'dl',
      { class: 'facts' },
      rows.map(([label, id]) => [h('dt', null, label), h('dd', null, ext(accountUrl(id, L.explorerBase), id, 'mono'))]),
      h('dt', null, 'Receipt topic (HCS)'),
      h('dd', null, ext(topicUrl(topic, L.explorerBase), topic, 'mono')),
      h('dt', null, 'Network'),
      h('dd', null, tag(String(a.network ?? L.network ?? 'testnet'), 'testnet')),
    ),
  );
}

/** "PROPOSE:<proposal hash>" → "Propose e8e9de9e…" (full value on hover); "HOLD" → "Hold". */
function receiptDecision(d) {
  if (typeof d !== 'string' || !d) return DASH;
  const [kind, ref] = d.split(':');
  const label = kind.charAt(0) + kind.slice(1).toLowerCase();
  return ref ? h('span', { title: d }, label, ' ', h('span', { class: 'mono dim small' }, `${ref.slice(0, 8)}…`)) : label;
}

function receiptsPanel(items, topic, total) {
  return panel(
    'Receipts on HCS',
    items.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            { class: 'table compact' },
            h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Seq'), h('th', { scope: 'col' }, 'Time'), h('th', { scope: 'col' }, 'Decision'), h('th', { scope: 'col' }, 'Policy'), h('th', { scope: 'col' }, 'Links'))),
            h(
              'tbody',
              null,
              items.map((r) => {
                const l = o(r.links);
                return h(
                  'tr',
                  null,
                  h('td', { class: 'tnum' }, isNum(r.sequence) ? `#${r.sequence}` : DASH),
                  h('td', { class: 'dim nowrap tnum' }, shortDateTime(toSec(r.createdAtMs))),
                  h('td', null, r.chosen ?? receiptDecision(o(r.receipt).decision), r.status && r.status !== 'published' ? h('small', { class: 'dim' }, ` · ${r.status}`) : null),
                  h('td', null, r.policy ?? DASH),
                  h('td', { class: 'links nowrap' }, l.message ? ext(l.message, 'message') : null, l.mirror ? ext(l.mirror, 'mirror') : null, arr(r.txIds).length ? h('span', { class: 'dim' }, ` ${arr(r.txIds).length} tx`) : null),
                );
              }),
            ),
          ),
        )
      : h('div', { class: 'empty' }, 'No receipts yet.'),
    { aside: o(topic).hashscan ? ext(o(topic).hashscan, `${items.length}${isNum(total) ? ` of ${int(total)}` : ''} · topic ${o(topic).id}`) : `${items.length}${isNum(total) ? ` of ${int(total)}` : ''}` },
  );
}

function actionsPanel(a) {
  const items = arr(a.items);
  return panel(
    'Testnet actions',
    items.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            { class: 'table compact' },
            h('thead', null, h('tr', null, ['Time', 'Kind', 'Venue', 'Status', 'Fee (HBAR)', 'Transaction'].map((t, i) => h('th', { class: i === 4 ? 'num' : '', scope: 'col' }, t)))),
            h(
              'tbody',
              null,
              items.map((x) =>
                h(
                  'tr',
                  null,
                  h('td', { class: 'dim tnum nowrap' }, shortDateTime(toSec(x.createdAtMs))),
                  h('td', null, x.kind ?? DASH),
                  h('td', null, x.venue ?? DASH),
                  h(
                    'td',
                    { class: 'nowrap' },
                    h('i', { class: 'dot', style: `--c:${x.status === 'confirmed' ? 'var(--pos)' : x.status === 'failed' ? 'var(--neg)' : 'var(--text-3)'};margin-right:8px`, 'aria-hidden': 'true' }),
                    pretty(x.status ?? '?'),
                    x.error ? h('small', { class: 'neg' }, ` ${String(x.error).slice(0, 80)}`) : null,
                  ),
                  h('td', { class: 'num' }, isNum(x.feeHbar) ? x.feeHbar.toFixed(4) : DASH),
                  h('td', null, x.txId ? ext(x.hashscan ?? txUrl(x.txId), shortId(x.txId, 18), 'mono') : DASH),
                ),
              ),
            ),
          ),
        )
      : h('div', { class: 'empty' }, 'No testnet actions yet.'),
    { aside: isNum(a.totalFeeHbar) ? `${items.length}${isNum(a.total) ? ` of ${int(a.total)}` : ''} · ${int(a.confirmed)} confirmed · ${a.totalFeeHbar.toFixed(3)} HBAR fees` : `${items.length}` },
  );
}

// ───────────────────────────── offline (static host) ─────────────────────────────

function offline(body, ctx, conn, charts) {
  const { index } = ctx;
  const L = index.live;
  const liveRun = index.runs.find((r) => r.kind === 'live');
  body.append(
    h(
      'section',
      { class: 'card offline', 'aria-labelledby': 'offline-title' },
      h('div', { class: 'offline-icon', 'aria-hidden': 'true' }, lineIcon('plug', '')),
      h(
        'div',
        null,
        h('h2', { id: 'offline-title' }, 'Connect to the running agent'),
        h('p', null, 'This site shows the replays and the testnet evidence exported with the data. The live view reads the agent’s own API.'),
        h('p', { class: 'small dim' }, 'Run ', h('code', null, 'npm run api'), ' (port 8787) and open this page with ', h('code', null, '?api=http://localhost:8787'), ', or enter the address:'),
        connectBox(conn),
        conn?.tried?.some((t) => t.base !== '(same origin)') ? h('p', { class: 'tiny dim', style: 'margin-top:12px' }, `Tried: ${conn.tried.map((t) => `${t.base} → ${t.error ?? 'no'}`).join(' · ')}`) : null,
      ),
    ),
  );
  if (liveRun) {
    const el = h('div', { class: 'chart' });
    body.append(
      h('h2', { class: 'section-title' }, 'The live run so far'),
      h('p', { class: 'section-sub' }, `Exported ${dateTime(liveRun.end)}. Paper NAV priced on mainnet; executed decisions mirrored on testnet.`),
      panel('Value above holding', [el, h('p', { class: 'card-note' }, h('a', { class: 'more', href: runHref(liveRun.runId) }, 'Open every session in the explorer'))], { aside: tag('Testnet', 'testnet') }),
    );
    windowExcessChart(el, ctx, liveRun.window, { height: 260 })
      .then((c) => {
        if (!c) return;
        if (ctx.alive()) charts.push(c);
        else c.destroy();
      })
      .catch(() => el.append(h('div', { class: 'empty' }, 'Could not load the live run series.')));
  }
  if (!L) {
    body.append(h('div', { class: 'empty' }, 'No testnet evidence in the exported data.'));
    return;
  }
  const topic = L.hcsTopic ?? DEFAULT_TOPIC;
  body.append(
    h('h2', { class: 'section-title' }, 'Testnet evidence'),
    h('p', { class: 'section-sub' }, 'Accounts, the receipt topic, and the latest receipts, as exported.'),
    h(
      'div',
      { class: 'grid2', style: 'margin-top:0' },
      accountsPanel(null, index),
      panel(
        'Verify it yourself',
        h(
          'ol',
          { class: 'verify-steps' },
          h('li', null, h('span', null, 'Open the receipt topic on HashScan: ', ext(topicUrl(topic, L.explorerBase), topic, 'mono'), '. Each message is a decision receipt: decision hash, policy result, transaction ids.')),
          h('li', null, h('span', null, 'Open a receipt’s transactions below: the SaucerSwap moves executed on testnet.')),
          h('li', null, h('span', null, 'Run ', h('code', null, 'npm run verify -- <seq>'), ' to rebuild the decision and re-run every check.')),
        ),
      ),
    ),
    h(
      'div',
      { class: 'grid2', style: 'grid-template-columns:minmax(0,1fr)' },
      panel(
        'Latest receipts',
        L.receipts.length
          ? h(
              'ul',
              { class: 'receipts' },
              L.receipts.map((r) =>
                h(
                  'li',
                  null,
                  h('span', { class: 'rc-seq' }, `#${r.seq ?? '?'}`),
                  h('span', { class: 'rc-label' }, r.label ?? DASH),
                  h('span', { class: 'rc-side' }, r.verified ? tag(`Verified ${r.verified}`, 'good') : null),
                  h('span', { class: 'rc-meta' }, ...joinDot([dateTime(r.ts), r.runId || null])),
                  arr(r.txIds).length ? h('span', { class: 'rc-tx' }, arr(r.txIds).map((tx) => ext(txUrl(tx, L.explorerBase), shortId(tx, 22), 'mono'))) : null,
                ),
              ),
            )
          : h('div', { class: 'empty' }, 'No receipts exported.'),
        { aside: ext(topicUrl(topic, L.explorerBase), `All ${L.receipts.length} on HashScan`) },
      ),
    ),
  );
}
