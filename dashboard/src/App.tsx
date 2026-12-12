import { useCallback, useEffect, useState } from 'react'
import { api, m, mi, pct } from './api'
import type { Analysis, Overview, PRStatus, TimeSeries } from './api'
import { Chart } from './Chart'

type View = { tab: 'overview' } | { tab: 'workload'; ns: string; name: string } | { tab: 'prs' }

function useLoad<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T>()
  const [err, setErr] = useState<string>()
  const [loading, setLoading] = useState(false)
  const reload = useCallback(() => {
    setLoading(true)
    fn().then((d) => { setData(d); setErr(undefined) }).catch((e) => setErr(String(e.message ?? e))).finally(() => setLoading(false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  useEffect(reload, [reload])
  return { data, err, loading, reload }
}

export default function App() {
  const [view, setView] = useState<View>({ tab: 'overview' })
  return (
    <div className="app">
      <header>
        <h1>FinOps Resource Optimizer</h1>
        <nav>
          <button className={view.tab === 'overview' || view.tab === 'workload' ? 'on' : ''} onClick={() => setView({ tab: 'overview' })}>Workloads</button>
          <button className={view.tab === 'prs' ? 'on' : ''} onClick={() => setView({ tab: 'prs' })}>Optimizations &amp; validation</button>
        </nav>
      </header>
      {view.tab === 'overview' && <OverviewView open={(ns, name) => setView({ tab: 'workload', ns, name })} />}
      {view.tab === 'workload' && <WorkloadView ns={view.ns} name={view.name} back={() => setView({ tab: 'overview' })} toPRs={() => setView({ tab: 'prs' })} />}
      {view.tab === 'prs' && <PRView />}
    </div>
  )
}

function DemoBanner({ on }: { on?: boolean }) {
  if (!on) return null
  return <div className="banner">Demo mode: short observation windows on a local k3d cluster. Measured data, but not representative of long-term production usage.</div>
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return <div className="tile"><div className="label">{label}</div><div className="value">{value}</div>{sub && <div className="sub">{sub}</div>}</div>
}

function Bar({ parts, total }: { parts: { v: number; cls: string; label: string }[]; total: number }) {
  return (
    <div className="bar" title={parts.map((p) => p.label).join(' · ')}>
      {parts.map((p) => <span key={p.cls} className={p.cls} style={{ width: `${Math.min(100, (p.v / total) * 100)}%` }} />)}
    </div>
  )
}

const statusClass: Record<string, string> = { Overprovisioned: 'warn', Underprovisioned: 'bad', RightSized: 'ok', InsufficientData: 'muted' }

function OverviewView({ open }: { open: (ns: string, name: string) => void }) {
  const { data: o, err, loading, reload } = useLoad<Overview>(api.overview, [])
  return (
    <main>
      <DemoBanner on={o?.demoMode} />
      <div className="toolbar"><button onClick={reload} disabled={loading}>{loading ? 'Analyzing…' : 'Re-analyze'}</button>{err && <span className="error">{err}</span>}</div>
      {o && (
        <>
          <section className="tiles">
            <Tile label="Nodes" value={String(o.nodes.length)} sub={`${m(o.allocatableCpuMilli)} / ${mi(o.allocatableMemBytes)} allocatable`} />
            <Tile label="CPU requested" value={m(o.requestedCpuMilli)} sub={`${pct(o.requestedCpuMilli / o.allocatableCpuMilli)} of allocatable · used ${o.usageCpuMilli == null ? 'unknown' : m(o.usageCpuMilli)}`} />
            <Tile label="Memory requested" value={mi(o.requestedMemBytes)} sub={`${pct(o.requestedMemBytes / o.allocatableMemBytes)} of allocatable · used ${o.usageMemBytes == null ? 'unknown' : mi(o.usageMemBytes)}`} />
            <Tile label="Releasable this round" value={`${m(o.releasableCpuMilli)} · ${mi(o.releasableMemBytes)}`} sub={`policy target total ${m(o.potentialCpuMilli)} · ${mi(o.potentialMemBytes)}`} />
            <Tile label="Blocked by safety" value={`${o.excludedBySafety} / ${o.workloads}`} sub={`${o.excludedKinds} system/stateful workloads not analysed`} />
          </section>
          <p className="note">Request reductions free schedulable capacity; they lower the bill only if nodes are removed. No cost figures are shown in the MVP.</p>

          <h2>Namespaces</h2>
          <table>
            <thead><tr><th>Namespace</th><th>CPU request / used</th><th></th><th>Memory request / used</th><th></th></tr></thead>
            <tbody>
              {[...o.namespaces].sort((a, b) => b.requestCpuMilli - a.requestCpuMilli).map((n) => (
                <tr key={n.namespace}>
                  <td>{n.namespace}</td>
                  <td>{m(n.requestCpuMilli)} / {n.usageCpuMilli == null ? '?' : m(n.usageCpuMilli)}</td>
                  <td className="w"><Bar total={Math.max(n.requestCpuMilli, n.usageCpuMilli ?? 0, 1)} parts={[{ v: n.requestCpuMilli, cls: 'req', label: 'request' }, { v: n.usageCpuMilli ?? 0, cls: 'use', label: 'used' }]} /></td>
                  <td>{mi(n.requestMemBytes)} / {n.usageMemBytes == null ? '?' : mi(n.usageMemBytes)}</td>
                  <td className="w"><Bar total={Math.max(n.requestMemBytes, n.usageMemBytes ?? 0, 1)} parts={[{ v: n.requestMemBytes, cls: 'req', label: 'request' }, { v: n.usageMemBytes ?? 0, cls: 'use', label: 'used' }]} /></td>
                </tr>
              ))}
            </tbody>
          </table>

          <h2>Deployments</h2>
          <table className="clickable">
            <thead><tr><th>Workload</th><th>Status</th><th>CPU request → proposed</th><th>Memory request → proposed</th><th>CPU P95</th><th>Mem peak</th><th>Coverage</th><th>Safety</th></tr></thead>
            <tbody>
              {o.analyses.map((a) => <WorkloadRow key={a.workload.namespace + a.workload.name} a={a} onClick={() => open(a.workload.namespace, a.workload.name)} />)}
            </tbody>
          </table>
        </>
      )}
    </main>
  )
}

function WorkloadRow({ a, onClick }: { a: Analysis; onClick: () => void }) {
  const c = a.containers[0]
  const failed = a.safety.checks.filter((k) => !k.passed)
  return (
    <tr onClick={onClick}>
      <td><b>{a.workload.name}</b><div className="sub">{a.workload.namespace} · {a.workload.replicas}× {a.managed ? '' : '· not registered'}</div></td>
      <td><span className={`pill ${statusClass[a.status]}`}>{a.status}</span></td>
      <td>{c && <>{m(c.recommendation.cpuMilli.current)} → <b>{m(c.proposedCpuMilli)}</b></>}</td>
      <td>{c && <>{mi(c.recommendation.memoryBytes.current)} → <b>{mi(c.proposedMemBytes)}</b></>}</td>
      <td>{c && m(c.stats.cpuP95Milli)}</td>
      <td>{c && mi(c.stats.memMaxBytes)}</td>
      <td>{c && pct(c.stats.coverage)}</td>
      <td>{a.safety.allowed ? <span className="pill ok">PR allowed</span> : <span className="pill muted" title={failed.map((k) => k.name).join(', ')}>{failed[0]?.name ?? 'no change'}</span>}</td>
    </tr>
  )
}

function WorkloadView({ ns, name, back, toPRs }: { ns: string; name: string; back: () => void; toPRs: () => void }) {
  const { data, err, loading, reload } = useLoad(() => api.workload(ns, name), [ns, name])
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string>()
  const a = data?.analysis
  const optimize = async () => {
    if (!a) return
    setBusy(true); setMsg(undefined)
    try {
      const r = await api.optimize(ns, name, a.gitRevision)
      setMsg(`Opened PR #${r.pr.number}`)
      reload()
    } catch (e) { setMsg(String((e as Error).message)) } finally { setBusy(false) }
  }
  return (
    <main>
      <div className="toolbar"><button onClick={back}>← All workloads</button><button onClick={reload} disabled={loading}>{loading ? 'Analyzing…' : 'Re-analyze'}</button>{err && <span className="error">{err}</span>}</div>
      {a && data && (
        <>
          <DemoBanner on={a.demoMode} />
          <h2>{a.workload.namespace}/{a.workload.name} <span className={`pill ${statusClass[a.status]}`}>{a.status}</span></h2>
          <p className="sub">
            Revision {a.workload.revision} (ReplicaSet {a.workload.currentReplicaSet}) · {a.workload.readyReplicas}/{a.workload.replicas} ready · QoS {a.workload.qosClass} ·
            window {new Date(a.windowStart).toLocaleString()} → {new Date(a.windowEnd).toLocaleTimeString()} · Git {a.gitRevision?.slice(0, 7) ?? 'n/a'}
          </p>
          {a.errors?.length ? <div className="error">{a.errors.join(' · ')}</div> : null}
          {a.containers.map((c) => {
            const ts: TimeSeries | undefined = data.series.find((s) => s.container === c.name)
            const r = c.recommendation
            return (
              <section key={c.name} className="container">
                <h3>Container <code>{c.name}</code> {c.valuesPath && <span className="sub">values path <code>{c.valuesPath}</code></span>}</h3>
                <div className="grid2">
                  <Chart title="CPU usage per pod (millicores)" fmt={m} series={ts?.cpuMilli ?? []}
                    lines={[{ label: 'request', value: r.cpuMilli.current, kind: 'request' }, { label: 'proposed', value: c.proposedCpuMilli, kind: 'target' }]} />
                  <Chart title="Memory working set per pod" fmt={mi} series={ts?.memoryBytes ?? []}
                    lines={[{ label: 'request', value: r.memoryBytes.current, kind: 'request' }, { label: 'proposed', value: c.proposedMemBytes, kind: 'target' }, ...(r.memoryBytes.limit ? [{ label: 'limit', value: r.memoryBytes.limit, kind: 'limit' as const }] : [])]} />
                </div>
                <table>
                  <thead><tr><th></th><th>Avg</th><th>P95</th><th>Max</th><th>Request</th><th>Policy target</th><th>This change</th><th>Limit (unchanged)</th></tr></thead>
                  <tbody>
                    <tr><td>CPU</td><td>{m(c.stats.cpuAvgMilli)}</td><td>{m(c.stats.cpuP95Milli)}</td><td>{m(c.stats.cpuMaxMilli)}</td><td>{m(r.cpuMilli.current)}</td><td>{m(r.cpuMilli.target)}</td><td><b>{m(c.proposedCpuMilli)}</b></td><td>{r.cpuMilli.limit ? m(r.cpuMilli.limit) : 'none'}</td></tr>
                    <tr><td>Memory</td><td>{mi(c.stats.memAvgBytes)}</td><td>—</td><td>{mi(c.stats.memMaxBytes)}</td><td>{mi(r.memoryBytes.current)}</td><td>{mi(r.memoryBytes.target)}</td><td><b>{mi(c.proposedMemBytes)}</b></td><td>{r.memoryBytes.limit ? mi(r.memoryBytes.limit) : 'none'}</td></tr>
                  </tbody>
                </table>
                <p className="sub">
                  Coverage {pct(c.stats.coverage)} ({c.stats.cpuSamples}/{c.stats.expectedSamples} CPU samples) · throttled {c.throttleRatio == null ? 'unknown' : pct(c.throttleRatio)} ·
                  restarts {c.restartsInWindow ?? 'unknown'} · OOMKilled {c.oomObserved ? 'observed' : 'not observed'}
                </p>
                {r.notes?.map((n) => <p key={n} className="note">{n}</p>)}
              </section>
            )
          })}
          <h3>Safety guard</h3>
          <ul className="checks">
            {a.safety.checks.map((k) => <li key={k.name} className={k.passed ? 'ok' : 'bad'}><b>{k.passed ? '✓' : '✕'} {k.name}</b> <span className="sub">{k.detail}{!k.passed && k.blocks ? ` (blocks ${k.blocks})` : ''}</span></li>)}
          </ul>
          <section className="action">
            <div>
              Releases <b>{m(a.releaseCpuMilli)}</b> CPU and <b>{mi(a.releaseMemBytes)}</b> memory of request allocation across {a.workload.replicas} replica(s).
              {a.openPr && <> Open PR: <a href={a.openPr.html_url} target="_blank">#{a.openPr.number}</a> (<a onClick={toPRs}>status</a>)</>}
            </div>
            <button className="primary" disabled={!a.safety.allowed || busy} onClick={optimize}>{busy ? 'Validating manifests…' : 'Create PR'}</button>
          </section>
          {msg && <p className="note">{msg}</p>}
        </>
      )}
    </main>
  )
}

function PRView() {
  const { data, err, loading, reload } = useLoad<PRStatus[]>(api.prs, [])
  const [msg, setMsg] = useState<string>()
  const revert = async (n: number) => {
    const reason = prompt('Reason for revert', 'post-optimization validation failed')
    if (!reason) return
    try { const r = await api.revert(n, reason); setMsg(`Opened revert PR #${r.pr.number}`); reload() } catch (e) { setMsg((e as Error).message) }
  }
  return (
    <main>
      <div className="toolbar"><button onClick={reload} disabled={loading}>{loading ? 'Loading…' : 'Refresh'}</button>{err && <span className="error">{err}</span>}{msg && <span className="note">{msg}</span>}</div>
      <p className="note">State is rebuilt from GitHub PRs, Argo CD Applications and the live cluster on every load; the optimizer keeps no database.</p>
      {data?.length === 0 && <div className="empty">No optimizer PRs yet.</div>}
      {data?.map((s) => {
        const merged = !!s.pr.merged_at
        const last = s.validations[s.validations.length - 1]?.result
        return (
          <section key={s.pr.number} className="pr">
            <div className="prhead">
              <a href={s.pr.html_url} target="_blank"><b>#{s.pr.number}</b> {s.pr.title}</a>
              <span className={`pill ${merged ? 'ok' : s.pr.state === 'open' ? 'warn' : 'muted'}`}>{merged ? 'merged' : s.pr.state}</span>
              {s.argo && <span className="pill muted">Argo {s.argo.sync} / {s.argo.health}</span>}
              {s.applied !== undefined && <span className={`pill ${s.applied ? 'ok' : 'muted'}`} title={s.appliedNote}>{s.applied ? 'applied' : s.appliedNote}</span>}
              {last && <span className={`pill ${last.passed ? 'ok' : 'bad'}`}>validation {last.passed ? 'passed' : 'failed'}</span>}
            </div>
            {s.meta && (
              <table className="diff">
                <thead><tr><th>Container</th><th>CPU request</th><th>Memory request</th></tr></thead>
                <tbody>
                  {Object.entries(s.meta.containers).map(([n, c]) => (
                    <tr key={n}><td><code>{n}</code></td><td><del>{m(c.before.CPUMilli)}</del> → <ins>{m(c.after.CPUMilli)}</ins></td><td><del>{mi(c.before.MemBytes)}</del> → <ins>{mi(c.after.MemBytes)}</ins></td></tr>
                  ))}
                </tbody>
              </table>
            )}
            {last && (
              <table>
                <thead><tr><th>Validation ({last.after.rateRps} rps, {last.after.duration})</th><th>Before ({last.before.cpuRequest}/{last.before.memRequest})</th><th>After ({last.after.cpuRequest}/{last.after.memRequest})</th></tr></thead>
                <tbody>
                  <tr><td>Throughput</td><td>{last.before.throughputRps.toFixed(1)} rps</td><td>{last.after.throughputRps.toFixed(1)} rps</td></tr>
                  <tr><td>P50 / P95 / P99</td><td>{last.before.p50Ms.toFixed(1)} / {last.before.p95Ms.toFixed(1)} / {last.before.p99Ms.toFixed(1)} ms</td><td>{last.after.p50Ms.toFixed(1)} / {last.after.p95Ms.toFixed(1)} / {last.after.p99Ms.toFixed(1)} ms</td></tr>
                  <tr><td>Error rate</td><td>{pct(last.before.errorRate)}</td><td>{pct(last.after.errorRate)}</td></tr>
                  {last.criteria.filter((c) => !c.passed).map((c) => <tr key={c.name} className="badrow"><td colSpan={3}>✕ {c.name}: {c.detail}</td></tr>)}
                </tbody>
              </table>
            )}
            {merged && s.meta?.kind === 'optimize' && last && !last.passed && <button className="primary" onClick={() => revert(s.pr.number)}>Create revert PR</button>}
          </section>
        )
      })}
    </main>
  )
}
