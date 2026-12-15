import { useState, useEffect, useMemo } from 'react'
import { createPortal } from 'react-dom'
import Sidebar from '../components/Sidebar'
import AccountSwitcher from '../components/AccountSwitcher'
import { supabase } from '../supabaseClient'
import { useSidebar } from '../SidebarContext'
import { calcDrawdown, computeAccountStatus } from '../lib/accountMetrics'

// ─── Formatting helpers ─────────────────────────────────────────────
const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
const DOW = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat']

// Whole dollars when the cents are .00, otherwise 2 decimals (same rule as the rest of the app)
function money(v, signed) {
  const a = Math.abs(v)
  let s = a.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  if (s.endsWith('.00')) s = s.slice(0, -3)
  return (v < 0 ? '−' : (signed && v > 0 ? '+' : '')) + '$' + s
}
function rFmt(v) {
  if (v == null || !isFinite(v)) return '–'
  const s = Math.abs(v).toFixed(2).replace(/\.?0+$/, '')
  return (v < 0 ? '−' : v > 0 ? '+' : '') + (s || '0') + 'R'
}
function cls(v) { return v > 0 ? 'rp-pos' : v < 0 ? 'rp-neg' : 'rp-flat' }
function pct(v) { return (v < 0 ? '−' : '') + Math.abs(v).toFixed(1) + '%' }
function parseDay(s) { return new Date(String(s).slice(0, 10) + 'T00:00:00') }
function fmtD(s) { const d = parseDay(s); return d.getDate() + ' ' + MON[d.getMonth()] + ' ' + d.getFullYear() }
function ymd(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') }
function sessionLabel(s) {
  if (!s) return 'No session'
  return { london: 'London', new_york: 'New York', asian: 'Asian' }[s] || s
}
function fmtPrice(v) {
  if (v == null) return '–'
  const n = parseFloat(v)
  return isFinite(n) ? String(n) : '–'
}
const sum = (a, f) => a.reduce((x, t) => x + f(t), 0)
const avgOf = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0)

// ─── Period filtering ───────────────────────────────────────────────
function inPeriod(dateStr, period) {
  if (period === 'all') return true
  const now = new Date()
  const d = String(dateStr).slice(0, 10)
  if (period === '30') {
    const from = new Date(now); from.setDate(from.getDate() - 30)
    return d > ymd(from)
  }
  if (period === 'this_month') return d.slice(0, 7) === ymd(now).slice(0, 7)
  if (period === 'last_month') {
    const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1)
    return d.slice(0, 7) === ymd(prev).slice(0, 7)
  }
  return true
}
const PERIODS = [
  { v: 'all', l: 'All time' },
  { v: '30', l: 'Last 30 days' },
  { v: 'this_month', l: 'This month' },
  { v: 'last_month', l: 'Last month' },
]

// ─── Report computation ─────────────────────────────────────────────
// Stored pnl is GROSS; net = gross + commission + swap (commission/swap are stored signed).
// R is derived from the logged outcome: win = planned R:R, loss = −1, breakeven = 0.
// A trade with no usable R (e.g. an imported win with no planned R:R) is left out of R statistics.
function prepareTrades(account, rawTrades) {
  const size = parseFloat(account.account_size) || 0
  const sorted = rawTrades
    .filter(t => t.pnl != null)
    .slice()
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : String(a.created_at || '') < String(b.created_at || '') ? -1 : 1))

  let bal = size, peak = size, cumR = 0, streak = 0
  const dayMap = {}
  const out = sorted.map(t => {
    const gross = parseFloat(t.pnl) || 0
    const comm = parseFloat(t.commission) || 0
    const swap = parseFloat(t.swap) || 0
    const net = gross + comm + swap
    const outcome = t.outcome || (gross > 0 ? 'win' : gross < 0 ? 'loss' : 'be')
    const rr = t.rr != null && t.rr !== '' ? parseFloat(t.rr) : null
    const R = outcome === 'win' ? (rr != null && isFinite(rr) ? rr : null) : outcome === 'loss' ? -1 : 0
    const balBefore = bal
    bal += net
    if (R != null) cumR += R
    if (bal > peak) peak = bal
    if (outcome === 'win') streak = streak > 0 ? streak + 1 : 1
    else if (outcome === 'loss') streak = streak < 0 ? streak - 1 : -1
    else streak = 0
    const day = String(t.date).slice(0, 10)
    dayMap[day] = (dayMap[day] || 0) + net
    return { ...t, day, gross, comm, swap, net, outcome, rr, R, balBefore, balAfter: bal, cumR, ddNow: peak - bal, streak }
  })
  out.forEach(t => { t.dayNet = dayMap[t.day] })
  return { trades: out, balance: bal, dayMap }
}

function computeReport(account, rawTrades, period) {
  const size = parseFloat(account.account_size) || 0
  const life = prepareTrades(account, rawTrades)
  const skipped = rawTrades.filter(t => t.pnl == null && inPeriod(String(t.date).slice(0, 10), period)).length
  const T = life.trades.filter(t => inPeriod(t.day, period))
  T.forEach((t, i) => { t.num = i + 1 })
  const n = T.length

  // Period-scoped drawdown / streak / curve, starting from the balance before the first period trade
  let bal = n ? T[0].balBefore : size, peak = bal, cumR = 0, peakR = 0, cumNet = 0, peakNet = 0
  let maxDD = 0, maxDDR = 0, ddLen = 0, longestDD = 0, streak = 0, maxW = 0, maxL = 0
  const rCount = T.filter(t => t.R != null).length
  const useR = n > 0 && rCount >= n / 2
  const eq = [0], ddS = [0], dayMap = {}
  T.forEach(t => {
    bal += t.net
    if (t.R != null) cumR += t.R
    cumNet += t.net
    if (bal > peak) peak = bal
    maxDD = Math.max(maxDD, peak - bal)
    if (cumR >= peakR) peakR = cumR
    maxDDR = Math.max(maxDDR, peakR - cumR)
    const v = useR ? cumR : cumNet
    const pk = useR ? peakR : (peakNet = Math.max(peakNet, cumNet))
    if (v >= pk) ddLen = 0; else { ddLen++; longestDD = Math.max(longestDD, ddLen) }
    if (t.outcome === 'win') streak = streak > 0 ? streak + 1 : 1
    else if (t.outcome === 'loss') streak = streak < 0 ? streak - 1 : -1
    else streak = 0
    maxW = Math.max(maxW, streak); maxL = Math.min(maxL, streak)
    eq.push(v); ddS.push(v - pk)
    dayMap[t.day] = (dayMap[t.day] || 0) + t.net
  })

  const wins = T.filter(t => t.outcome === 'win'), losses = T.filter(t => t.outcome === 'loss'), bes = T.filter(t => t.outcome === 'be')
  const net = sum(T, t => t.net), gross = sum(T, t => t.gross), comm = sum(T, t => t.comm), swap = sum(T, t => t.swap)
  const Rs = T.filter(t => t.R != null).map(t => t.R)
  const totalR = sum(Rs.map(R => ({ R })), t => t.R)
  const grossWin = sum(T.filter(t => t.net > 0), t => t.net)
  const grossLoss = -sum(T.filter(t => t.net < 0), t => t.net)
  const pf = grossLoss ? grossWin / grossLoss : 0
  const expR = Rs.length ? totalR / Rs.length : 0
  const sd = Rs.length > 1 ? Math.sqrt(sum(Rs.map(R => ({ R })), t => (t.R - expR) ** 2) / (Rs.length - 1)) : 0
  const sqn = sd ? Math.sqrt(Math.min(Rs.length, 100)) * expR / sd : 0
  const avgWin = wins.length ? sum(wins, t => t.net) / wins.length : 0
  const avgLoss = losses.length ? sum(losses, t => t.net) / losses.length : 0
  const days = Object.keys(dayMap), dayVals = days.map(k => dayMap[k])
  const posDays = dayVals.filter(v => v > 0), negDays = dayVals.filter(v => v < 0)
  const bestDay = dayVals.length ? Math.max(...dayVals) : 0
  const worstDay = dayVals.length ? Math.min(...dayVals) : 0
  const best = n ? T.reduce((a, t) => (t.net > a.net ? t : a), T[0]) : null
  const worst = n ? T.reduce((a, t) => (t.net < a.net ? t : a), T[0]) : null
  const wrEx = wins.length + losses.length ? (wins.length / (wins.length + losses.length)) * 100 : 0
  const wrAll = n ? (wins.length / n) * 100 : 0

  // Charts
  const minE = Math.min(0, ...eq), maxE = Math.max(1e-9, ...eq)
  const X = i => (eq.length > 1 ? (i / (eq.length - 1)) * 1000 : 0)
  const Y = v => 210 - ((v - minE) / ((maxE - minE) || 1)) * 200
  const line = eq.map((v, i) => (i ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(v).toFixed(1)).join(' ')
  const area = line + ' L1000 ' + Y(minE).toFixed(1) + ' L0 ' + Y(minE).toFixed(1) + ' Z'
  const minD = Math.min(-1e-9, ...ddS)
  const DY = v => 4 + (v / minD) * 82
  const dd = 'M0 4 ' + ddS.map((v, i) => 'L' + X(i).toFixed(1) + ' ' + DY(v).toFixed(1)).join(' ') + ' L1000 4 Z'

  // Breakdowns
  const group = (title, col, keyFn, order) => {
    const m = {}
    T.forEach(t => { const k = keyFn(t); if (k) (m[k] = m[k] || []).push(t) })
    let keys = Object.keys(m)
    keys = order ? order.filter(k => m[k]).concat(keys.filter(k => !order.includes(k))) : keys.sort((a, b) => sum(m[b], t => t.net) - sum(m[a], t => t.net))
    const rows = keys.map(k => {
      const a = m[k], w = a.filter(t => t.outcome === 'win').length, l = a.filter(t => t.outcome === 'loss').length
      const rVals = a.filter(t => t.R != null)
      const r = sum(rVals, t => t.R), p = sum(a, t => t.net)
      return { label: k, n: a.length, wr: w + l ? Math.round((w / (w + l)) * 100) + '%' : '–', rv: r, hasR: rVals.length > 0, r: rVals.length ? rFmt(r) : '–', pnl: money(p, true), pv: p, cls: cls(p) }
    })
    const mx = Math.max(1e-9, ...rows.map(r => Math.abs(useR ? r.rv : r.pv)))
    rows.forEach(r => { const v = useR ? r.rv : r.pv; r.bar = Math.max(3, (Math.abs(v) / mx) * 100).toFixed(0) + '%'; r.barC = v >= 0 ? 'var(--brand)' : 'var(--red)' })
    return { title, col, rows }
  }
  const breakdowns = [
    group('By pair', 'Pair', t => (t.pair ? t.pair.toUpperCase() : null)),
    group('By session', 'Session', t => sessionLabel(t.session)),
    group('By day of week', 'Day', t => DOW[parseDay(t.day).getDay()], ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']),
    group('By direction', 'Direction', t => (t.direction === 'long' ? 'Long' : t.direction === 'short' ? 'Short' : null)),
    group('By planned R:R', 'R:R', t => (t.rr != null ? '1:' + parseFloat(t.rr.toFixed(2)) : null)),
    group('By month', 'Month', t => MON[parseDay(t.day).getMonth()] + ' ' + parseDay(t.day).getFullYear(), (() => {
      const ks = []; T.forEach(t => { const k = MON[parseDay(t.day).getMonth()] + ' ' + parseDay(t.day).getFullYear(); if (!ks.includes(k)) ks.push(k) }); return ks
    })()),
  ].filter(g => g.rows.length)

  // R distribution
  const buckets = {}
  T.forEach(t => { if (t.R != null) { const k = Math.round(t.R * 100) / 100; buckets[k] = (buckets[k] || 0) + 1 } })
  const bk = Object.keys(buckets).map(Number).sort((a, b) => a - b)
  const bmax = Math.max(1, ...bk.map(k => buckets[k]))
  const dist = bk.map(k => ({ label: rFmt(k), n: buckets[k], h: Math.max(4, (buckets[k] / bmax) * 120).toFixed(0) + 'px', c: k > 0 ? 'var(--brand)' : k < 0 ? 'var(--red)' : 'var(--text-faint)' }))

  const rrVals = T.filter(t => t.rr != null).map(t => t.rr)
  const winRs = wins.filter(t => t.R != null).map(t => t.R)
  const kpis = [
    { label: 'Net P&L', value: money(net, true), cls: cls(net), hint: 'After commission and swap' },
    { label: 'Total R', value: Rs.length ? rFmt(totalR) : '–', cls: cls(totalR), hint: n + ' trades' + (Rs.length < n ? ' · ' + Rs.length + ' with R' : '') },
    { label: 'Win rate', value: wrEx.toFixed(1) + '%', cls: '', hint: wrAll.toFixed(1) + '% including breakeven' },
    { label: 'Profit factor', value: pf ? pf.toFixed(2) : '–', cls: pf >= 1 ? 'rp-pos' : pf ? 'rp-neg' : '', hint: 'Gross won ÷ gross lost' },
    { label: 'Expectancy', value: Rs.length ? rFmt(expR) : '–', cls: cls(expR), hint: money(n ? net / n : 0, true) + ' per trade' },
    { label: 'Avg win / avg loss', value: avgLoss ? (avgWin / -avgLoss).toFixed(2) : '–', cls: '', hint: money(avgWin, true) + ' / ' + money(avgLoss, true) },
    { label: 'Max drawdown', value: money(-maxDD), cls: maxDD ? 'rp-neg' : '', hint: pct((-maxDD / (size || 1)) * 100) + ' of account' + (useR ? ' · ' + rFmt(-maxDDR) : '') },
    { label: 'Recovery factor', value: maxDD ? (net / maxDD).toFixed(2) : '–', cls: '', hint: 'Net profit ÷ max drawdown' },
    { label: 'Wins / Losses / BE', value: wins.length + ' / ' + losses.length + ' / ' + bes.length, cls: '', hint: 'By trade outcome' },
    { label: 'Avg planned R:R', value: rrVals.length ? '1:' + avgOf(rrVals).toFixed(2) : '–', cls: '', hint: winRs.length ? 'Avg realised on wins ' + rFmt(avgOf(winRs)) : 'No planned R:R logged' },
    { label: 'R std deviation', value: Rs.length > 1 ? sd.toFixed(2) + 'R' : '–', cls: '', hint: 'Spread of trade results' },
    { label: 'SQN', value: Rs.length > 1 ? sqn.toFixed(2) : '–', cls: cls(sqn), hint: 'System Quality Number' },
  ]
  const extremes = n ? [
    { k: 'Best trade', v: money(best.net, true) + ' · #' + best.num, cls: cls(best.net) },
    { k: 'Worst trade', v: money(worst.net, true) + ' · #' + worst.num, cls: cls(worst.net) },
    { k: 'Best day', v: money(bestDay, true), cls: cls(bestDay) },
    { k: 'Worst day', v: money(worstDay, true), cls: cls(worstDay) },
    { k: 'Avg winning day', v: posDays.length ? money(avgOf(posDays), true) : '–', cls: 'rp-pos' },
    { k: 'Avg losing day', v: negDays.length ? money(avgOf(negDays), true) : '–', cls: 'rp-neg' },
  ] : []
  const behaviour = [
    { k: 'Longest win streak', v: String(maxW), cls: '' },
    { k: 'Longest loss streak', v: String(-maxL), cls: '' },
    { k: 'Current streak', v: streak > 0 ? streak + ' wins' : streak < 0 ? -streak + ' losses' : '–', cls: cls(streak) },
    { k: 'Trades per day', v: (n / Math.max(1, days.length)).toFixed(2), cls: '' },
    { k: 'Green days', v: posDays.length + ' of ' + days.length, cls: '' },
    { k: 'Longest drawdown', v: longestDD + ' trades', cls: '' },
  ]
  const costs = [
    { k: 'Gross P&L', v: money(gross, true), cls: cls(gross) },
    { k: 'Commission', v: money(comm, true), cls: comm ? 'rp-neg' : '' },
    { k: 'Swap', v: money(swap, true), cls: cls(swap) },
    { k: 'Net P&L', v: money(net, true), cls: cls(net) },
    { k: 'Costs as % of gross', v: gross ? ((-(comm + swap) / Math.abs(gross)) * 100).toFixed(1) + '%' : '–', cls: '' },
  ]

  // Challenge rules — lifetime, because the firm's rules are lifetime too
  const isPersonal = account.type === 'personal'
  const status = computeAccountStatus(account, rawTrades)
  const statusMeta = {
    active: { label: 'Active', color: 'var(--blue)' },
    passed: { label: 'Passed', color: 'var(--brand)' },
    failed: { label: 'Failed', color: 'var(--red)' },
    funded: { label: 'Funded', color: 'var(--funded)' },
  }[status] || { label: 'Active', color: 'var(--blue)' }
  let rules = []
  if (!isPersonal) {
    const target = parseFloat(account.profit_target) || 0
    const maxDDLim = parseFloat(account.max_drawdown) || 0
    const dailyLim = parseFloat(account.daily_drawdown) || 0
    const minDays = account.min_trading_days || 0
    const lifeNet = life.balance - size
    const lifeDays = Object.keys(life.dayMap)
    const lifeDayVals = lifeDays.map(k => life.dayMap[k])
    const lifeWorst = lifeDayVals.length ? Math.min(...lifeDayVals) : 0
    const lifeBest = lifeDayVals.length ? Math.max(...lifeDayVals) : 0
    const { ddUsed } = calcDrawdown(rawTrades, size, maxDDLim, account.drawdown_type || 'static')
    const ddFrac = maxDDLim ? ddUsed / maxDDLim : 0
    const dayFrac = dailyLim ? Math.max(0, -lifeWorst) / dailyLim : 0
    if (target) rules.push({ label: 'Profit target', text: money(lifeNet) + ' / ' + money(target), pct: Math.max(0, Math.min(100, (lifeNet / target) * 100)).toFixed(0) + '%', color: 'var(--brand)' })
    if (maxDDLim) rules.push({ label: 'Max drawdown used', text: money(ddUsed) + ' / ' + money(maxDDLim), pct: Math.min(100, ddFrac * 100).toFixed(0) + '%', color: ddFrac > 0.7 ? 'var(--red)' : 'var(--warning)' })
    if (dailyLim) rules.push({ label: 'Worst daily loss vs limit', text: money(Math.max(0, -lifeWorst)) + ' / ' + money(dailyLim), pct: Math.min(100, dayFrac * 100).toFixed(0) + '%', color: dayFrac > 0.8 ? 'var(--red)' : 'var(--warning)' })
    if (minDays) rules.push({ label: 'Trading days', text: lifeDays.length + ' / ' + minDays, pct: Math.min(100, (lifeDays.length / minDays) * 100).toFixed(0) + '%', color: 'var(--blue)' })
    const hasConsistency = account.consistency_pct != null || ['funded', 'instant'].includes(account.phase)
    if (hasConsistency) {
      const limit = account.consistency_pct != null ? parseFloat(account.consistency_pct) : 20
      const share = lifeNet > 0 ? (lifeBest / lifeNet) * 100 : 0
      if (limit) rules.push({ label: 'Consistency (best day ≤ ' + limit + '% of profit)', text: share.toFixed(1) + '%', pct: Math.min(100, (share / limit) * 100).toFixed(0) + '%', color: share > limit ? 'var(--red)' : 'var(--brand)' })
    }
  }

  // Per-trade display fields
  T.forEach(t => {
    t.dirLabel = t.direction === 'long' ? 'Long' : t.direction === 'short' ? 'Short' : '–'
    t.rrLabel = t.rr != null ? '1:' + parseFloat(t.rr.toFixed(2)) : '–'
    t.rLabel = rFmt(t.R)
    t.netLabel = money(t.net, true)
    t.cls = cls(t.net)
    t.outcomeLabel = t.outcome === 'win' ? 'Win' : t.outcome === 'loss' ? 'Loss' : 'Breakeven'
    t.badgeStyle = t.outcome === 'win'
      ? { background: 'var(--green-bg)', color: 'var(--brand)' }
      : t.outcome === 'loss' ? { background: 'var(--red-bg)', color: 'var(--red)' } : { background: 'var(--bg-surface-2)', color: 'var(--text-soft)' }
    t.dateShort = parseDay(t.day).getDate() + ' ' + MON[parseDay(t.day).getMonth()]
    t.dateLong = DOW[parseDay(t.day).getDay()] + ', ' + fmtD(t.day)
    const risk = t.R ? Math.abs(t.gross / t.R) : null
    t.riskL = risk ? money(risk) + ' (' + ((risk / (t.balBefore || size || 1)) * 100).toFixed(2) + '%)' : '–'
    t.pctL = pct((t.net / (t.balBefore || 1)) * 100)
    t.ddL = t.ddNow ? money(-t.ddNow) : 'At peak'
    t.streakL = t.streak > 0 ? t.streak + ' wins' : t.streak < 0 ? -t.streak + ' losses' : '–'
  })

  return {
    T, skipped, kpis, breakdowns, dist, extremes, behaviour, costs, rules, status: statusMeta, useR,
    chart: { line, area, dd, zeroY: Y(0).toFixed(1) },
    s: {
      n, days: days.length, lifeTrades: life.trades.length, lifeDays: Object.keys(life.dayMap).length, balance: money(life.balance),
      growth: pct(size ? ((life.balance - size) / size) * 100 : 0), growthCls: cls(life.balance - size),
      peak: useR ? rFmt(peakR) : money(peakNet, true), maxDD: money(-maxDD), maxDDLabel: useR ? rFmt(-maxDDR) : money(-maxDD), longestDD, sqn: Rs.length > 1 ? sqn.toFixed(2) : '–',
      firstDate: n ? fmtD(T[0].day) : '–', lastDate: n ? fmtD(T[n - 1].day) : '–',
    },
  }
}

// ─── Small view helpers ─────────────────────────────────────────────
const KV = ({ items }) => items.map(e => (
  <div className="rp-kv" key={e.k}><span>{e.k}</span><span className={e.cls || ''}>{e.v}</span></div>
))
const tradeNo = (t) => 'TRADE / ' + String(t.num).padStart(3, '0')

function TradeBody({ t }) {
  const made = t.net > 0, lost = t.net < 0
  const moneyLabel = made ? 'Money made' : lost ? 'Money lost' : 'Breakeven'
  return (
    <>
      <section className="rp-fl" style={{ gap: 36, padding: '18px 0' }}>
        <div className="rp-col" style={{ gap: 6 }}><span className="rp-lbl">Result</span>
          <strong className={'rp-mono rp-big ' + t.cls}>{t.rLabel}</strong></div>
        <div className="rp-col" style={{ gap: 6 }}><span className="rp-lbl">{moneyLabel}</span>
          <strong className={'rp-mono rp-big ' + t.cls}>{t.netLabel}</strong></div>
      </section>

      <section className="rp-cols" style={{ gap: '16px 24px' }}>
        <div><span className="rp-lbl">Execution</span>
          <KV items={[{ k: 'Entry', v: fmtPrice(t.entry) }, { k: 'Stop loss', v: fmtPrice(t.stop_loss) }, { k: 'Take profit', v: fmtPrice(t.take_profit) }, { k: 'Planned R:R', v: t.rrLabel }, { k: 'Risk', v: t.riskL }]} /></div>
        <div><span className="rp-lbl">Money</span>
          <KV items={[{ k: 'Gross P&L', v: money(t.gross, true) }, { k: 'Commission', v: money(t.comm, true) }, { k: 'Swap', v: money(t.swap, true) }, { k: 'Net P&L', v: t.netLabel }, { k: '% of account', v: t.pctL }]} /></div>
        <div><span className="rp-lbl">Account at this trade</span>
          <KV items={[{ k: 'Balance before', v: money(t.balBefore) }, { k: 'Balance after', v: money(t.balAfter) }, { k: 'Drawdown', v: t.ddL }, { k: 'Streak', v: t.streakL }, { k: "Day's P&L", v: money(t.dayNet, true) }]} /></div>
      </section>

      <section className="rp-col" style={{ gap: 8, marginTop: 18, paddingTop: 16, borderTop: '1px solid var(--border-color)' }}>
        <span className="rp-lbl">Description</span>
        <p style={{ margin: 0, fontSize: 13, lineHeight: 1.75, color: 'var(--text-secondary)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
          {t.notes || <span className="rp-sub">No description for this trade.</span>}
        </p>
      </section>

      <section className="rp-col" style={{ gap: 8, marginTop: 16, flex: 1, minHeight: 0 }}>
        <span className="rp-lbl">Screenshot</span>
        {t.screenshot_url ? (
          <a href={t.screenshot_url} target="_blank" rel="noreferrer" className="rp-shot">
            <img src={t.screenshot_url} alt={'Chart screenshot, trade ' + t.num} loading="lazy" />
          </a>
        ) : (
          <div className="rp-shot rp-shot-empty"><span className="rp-sub">No screenshot attached</span></div>
        )}
      </section>
    </>
  )
}

function TradeHead({ t, big, onClose }) {
  return (
    <header className="rp-thead">
      <div className="rp-fl" style={{ gap: 10, alignItems: 'center', minWidth: 0 }}>
        <span className="rp-tnum rp-mono">{tradeNo(t)}</span>
        <span className="rp-tpair" style={big ? { fontSize: 26 } : undefined}>{t.pair ? t.pair.toUpperCase() : '–'}</span>
        <span className="rp-badge">{t.dirLabel}</span>
        <span className={'rp-badge ' + t.outcome}>{t.outcomeLabel}</span>
      </div>
      {onClose ? (
        <button onClick={onClose} aria-label="Close" className="rp-x">×</button>
      ) : (
        <span className="rp-sub" style={{ textAlign: 'right' }}>{t.dateLong}<br />{sessionLabel(t.session)}</span>
      )}
    </header>
  )
}

function TradeModal({ t, onClose }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.removeEventListener('keydown', onKey); document.body.style.overflow = prev }
  }, [onClose])
  return createPortal(
    <div className="rp-noprint" onClick={onClose} style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,.65)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 12 }}>
      <div className="rp-root rp-modal" role="dialog" aria-modal="true" aria-label={'Trade ' + t.num} onClick={e => e.stopPropagation()}>
        <TradeHead t={t} onClose={onClose} />
        <div className="rp-sub" style={{ marginTop: 10 }}>{t.dateLong} · {sessionLabel(t.session)}</div>
        <TradeBody t={t} />
      </div>
    </div>,
    document.body
  )
}

function TradePage({ t, i, n, account, onGo }) {
  return (
    <div className="rp-sheetwrap" id={'rp-trade-' + i}>
      <article className="rp-sheet rp-page">
        <TradeHead t={t} big />
        <TradeBody t={t} />
        <footer className="rp-fl rp-sub" style={{ justifyContent: 'space-between', paddingTop: 12, marginTop: 12, borderTop: '1px solid var(--border-color)', fontSize: 11 }}>
          <span>{account.name} · PropJournal</span><span>Trade {t.num} of {n}</span>
        </footer>
      </article>

      <div className="rp-fl rp-noprint rp-nav" style={{ gap: 8, alignItems: 'center', justifyContent: 'space-between', width: '100%', maxWidth: 794, flexWrap: 'nowrap' }}>
        <button className="rp-btn" disabled={i <= 0} onClick={() => onGo(i - 1)}>← Previous</button>
        <span className="rp-mono rp-sub" style={{ fontSize: 12 }}>{String(t.num).padStart(2, '0')} / {n}</span>
        <button className="rp-btn" disabled={i >= n - 1} onClick={() => onGo(i + 1)}>Next →</button>
      </div>
    </div>
  )
}

function PanelHead({ label, title, note, sub }) {
  return (
    <div className="rp-ph">
      <div>
        <span className="rp-lbl">{label}</span>
        <h2 className="rp-h2" style={{ marginTop: 7 }}>{title}{sub ? <span className="rp-sub"> {sub}</span> : null}</h2>
      </div>
      {note ? <span className="rp-sub">{note}</span> : null}
    </div>
  )
}

function Overview({ account, D, onOpen }) {
  const s = D.s
  const unit = D.useR ? 'R' : '$'
  const personal = account.type === 'personal'
  const strip = [
    ['Status', <span style={{ color: personal ? 'var(--text-secondary)' : D.status.color }}><span className="rp-dot" />{personal ? 'Personal' : D.status.label}</span>],
    ['Starting balance', <span className="rp-mono">{money(parseFloat(account.account_size) || 0)}</span>],
    ['Current balance', <span className="rp-mono">{s.balance}</span>],
    ['Growth', <span className={'rp-mono ' + s.growthCls}>{s.growth}</span>],
    ['Trades', <span className="rp-mono">{s.lifeTrades}</span>],
    ['Trading days', <span className="rp-mono">{s.lifeDays}</span>],
  ]
  return (
    <div className="rp-content">
      <section className="rp-strip" aria-label="Account summary">
        {strip.map(([l, v]) => (
          <div className="rp-strip-item" key={l}><span className="rp-lbl">{l}</span><span className="rp-strip-v">{v}</span></div>
        ))}
      </section>

      <div className="rp-hero">
        <section className="rp-card rp-equity">
          <PanelHead label="Performance trajectory" title="Equity curve" sub={'/ ' + (D.useR ? 'cumulative R' : 'cumulative net $')} note={'Peak ' + s.peak + ' · DD ' + s.maxDDLabel} />
          <svg className="rp-chart rp-eq" viewBox="0 0 1000 220" preserveAspectRatio="none" style={{ height: 185 }} role="img" aria-label={'Equity curve in ' + unit}>
            <line className="rp-chart-grid" x1="0" y1={D.chart.zeroY} x2="1000" y2={D.chart.zeroY} />
            <path className="rp-chart-area" d={D.chart.area} />
            <path className="rp-chart-line" d={D.chart.line} />
          </svg>
          <div className="rp-note"><span className="rp-sub">Drawdown from peak · longest {s.longestDD} trades</span><span className="rp-mono rp-neg">{s.maxDD}</span></div>
          <svg className="rp-chart" viewBox="0 0 1000 70" preserveAspectRatio="none" style={{ height: 70 }} role="img" aria-label="Drawdown chart">
            <path className="rp-dd-area" d={D.chart.dd} />
          </svg>
        </section>

        <section className="rp-kpis" aria-label="Performance metrics">
          {D.kpis.map(k => (
            <article className="rp-kpi" key={k.label} title={k.hint}>
              <span className="rp-lbl">{k.label}</span>
              <strong className={'rp-mono rp-kpi-v ' + k.cls}>{k.value}</strong>
            </article>
          ))}
        </section>
      </div>

      <div className="rp-duo">
        {D.rules.length ? (
          <section className="rp-card rp-panel">
            <PanelHead label="Guardrails" title="Challenge rules" note="Live usage" />
            <div className="rp-rules">
              {D.rules.map(r => (
                <div className="rp-rule" key={r.label}>
                  <div className="rp-rule-meta"><span>{r.label}</span><span className="rp-mono">{r.text} <span className="rp-sub">{r.pct}</span></span></div>
                  <div className="rp-bar"><div style={{ width: r.pct, '--c': r.color }} /></div>
                </div>
              ))}
            </div>
          </section>
        ) : (
          <section className="rp-card rp-panel">
            <span className="rp-lbl">{personal ? 'Personal account' : 'Challenge rules'}</span>
            <h2 className="rp-h2" style={{ margin: '8px 0 16px' }}>{personal ? 'No challenge restrictions' : 'No rules set yet'}</h2>
            <p className="rp-sub" style={{ margin: 0 }}>{personal ? 'This account is tracked without profit targets or drawdown rules.' : 'Add a profit target or drawdown limit to this account to track it here.'}</p>
          </section>
        )}
        <section className="rp-card rp-panel">
          <PanelHead label="Outcome shape" title="R-multiple distribution" note={'SQN ' + s.sqn} />
          {D.dist.length === 0 ? <span className="rp-sub">No trades with a recorded R yet.</span> : (
            <div className="rp-dist">
              {D.dist.map(b => (
                <div className="rp-dist-col" key={b.label}>
                  <span className="rp-dist-n rp-mono">{b.n}</span>
                  <div className="rp-dist-bar" style={{ height: b.h, '--c': b.c }} />
                  <span className="rp-dist-l rp-mono">{b.label}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <section className="rp-bgrid" aria-label="Performance breakdowns">
        {D.breakdowns.map((g, idx) => (
          <article className="rp-card rp-panel" style={{ overflow: 'hidden' }} key={g.title}>
            <div className="rp-fl" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'nowrap', marginBottom: 12 }}>
              <h2 className="rp-h2">{g.title}</h2><span className="rp-mono rp-sub">{String(idx + 1).padStart(2, '0')}</span>
            </div>
            <div className="rp-row rp-hd"><span>{g.col}</span><span>Trades</span><span>Win %</span><span>Net R</span><span>Net $</span><span></span></div>
            {g.rows.map(r => (
              <div className="rp-row" key={r.label}>
                <strong>{r.label}</strong>
                <span className="rp-mono">{r.n}</span>
                <span className="rp-mono">{r.wr}</span>
                <span className={'rp-mono ' + (r.hasR ? r.cls : '')}>{r.r}</span>
                <span className={'rp-mono ' + r.cls}>{r.pnl}</span>
                <div className="rp-bar"><div style={{ width: r.bar, '--c': r.barC }} /></div>
              </div>
            ))}
          </article>
        ))}
      </section>

      <section className="rp-three">
        <article className="rp-card rp-panel"><div className="rp-ph"><h2 className="rp-h2">Best &amp; worst</h2><span className="rp-lbl">Extremes</span></div><KV items={D.extremes} /></article>
        <article className="rp-card rp-panel"><div className="rp-ph"><h2 className="rp-h2">Streaks &amp; behaviour</h2><span className="rp-lbl">Rhythm</span></div><KV items={D.behaviour} /></article>
        <article className="rp-card rp-panel"><div className="rp-ph"><h2 className="rp-h2">Costs</h2><span className="rp-lbl">Friction</span></div><KV items={D.costs} /></article>
      </section>

      <section className="rp-card rp-trades rp-noprint">
        <div className="rp-ph" style={{ padding: '0 12px' }}>
          <div><span className="rp-lbl">Execution log</span><h2 className="rp-h2" style={{ marginTop: 7 }}>All trades</h2></div>
          <span className="rp-sub">Select a trade to view it</span>
        </div>
        <div className="rp-table">
          <div className="rp-trow rp-hd"><span>#</span><span>Date</span><span>Pair</span><span>Dir</span><span>Planned</span><span>Result</span><span>Net $</span></div>
          {D.T.map((t, i) => ({ t, i })).reverse().map(({ t, i }) => (
            <button className="rp-trow" type="button" key={t.id || i} onClick={() => onOpen(i)} aria-label={'Open trade ' + t.num + ', ' + (t.pair || '')}>
              <span className="rp-mono rp-sub">{String(t.num).padStart(2, '0')}</span><span className="rp-mono">{t.dateShort}</span>
              <strong>{t.pair ? t.pair.toUpperCase() : '–'}</strong><span>{t.dirLabel}</span>
              <span className="rp-mono">{t.rrLabel}</span><span className={'rp-mono ' + t.cls}>{t.rLabel}</span><span className={'rp-mono ' + t.cls}>{t.netLabel}</span>
            </button>
          ))}
        </div>
      </section>
    </div>
  )
}

// ─── Page ───────────────────────────────────────────────────────────
export default function Report() {
  const { collapsed } = useSidebar()
  const [accounts, setAccounts] = useState([])
  const [trades, setTrades] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [isMobile, setIsMobile] = useState(window.innerWidth <= 768)
  const [accId, setAccId] = useState(null)
  const [period, setPeriod] = useState('all')
  const [tab, setTab] = useState('overview')
  const [modalTrade, setModalTrade] = useState(null)
  const [printing, setPrinting] = useState(false)
  const [userName, setUserName] = useState('')
  const todayLabel = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
  useEffect(() => {
    supabase.auth.getUser().then(({ data }) => {
      const meta = data?.user?.user_metadata
      const full = meta?.full_name || meta?.name || data?.user?.email?.split('@')[0] || ''
      setUserName(full.split(' ')[0])
    }).catch(() => {})
  }, [])

  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth <= 768)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    async function load() {
      setLoading(true)
      try {
        const { data: { user } } = await supabase.auth.getUser()
        if (!user) return
        // Own accounts only — read-only shared accounts stay on the Challenges page
        const { data: accs, error: accErr } = await supabase
          .from('accounts').select('*').eq('user_id', user.id).eq('is_archived', false)
        if (accErr) throw accErr
        const ids = (accs || []).map(a => a.id)
        // Supabase returns at most 1000 rows per request, so page through them
        let tr = []
        if (ids.length) {
          const PAGE = 1000
          for (let from = 0; ; from += PAGE) {
            const { data, error: trErr } = await supabase
              .from('trades').select('*').in('account_id', ids)
              .order('id', { ascending: true }).range(from, from + PAGE - 1)
            if (trErr) throw trErr
            tr = tr.concat(data || [])
            if (!data || data.length < PAGE) break
          }
        }
        setAccounts(accs || [])
        setTrades(tr)
        if (accs && accs.length) {
          const stored = localStorage.getItem('activeAccountId')
          setAccId((accs.find(a => a.id === stored) || accs[0]).id)
        }
      } catch (e) {
        console.error('Report fetch error:', e)
        setError('Could not load your report. Please refresh and try again.')
      } finally {
        setLoading(false)
      }
    }
    load()
  }, [])

  // Same shared "active account" the Dashboard uses
  const pickAccount = (acc) => {
    if (!acc?.id) return
    setAccId(acc.id)
    try { localStorage.setItem('activeAccountId', acc.id) } catch (e) { /* ignore */ }
  }

  const account = useMemo(() => accounts.find(a => a.id === accId) || null, [accounts, accId])
  const D = useMemo(
    () => (account ? computeReport(account, trades.filter(t => t.account_id === account.id), period) : null),
    [account, trades, period]
  )
  const n = D ? D.T.length : 0
  const newestFirst = useMemo(() => (D ? [...D.T].reverse() : []), [D])

  // Print = overview + every trade page, one per sheet
  useEffect(() => {
    if (!printing) return
    const done = () => setPrinting(false)
    window.addEventListener('afterprint', done)
    const id = setTimeout(() => window.print(), 50)
    return () => { clearTimeout(id); window.removeEventListener('afterprint', done) }
  }, [printing])

  const goTo = (i) => {
    const el = document.getElementById('rp-trade-' + i)
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
  const openTrade = (i) => setModalTrade(D.T[i]) // i = chronological index into D.T
  const showOverview = printing || tab === 'overview'
  const showTrades = printing || tab === 'trades'

  return (
    <>
      <style>{REPORT_CSS}</style>
      <div style={{ display: 'flex', minHeight: '100vh', background: 'var(--bg-page)' }}>
        <div className="rp-noprint">
          <Sidebar
            mobileTopBarRight={isMobile ? (
              <AccountSwitcher mobile compact showBalance={false} showSelectedNameOnMobile onSwitch={pickAccount} defaultAccountId={localStorage.getItem('activeAccountId')} />
            ) : null}
          />
        </div>
        <main className="rp-main" style={{ flex: 1, minWidth: 0, marginLeft: isMobile ? 0 : (collapsed ? 60 : 220), padding: isMobile ? '52px 0 calc(60px + env(safe-area-inset-bottom))' : '24px 26px 50px', transition: 'margin-left 0.2s' }}>
          {loading ? (
            <div className="rp-card"><span className="rp-sub">Loading report…</span></div>
          ) : error ? (
            <div className="rp-card"><span className="rp-neg">{error}</span></div>
          ) : !account ? (
            <div className="rp-card" style={{ textAlign: 'center', padding: '48px 20px' }}>
              <div className="rp-sub">No accounts yet — add one from Challenges and log some trades to see your report here.</div>
            </div>
          ) : (
            <div className={'rp-root rp-col' + (isMobile ? ' rp-m' : '')} style={{ gap: isMobile ? 10 : 0, maxWidth: 1600, margin: '0 auto', padding: isMobile ? '14px 14px 16px' : 0 }}>
              {isMobile ? (
                <>
                  <div className="rp-hi">
                    <span className="rp-hi-n">Hi{userName ? ', ' + userName : ''}</span>
                    <span className="rp-hi-d">{todayLabel}</span>
                  </div>
                  <div className="rp-mhead">
                    <div className="rp-mhead-l">Report · {account.name}</div>
                    <div className={'rp-mhead-v ' + D.kpis[0].cls}>{D.s.n ? D.kpis[0].value : '$0'}</div>
                    <div className="rp-mhead-s">{D.s.n} trades · {D.s.days} days</div>
                  </div>
                  <div className="rp-fl rp-noprint" style={{ gap: 8, flexWrap: 'nowrap' }}>
                    <select className="rp-sel" style={{ flex: 1, minWidth: 0 }} aria-label="Period" value={period} onChange={e => setPeriod(e.target.value)}>
                      {PERIODS.map(p => <option key={p.v} value={p.v}>{p.l}</option>)}
                    </select>
                    <button className="rp-btn" disabled={!n} onClick={() => setPrinting(true)}>Print / PDF</button>
                  </div>
                </>
              ) : (
                <header className="rp-top">
                  <div className="rp-col" style={{ minWidth: 0 }}>
                    <span className="rp-eyebrow">Report / Account performance</span>
                    <h1 className="rp-title">{account.name}</h1>
                    <span className="rp-sub">
                      {[account.firm_name, account.type === 'personal' ? 'Personal' : account.phase ? String(account.phase).replace('_', ' ') : null].filter(Boolean).join(' · ')}
                      {D.s.n ? ' · ' + D.s.firstDate + ' — ' + D.s.lastDate : ''}
                    </span>
                  </div>
                  <div className="rp-controls rp-noprint">
                    <label className="rp-control"><span className="rp-lbl">Account</span>
                      <select className="rp-sel" aria-label="Report account" value={accId || ''} onChange={e => pickAccount({ id: e.target.value })}>
                        {accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                      </select></label>
                    <label className="rp-control rp-period"><span className="rp-lbl">Period</span>
                      <select className="rp-sel" aria-label="Report period" value={period} onChange={e => setPeriod(e.target.value)}>
                        {PERIODS.map(p => <option key={p.v} value={p.v}>{p.l}</option>)}
                      </select></label>
                    <button className="rp-btn" disabled={!n} onClick={() => setPrinting(true)}>Print / Save PDF</button>
                  </div>
                </header>
              )}

              <nav className="rp-tabs rp-noprint" aria-label="Report sections">
                <button className={'rp-tab ' + (tab === 'overview' ? 'on' : '')} aria-current={tab === 'overview' ? 'page' : undefined} onClick={() => setTab('overview')}>Overview</button>
                <button className={'rp-tab ' + (tab === 'trades' ? 'on' : '')} aria-current={tab === 'trades' ? 'page' : undefined} onClick={() => setTab('trades')}>Trade journal <span className="rp-mono rp-sub">{n}</span></button>
              </nav>

              {n === 0 ? (
                <div className="rp-content">
                  <div className="rp-card" style={{ textAlign: 'center', padding: '48px 20px' }}>
                    <div className="rp-sub">{D.skipped > 0 ? 'No trades with a saved result in this period.' : 'No trades in this period for this account.'}</div>
                  </div>
                </div>
              ) : (
                <>
                  {showOverview && <Overview account={account} D={D} onOpen={openTrade} />}
                  {modalTrade && !printing && <TradeModal t={modalTrade} onClose={() => setModalTrade(null)} />}
                  {showTrades && (
                    <div className="rp-content" style={{ gap: 20, alignItems: 'center' }}>
                      {newestFirst.map((t, i) => <TradePage t={t} i={i} n={n} account={account} onGo={goTo} key={t.id || t.num} />)}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </main>
      </div>
    </>
  )
}

const REPORT_CSS = `
@import url('https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=Space+Grotesk:wght@400;500;600;700&display=swap');
.rp-root,.rp-root *{box-sizing:border-box}
.rp-root{font-family:'Space Grotesk',var(--font-sans),system-ui,sans-serif;color:var(--text-primary);-webkit-font-smoothing:antialiased}
.rp-mono{font-family:'IBM Plex Mono',var(--font-mono),ui-monospace,monospace}
.rp-pos{color:var(--brand)}.rp-neg{color:var(--red)}.rp-flat{color:var(--text-soft)}
.rp-col{display:flex;flex-direction:column}.rp-fl{display:flex;flex-wrap:wrap}
.rp-card{background:var(--bg-surface);border:1px solid var(--border-color);border-radius:8px;padding:20px;min-width:0}
.rp-panel{padding:16px}
.rp-lbl{font-size:10px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:var(--text-muted)}
.rp-sub{font-size:12px;line-height:1.6;color:var(--text-muted)}
.rp-h2{margin:0;font-size:16px;line-height:1.2;font-weight:700;color:var(--text-primary)}
.rp-ph{display:flex;align-items:baseline;justify-content:space-between;gap:16px;margin-bottom:12px}
.rp-btn{font:inherit;min-height:42px;padding:0 16px;border:1px solid var(--border-color-2);border-radius:10px;background:var(--bg-surface-2);color:var(--text-secondary);font-size:12px;font-weight:700;cursor:pointer;transition:background .2s,border-color .2s,color .2s,transform .2s}
.rp-btn:hover{border-color:var(--text-muted);color:var(--text-primary);transform:translateY(-1px)}
.rp-btn:disabled{opacity:.35;cursor:not-allowed;transform:none}
.rp-sel{font:inherit;width:100%;min-height:42px;padding:0 34px 0 12px;border:1px solid var(--border-color-2);border-radius:10px;background:var(--bg-surface-2);color:var(--text-primary);font-size:12px;font-weight:600;cursor:pointer}
.rp-btn:focus-visible,.rp-sel:focus-visible,.rp-tab:focus-visible,.rp-trow:focus-visible,.rp-x:focus-visible{outline:2px solid var(--brand);outline-offset:3px}

/* Header + tabs */
.rp-top{display:flex;align-items:flex-end;justify-content:space-between;gap:20px;padding-bottom:16px}
.rp-eyebrow{font-size:10px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:var(--brand)}
.rp-title{margin:5px 0 4px;font-size:30px;font-weight:600;letter-spacing:-.04em;line-height:1.1;overflow-wrap:anywhere}
.rp-controls{display:flex;align-items:flex-end;gap:10px;flex-wrap:wrap}
.rp-control{display:flex;flex-direction:column;gap:6px;min-width:155px}
.rp-control.rp-period{min-width:125px}
.rp-tabs{display:flex;gap:26px;border-bottom:1px solid var(--border-color)}
.rp-tab{font:inherit;min-height:48px;padding:0 2px;border:0;border-bottom:2px solid transparent;background:none;color:var(--text-muted);font-size:13px;font-weight:700;cursor:pointer}
.rp-tab:hover{color:var(--text-primary)}
.rp-tab.on{color:var(--text-primary);border-bottom-color:var(--brand)}
.rp-content{display:flex;flex-direction:column;gap:14px;padding-top:16px}

/* Summary strip */
.rp-strip{display:grid;grid-template-columns:repeat(6,1fr);border:1px solid var(--border-color);border-radius:6px;overflow:hidden}
.rp-strip-item{display:flex;flex-direction:column;gap:7px;padding:12px 14px;border-left:1px solid var(--border-color);min-width:0}
.rp-strip-item:first-child{border-left:0}
.rp-strip-v{font-size:11px;font-weight:600;color:var(--text-secondary);overflow-wrap:anywhere}
.rp-dot{display:inline-block;width:7px;height:7px;margin-right:7px;border-radius:50%;background:currentColor;box-shadow:0 0 0 4px color-mix(in oklch,currentColor 12%,transparent)}

/* Hero: equity + KPI grid */
.rp-hero{display:grid;grid-template-columns:minmax(0,1.8fr) minmax(320px,1fr);gap:14px}
.rp-equity{padding:18px}
.rp-chart{width:100%;display:block;overflow:visible}
.rp-chart-grid{stroke:var(--border-color-2);stroke-dasharray:4 5}
.rp-chart-line{fill:none;stroke:var(--brand);stroke-width:2.5;vector-effect:non-scaling-stroke}
.rp-chart-area{fill:var(--brand);opacity:.1}
.rp-dd-area{fill:var(--red);stroke:var(--red);stroke-width:1.5;fill-opacity:.25;vector-effect:non-scaling-stroke}
.rp-note{display:flex;justify-content:space-between;gap:10px;margin:8px 0}
.rp-kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:1px;border:1px solid var(--border-color);border-radius:7px;background:var(--border-color);overflow:hidden}
.rp-kpi{display:flex;flex-direction:column;gap:5px;padding:12px 14px;background:var(--bg-surface);min-width:0}
.rp-kpi-v{font-size:18px;font-weight:500;line-height:1.1;letter-spacing:-.04em}

/* Rules + distribution */
.rp-duo{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,380px),1fr));gap:14px}
.rp-rules{display:flex;flex-direction:column;gap:18px}
.rp-rule{display:flex;flex-direction:column;gap:8px}
.rp-rule-meta{display:flex;justify-content:space-between;gap:12px;font-size:12px}
.rp-rule-meta span:first-child{color:var(--text-secondary)}
.rp-bar{height:6px;border-radius:99px;background:var(--bg-surface-2);overflow:hidden}
.rp-bar>div{height:100%;border-radius:99px;background:var(--c)}
.rp-dist{display:flex;align-items:flex-end;gap:10px;height:180px;padding-top:14px}
.rp-dist-col{display:flex;flex:1;flex-direction:column;align-items:center;justify-content:flex-end;gap:7px;height:100%}
.rp-dist-bar{width:100%;max-width:58px;border-radius:5px 5px 0 0;background:var(--c)}
.rp-dist-n{font-size:11px}.rp-dist-l{font-size:11px;color:var(--text-muted)}

/* Breakdowns, insights, trades list */
.rp-bgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));gap:10px}
.rp-row{display:grid;grid-template-columns:minmax(80px,1.2fr) .55fr .65fr .75fr .9fr minmax(65px,1fr);gap:10px;align-items:center;min-height:36px;border-top:1px solid var(--border-color);font-size:11px;color:var(--text-secondary)}
.rp-row.rp-hd{min-height:30px;border-top:0;font-size:9px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:var(--text-muted)}
.rp-three{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));gap:10px}
.rp-kv{display:flex;justify-content:space-between;gap:16px;padding:9px 0;border-top:1px solid var(--border-color);font-size:12px}
.rp-kv span:first-child{color:var(--text-muted)}
.rp-kv span:last-child{font-family:'IBM Plex Mono',var(--font-mono),monospace;color:var(--text-secondary);text-align:right}
.rp-kv span.rp-pos{color:var(--brand)}.rp-kv span.rp-neg{color:var(--red)}.rp-kv span.rp-flat{color:var(--text-soft)}
.rp-trades{padding:16px 10px 10px}
.rp-table{overflow:auto;max-height:440px;border-radius:10px}
.rp-trow{display:grid;grid-template-columns:44px 96px minmax(80px,1fr) 70px 80px 70px 96px;gap:10px;align-items:center;width:100%;min-width:650px;min-height:43px;padding:0 12px;border:0;border-top:1px solid var(--border-color);background:transparent;color:var(--text-secondary);font:inherit;font-size:12px;text-align:left}
.rp-trow.rp-hd{position:sticky;top:0;z-index:2;min-height:34px;border-top:0;background:var(--bg-surface);color:var(--text-muted);font-size:9px;font-weight:700;letter-spacing:.1em;text-transform:uppercase}
button.rp-trow{cursor:pointer}
button.rp-trow:hover{background:var(--bg-surface-2)}

/* Trade pages (A4), pop-up */
.rp-thead{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:14px;border-bottom:1px solid var(--border-color)}
.rp-tnum{font-size:11px;color:var(--text-muted)}
.rp-tpair{font-size:22px;font-weight:700;letter-spacing:-.02em}
.rp-badge{padding:5px 10px;border-radius:99px;background:var(--bg-surface-2);color:var(--text-secondary);font-size:10px;font-weight:800;letter-spacing:.06em;text-transform:uppercase}
.rp-badge.win{background:var(--green-bg);color:var(--brand)}
.rp-badge.loss{background:var(--red-bg);color:var(--red)}
.rp-big{font-size:32px;font-weight:500;letter-spacing:-.05em;line-height:1.1}
.rp-x{flex:0 0 auto;width:44px;height:44px;display:flex;align-items:center;justify-content:center;background:transparent;border:0;color:var(--text-muted);font-size:28px;line-height:1;cursor:pointer}
.rp-x:hover{color:var(--text-primary)}
.rp-modal{width:100%;max-width:640px;max-height:92vh;overflow-y:auto;background:var(--bg-surface);border:1px solid var(--border-color);border-radius:8px;padding:clamp(14px,4vw,24px)}
.rp-cols{row-gap:14px;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr));column-gap:24px}
.rp-cols>div>.rp-lbl,.rp-modal .rp-cols>div>.rp-lbl{display:block;margin-bottom:8px}
.rp-sheetwrap{display:flex;flex-direction:column;align-items:center;gap:12px;width:100%;scroll-margin-top:16px}
.rp-sheet{display:flex;flex-direction:column;width:100%;max-width:794px;aspect-ratio:210/297;background:var(--bg-surface);border:1px solid var(--border-color);border-radius:8px;box-shadow:0 8px 30px rgba(0,0,0,.25);padding:clamp(16px,5vw,44px)}
.rp-sheet .rp-cols{grid-template-columns:repeat(auto-fit,minmax(min(100%,170px),1fr))}
.rp-shot{flex:1;min-height:180px;display:flex;align-items:center;justify-content:center;background:var(--bg-page);border:1px solid var(--border-color);border-radius:10px;overflow:hidden}
.rp-shot-empty{border-style:dashed;border-color:var(--border-color-2)}
.rp-shot img{max-width:100%;max-height:100%;object-fit:contain;display:block}

@media (max-width:1200px){
  .rp-hero{grid-template-columns:1fr}
  .rp-kpis{grid-template-columns:repeat(4,1fr)}
  .rp-strip{grid-template-columns:repeat(3,1fr)}
  .rp-strip-item:nth-child(4){border-left:0}
  .rp-strip-item:nth-child(n+4){border-top:1px solid var(--border-color)}
}

@media print{
  :root,[data-theme]{--bg-page:#fff;--bg-surface:#fff;--bg-surface-2:#f1f1f3;--bg-hover:#f7f7f8;--border-color:#d0d0d4;--border-color-2:#c0c0c4;--text-primary:#0a0a0a;--text-secondary:#1c1c1e;--text-soft:#3a3a3c;--text-muted:#545458;--text-faint:#6e6e73;--brand:#0e7a50;--red:#c03535;--green-bg:#e7f6ee;--green-bg-2:#d7f0e3;--red-bg:#fdecec;--red-bg-2:#fbdada}
  body,html{background:#fff!important}
  .rp-noprint{display:none!important}
  .rp-main{margin-left:0!important;padding:0!important}
  @page{size:A4;margin:10mm}
  .rp-hero,.rp-bgrid{grid-template-columns:1fr!important}
  .rp-kpis{grid-template-columns:repeat(4,1fr)!important}
  .rp-content{display:block!important;padding-top:0!important}
  .rp-content>*{margin-bottom:14px}
  .rp-sheetwrap{display:block;break-before:page;break-inside:avoid;margin:0!important}
  .rp-sheet{max-width:none;width:100%;height:274mm;aspect-ratio:auto;border:0;border-radius:0;box-shadow:none;padding:0;overflow:hidden}
  .rp-card{break-inside:avoid}
}

/* Mobile: same frame as the Dashboard (tight gutters, compact cards), Signal Terminal panels inside */
.rp-m{font-family:Inter,var(--font-sans),system-ui,sans-serif;padding:0!important}
.rp-m .rp-mono{font-family:'JetBrains Mono',var(--font-mono),monospace}
.rp-m>*{margin-left:14px;margin-right:14px}
.rp-m>.rp-hi{margin-left:16px;margin-right:16px}
.rp-m .rp-hi{display:flex;align-items:center;margin:16px 16px 0}
.rp-m .rp-hi-n{font-size:14px;font-weight:600}
.rp-m .rp-hi-d{margin-left:8px;font-family:'JetBrains Mono',var(--font-mono),monospace;font-size:11px;color:var(--text-muted)}
.rp-m .rp-mhead{margin:0;padding:14px 16px 12px;border-bottom:.5px solid var(--bg-surface)}
.rp-m .rp-mhead-l{font-size:11px;color:var(--text-faint);margin-bottom:3px}
.rp-m .rp-mhead-v{font-size:36px;font-weight:500;line-height:1;margin-bottom:5px}
.rp-m .rp-mhead-s{font-size:11px;color:var(--text-muted)}
.rp-m>.rp-fl,.rp-m>.rp-tabs{margin-top:10px}
.rp-m .rp-card,.rp-m .rp-strip,.rp-m .rp-kpis{border:.5px solid var(--border-color);border-radius:10px}
.rp-m .rp-kpis{background:var(--border-color)}
.rp-m .rp-sheet,.rp-m .rp-modal{border-width:.5px;border-radius:10px}
.rp-m .rp-content{gap:8px;padding-top:8px;margin-bottom:16px}
.rp-m .rp-card{padding:14px}
.rp-m .rp-panel,.rp-m .rp-equity{padding:14px}
.rp-m .rp-strip{grid-template-columns:1fr 1fr}
.rp-m .rp-strip-item{border-left:0;border-top:1px solid var(--border-color)}
.rp-m .rp-strip-item:nth-child(-n+2){border-top:0}
.rp-m .rp-strip-item:nth-child(even){border-left:1px solid var(--border-color)}
.rp-m .rp-kpis{grid-template-columns:repeat(2,1fr)}
.rp-m .rp-eq{height:150px!important}
.rp-m .rp-row{grid-template-columns:minmax(64px,1.3fr) .5fr .6fr .8fr 1fr;gap:6px}
.rp-m .rp-row>:nth-child(6){display:none}
.rp-m .rp-trades{padding:14px 6px 6px}
.rp-m .rp-trow{min-width:0;grid-template-columns:28px 52px minmax(56px,1fr) 54px 72px;gap:6px;padding:0 8px}
.rp-m .rp-trow>:nth-child(4),.rp-m .rp-trow>:nth-child(5){display:none}
.rp-m .rp-tabs{gap:0}
.rp-m .rp-tab{flex:1}
.rp-m .rp-sheetwrap{gap:8px}
.rp-m .rp-sheet{box-shadow:none}
.rp-m .rp-nav .rp-btn{flex:1;min-width:0;padding:0 8px}
.rp-m .rp-nav>span{flex:none}
.rp-m .rp-big{font-size:28px}
`
