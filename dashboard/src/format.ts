import { L } from './i18n'

// Unit formatting shared by charts and tables.
export const cpu = (milli: number | null | undefined): string => {
  if (milli == null || Number.isNaN(milli)) return '—'
  if (Math.abs(milli) >= 1000) {
    const c = +(milli / 1000).toFixed(2)
    return L(`${c}코어`, `${c} ${c === 1 ? 'core' : 'cores'}`)
  }
  return `${Math.round(milli)}m`
}

export const mem = (bytes: number | null | undefined): string => {
  if (bytes == null || Number.isNaN(bytes)) return '—'
  const mi = bytes / 1048576
  if (Math.abs(mi) >= 1024) return `${(mi / 1024).toFixed(1)}Gi`
  return `${Math.round(mi)}Mi`
}

export const pct = (x: number | null | undefined, digits = 0): string =>
  x == null || Number.isNaN(x) ? '—' : `${(x * 100).toFixed(digits)}%`

export const ago = (iso: string): string => {
  const s = (Date.now() - new Date(iso).getTime()) / 1000
  if (s < 90) return L(`${Math.round(s)}초 전`, `${Math.round(s)}s ago`)
  if (s < 5400) return L(`${Math.round(s / 60)}분 전`, `${Math.round(s / 60)}m ago`)
  if (s < 129600) return L(`${Math.round(s / 3600)}시간 전`, `${Math.round(s / 3600)}h ago`)
  return L(`${Math.round(s / 86400)}일 전`, `${Math.round(s / 86400)}d ago`)
}

export const span = (fromIso: string, toIso = new Date().toISOString()): string => {
  const m = (new Date(toIso).getTime() - new Date(fromIso).getTime()) / 60000
  return m < 90 ? L(`${Math.round(m)}분`, `${Math.round(m)} min`) : L(`${(m / 60).toFixed(1)}시간`, `${(m / 60).toFixed(1)} h`)
}

export const clock = (iso: string | number) =>
  new Date(typeof iso === 'number' ? iso * 1000 : iso).toLocaleTimeString(L('ko-KR', 'en-GB'), { hour: '2-digit', minute: '2-digit', hour12: false })

/** Clean axis ticks: 0 and round steps; the last tick always covers max. */
export function ticks(max: number, count = 4): number[] {
  if (max <= 0) return [0]
  const raw = max / count
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw
  const out: number[] = []
  for (let v = 0; ; v += step) {
    out.push(v)
    if (v >= max - 1e-9) break
  }
  return out
}
