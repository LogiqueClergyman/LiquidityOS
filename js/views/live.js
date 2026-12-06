// Live: the running agent's API (polled every 30 s); falls back to the exported testnet evidence (index.live).
import { apiGet, apiLabel, discover, normBase } from '../api.js';
import { gauge, timeChart } from '../charts.js';
import { append, chip, clear, ext, h, panel } from '../dom.js';
import { DASH, ago, compact, dateTime, int, money, shortDateTime, shortId, signCls, toSec, usd } from '../fmt.js';
import { DEFAULT_TOPIC, accountUrl, runHref, topicUrl, txUrl } from '../links.js';
import { COLORS, modelColor } from '../theme.js';
import { kpi, windowExcessChart } from './shared.js';

const POLL_MS = 30_000;
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const o = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
const arr = (x) => (Array.isArray(x) ? x : []);

/** Small form to set the API URL (written to ?api= so it is saved and survives reloads). */
export function connectBox(conn) {
  const input = h('input', { type: 'url', id: 'api-url', placeholder: 'http://localhost:8787', value: conn?.base || '', spellcheck: 'false', autocomplete: 'off' });
  const msg = h('span', { class: 'muted small' });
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
          msg.textContent = 'Enter an http(s) URL, e.g. http://localhost:8787';
          return;
        }
        go(v);
      },
    },
    h('label', { for: 'api-url' }, 'Agent API'),
    input,
    h('button', { class: 'btn primary small', type: 'submit' }, 'Connect'),
    conn?.base ? h('button', { class: 'btn small', type: 'button', onclick: () => go(null) }, 'Forget saved URL') : null,
    msg,
  );
}

export async function render(root, ctx) {
  const { index } = ctx;
  const status = h('div', { class: 'live-status' }, h('span', { class: 'pill wait' }, 'connecting…'));
  const body = h('div', { class: 'live-body' });
  root.append(h('div', { class: 'page-head' }, h('h1', null, 'Live agent'), h('p', { class: 'muted' }, 'The running agent: a $2,000 paper pot priced on Hedera mainnet; every executed decision is mirrored as real Hedera TESTNET transactions with an HCS receipt.')), status, body);

  const conn = await discover();
  if (!ctx.alive()) return;
  if (!conn.ok) {
    clear(status).append(h('span', { class: 'pill off' }, 'live API not connected'), h('span', { class: 'muted small' }, 'showing the exported testnet evidence'));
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
    if (el) el.textContent = `next refresh in ${Math.max(0, Math.round((nextAt - Date.now()) / 1000))} s`;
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
    s.paused === true ? h('span', { class: 'pill paused' }, '❚❚ paused') : st ? h('span', { class: 'pill on' }, '● running') : h('span', { class: 'pill off' }, 'unreachable'),
    chip(String(acc.network ?? 'testnet').toUpperCase(), 'testnet'),
    run.id ? h('span', { class: 'muted small' }, `run ${shortId(run.id, 22)}${run.status ? ` · ${run.status}` : ''}`) : null,
    run.model ? h('span', { class: 'muted small' }, `model ${run.model}`) : null,
    s.decider ? h('span', { class: 'muted small' }, `decider ${s.decider}`) : null,
    s.appetite ? h('span', { class: 'muted small' }, `appetite ${s.appetite}`) : null,
    s.ownerSigning ? h('span', { class: `muted small ${s.ownerSigning === 'auto' ? 'warn-text' : ''}` }, `owner signing ${s.ownerSigning}`) : null,
    h('span', { class: 'grow' }),
    err ? h('span', { class: 'neg small' }, err) : null,
    h('span', { class: 'muted small updated' }, lastOk ? `updated ${ago(lastOk)}` : ''),
    h('span', { class: 'muted small countdown' }, ''),
    h('span', { class: 'muted small' }, `API: ${apiLabel(conn.base)}`),
  );
}

function describeTarget(t) {
  if (t === null || t === undefined) return null;
  if (typeof t === 'string') return t;
  if (typeof t !== 'object') return String(t);
  const x = o(t);
  const pool = x.pool ?? x.poolLabel ?? x.poolId ?? x.venue ?? null;
  const width = x.widthPct ?? x.width ?? null;
  const frac = x.fraction ?? x.fracNav ?? x.navFraction ?? x.sharePct ?? null;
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
  const liveRun = index.runs.find((r) => r.kind === 'live');

  body.append(
    h(
      'div',
      { class: 'kpis' },
      kpi('Paper NAV', money(nav.navUsd), nav.asOf ? `as of ${shortDateTime(toSec(nav.asOf))} UTC` : 'no marks yet', 'hero-kpi'),
      kpi('Excess vs hold', h('span', { class: signCls(nav.vsHoldUsd) }, usd(nav.vsHoldUsd)), isNum(nav.startUsd) ? `start ${money(nav.startUsd)}` : null),
      kpi('vs unmanaged LP', h('span', { class: signCls(nav.vsUnmanagedUsd) }, usd(nav.vsUnmanagedUsd)), null),
      kpi('Risk budget used', gauge(rb.usedWorstWeekPctNav ?? null, rb.limitWorstWeekPctNav ?? null, { compact: true }), 'simulated worst week of the held pot'),
      kpi('Sessions', int(counters.sessions ?? o(s.stats).cycles), `${int(o(s.stats).executed)} executed · ${int(dev7.deviations)} deviations (d7 ${usd(dev7.deviationValueUsd)})`),
      kpi('LLM spend today', money(llm.spentTodayUsd), isNum(llm.dailyBudgetUsd) ? `budget ${money(llm.dailyBudgetUsd)} · ${int(llm.callsToday)} calls` : `${int(llm.callsToday)} calls`),
    ),
  );
  if (pos.description || pos.kind) body.append(h('div', { class: 'position' }, h('b', null, 'Position: '), pos.description ?? pos.kind, ' ', pos.inRange === false ? chip('out of range', 'bad') : pos.inRange === true ? chip('in range', 'agree') : null));

  // chart from marks
  const pts = arr(o(marksD).points).filter((p) => isNum(p?.ts));
  const chartEl = h('div', { class: 'chart' });
  body.append(panel('Excess vs hold (paper NAV, testnet-mirrored)', chartEl, { aside: h('span', { class: 'muted small' }, `${int(o(marksD).total)} marks${runId ? ` · ${shortId(runId, 20)}` : ''}`) }));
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
      c.strokeStyle = 'rgba(255,255,255,0.35)';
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
      height: 260,
      hooks: { draw: [draw] },
      series: [
        { label: 'Agent (live)', color: modelColor(o(o(st).run).model, index), values: ex, width: 2.2 },
        ...(um.some(isNum) ? [{ label: 'Unmanaged LP', color: COLORS.unmanaged, values: um, dash: [3, 4], width: 1.3 }] : []),
        { label: 'Hold (= 0)', color: COLORS.hold, values: t.map(() => 0), width: 1 },
      ],
    });
    chartEl.append(h('p', { class: 'muted tiny' }, 'Dashed vertical lines: executed decisions.'));
  } else chartEl.append(h('div', { class: 'empty' }, 'No marks yet for the live run.'));

  // sessions + decisions
  const sessions = arr(o(sessD).items);
  const cycles = arr(o(decD).items);
  body.append(
    h(
      'div',
      { class: 'grid2' },
      panel(
        `Latest agent sessions (${sessions.length})`,
        sessions.length
          ? h(
              'ul',
              { class: 'feed' },
              sessions.map((x) =>
                h(
                  'li',
                  null,
                  h('div', { class: 'feed-top' }, h('span', { class: 'mono muted' }, shortDateTime(toSec(x.ts))), h('span', { class: `dec ${x.decision === 'PROPOSE' ? 'prop' : 'hold'}` }, x.decision ?? x.end ?? '?'), x.executed ? chip('executed', 'agree') : x.blockedBy ? chip(`blocked: ${x.blockedBy}`, 'bad') : null, arr(x.trigger).map((t) => chip(t, 'trig'))),
                  h('div', { class: 'feed-main' }, describeTarget(x.target) ?? (x.decision === 'HOLD' ? 'hold' : DASH)),
                  h('div', { class: 'feed-sub muted small' }, `${arr(x.toolCalls).length} tool calls${arr(x.toolCalls).length ? ` (${[...new Set(arr(x.toolCalls))].join(', ')})` : ''} · ${money(x.costUsd, 4)} · ${compact(x.inputTokens)} in / ${compact(x.outputTokens)} out`, x.sessionId ? [' · ', ext(`${conn.base}api/sessions/${encodeURIComponent(x.sessionId)}`, 'transcript JSON')] : null),
                ),
              ),
            )
          : h('div', { class: 'empty' }, 'No agent sessions yet.'),
      ),
      panel(
        `Latest decisions (${cycles.length} of ${int(o(decD).total)})`,
        cycles.length
          ? h(
              'ul',
              { class: 'feed' },
              cycles.map((c) => {
                const d = o(c.decision);
                return h(
                  'li',
                  null,
                  h('div', { class: 'feed-top' }, h('span', { class: 'mono muted' }, shortDateTime(toSec(c.ts))), h('span', { class: `dec ${c.action === 'EXECUTE' ? 'prop' : 'hold'}` }, c.action ?? '?'), d.source ? chip(d.source, 'trig') : null, o(c.policy).status ? chip(`policy ${o(c.policy).status}`, o(c.policy).status === 'PASS' ? 'agree' : 'bad') : null, isNum(c.receiptSeq) ? chip(`HCS #${c.receiptSeq}`, 'testnet') : null),
                  h('div', { class: 'feed-main' }, c.chosen ?? DASH, h('span', { class: `num ${signCls(c.vsHoldUsd)}` }, ` ${usd(c.vsHoldUsd)} vs hold`)),
                  d.justification ? h('div', { class: 'feed-sub muted small' }, d.justification.length > 220 ? `${d.justification.slice(0, 218)}…` : d.justification) : null,
                );
              }),
            )
          : h('div', { class: 'empty' }, 'No decisions yet.'),
      ),
    ),
  );

  // evidence
  body.append(h('div', { class: 'grid2' }, accountsPanel(o(st).accounts, index), receiptsPanel(arr(o(recD).items), o(recD).topic, o(recD).total)));
  body.append(actionsPanel(o(actD)));
  if (liveRun) body.append(h('p', { class: 'muted small' }, 'Exported history of the live run: ', h('a', { href: runHref(liveRun.runId) }, 'open in the run explorer →')));
  return chart;
}

function accountsPanel(accounts, index) {
  const a = o(accounts);
  const L = index.live ?? {};
  const rows = [
    ['Hot account (agent)', o(a.hot).id ?? L.hotAccount],
    ['Treasury (2-of-2: agent + owner)', o(a.treasury).id ?? L.treasuryAccount],
    ['Owner', o(a.owner).id ?? null],
  ].filter(([, id]) => id);
  const topic = o(a.hcsTopic).id ?? L.hcsTopic ?? DEFAULT_TOPIC;
  return panel(
    'Testnet accounts',
    h(
      'dl',
      { class: 'facts wide' },
      rows.map(([label, id]) => [h('dt', null, label), h('dd', null, ext(accountUrl(id, L.explorerBase), id, 'mono'))]),
      h('dt', null, 'HCS receipt topic'),
      h('dd', null, ext(topicUrl(topic, L.explorerBase), topic, 'mono')),
      h('dt', null, 'Network'),
      h('dd', null, chip(String(a.network ?? L.network ?? 'testnet').toUpperCase(), 'testnet')),
    ),
  );
}

function receiptsPanel(items, topic, total) {
  return panel(
    `HCS receipts (${items.length}${isNum(total) ? ` of ${int(total)}` : ''})`,
    items.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            { class: 'data-table compact' },
            h('thead', null, h('tr', null, h('th', null, 'Seq'), h('th', null, 'Time'), h('th', null, 'Decision'), h('th', null, 'Policy'), h('th', null, 'Links'))),
            h(
              'tbody',
              null,
              items.map((r) => {
                const l = o(r.links);
                return h(
                  'tr',
                  null,
                  h('td', { class: 'mono' }, isNum(r.sequence) ? `#${r.sequence}` : DASH),
                  h('td', { class: 'mono muted nowrap' }, shortDateTime(toSec(r.createdAtMs))),
                  h('td', null, r.chosen ?? DASH, r.status ? h('small', { class: 'muted' }, ` · ${r.status}`) : null),
                  h('td', null, r.policy ?? DASH),
                  h('td', { class: 'links' }, l.message ? ext(l.message, 'message') : null, ' ', l.mirror ? ext(l.mirror, 'mirror') : null, ' ', arr(r.txIds).length ? `${arr(r.txIds).length} tx` : null),
                );
              }),
            ),
          ),
        )
      : h('div', { class: 'empty' }, 'No receipts yet.'),
    { aside: o(topic).hashscan ? ext(o(topic).hashscan, `topic ${o(topic).id}`) : null },
  );
}

function actionsPanel(a) {
  const items = arr(a.items);
  return panel(
    `Testnet actions (${items.length}${isNum(a.total) ? ` of ${int(a.total)}` : ''})`,
    items.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            { class: 'data-table compact' },
            h('thead', null, h('tr', null, ['Time', 'Kind', 'Venue', 'Status', 'Fee (HBAR)', 'Transaction'].map((t, i) => h('th', { class: i === 4 ? 'num' : '' }, t)))),
            h(
              'tbody',
              null,
              items.map((x) =>
                h(
                  'tr',
                  null,
                  h('td', { class: 'mono muted' }, shortDateTime(toSec(x.createdAtMs))),
                  h('td', null, x.kind ?? DASH),
                  h('td', null, x.venue ?? DASH),
                  h('td', null, chip(x.status ?? '?', x.status === 'confirmed' ? 'agree' : x.status === 'failed' ? 'bad' : 'trig'), x.error ? h('small', { class: 'neg' }, ` ${String(x.error).slice(0, 80)}`) : null),
                  h('td', { class: 'num' }, isNum(x.feeHbar) ? x.feeHbar.toFixed(4) : DASH),
                  h('td', null, x.txId ? ext(x.hashscan ?? txUrl(x.txId), shortId(x.txId, 18), 'mono') : DASH),
                ),
              ),
            ),
          ),
        )
      : h('div', { class: 'empty' }, 'No testnet actions yet.'),
    { aside: isNum(a.totalFeeHbar) ? h('span', { class: 'muted small' }, `${int(a.confirmed)} confirmed · ${a.totalFeeHbar.toFixed(3)} HBAR fees`) : null },
  );
}

// ───────────────────────────── offline (static host) ─────────────────────────────

function offline(body, ctx, conn, charts) {
  const { index } = ctx;
  const L = index.live;
  const liveRun = index.runs.find((r) => r.kind === 'live');
  body.append(
    h(
      'div',
      { class: 'panel offline' },
      h('div', { class: 'offline-icon', 'aria-hidden': 'true' }, '⌁'),
      h(
        'div',
        null,
        h('h2', null, 'Live API not connected'),
        h('p', null, 'This static site shows the replays and the latest testnet evidence exported with the data. The live dashboard reads the running agent’s API.'),
        h('p', { class: 'muted small' }, 'To connect: run ', h('code', null, 'npm run api'), ' (default port 8787) and open this page with ', h('code', null, '?api=http://localhost:8787'), ', or enter the URL:'),
        connectBox(conn),
        conn?.tried?.length ? h('p', { class: 'muted tiny' }, `Tried: ${conn.tried.map((t) => `${t.base} → ${t.error ?? 'no'}`).join(' · ')}`) : null,
      ),
    ),
  );
  if (liveRun) {
    const el = h('div', { class: 'chart' });
    body.append(
      panel(`Live run so far: excess vs hold (exported ${shortDateTime(liveRun.end)} UTC)`, [el, h('p', { class: 'muted small' }, 'Paper NAV priced on mainnet; executed decisions mirrored on testnet. ', h('a', { href: runHref(liveRun.runId) }, 'Open every session in the run explorer →'))], {
        aside: chip('TESTNET', 'testnet'),
      }),
    );
    windowExcessChart(el, ctx, liveRun.window, { height: 240 })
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
    h('h2', { class: 'section-title' }, 'Testnet evidence (exported)'),
    h(
      'div',
      { class: 'grid2' },
      accountsPanel(null, index),
      panel(
        'Verify it yourself',
        h(
          'ol',
          { class: 'verify' },
          h('li', null, 'Open the HCS topic on HashScan: ', ext(topicUrl(topic, L.explorerBase), topic, 'mono'), ' — each message is a decision receipt (decision hash, policy result, tx ids).'),
          h('li', null, 'Open a receipt’s transactions below: the SaucerSwap moves executed on testnet.'),
          h('li', null, 'Recompute the decision hash from the published decision and compare it with the receipt.'),
        ),
      ),
    ),
    panel(
      `Latest receipts (${L.receipts.length})`,
      L.receipts.length
        ? h(
            'ul',
            { class: 'receipts' },
            L.receipts.map((r) =>
              h(
                'li',
                null,
                h('div', { class: 'rc-top' }, h('span', { class: 'mono rc-seq' }, `#${r.seq ?? '?'}`), h('span', { class: 'mono muted' }, dateTime(r.ts)), r.verified ? chip(`verified ${r.verified}`, 'agree') : chip('not verified', 'trig'), r.runId ? h('span', { class: 'muted small' }, r.runId) : null),
                h('div', { class: 'rc-label' }, r.label ?? DASH),
                arr(r.txIds).length ? h('div', { class: 'rc-tx' }, arr(r.txIds).map((tx) => ext(txUrl(tx, L.explorerBase), shortId(tx, 22), 'mono'))) : h('div', { class: 'muted small' }, 'receipt only (no transactions)'),
              ),
            ),
          )
        : h('div', { class: 'empty' }, 'No receipts exported.'),
      { aside: ext(topicUrl(topic, L.explorerBase), 'all messages on HashScan') },
    ),
  );
}

