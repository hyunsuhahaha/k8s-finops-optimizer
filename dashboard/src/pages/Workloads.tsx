import { useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import type { Analysis, Status, TimeSeries } from '../api'
import { clock, cpu, mem, pct, span } from '../format'
import { L } from '../i18n'
import type { Store } from '../store'
import { checkName, DecisionLine, GapPlot, gapLegend, TimeSeries as TS } from '../viz/charts'
import { Legend, Panel } from '../viz/core'
import { gapRows, statusText } from './Overview'

const statusCls: Record<Status, string> = { Overprovisioned: 'warn', Underprovisioned: 'crit', RightSized: 'ok', InsufficientData: 'muted' }
export function StatusTag({ s }: { s: Status }) {
  return <span className={`st ${statusCls[s]}`}>{statusText(s)}</span>
}

export function WorkloadList({ store, go }: { store: Store; go: (p: string) => void }) {
  const o = store.overview.data
  if (!o) return null
  const as = o.analyses
  const uC = L('P95 사용량', 'P95 usage'), uM = L('최대 사용량', 'Peak usage')
  return (
    <div className="page">
      <div className="page-h">
        <h1>{L('워크로드', 'Workloads')}</h1>
        <p>{L(`Deployment ${as.length}개를 현재 리비전 기준으로만 분석했습니다. 비어 있는 샘플은 0으로 처리하지 않습니다.`, `${as.length} deployments analysed on their current revision only. Missing samples are never treated as zero.`)}</p>
      </div>
      <section className="panel flush">
        <table className="data rows">
          <thead>
            <tr>
              <th>{L('워크로드', 'Workload')}</th><th>{L('상태', 'Status')}</th><th className="num">{L('레플리카', 'Replicas')}</th>
              <th>{L('CPU 요청 → 제안', 'CPU request → proposed')}</th><th>{L('메모리 요청 → 제안', 'Memory request → proposed')}</th>
              <th className="num">{L('커버리지', 'Coverage')}</th><th>{L('안전 검사', 'Safety guard')}</th><th>PR</th>
            </tr>
          </thead>
          <tbody>
            {as.map((a) => {
              const c = a.containers[0]
              const failed = a.safety.checks.filter((k) => !k.passed)
              return (
                <tr key={a.workload.namespace + a.workload.name} onClick={() => go(`workloads/${a.workload.namespace}/${a.workload.name}`)}>
                  <td><b>{a.workload.name}</b><small>{a.workload.namespace}</small></td>
                  <td><StatusTag s={a.status} /></td>
                  <td className="num">{a.workload.readyReplicas}/{a.workload.replicas}</td>
                  <td>{c ? <Change from={cpu(c.recommendation.cpuMilli.current)} to={cpu(c.proposedCpuMilli)} /> : '—'}</td>
                  <td>{c ? <Change from={mem(c.recommendation.memoryBytes.current)} to={mem(c.proposedMemBytes)} /> : '—'}</td>
                  <td className="num">{c ? pct(c.stats.coverage) : '—'}</td>
                  <td>{a.safety.allowed ? <span className="st ok">✓ {L('통과', 'passed')}</span>
                    : failed.length ? <span className="st crit" title={failed.map((f) => checkName(f.name)).join(', ')}>✕ {checkName(failed[0].name)}{failed.length > 1 ? ` +${failed.length - 1}` : ''}</span>
                    : <span className="st muted">−</span>}</td>
                  <td>{a.openPr ? <a href={a.openPr.html_url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>#{a.openPr.number}</a> : <span className="dim">—</span>}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </section>
      <div className="grid2">
        <Panel title="CPU" sub={L('P95 사용량, 요청, 제안값', 'P95 usage vs. request vs. proposal')} legend={gapLegend(uC)}><GapPlot rows={gapRows(as, 'cpu', go)} fmt={cpu} usage={uC} /></Panel>
        <Panel title={L('메모리', 'Memory')} sub={L('최대 working set, 요청, 제안값', 'Peak working set vs. request vs. proposal')} legend={gapLegend(uM)}><GapPlot rows={gapRows(as, 'mem', go)} fmt={mem} usage={uM} /></Panel>
      </div>
    </div>
  )
}

function Change({ from, to }: { from: string; to: string }) {
  return from === to ? <span>{from}</span> : <span className="chg"><s>{from}</s> → <b>{to}</b></span>
}

export function WorkloadDetail({ ns, name, go, onChanged, stamp }: { ns: string; name: string; go: (p: string) => void; onChanged: () => void; stamp?: number }) {
  const [data, setData] = useState<{ analysis: Analysis; series: TimeSeries[] }>()
  const [err, setErr] = useState<string>()
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; text: string; url?: string }>()
  const load = useCallback(() => {
    setLoading(true)
    api.workload(ns, name).then((d) => { setData(d); setErr(undefined) }).catch((e: Error) => setErr(e.message)).finally(() => setLoading(false))
  }, [ns, name])
  useEffect(load, [load, stamp]) // top-bar "Re-analyse" bumps stamp
  const a = data?.analysis

  const optimize = async () => {
    if (!a) return
    setBusy(true); setResult(undefined)
    try {
      const r = await api.optimize(ns, name, a.gitRevision)
      setResult({ ok: true, text: L(`PR #${r.pr.number} 생성 (${r.branch})`, `Opened PR #${r.pr.number} on ${r.branch}`), url: r.pr.html_url })
      load(); onChanged()
    } catch (e) { setResult({ ok: false, text: (e as Error).message }) } finally { setBusy(false) }
  }

  return (
    <div className="page">
      <div className="crumbs"><a href="#/workloads">{L('워크로드', 'Workloads')}</a> / <span>{ns}</span> / <b>{name}</b>{loading && <span className="dim"> · {L('분석 중', 'analysing')}</span>}</div>
      {err && <div className="alert crit">{err}</div>}
      {!a ? <div className="sk sk-panel tall" /> : (
        <>
          <div className="detail-h">
            <h1>{a.workload.name} <StatusTag s={a.status} /></h1>
            <dl className="facts">
              <div><dt>{L('네임스페이스', 'namespace')}</dt><dd>{a.workload.namespace}</dd></div>
              <div><dt>{L('리비전', 'revision')}</dt><dd>{a.workload.revision}</dd></div>
              <div><dt>{L('레플리카', 'replicas')}</dt><dd>{a.workload.readyReplicas}/{a.workload.replicas}</dd></div>
              <div><dt>QoS</dt><dd>{a.workload.qosClass}</dd></div>
              <div><dt>Git</dt><dd><code>{a.gitRevision?.slice(0, 7) ?? 'n/a'}</code></dd></div>
              <div><dt>{L('관측 구간', 'window')}</dt><dd>{clock(a.windowStart)} → {L('현재', 'now')} ({span(a.windowStart)})</dd></div>
            </dl>
          </div>
          {a.errors?.length ? <div className="alert warn">{a.errors.join(' · ')}</div> : null}

          {a.containers.map((c) => {
            const ts = data!.series.find((s) => s.container === c.name)
            const r = c.recommendation
            const podLegend = (ts?.cpuMilli.length ?? 0) > 1 ? <Legend items={ts!.cpuMilli.map((p, i) => ({ cls: `s${(i % 3) + 1}`, label: p.pod.slice(-5), kind: 'line' as const }))} /> : undefined
            return (
              <div key={c.name} className="container-block">
                <h2 className="section-h">{L('컨테이너', 'Container')} <code>{c.name}</code>{c.valuesPath && <small>Helm values <code>{c.valuesPath}</code></small>}</h2>
                <div className="grid2">
                  <Panel title={L('파드별 CPU 사용량', 'CPU usage per pod')} sub={L('점선 = 현재 요청, 제안값', 'dashed = request and proposal')} legend={podLegend} table={<SeriesTable s={ts?.cpuMilli ?? []} fmt={cpu} />}>
                    <TS series={ts?.cpuMilli ?? []} fmt={cpu} refs={[{ key: 'req', label: L('요청', 'request'), value: r.cpuMilli.current }, ...(c.proposedCpuMilli !== r.cpuMilli.current ? [{ key: 'prop', label: L('제안', 'proposed'), value: c.proposedCpuMilli }] : [])]} />
                  </Panel>
                  <Panel title={L('파드별 메모리 working set', 'Memory working set per pod')} sub={L('점선 = 현재 요청, 제안값, limit', 'dashed = request, proposal and limit')} legend={podLegend} table={<SeriesTable s={ts?.memoryBytes ?? []} fmt={mem} />}>
                    <TS series={ts?.memoryBytes ?? []} fmt={mem} refs={[{ key: 'req', label: L('요청', 'request'), value: r.memoryBytes.current }, ...(c.proposedMemBytes !== r.memoryBytes.current ? [{ key: 'prop', label: L('제안', 'proposed'), value: c.proposedMemBytes }] : []), ...(r.memoryBytes.limit ? [{ key: 'limit', label: 'limit', value: r.memoryBytes.limit }] : [])]} />
                  </Panel>
                </div>
                <div className="grid2">
                  <Panel title={L('CPU 제안값 계산', 'How the CPU proposal is derived')} sub={L('P95 × 1.2, 1회 최대 25% 축소', 'P95 × 1.2, at most −25% per change')}>
                    <DecisionLine fmt={cpu} d={{ usageLabel: 'P95', p95: c.stats.cpuP95Milli, max: c.stats.cpuMaxMilli, headroom: 1.2, target: r.cpuMilli.target, current: r.cpuMilli.current, floor: Math.round(r.cpuMilli.current * 0.75), proposed: c.proposedCpuMilli, limit: r.cpuMilli.limit, allowed: a.safety.allowCpu }} />
                  </Panel>
                  <Panel title={L('메모리 제안값 계산', 'How the memory proposal is derived')} sub={L('최대 working set × 1.25, 1회 최대 25% 축소', 'Peak working set × 1.25, at most −25% per change')}>
                    <DecisionLine fmt={mem} d={{ usageLabel: L('최대', 'peak'), p95: c.stats.memMaxBytes, max: c.stats.memMaxBytes, headroom: 1.25, target: r.memoryBytes.target, current: r.memoryBytes.current, floor: Math.round(r.memoryBytes.current * 0.75), proposed: c.proposedMemBytes, limit: r.memoryBytes.limit, allowed: a.safety.allowMemory }} />
                  </Panel>
                </div>
                <table className="data stats">
                  <tbody>
                    <tr>
                      <th>{L('커버리지', 'Coverage')}</th><td>{pct(c.stats.coverage)} <span className="dim">({c.stats.cpuSamples}/{c.stats.expectedSamples})</span></td>
                      <th>{L('CPU 평균 · P95 · 최대', 'CPU avg · P95 · max')}</th><td>{cpu(c.stats.cpuAvgMilli)} · {cpu(c.stats.cpuP95Milli)} · {cpu(c.stats.cpuMaxMilli)}</td>
                      <th>{L('메모리 평균 · 최대', 'Memory avg · peak')}</th><td>{mem(c.stats.memAvgBytes)} · {mem(c.stats.memMaxBytes)}</td>
                    </tr>
                    <tr>
                      <th>{L('스로틀링', 'Throttled')}</th><td>{c.throttleRatio == null ? L('알 수 없음', 'unknown') : pct(c.throttleRatio, 1)}</td>
                      <th>{L('재시작', 'Restarts')}</th><td>{c.restartsInWindow ?? '?'}</td>
                      <th>OOMKill</th><td>{c.oomObserved ? L('관측됨', 'observed') : L('없음', 'none')}</td>
                    </tr>
                  </tbody>
                </table>
                {r.notes?.length ? <ul className="notes">{r.notes.map((n) => <li key={n}>{n}</li>)}</ul> : null}
              </div>
            )
          })}

          <h2 className="section-h">{L('안전 검사', 'Safety guard')}</h2>
          <section className="panel flush">
            <table className="data checks">
              <thead><tr><th style={{ width: 70 }}>{L('결과', 'Result')}</th><th style={{ width: 200 }}>{L('검사', 'Check')}</th><th>{L('근거', 'Evidence')}</th></tr></thead>
              <tbody>
                {a.safety.checks.map((k) => (
                  <tr key={k.name} className={k.passed ? '' : 'bad'}>
                    <td>{k.passed ? <span className="st ok">✓ {L('통과', 'pass')}</span> : <span className={`st ${k.blocks === 'all' ? 'crit' : 'warn'}`}>✕ {k.blocks === 'all' ? L('차단', 'block') : k.blocks}</span>}</td>
                    <td><b>{checkName(k.name)}</b></td>
                    <td className="dim">{k.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <section className={`action-bar ${a.safety.allowed ? 'ready' : ''}`}>
            <div>
              <b>{a.safety.allowed ? L('PR 생성 가능', 'Ready to propose') : L('이번 회차에는 PR 없음', 'No PR this round')}</b>
              <p>{a.safety.allowed
                ? L(`레플리카 ${a.workload.replicas}개 합계 CPU ${cpu(a.releaseCpuMilli)}, 메모리 ${mem(a.releaseMemBytes)}의 요청을 줄입니다. PR은 resources.requests만 바꾸고 limit은 그대로 둡니다. 리뷰어가 머지하면 Argo CD가 반영합니다.`,
                  `Releases ${cpu(a.releaseCpuMilli)} CPU and ${mem(a.releaseMemBytes)} of request across ${a.workload.replicas} replica(s). The PR edits only resources.requests; limits stay. A reviewer merges, Argo CD applies.`)
                : (a.safety.reasons ?? []).join(' · ') || L('바꿀 것이 없습니다.', 'Nothing to change.')}
                {a.openPr && <> {L('열린 PR', 'Open PR')} <a href={a.openPr.html_url} target="_blank" rel="noreferrer">#{a.openPr.number}</a>.</>}</p>
            </div>
            <button className="primary" disabled={!a.safety.allowed || busy} onClick={optimize}>
              {busy ? L('렌더링·검사 중…', 'Rendering & checking…') : L('PR 생성', 'Create PR')}
            </button>
          </section>
          {result && <div className={`alert ${result.ok ? 'ok' : 'crit'}`}>{result.text}{result.url && <> · <a href={result.url} target="_blank" rel="noreferrer">GitHub</a></>}</div>}
          <p className="dim back"><a href="#/workloads" onClick={(e) => { e.preventDefault(); go('workloads') }}>← {L('워크로드 목록', 'All workloads')}</a></p>
        </>
      )}
    </div>
  )
}

function SeriesTable({ s, fmt }: { s: { pod: string; points: { t: number; v: number }[] }[]; fmt: (v: number) => string }) {
  return (
    <table className="data">
      <thead><tr><th>{L('파드', 'Pod')}</th><th className="num">{L('샘플', 'Samples')}</th><th>{L('최소', 'Min')}</th><th>{L('최대', 'Max')}</th><th>{L('최근', 'Last')}</th></tr></thead>
      <tbody>{s.map((p) => { const v = p.points.map((x) => x.v); return <tr key={p.pod}><td><code>{p.pod}</code></td><td className="num">{v.length}</td><td>{fmt(Math.min(...v))}</td><td>{fmt(Math.max(...v))}</td><td>{fmt(v[v.length - 1])}</td></tr> })}</tbody>
    </table>
  )
}
