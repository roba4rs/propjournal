import { createPortal } from 'react-dom'
import { useState, useEffect, useRef } from 'react'
import { useSearchParams, useNavigate } from 'react-router-dom'
import { Plus } from 'lucide-react'
import Sidebar from '../components/Sidebar'
import AccountSwitcher from '../components/AccountSwitcher'
import ChallengeCard from '../components/ChallengeCard'
import PnLChart from '../components/PnLChart'
import DailyBarChart from '../components/DailyBarChart'
import StreakCard from '../components/StreakCard'
import CalendarPnL from '../components/CalendarPnL'
import RecentTrades from '../components/RecentTrades'
import WinLossDonut from '../components/WinLossDonut'
import ScoreCard from '../components/ScoreCard'
import { supabase } from '../supabaseClient'
import { useSidebar } from '../SidebarContext'

function computeStats(trades) {
  if (!trades || trades.length === 0) return { totalPnl: 0, tradeCount: 0, winRate: 0, profitFactor: 0, todayPnl: 0, dayCount: 0, bestTrade: null, worstTrade: null, avgRR: 0 }
  const total = trades.reduce((s, t) => s + (t.pnl || 0), 0)
  const wins = trades.filter(t => t.outcome === 'win')
  const losses = trades.filter(t => t.outcome === 'loss')
  const grossWin = wins.reduce((s, t) => s + (t.pnl || 0), 0)
  const grossLoss = Math.abs(losses.reduce((s, t) => s + (t.pnl || 0), 0))
  const pf = grossLoss === 0 ? (grossWin > 0 ? 999 : 0) : grossWin / grossLoss
  const today = new Date().toISOString().slice(0, 10)
  const todayPnl = trades.filter(t => t.date === today).reduce((s, t) => s + (t.pnl || 0), 0)
  const days = new Set(trades.map(t => t.date)).size
  const bestTrade = wins.length > 0 ? Math.max(...wins.map(t => t.pnl)) : null
  const worstTrade = losses.length > 0 ? Math.min(...losses.map(t => t.pnl)) : null
  const withRR = trades.filter(t => t.rr != null)
  const avgRR = withRR.length > 0 ? withRR.reduce((s, t) => s + parseFloat(t.rr), 0) / withRR.length : 0
  return {
    totalPnl: total,
    tradeCount: trades.length,
    winRate: trades.length ? Math.round((wins.length / trades.length) * 100) : 0,
    profitFactor: pf,
    todayPnl,
    dayCount: days,
    bestTrade,
    worstTrade,
    avgRR,
  }
}

// Cuts a number off at 2 decimals (never rounds up): 49.995 -> 49.99
function trunc2(n) {
  const v = Number(n)
  if (!isFinite(v)) return 0
  return Math.trunc(Number((v * 100).toFixed(6))) / 100
}

function fmt(val) {
  const sign = val >= 0 ? '+' : ''
  return `${sign}$${trunc2(Math.abs(val)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

// ─── Shared helpers ───────────────────────────────────────────────────────────
function fmtNum(n) {
  if (n == null || n === '') return '—'
  return parseFloat(n).toFixed(2)
}
function pnlColorModal(n) {
  if (n == null) return 'var(--text-faint)'
  if (parseFloat(n) > 0) return 'var(--brand)'
  if (parseFloat(n) < 0) return 'var(--red)'
  return 'var(--text-muted)'
}
function dirBadgeModal(dir) {
  const isLong = dir === 'long'
  return (
    <span style={{
      fontSize: '10px', fontFamily: 'JetBrains Mono, monospace', letterSpacing: '0.08em',
      textTransform: 'uppercase', padding: '2px 8px', borderRadius: '4px',
      background: isLong ? 'var(--green-bg)' : 'var(--red-bg-2)',
      color: isLong ? 'var(--brand)' : 'var(--red)',
      border: `0.5px solid ${isLong ? 'var(--green-bg-2)' : 'var(--red-bg)'}`,
    }}>{isLong ? 'Buy' : 'Sell'}</span>
  )
}
function outcomeBadgeModal(outcome) {
  const map = {
    win:         { label: 'WIN',         bg: 'var(--green-bg)', color: 'var(--brand)', border: 'var(--green-bg-2)' },
    loss:        { label: 'LOSS',        bg: 'var(--red-bg-2)', color: 'var(--red)', border: 'var(--red-bg)' },
    be:          { label: 'BE',          bg: 'var(--bg-surface-2)', color: 'var(--text-soft)',    border: 'var(--border-color-2)' },
    in_progress: { label: 'IN PROGRESS', bg: 'var(--blue-bg-2)', color: 'var(--blue)', border: 'var(--blue-bg)' },
  }
  const s = map[outcome]
  if (!s) return null
  return (
    <span style={{
      fontSize: '9px', fontFamily: 'JetBrains Mono, monospace', padding: '2px 7px',
      borderRadius: '4px', background: s.bg, color: s.color,
      border: `0.5px solid ${s.border}`, textTransform: 'uppercase', letterSpacing: '0.08em',
    }}>{s.label}</span>
  )
}
function sessionLabel(s) {
  return { london: 'London', new_york: 'NY', asian: 'Asian' }[s] || s || '—'
}

// ─── Date Range Picker ───────────────────────────────────────────────────────
function DateRangePicker({ dateRange, onChange, mobile = false }) {
  const [open, setOpen] = useState(false)
  const [hoverDate, setHoverDate] = useState(null)
  const [selecting, setSelecting] = useState(null) // 'start' | 'end'
  // Shows last month + this month (the one just gone and the current one)
  const [leftMonth, setLeftMonth] = useState(() => {
    const d = new Date(); return new Date(d.getFullYear(), d.getMonth() - 1, 1)
  })
  const ref = { current: null }

  // The right calendar is always the current month; only the left one moves back in time
  const now = new Date()
  const rightMonth = new Date(now.getFullYear(), now.getMonth(), 1)
  const canGoNext = new Date(leftMonth.getFullYear(), leftMonth.getMonth() + 1, 1) < rightMonth // left stops at last month

  function prevMonth() { setLeftMonth(m => new Date(m.getFullYear(), m.getMonth() - 1, 1)) }
  function nextMonth() { setLeftMonth(m => new Date(m.getFullYear(), m.getMonth() + 1, 1)) }

  function handleDayClick(dateStr) {
    if (!selecting || selecting === 'start') {
      onChange({ start: dateStr, end: null })
      setSelecting('end')
    } else {
      if (dateStr < dateRange.start) {
        onChange({ start: dateStr, end: dateRange.start })
      } else {
        onChange({ start: dateRange.start, end: dateStr })
      }
      setSelecting(null)
      setOpen(false)
    }
  }

  function reset() { onChange({ start: null, end: null }); setSelecting(null); setOpen(false) }

  const label = dateRange.start && dateRange.end
    ? `${dateRange.start} → ${dateRange.end}`
    : dateRange.start ? `${dateRange.start} → …` : 'Date range'

  const isActive = dateRange.start || dateRange.end

  if (mobile) {
    return (
      <>
        <button
          aria-label="Filter by date range"
          onClick={() => { setOpen(true); setSelecting('start') }}
          style={{
            position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center',
            width: '34px', height: '34px', flexShrink: 0,
            background: isActive ? 'var(--green-bg)' : 'var(--bg-surface)',
            border: `0.5px solid ${isActive ? 'var(--brand)' : 'var(--border-color)'}`,
            borderRadius: '10px', cursor: 'pointer',
            color: isActive ? 'var(--brand)' : 'var(--text-muted)', padding: 0,
          }}
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
            <path d="M2 3h12l-4.6 5.4V13l-2.8-1.6V8.4L2 3z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round"/>
          </svg>
          {isActive && <span style={{ position: 'absolute', top: '5px', right: '5px', width: '6px', height: '6px', borderRadius: '50%', background: 'var(--brand)' }} />}
        </button>

        {open && createPortal(
          <>
            <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 1100 }} />
            <div role="dialog" aria-label="Date range" style={{
              position: 'fixed', left: 0, right: 0, bottom: 0, zIndex: 1101,
              background: 'var(--bg-surface)', borderRadius: '16px 16px 0 0', borderTop: '0.5px solid var(--border-color)',
              maxHeight: '92vh', display: 'flex', flexDirection: 'column', boxSizing: 'border-box',
              padding: '14px 16px calc(16px + env(safe-area-inset-bottom))',
            }}>
              <div style={{ display: 'flex', justifyContent: 'center', paddingBottom: '10px' }}>
                <div style={{ width: '32px', height: '3px', background: 'var(--text-faint-2)', borderRadius: '2px' }} />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' }}>
                <span style={{ color: 'var(--text-primary)', fontFamily: 'Inter, sans-serif', fontSize: '15px', fontWeight: '600' }}>Date range</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  {isActive && <button onClick={reset} style={{ background: 'none', border: 'none', color: 'var(--red)', fontFamily: 'Inter, sans-serif', fontSize: '13px', fontWeight: '500', cursor: 'pointer', padding: '4px' }}>Clear</button>}
                  <button onClick={() => setOpen(false)} aria-label="Close" style={{ background: 'none', border: 'none', color: 'var(--text-faint)', fontSize: '24px', lineHeight: 1, cursor: 'pointer', padding: '2px 6px' }}>×</button>
                </div>
              </div>
              <div style={{ color: 'var(--text-muted)', fontFamily: 'Inter, sans-serif', fontSize: '12px', marginBottom: '14px' }}>
                {!dateRange.start ? 'Tap a start day, then an end day.' : !dateRange.end ? `From ${dateRange.start} — tap the end day.` : label}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '18px', overflowY: 'auto', flex: 1, minHeight: 0 }}>
                <CalendarMonth mobile month={leftMonth} dateRange={dateRange} hoverDate={null}
                  onDayClick={handleDayClick} onHover={() => {}} onPrev={prevMonth} onNext={canGoNext ? nextMonth : null} />
                <CalendarMonth mobile month={rightMonth} dateRange={dateRange} hoverDate={null}
                  onDayClick={handleDayClick} onHover={() => {}} onPrev={null} onNext={null} />
              </div>
              <div style={{ display: 'flex', gap: '8px', marginTop: '14px', flexShrink: 0 }}>
                <button onClick={reset} style={{ flex: 1, background: 'transparent', border: '0.5px solid var(--border-color-2)', borderRadius: '10px', padding: '11px', color: 'var(--text-muted)', fontFamily: 'Inter, sans-serif', fontSize: '13px', cursor: 'pointer' }}>Show all time</button>
                <button onClick={() => setOpen(false)} style={{ flex: 1, background: 'var(--brand)', border: 'none', borderRadius: '10px', padding: '11px', color: '#000', fontFamily: 'Inter, sans-serif', fontSize: '13px', fontWeight: '600', cursor: 'pointer' }}>Done</button>
              </div>
            </div>
          </>,
          document.body
        )}
      </>
    )
  }

  return (
    <div style={{ position: 'relative' }} ref={r => ref.current = r}>
      <button
        onClick={() => { setOpen(o => !o); if (!open) setSelecting('start') }}
        style={{
          display: 'flex', alignItems: 'center', gap: '6px',
          background: isActive ? 'var(--bg-surface-2)' : 'var(--bg-surface)',
          border: `0.5px solid ${isActive ? 'var(--border-color-2)' : 'var(--border-color)'}`,
          borderRadius: '8px', padding: '7px 12px', cursor: 'pointer',
          color: isActive ? 'var(--text-primary)' : 'var(--text-muted)',
          fontFamily: 'DM Sans, sans-serif', fontSize: '13px', whiteSpace: 'nowrap',
        }}
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
          <rect x="1" y="2" width="14" height="13" rx="2" stroke="currentColor" strokeWidth="1.2"/>
          <path d="M1 6h14" stroke="currentColor" strokeWidth="1.2"/>
          <path d="M5 1v2M11 1v2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/>
        </svg>
        {label}
        {isActive && (
          <span
            onClick={e => { e.stopPropagation(); reset() }}
            style={{ marginLeft: '2px', color: 'var(--text-faint)', fontSize: '14px', lineHeight: 1, cursor: 'pointer' }}
          >×</span>
        )}
      </button>

      {open && (
        <>
          <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 99 }} />
          <div style={{
            position: 'absolute', top: 'calc(100% + 8px)', right: 0,
            background: 'var(--bg-surface)', border: '0.5px solid var(--border-color-2)',
            borderRadius: '12px', padding: '16px', zIndex: 100,
            boxShadow: '0 8px 32px rgba(0,0,0,0.4)',
            display: 'flex', gap: '20px',
          }}>
            <CalendarMonth
              month={leftMonth} dateRange={dateRange} hoverDate={hoverDate}
              onDayClick={handleDayClick} onHover={setHoverDate}
              onPrev={prevMonth} onNext={canGoNext ? nextMonth : null}
            />
            <CalendarMonth
              month={rightMonth} dateRange={dateRange} hoverDate={hoverDate}
              onDayClick={handleDayClick} onHover={setHoverDate}
              onPrev={null} onNext={null}
            />
          </div>
        </>
      )}
    </div>
  )
}

function CalendarMonth({ month, dateRange, hoverDate, onDayClick, onHover, onPrev, onNext, mobile = false }) {
  const DAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa']
  const year = month.getFullYear()
  const mon = month.getMonth()
  const firstDow = new Date(year, mon, 1).getDay()
  const daysInMonth = new Date(year, mon + 1, 0).getDate()
  const monthLabel = month.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })

  function toStr(d) {
    return `${year}-${String(mon + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`
  }

  function inRange(str) {
    const s = dateRange.start, e = dateRange.end || hoverDate
    if (!s) return false
    const lo = s < e ? s : e
    const hi = s < e ? e : s
    return str > lo && str < hi
  }

  const cells = []
  for (let i = 0; i < firstDow; i++) cells.push(null)
  for (let d = 1; d <= daysInMonth; d++) cells.push(d)

  return (
    <div style={{ width: mobile ? '100%' : '196px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '10px' }}>
        <button onClick={onPrev} disabled={!onPrev} style={{ background: 'none', border: 'none', color: onPrev ? 'var(--text-muted)' : 'transparent', cursor: onPrev ? 'pointer' : 'default', fontSize: '16px', padding: '2px 6px' }}>‹</button>
        <span style={{ fontFamily: 'DM Sans, sans-serif', fontSize: mobile ? '14px' : '12px', fontWeight: '600', color: 'var(--text-primary)' }}>{monthLabel}</span>
        <button onClick={onNext} disabled={!onNext} style={{ background: 'none', border: 'none', color: onNext ? 'var(--text-muted)' : 'transparent', cursor: onNext ? 'pointer' : 'default', fontSize: '16px', padding: '2px 6px' }}>›</button>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: '2px' }}>
        {DAYS.map(d => (
          <div key={d} style={{ textAlign: 'center', fontSize: '10px', color: 'var(--text-faint)', fontFamily: 'DM Sans, sans-serif', padding: '3px 0' }}>{d}</div>
        ))}
        {cells.map((d, i) => {
          if (!d) return <div key={`e${i}`} />
          const str = toStr(d)
          const isStart = str === dateRange.start
          const isEnd = str === dateRange.end
          const isSelected = isStart || isEnd
          const isIn = inRange(str)
          return (
            <div
              key={d}
              onClick={() => onDayClick(str)}
              onMouseEnter={() => onHover(str)}
              onMouseLeave={() => onHover(null)}
              style={{
                textAlign: 'center', fontSize: mobile ? '13px' : '11px', padding: mobile ? '10px 2px' : '5px 2px', borderRadius: '6px',
                cursor: 'pointer', fontFamily: 'DM Mono, monospace',
                background: isSelected ? 'var(--brand)' : isIn ? 'var(--green-bg)' : 'transparent',
                color: isSelected ? '#000' : isIn ? 'var(--brand)' : 'var(--text-primary)',
                fontWeight: isSelected ? '700' : '400',
                transition: 'background 0.1s',
              }}
            >{d}</div>
          )
        })}
      </div>
    </div>
  )
}

// ─── New top metrics strip ──────────────────────────────────────────────────
// ─── Metric card mini-visuals ─────────────────────────────────────────────────

function Sparkline({ trades, color }) {
  if (!trades || trades.length === 0) {
    return <svg width="90" height="44" viewBox="0 0 90 44" />
  }
  const sorted = [...trades].sort((a, b) => new Date(a.date) - new Date(b.date))
  let cum = 0
  const series = sorted.map(t => { cum += (t.pnl || 0); return cum })
  const min = Math.min(0, ...series)
  const max = Math.max(0, ...series)
  const range = max - min || 1
  const w = 90, h = 44, pad = 3
  const stepX = series.length > 1 ? (w - pad * 2) / (series.length - 1) : 0
  const pts = series.map((v, i) => {
    const x = pad + i * stepX
    const y = h - pad - ((v - min) / range) * (h - pad * 2)
    return { x, y }
  })
  const lineStr = pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
  const areaStr = `${pad},${(h - pad).toFixed(1)} ${lineStr} ${pts[pts.length - 1].x.toFixed(1)},${(h - pad).toFixed(1)}`

  return (
    <svg width="90" height="44" viewBox={`0 0 ${w} ${h}`}>
      <polygon points={areaStr} fill={color} opacity="0.12" />
      <polyline points={lineStr} fill="none" stroke={color} strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  )
}

function ArcGauge({ pct, color }) {
  // Semicircle gauge, 180° sweep from left to right
  const r = 30, cx = 36, cy = 34
  const clamped = Math.max(0, Math.min(100, pct))
  const sweep = (clamped / 100) * Math.PI
  const startX = cx - r, startY = cy
  const endX = cx - r * Math.cos(sweep)
  const endY = cy - r * Math.sin(sweep)
  const trackPath = `M ${startX} ${startY} A ${r} ${r} 0 0 1 ${cx + r} ${cy}`
  const valuePath = clamped > 0
    ? `M ${startX} ${startY} A ${r} ${r} 0 ${sweep > Math.PI / 2 ? 1 : 0} 1 ${endX.toFixed(2)} ${endY.toFixed(2)}`
    : null

  return (
    <svg width="72" height="40" viewBox="0 0 72 40">
      <path d={trackPath} fill="none" stroke="var(--border-color-2)" strokeWidth="6" strokeLinecap="round" />
      {valuePath && <path d={valuePath} fill="none" stroke={color} strokeWidth="6" strokeLinecap="round" />}
    </svg>
  )
}

function ProgressRing({ pct, color }) {
  const r = 18, cx = 22, cy = 22
  const circumference = 2 * Math.PI * r
  const clamped = Math.max(0, Math.min(100, pct))
  const offset = circumference * (1 - clamped / 100)

  return (
    <svg width="44" height="44" viewBox="0 0 44 44">
      <circle cx={cx} cy={cy} r={r} fill="none" stroke="var(--border-color-2)" strokeWidth="5" />
      <circle
        cx={cx} cy={cy} r={r} fill="none" stroke={color} strokeWidth="5"
        strokeDasharray={circumference} strokeDashoffset={offset} strokeLinecap="round"
        transform={`rotate(-90 ${cx} ${cy})`}
      />
    </svg>
  )
}

function RRBar({ value, max = 4 }) {
  const clamped = Math.max(0, Math.min(max, value))
  const pct = (clamped / max) * 100
  return (
    <div style={{ width: '76px', height: '44px', display: 'flex', flexDirection: 'column', justifyContent: 'flex-start', paddingTop: '15px', boxSizing: 'border-box' }}>
      <div style={{ position: 'relative', height: '5px', background: 'var(--bg-surface-2)', borderRadius: '3px' }}>
        <div style={{ position: 'absolute', inset: 0, width: `${pct}%`, background: 'var(--brand)', borderRadius: '3px' }} />
        <div style={{
          position: 'absolute', top: '-3px', left: `calc(${pct}% - 1px)`,
          width: '2px', height: '11px', background: 'var(--text-primary)', borderRadius: '1px',
        }} />
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '6px' }}>
        <span style={{ fontSize: '8px', color: 'var(--text-faint)', fontFamily: 'DM Mono, monospace' }}>0</span>
        <span style={{ fontSize: '8px', color: 'var(--text-faint)', fontFamily: 'DM Mono, monospace' }}>{max}R</span>
      </div>
    </div>
  )
}

function MetricCard({ label, value, color, visual, visualProps = {} }) {
  return (
    <div style={{
      background: 'var(--bg-surface)', border: '0.5px solid var(--border-color-2)', borderRadius: '12px',
      padding: '18px 20px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px',
    }}>
      <div style={{ minWidth: 0 }}>
        <p style={{ color: 'var(--text-muted)', fontFamily: 'DM Sans, sans-serif', fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.5px', margin: '0 0 8px 0' }}>{label}</p>
        <p style={{ color: color || 'var(--text-primary)', fontFamily: 'DM Mono, monospace', fontSize: '22px', fontWeight: '600', margin: 0 }}>{value}</p>
      </div>
      <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center' }}>
        {visual === 'sparkline' && <Sparkline {...visualProps} />}
        {visual === 'gauge' && <ArcGauge {...visualProps} />}
        {visual === 'ring' && <ProgressRing {...visualProps} />}
        {visual === 'rrbar' && <RRBar {...visualProps} />}
      </div>
    </div>
  )
}

// Resolving an in_progress trade: the stored pnl is already the projected
// risk×RR profit. Win keeps it as-is. Loss derives the original risk amount
// from pnl/rr (since risk% itself isn't stored per-trade) and negates it,
// falling back to mirroring the magnitude if rr is missing/zero.
function resolvedPnl(trade, newOutcome) {
  const projected = trade.pnl_gross != null ? parseFloat(trade.pnl_gross) : (trade.pnl != null ? parseFloat(trade.pnl) : null)
  if (newOutcome === 'win') return projected
  if (newOutcome === 'loss') {
    const rr = parseFloat(trade.rr)
    if (projected != null && rr) return -Math.abs(projected / rr)
    if (projected != null) return -Math.abs(projected)
    return null
  }
  return projected
}

// ─── Trade Detail Modal ───────────────────────────────────────────────────────
function TradeDetailModal({ trade, onClose, isMobile, onResolve, siblings = [], onNavigate }) {
  const [resolving, setResolving] = useState(false)
  if (!trade) return null

  // Several trades on the same calendar day: Prev / Next at the top right, swipe on mobile
  const idx = siblings.findIndex(t => t.id === trade.id)
  const multi = siblings.length > 1 && idx >= 0
  const go = (d) => { const n = siblings[idx + d]; if (n && onNavigate) onNavigate(n) }
  const navBtn = (disabled) => ({
    background: 'var(--bg-surface-2)', border: '0.5px solid var(--border-color-2)', color: disabled ? 'var(--text-faint-2)' : 'var(--text-secondary)',
    borderRadius: '8px', padding: isMobile ? '6px 10px' : '6px 12px', fontFamily: 'JetBrains Mono, monospace', fontSize: '11px', fontWeight: 600,
    cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.45 : 1,
  })
  const navEl = multi && (
    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
      <span style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: '11px', color: 'var(--text-faint)', marginRight: '2px' }}>{idx + 1}/{siblings.length}</span>
      <button aria-label="Previous trade" disabled={idx === 0} onClick={() => go(-1)} style={navBtn(idx === 0)}>‹</button>
      <button aria-label="Next trade" disabled={idx === siblings.length - 1} onClick={() => go(1)} style={navBtn(idx === siblings.length - 1)}>Next ›</button>
    </div>
  )
  const swipe = multi ? {
    onTouchStart: e => { e.currentTarget.dataset.sx = e.touches[0].clientX; e.currentTarget.dataset.sy = e.touches[0].clientY },
    onTouchEnd: e => {
      const dx = e.changedTouches[0].clientX - parseFloat(e.currentTarget.dataset.sx || 0)
      const dy = e.changedTouches[0].clientY - parseFloat(e.currentTarget.dataset.sy || 0)
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) go(dx < 0 ? 1 : -1)
    },
  } : {}
  const dots = multi && isMobile && (
    <div style={{ display: 'flex', justifyContent: 'center', gap: '6px', padding: '10px 0 0' }}>
      {siblings.map((t, k) => (
        <span key={t.id} style={{ width: k === idx ? '16px' : '6px', height: '6px', borderRadius: '3px', background: k === idx ? 'var(--brand)' : 'var(--border-color-2)', transition: 'width 0.2s' }} />
      ))}
    </div>
  )
  const slideStyle = <style>{'@keyframes pjSlideIn{from{opacity:.3;transform:translateX(28px)}to{opacity:1;transform:none}}'}</style>

  const pnlVal = trade.pnl != null ? parseFloat(trade.pnl) : null
  const isOpen = trade.outcome === 'in_progress'

  async function handleResolve(newOutcome) {
    if (resolving) return
    setResolving(true)
    try {
      await onResolve(trade, newOutcome)
    } finally {
      setResolving(false)
    }
  }

  const resolveSection = isOpen && onResolve && (
    <div style={{
      background: 'var(--blue-bg-2)', border: '0.5px solid var(--blue-bg)',
      borderRadius: isMobile ? '8px' : '10px', padding: isMobile ? '12px' : '16px 18px',
      display: 'flex', flexDirection: isMobile ? 'column' : 'row',
      alignItems: isMobile ? 'stretch' : 'center', justifyContent: 'space-between', gap: isMobile ? '10px' : '16px',
    }}>
      <div style={{ fontSize: isMobile ? '11px' : '13px', color: 'var(--blue)', fontFamily: 'Inter, sans-serif', fontWeight: 500 }}>
        This trade is still open — mark the outcome to log the final P&L
      </div>
      <div style={{ display: 'flex', gap: '8px' }}>
        <button
          disabled={resolving}
          onClick={() => handleResolve('win')}
          style={{
            flex: isMobile ? 1 : undefined, padding: isMobile ? '9px 14px' : '8px 18px',
            borderRadius: '8px', border: '0.5px solid var(--green-bg-2)',
            background: 'var(--green-bg)', color: 'var(--brand)',
            fontFamily: 'JetBrains Mono, monospace', fontSize: '11px', fontWeight: 600,
            textTransform: 'uppercase', letterSpacing: '0.06em',
            cursor: resolving ? 'default' : 'pointer', opacity: resolving ? 0.6 : 1,
          }}
        >Win</button>
        <button
          disabled={resolving}
          onClick={() => handleResolve('loss')}
          style={{
            flex: isMobile ? 1 : undefined, padding: isMobile ? '9px 14px' : '8px 18px',
            borderRadius: '8px', border: '0.5px solid var(--red-bg)',
            background: 'var(--red-bg-2)', color: 'var(--red)',
            fontFamily: 'JetBrains Mono, monospace', fontSize: '11px', fontWeight: 600,
            textTransform: 'uppercase', letterSpacing: '0.06em',
            cursor: resolving ? 'default' : 'pointer', opacity: resolving ? 0.6 : 1,
          }}
        >Loss</button>
      </div>
    </div>
  )

  if (isMobile) {
    return (
      <>
        <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 1000, backdropFilter: 'blur(2px)' }} />
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
          background: 'var(--bg-surface)',
          zIndex: 1001, display: 'flex', flexDirection: 'column',
          paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)',
        }}>
          {/* Header */}
          <div style={{ padding: '14px 16px 12px', borderBottom: '0.5px solid var(--border-color)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontFamily: 'Inter, sans-serif', fontSize: '17px', fontWeight: '700', color: 'var(--text-primary)' }}>{trade.pair}</span>
              {dirBadgeModal(trade.direction)}
              {outcomeBadgeModal(trade.outcome)}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              {navEl}
              <button onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', color: 'var(--text-faint)', cursor: 'pointer', fontSize: '22px', lineHeight: 1 }}>×</button>
            </div>
          </div>
          {dots}
          {slideStyle}
          {/* Body */}
          <div key={trade.id} {...swipe} style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px', animation: multi ? 'pjSlideIn 0.2s ease' : undefined, touchAction: 'pan-y' }}>
            {resolveSection}
            {/* Stats row */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
              {[
                { label: 'P&L',     value: pnlVal != null ? `${pnlVal >= 0 ? '+' : ''}$${trunc2(Math.abs(pnlVal)).toFixed(2)}` : '—', color: pnlColorModal(pnlVal) },
                { label: 'R:R',     value: trade.rr ? `${trade.rr}R` : '—' },
                { label: 'Session', value: sessionLabel(trade.session) },
                { label: 'Date',    value: trade.date || '—' },
              ].map(s => (
                <div key={s.label} style={{ background: 'var(--bg-surface)', border: '0.5px solid var(--border-color)', borderRadius: '8px', padding: '10px 12px' }}>
                  <div style={{ fontSize: '9px', color: 'var(--text-faint)', fontFamily: 'JetBrains Mono, monospace', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: '5px' }}>{s.label}</div>
                  <div style={{ fontSize: '15px', fontFamily: 'JetBrains Mono, monospace', fontWeight: '600', color: s.color || 'var(--text-secondary)' }}>{s.value}</div>
                </div>
              ))}
            </div>
            {/* Price levels */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '8px' }}>
              {[{ label: 'Entry', value: fmtNum(trade.entry) }, { label: 'Stop Loss', value: fmtNum(trade.stop_loss) }, { label: 'Take Profit', value: fmtNum(trade.take_profit) }].map(item => (
                <div key={item.label} style={{ background: 'var(--bg-surface)', border: '0.5px solid var(--border-color)', borderRadius: '8px', padding: '10px 12px' }}>
                  <div style={{ fontSize: '9px', color: 'var(--text-faint)', fontFamily: 'JetBrains Mono, monospace', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: '5px' }}>{item.label}</div>
                  <div style={{ fontSize: '12px', fontFamily: 'JetBrains Mono, monospace', color: 'var(--text-soft)' }}>{item.value}</div>
                </div>
              ))}
            </div>
            {/* Screenshot */}
            {trade.screenshot_url && (
              <div style={{ borderRadius: '8px', overflow: 'hidden', border: '0.5px solid var(--border-color)' }}>
                <img src={trade.screenshot_url} alt="Chart" style={{ width: '100%', display: 'block', maxHeight: '60vh', objectFit: 'contain', background: 'var(--bg-page)' }} />
              </div>
            )}
            {/* Notes */}
            {trade.notes && (
              <div style={{ background: 'var(--bg-surface)', border: '0.5px solid var(--border-color)', borderRadius: '8px', padding: '12px' }}>
                <div style={{ fontSize: '9px', color: 'var(--text-faint)', fontFamily: 'JetBrains Mono, monospace', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: '6px' }}>Notes</div>
                <div style={{ color: 'var(--text-muted)', fontSize: '13px', fontFamily: 'Inter, sans-serif', lineHeight: '1.6', whiteSpace: 'pre-wrap' }}>{trade.notes}</div>
              </div>
            )}
          </div>
        </div>
      </>
    )
  }

  // Desktop
  return (
    <>
      <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', zIndex: 1000, backdropFilter: 'blur(2px)' }} />
      <div style={{
        position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%,-50%)',
        width: '96vw', height: '94vh',
        background: 'var(--bg-surface)', border: '0.5px solid var(--border-color)',
        borderRadius: '16px', zIndex: 1001, display: 'flex', flexDirection: 'column', overflowY: 'auto',
      }}>
        {/* Header */}
        <div style={{
          padding: '24px 28px 20px', borderBottom: '0.5px solid var(--border-color)',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          position: 'sticky', top: 0, background: 'var(--bg-surface)', zIndex: 1,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <span style={{ fontFamily: 'Inter, sans-serif', fontSize: '20px', fontWeight: '700', color: 'var(--text-primary)' }}>{trade.pair}</span>
            {dirBadgeModal(trade.direction)}
            {outcomeBadgeModal(trade.outcome)}
            <span style={{ fontSize: '12px', fontFamily: 'JetBrains Mono, monospace', color: 'var(--text-faint)' }}>{trade.date}</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            {navEl}
            <button onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', color: 'var(--text-faint)', cursor: 'pointer', fontSize: '24px', lineHeight: 1, padding: '2px 4px' }}>×</button>
          </div>
        </div>
        {slideStyle}
        {/* Body */}
        <div key={trade.id} style={{ padding: '28px', display: 'flex', flexDirection: 'column', gap: '24px', animation: multi ? 'pjSlideIn 0.2s ease' : undefined }}>
          {resolveSection}
          {/* Stats strip */}
          <div style={{ display: 'flex', gap: '1px', background: 'var(--border-color)', borderRadius: '10px', overflow: 'hidden', border: '0.5px solid var(--border-color)' }}>
            {[
              { label: 'P&L',     value: pnlVal != null ? `${pnlVal >= 0 ? '+' : ''}$${trunc2(Math.abs(pnlVal)).toFixed(2)}` : '—', color: pnlColorModal(pnlVal) },
              { label: 'R:R',     value: trade.rr ? `${trade.rr}R` : '—' },
              { label: 'Session', value: sessionLabel(trade.session) },
              { label: 'Entry',   value: fmtNum(trade.entry) },
            ].map(s => (
              <div key={s.label} style={{ flex: 1, padding: '16px 20px', background: 'var(--bg-surface-2)' }}>
                <div style={{ fontSize: '10px', fontFamily: 'JetBrains Mono, monospace', color: 'var(--text-faint)', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: '8px' }}>{s.label}</div>
                <div style={{ fontSize: '20px', fontFamily: 'Inter, sans-serif', fontWeight: '600', color: s.color || 'var(--text-secondary)' }}>{s.value}</div>
              </div>
            ))}
          </div>
          {/* Price levels */}
          <div>
            <div style={{ fontSize: '10px', fontFamily: 'JetBrains Mono, monospace', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: '12px' }}>Price Levels</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '10px' }}>
              {[{ label: 'Entry', value: fmtNum(trade.entry) }, { label: 'Stop Loss', value: fmtNum(trade.stop_loss) }, { label: 'Take Profit', value: fmtNum(trade.take_profit) }].map(item => (
                <div key={item.label} style={{ background: 'var(--bg-surface)', border: '0.5px solid var(--border-color)', borderRadius: '10px', padding: '14px 16px' }}>
                  <div style={{ fontSize: '10px', fontFamily: 'JetBrains Mono, monospace', color: 'var(--text-faint)', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: '6px' }}>{item.label}</div>
                  <div style={{ fontSize: '15px', fontFamily: 'JetBrains Mono, monospace', color: 'var(--text-soft)' }}>{item.value}</div>
                </div>
              ))}
            </div>
          </div>
          {/* Screenshot */}
          {trade.screenshot_url && (
            <div>
              <div style={{ fontSize: '10px', fontFamily: 'JetBrains Mono, monospace', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: '12px' }}>Chart Screenshot</div>
              <div style={{ borderRadius: '10px', overflow: 'hidden', border: '0.5px solid var(--border-color)', background: 'var(--bg-surface)' }}>
                <img src={trade.screenshot_url} alt="Trade chart" style={{ width: '100%', display: 'block', maxHeight: '70vh', objectFit: 'contain', background: 'var(--bg-page)' }} />
              </div>
            </div>
          )}
          {/* Notes */}
          {trade.notes && (
            <div>
              <div style={{ fontSize: '10px', fontFamily: 'JetBrains Mono, monospace', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: '12px' }}>Notes</div>
              <div style={{ background: 'var(--bg-surface)', border: '0.5px solid var(--border-color)', borderRadius: '10px', padding: '16px 18px', color: 'var(--text-muted)', fontSize: '14px', fontFamily: 'Inter, sans-serif', lineHeight: '1.65', whiteSpace: 'pre-wrap' }}>{trade.notes}</div>
            </div>
          )}
        </div>
      </div>
    </>
  )
}

// Shown instead of the account switcher when viewing an account that was shared with me (read-only)
function SharedViewBadge({ account, onBack, compact = false }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
      <span style={{
        color: 'var(--text-primary)', fontFamily: 'Inter, sans-serif', fontWeight: '600',
        fontSize: compact ? '13px' : '14px', whiteSpace: 'nowrap', overflow: 'hidden',
        textOverflow: 'ellipsis', minWidth: 0, flexShrink: 1,
      }}>{account.name}</span>
      <span
        title={`${account.name} - shared by ${account._ownerName || 'a user'} (read-only)`}
        style={{
          background: 'var(--blue-bg)', border: '0.5px solid var(--border-color)', borderRadius: '20px',
          padding: compact ? '3px 8px' : '5px 12px', color: 'var(--blue)', fontFamily: 'Inter, sans-serif',
          fontSize: compact ? '10px' : '12px', fontWeight: '500', whiteSpace: 'nowrap', overflow: 'hidden',
          textOverflow: 'ellipsis', maxWidth: compact ? '100px' : '200px', flexShrink: 0,
        }}
      >From {account._ownerName || 'a user'}</span>
      <button
        onClick={onBack}
        style={{
          background: 'transparent', border: '0.5px solid var(--border-color)', borderRadius: '6px',
          padding: compact ? '3px 8px' : '5px 10px', color: 'var(--text-muted)', fontFamily: 'Inter, sans-serif',
          fontSize: compact ? '10px' : '12px', cursor: 'pointer', flexShrink: 0,
        }}
      >Back</button>
    </div>
  )
}

export default function Dashboard() {
  const { collapsed } = useSidebar()
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const defaultAccountId = searchParams.get('account') || localStorage.getItem('activeAccountId')

  const [activeAccount, setActiveAccount] = useState(null)

  // Read-only view of an account another user shared with me. Kept separate from
  // activeAccount so it never reaches the account switcher or localStorage.
  const requestedAccountId = searchParams.get('account')
  const [sharedAccount, setSharedAccount] = useState(null)
  const [sharedChecked, setSharedChecked] = useState(!requestedAccountId)
  const readOnly = !!sharedAccount
  const viewAccount = sharedAccount || activeAccount
  const viewIdRef = useRef(null)

  useEffect(() => {
    if (!requestedAccountId) { setSharedChecked(true); return }
    let cancelled = false
    ;(async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession()
        const { data: share } = await supabase
          .from('account_shares')
          .select('account_id')
          .eq('account_id', requestedAccountId)
          .eq('shared_with_user_id', session.user.id)
          .maybeSingle()
        if (!share) return
        const { data: acc } = await supabase
          .from('accounts')
          .select('*')
          .eq('id', requestedAccountId)
          .neq('user_id', session.user.id)
          .maybeSingle()
        if (!acc || cancelled) return
        const { data: owners } = await supabase.rpc('get_share_owners', { p_account_ids: [acc.id] })
        const owner = (owners || [])[0]
        setSharedAccount({ ...acc, _shared: true, _ownerName: owner?.name || owner?.email || null })
      } catch (err) {
        console.error('Could not load shared account', err)
      } finally {
        if (!cancelled) setSharedChecked(true)
      }
    })()
    return () => { cancelled = true }
  }, [requestedAccountId])
  const [paymentToast, setPaymentToast] = useState(searchParams.get('payment') === 'success')

  useEffect(() => {
    if (!paymentToast) return
    const t = setTimeout(() => setPaymentToast(false), 5000)
    return () => clearTimeout(t)
  }, [paymentToast])

  useEffect(() => {
    if (activeAccount?.id) {
      localStorage.setItem('activeAccountId', activeAccount.id)
    }
  }, [activeAccount])

  const [trades, setTrades] = useState([])
  const [loading, setLoading] = useState(false)
  const [isMobile, setIsMobile] = useState(window.innerWidth <= 768)
  const [detailTrade, setDetailTrade] = useState(null)
  const [detailSiblings, setDetailSiblings] = useState([])
  const [userName, setUserName] = useState('')
  const [dateRange, setDateRange] = useState({ start: null, end: null })
  useEffect(() => {
    supabase.auth.getUser().then(({ data }) => {
      const meta = data?.user?.user_metadata
      const full = meta?.full_name || meta?.name || data?.user?.email?.split('@')[0] || ''
      setUserName(full.split(' ')[0])
    })
  }, [])

  const todayLabel = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })

  useEffect(() => {
    const handleResize = () => setIsMobile(window.innerWidth <= 768)
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  useEffect(() => {
    if (!sharedChecked || !viewAccount) return
    viewIdRef.current = viewAccount.id
    fetchTrades(viewAccount.id)
  }, [viewAccount, sharedChecked]) // eslint-disable-line react-hooks/exhaustive-deps

  async function fetchTrades(accountId) {
    setLoading(true)
    try {
      const { data, error } = await supabase
        .from('trades')
        .select('*')
        .eq('account_id', accountId)
        .order('date', { ascending: true })
      if (error) throw error
      if (viewIdRef.current !== accountId) return // a newer account was selected meanwhile
      // Fold swap + commission into pnl so every stat/chart on the dashboard
      // reflects the true net result of each trade. Trades with no pnl,
      // swap, or commission at all (e.g. still in_progress) are left as-is
      // so they keep showing as "—" instead of "$0.00".
      const normalized = (data || []).map(t => {
        if (t.pnl == null && t.swap == null && t.commission == null) return t
        return {
          ...t,
          pnl_gross: t.pnl,
          pnl: (parseFloat(t.pnl) || 0) + (parseFloat(t.swap) || 0) + (parseFloat(t.commission) || 0),
        }
      })
      setTrades(normalized)
    } catch (err) {
      console.error('Failed to fetch trades:', err)
      setTrades([])
    } finally {
      setLoading(false)
    }
  }

  async function handleResolveTrade(trade, newOutcome) {
    if (readOnly) return
    const newPnlGross = resolvedPnl(trade, newOutcome)
    try {
      const { error } = await supabase
        .from('trades')
        .update({ outcome: newOutcome, pnl: newPnlGross })
        .eq('id', trade.id)
      if (error) throw error

      const swap = parseFloat(trade.swap) || 0
      const commission = parseFloat(trade.commission) || 0
      const hasAdjustments = trade.swap != null || trade.commission != null
      const updated = {
        ...trade,
        outcome: newOutcome,
        pnl_gross: hasAdjustments ? newPnlGross : undefined,
        pnl: hasAdjustments ? (parseFloat(newPnlGross) || 0) + swap + commission : newPnlGross,
      }

      setTrades(prev => prev.map(t => (t.id === trade.id ? updated : t)))
      setDetailTrade(updated)
      setDetailSiblings(prev => prev.map(t => (t.id === trade.id ? updated : t)))
    } catch (err) {
      console.error('Failed to resolve trade:', err)
      alert('Could not save the trade outcome. Please try again.')
    }
  }

  // Calendar day click opens the trade straight away (Prev/Next if the day has several)
  const openDay = (list, date) => {
    const dayTrades = list.filter(t => t.date === date)
    if (!dayTrades.length) return
    setDetailSiblings(dayTrades)
    setDetailTrade(dayTrades[0])
  }
  const openSingle = (t) => { setDetailSiblings([]); setDetailTrade(t) }
  const closeDetail = () => { setDetailTrade(null); setDetailSiblings([]) }

  // ─── MOBILE LAYOUT ───────────────────────────────────────────────────────────
  if (isMobile) {
    const rangeTrades = trades.filter(t => (!dateRange.start || t.date >= dateRange.start) && (!dateRange.end || t.date <= dateRange.end))
    const stats = computeStats(rangeTrades)

    return (
      <div style={{ background: 'var(--bg-page)', minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
        <Sidebar
          mobileTopBarRight={
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <DateRangePicker mobile dateRange={dateRange} onChange={setDateRange} />
            {readOnly ? (
              <SharedViewBadge account={sharedAccount} compact onBack={() => navigate(sharedAccount.type === 'personal' ? '/settings?section=personal-accounts' : '/challenges')} />
            ) : (
            <AccountSwitcher
              mobile
              compact
              showBalance={false}
              showSelectedNameOnMobile
              onSwitch={(acc) => {
                setActiveAccount(acc)
                if (acc?.id) localStorage.setItem('activeAccountId', acc.id)
              }}
              defaultAccountId={defaultAccountId}
            />
            )}
            </div>
          }
        />
        <main style={{ flex: 1, display: 'flex', flexDirection: 'column', paddingTop: '52px', paddingBottom: 'calc(60px + env(safe-area-inset-bottom))' }}>
          <div style={{ padding: '16px 16px 0', display: 'flex', alignItems: 'center' }}>
            <span style={{ color: 'var(--text-primary)', fontFamily: 'Inter, sans-serif', fontSize: '14px', fontWeight: '600' }}>
              Hi{userName ? `, ${userName}` : ''}
            </span>
            <span style={{ color: 'var(--text-muted)', fontFamily: 'JetBrains Mono, monospace', fontSize: '11px', marginLeft: '8px' }}>
              {todayLabel}
            </span>
          </div>
          {paymentToast && (
            <div style={{
              margin: '12px 14px 0',
              background: 'var(--green-bg)', border: '0.5px solid var(--green-bg-2)',
              borderRadius: '10px', padding: '12px 16px',
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            }}>
              <span style={{ color: 'var(--brand)', fontFamily: 'Inter, sans-serif', fontSize: '13px' }}>
                ✓ Payment confirmed — your plan is now active!
              </span>
              <button onClick={() => setPaymentToast(false)} style={{ background: 'none', border: 'none', color: 'var(--brand)', cursor: 'pointer', fontSize: '16px', lineHeight: 1 }}>×</button>
            </div>
          )}
          <div style={{ padding: '14px 16px 12px', borderBottom: '0.5px solid var(--bg-surface)' }}>
            <div style={{ fontSize: '11px', color: 'var(--text-faint)', marginBottom: '3px', fontFamily: 'Inter, sans-serif' }}>Total PnL</div>
            <div style={{ fontSize: '36px', fontWeight: '500', color: stats.totalPnl >= 0 ? 'var(--brand)' : 'var(--red)', lineHeight: 1, marginBottom: '5px', fontFamily: 'Inter, sans-serif' }}>
              {fmt(stats.totalPnl)}
            </div>
            <div style={{ fontSize: '11px', color: 'var(--text-muted)', fontFamily: 'Inter, sans-serif' }}>
              {stats.tradeCount} trades · {stats.dayCount} days
              {dateRange.start && (
                <button onClick={() => setDateRange({ start: null, end: null })} aria-label="Clear date range" style={{ marginTop: '8px', display: 'flex', width: 'fit-content', alignItems: 'center', gap: '6px', background: 'var(--green-bg)', border: '0.5px solid var(--brand)', color: 'var(--brand)', borderRadius: '20px', padding: '4px 10px', fontFamily: 'Inter, sans-serif', fontSize: '11px', cursor: 'pointer' }}>
                  Filtered: {dateRange.start}{dateRange.end ? ' → ' + dateRange.end : ' → …'} · Clear ×
                </button>
              )}
            </div>
          </div>

          <div style={{ margin: '10px 14px 0' }}>
            <ChallengeCard account={viewAccount} trades={rangeTrades} loading={loading} mobile />
          </div>
          <div style={{ margin: '8px 14px 0', background: 'var(--bg-surface)', border: '0.5px solid var(--border-color)', borderRadius: '10px' }}>
            <PnLChart trades={rangeTrades} account={viewAccount} noMargin mobile />
          </div>
          <div style={{ margin: '8px 14px 0', background: 'var(--bg-surface)', border: '0.5px solid var(--border-color)', borderRadius: '10px' }}>
            <DailyBarChart trades={rangeTrades} mobile />
          </div>
          <div style={{ margin: '8px 14px 0', background: 'var(--bg-surface)', border: '0.5px solid var(--border-color)', borderRadius: '10px' }}>
            <WinLossDonut trades={rangeTrades} mobile />
          </div>
          <div style={{ margin: '8px 14px 0', background: 'var(--bg-surface)', border: '0.5px solid var(--border-color)', borderRadius: '10px' }}>
            <StreakCard trades={rangeTrades} mobile />
          </div>
          <div style={{ margin: '8px 14px 0', background: 'var(--bg-surface)', border: '0.5px solid var(--border-color)', borderRadius: '10px' }}>
            <CalendarPnL trades={rangeTrades} account={viewAccount} mobile onDayClick={date => openDay(rangeTrades, date)} />
          </div>
          <div style={{ margin: '8px 14px 16px', background: 'var(--bg-surface)', border: '0.5px solid var(--border-color)', borderRadius: '10px' }}>
            <RecentTrades trades={rangeTrades} loading={loading} mobile onTradeClick={openSingle} />
          </div>
        </main>

        {detailTrade && (
          <TradeDetailModal
            trade={detailTrade}
            isMobile
            onClose={closeDetail}
            siblings={detailSiblings}
            onNavigate={setDetailTrade}
            onResolve={readOnly ? null : handleResolveTrade}
          />
        )}
      </div>
    )
  }

  // ─── DESKTOP LAYOUT ──────────────────────────────────────────────────────────
  const filteredTrades = trades.filter(t => {
    if (dateRange.start && t.date < dateRange.start) return false
    if (dateRange.end && t.date > dateRange.end) return false
    return true
  })
  const stats = computeStats(filteredTrades)

  return (
    <div style={{ display: 'flex', background: 'var(--bg-page)', minHeight: '100vh' }}>
      <Sidebar />
      <main style={{ marginLeft: collapsed ? '60px' : '220px', transition: 'margin-left 0.2s ease', flex: 1, padding: '32px', isolation: 'isolate' }}>
        <div style={{ marginBottom: '20px' }}>
          <div style={{ marginBottom: '4px' }}>
            <span style={{ color: 'var(--text-primary)', fontFamily: 'Inter, sans-serif', fontSize: '15px', fontWeight: '600' }}>
              Hi{userName ? `, ${userName}` : ''}
            </span>
            <span style={{ color: 'var(--text-muted)', fontFamily: 'JetBrains Mono, monospace', fontSize: '12px', marginLeft: '10px' }}>
              {todayLabel}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <h1 style={{ color: 'var(--text-primary)', fontFamily: 'Inter, sans-serif', fontSize: '22px', fontWeight: '600', margin: 0 }}>Dashboard</h1>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <DateRangePicker dateRange={dateRange} onChange={setDateRange} />
              {readOnly ? (
                <SharedViewBadge account={sharedAccount} onBack={() => navigate(sharedAccount.type === 'personal' ? '/settings?section=personal-accounts' : '/challenges')} />
              ) : (
              <AccountSwitcher
                onSwitch={(acc) => {
                  setActiveAccount(acc)
                  if (acc?.id) localStorage.setItem('activeAccountId', acc.id)
                }}
                defaultAccountId={defaultAccountId}
              />
              )}
              {!readOnly && <button onClick={() => navigate('/trades', { state: { openForm: true } })} style={{
                width: '36px', height: '36px', borderRadius: '50%', flexShrink: 0,
                background: 'var(--brand)', border: 'none',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                boxShadow: '0 2px 12px rgba(29,185,123,0.35)',
                cursor: 'pointer', transition: 'background 0.15s',
              }}
              onMouseEnter={e => e.currentTarget.style.background = 'oklch(0.78 0.17 152)'}
              onMouseLeave={e => e.currentTarget.style.background = 'var(--brand)'}
              ><Plus size={18} strokeWidth={2.5} color="var(--bg-page)" /></button>}
            </div>
          </div>
        </div>
        {paymentToast && (
          <div style={{
            marginBottom: '24px',
            background: 'var(--green-bg)', border: '0.5px solid var(--green-bg-2)',
            borderRadius: '10px', padding: '14px 18px',
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          }}>
            <span style={{ color: 'var(--brand)', fontFamily: 'Inter, sans-serif', fontSize: '14px' }}>
              ✓ Payment confirmed — your plan is now active!
            </span>
            <button onClick={() => setPaymentToast(false)} style={{ background: 'none', border: 'none', color: 'var(--brand)', cursor: 'pointer', fontSize: '18px', lineHeight: 1 }}>×</button>
          </div>
        )}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '20px', marginBottom: '24px' }}>
          <MetricCard
            label="Net P&L"
            value={fmt(stats.totalPnl)}
            color={stats.tradeCount === 0 ? undefined : stats.totalPnl >= 0 ? 'var(--brand)' : 'var(--red)'}
            visual="sparkline"
            visualProps={{ trades: filteredTrades, color: stats.tradeCount === 0 ? 'var(--text-faint)' : stats.totalPnl >= 0 ? 'var(--brand)' : 'var(--red)' }}
          />
          <MetricCard
            label="Win Rate"
            value={`${stats.winRate}%`}
            color={stats.tradeCount === 0 ? undefined : stats.winRate >= 50 ? 'var(--brand)' : 'var(--red)'}
            visual="gauge"
            visualProps={{ pct: stats.winRate, color: stats.tradeCount === 0 ? 'var(--text-faint)' : stats.winRate >= 50 ? 'var(--brand)' : 'var(--red)' }}
          />
          <MetricCard
            label="Profit Factor"
            value={stats.tradeCount === 0 ? '0.00' : isFinite(stats.profitFactor) ? stats.profitFactor.toFixed(2) : '∞'}
            color={stats.tradeCount === 0 ? undefined : (stats.profitFactor >= 1 || !isFinite(stats.profitFactor)) ? 'var(--brand)' : 'var(--red)'}
            visual="ring"
            visualProps={{ pct: stats.tradeCount === 0 ? 0 : Math.min(100, (stats.profitFactor / 3) * 100), color: stats.tradeCount === 0 ? 'var(--text-faint)' : (stats.profitFactor >= 1 || !isFinite(stats.profitFactor)) ? 'var(--brand)' : 'var(--red)' }}
          />
          <MetricCard
            label="Avg RR"
            value={stats.tradeCount === 0 ? '0.00R' : `${stats.avgRR.toFixed(2)}R`}
            visual="rrbar"
            visualProps={{ value: stats.avgRR, max: 4 }}
          />
        </div>
        <div style={{ display: 'flex', gap: '20px', alignItems: 'stretch', marginBottom: '24px' }}>
          <div style={{ flex: '0 0 30%', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <ScoreCard trades={filteredTrades} />
          </div>
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <ChallengeCard account={viewAccount} trades={filteredTrades} loading={loading} />
          </div>
        </div>
        <div style={{ display: 'flex', gap: '20px', alignItems: 'stretch', marginBottom: '24px' }}>
          <div style={{ flex: '0 0 65%', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <DailyBarChart trades={filteredTrades} />
          </div>
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <WinLossDonut trades={filteredTrades} />
          </div>
        </div>
        <div style={{ display: 'flex', gap: '20px', alignItems: 'stretch', marginBottom: '24px' }}>
          <div style={{ flex: '0 0 65%', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <PnLChart trades={filteredTrades} account={viewAccount} noMargin />
          </div>
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <StreakCard trades={filteredTrades} />
          </div>
        </div>
        <div style={{ display: 'flex', gap: '20px', alignItems: 'stretch', marginBottom: '24px' }}>
          <div style={{ flex: '0 0 65%', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <CalendarPnL trades={filteredTrades} account={viewAccount} onDayClick={date => openDay(filteredTrades, date)} />
          </div>
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <RecentTrades trades={filteredTrades} loading={loading} onTradeClick={openSingle} />
          </div>
        </div>
      </main>

      {detailTrade && (
        <TradeDetailModal
          trade={detailTrade}
          onClose={closeDetail}
          siblings={detailSiblings}
          onNavigate={setDetailTrade}
          onResolve={readOnly ? null : handleResolveTrade}
        />
      )}
    </div>
  )
}