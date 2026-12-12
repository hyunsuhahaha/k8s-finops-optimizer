import type { PodSeries } from './api'

interface Line { label: string; value: number; kind: 'request' | 'target' | 'limit' }

// Minimal SVG time-series chart: one line per pod plus horizontal reference lines.
// Gaps in data stay gaps (a missing sample is not drawn as 0).
export function Chart({ series, lines, fmt, title }: { series: PodSeries[]; lines: Line[]; fmt: (v: number) => string; title: string }) {
  const W = 640, H = 200, P = { l: 56, r: 12, t: 12, b: 24 }
  const pts = series.flatMap((s) => s.points)
  if (pts.length === 0) return <div className="empty">No samples in window</div>
  const t0 = Math.min(...pts.map((p) => p.t)), t1 = Math.max(...pts.map((p) => p.t))
  const vmax = Math.max(...pts.map((p) => p.v), ...lines.map((l) => l.value)) * 1.08 || 1
  const x = (t: number) => P.l + ((t - t0) / Math.max(t1 - t0, 1)) * (W - P.l - P.r)
  const y = (v: number) => H - P.b - (v / vmax) * (H - P.t - P.b)
  const gap = (pts.length > 1 ? (t1 - t0) / Math.max(pts.length / series.length - 1, 1) : 60) * 2.5
  const path = (s: PodSeries) =>
    s.points.map((p, i) => `${i === 0 || p.t - s.points[i - 1].t > gap ? 'M' : 'L'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join('')
  const ticks = [0, 0.5, 1].map((f) => f * vmax)
  const time = (t: number) => new Date(t * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return (
    <figure className="chart">
      <figcaption>{title}</figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={title}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={P.l} x2={W - P.r} y1={y(v)} y2={y(v)} className="grid" />
            <text x={P.l - 6} y={y(v) + 4} textAnchor="end" className="axis">{fmt(v)}</text>
          </g>
        ))}
        <text x={P.l} y={H - 6} className="axis">{time(t0)}</text>
        <text x={W - P.r} y={H - 6} textAnchor="end" className="axis">{time(t1)}</text>
        {series.map((s, i) => <path key={s.pod} d={path(s)} className={`series s${i % 4}`}><title>{s.pod}</title></path>)}
        {lines.map((l) => (
          <g key={l.label}>
            <line x1={P.l} x2={W - P.r} y1={y(l.value)} y2={y(l.value)} className={`ref ${l.kind}`} />
            <text x={W - P.r - 4} y={y(l.value) - 4} textAnchor="end" className={`reflabel ${l.kind}`}>{l.label} {fmt(l.value)}</text>
          </g>
        ))}
      </svg>
    </figure>
  )
}
