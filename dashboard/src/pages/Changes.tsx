import { useState } from 'react'
import { api } from '../api'
import type { PRStatus } from '../api'
import { ago, cpu, mem, pct, span } from '../format'
import { L } from '../i18n'
import type { Store } from '../store'
import { LatencyDumbbell, Stepper } from '../viz/charts'
import type { StepState } from '../viz/charts'

// Fixed strings produced by the backend; anything unknown is shown as-is.
const ko: Record<string, string> = {
  Throughput: '처리량',
  'P95 latency vs before': 'P95 지연 (변경 전 대비)',
  'P95 latency SLO': 'P95 지연 SLO',
  'Error rate': '오류율',
  'No pod restarts': '파드 재시작 없음',
  'No OOMKill': 'OOMKill 없음',
  'CPU throttling (informational)': 'CPU 스로틀링 (참고용)',
  'live requests match PR and rollout complete': '클러스터 값이 PR과 일치하고 롤아웃 완료',
  'live requests differ from PR (superseded or not yet synced)': '클러스터 값이 PR과 다름 (이후 변경으로 대체됐거나 아직 동기화 전)',
  'Single-machine k3d results are noisy and do not prove safety for all production conditions.': '단일 머신 k3d 결과는 편차가 크며, 모든 운영 조건에서의 안전을 증명하지 않습니다.',
}
const tr = (s?: string): string | undefined => {
  if (!s) return s
  const c = /^First run failed \(P95 ([\d.]+) ms, errors ([\d.]+)%\); a second run (\S+) later (confirmed the failure|passed)[^.]*\. The table shows the second run\. (.*)$/.exec(s)
  if (c) {
    const head = c[4] === 'passed'
      ? `첫 측정은 실패(P95 ${c[1]}ms, 오류율 ${c[2]}%)했지만 ${c[3]} 뒤 재측정에서 통과해 일시적 현상으로 판단했습니다.`
      : `첫 측정 실패(P95 ${c[1]}ms, 오류율 ${c[2]}%) 후 ${c[3]} 뒤 재측정에서도 실패해 실패로 확정했습니다.`
    return L(`${head} 표는 재측정 결과입니다. ${tr(c[5]) ?? ''}`, s)
  }
  const m = /^Revert check: compared with the baseline measured before PR #(\d+)/.exec(s)
  if (m) return L(`원복 확인: PR #${m[1]} 전에 측정한 기준값(이 원복이 되돌리는 값)과 비교했습니다. 단일 머신 k3d 결과는 편차가 크며, 모든 운영 조건에서의 안전을 증명하지 않습니다.`, s)
  return L(ko[s] ?? s, s)
}

/** Recheck reasons come from the optimizer in English; translate the known shapes. */
const trReason = (s: string): string => {
  let m = /^(\S+) (CPU|memory): policy target is now (\S+) \((P95|max) ([^)]+)\); this PR sets (\S+)$/.exec(s)
  if (m) return L(`${m[1]} ${m[2] === 'CPU' ? 'CPU' : '메모리'}: 정책 목표가 이제 ${m[3]} (${m[4]} ${m[5]})인데 이 PR은 ${m[6]}로 낮춥니다`, s)
  m = /^(\S+): main changed since this PR \(main has (.+), the PR was made from (.+)\)$/.exec(s)
  if (m) return L(`${m[1]}: PR 이후 main 값이 바뀌었습니다 (main ${m[2]}, PR 기준 ${m[3]})`, s)
  m = /^Safety check failed now: (.+?) — (.*)$/.exec(s)
  if (m) return L(`안전 검사 실패: ${tr(m[1]) ?? m[1]} — ${m[2]}`, s)
  return s
}

const runs = (note?: string) => (note?.startsWith('First run failed') ? 2 : 1)

function lifecycle(s: PRStatus, all: PRStatus[]): { label: string; state: StepState; note?: string }[] {
  const merged = !!s.pr.merged_at
  const closed = s.pr.state === 'closed' && !merged
  const last = s.validations[s.validations.length - 1]?.result
  const revertedBy = all.find((x) => x.meta?.revertOf === s.pr.number)
  const auto = all.find((x) => x.pr.number === s.meta?.revertOf)?.autoRevertPr === s.pr.number
  if (s.meta?.kind === 'revert') {
    return [
      { label: auto ? L('자동 Revert PR', 'Auto revert PR') : L('Revert PR', 'Revert PR'), state: 'done' },
      { label: L('머지', 'Merged'), state: merged ? 'done' : closed ? 'fail' : 'wait' },
      { label: L('Argo CD 동기화', 'Argo CD synced'), state: s.argo?.sync === 'Synced' && merged ? 'done' : 'wait' },
      { label: L('원래 값 복원', 'Restored'), state: s.applied ? 'done' : merged ? 'wait' : 'skip', note: tr(s.appliedNote) },
      { label: s.running === 'validation' ? L('복구 검증 중…', 'Verifying recovery…') : L('복구 검증', 'Recovery verified'), state: last ? (last.passed ? 'done' : 'fail') : merged ? 'wait' : 'skip' },
    ]
  }
  return [
    { label: L('PR 생성', 'PR opened'), state: 'done' },
    { label: s.running === 'baseline' ? L('기준 측정 중…', 'Measuring baseline…') : L('기준 측정', 'Baseline'), state: s.baseline ? 'done' : s.running === 'baseline' ? 'wait' : 'skip' },
    ...(s.pr.state === 'open' && s.recheck
      ? [{ label: s.recheck.state === 'stale' ? L('근거 변경', 'Evidence changed') : L('근거 재확인', 'Evidence rechecked'), state: (s.recheck.state === 'stale' ? 'fail' : 'done') as StepState }]
      : []),
    { label: closed ? L('머지 없이 닫힘', 'Closed without merge') : L('리뷰·머지', 'Reviewed & merged'), state: merged ? 'done' : closed ? 'fail' : 'wait' },
    { label: L('Argo CD 반영', 'Argo CD applied'), state: merged && (s.applied || revertedBy) ? 'done' : merged ? 'wait' : 'skip', note: tr(s.appliedNote) },
    { label: s.running === 'validation' ? L('k6 검증 중…', 'Validating…') : L('k6 검증', 'k6 validated'), state: last ? (last.passed ? 'done' : 'fail') : merged ? 'wait' : 'skip' },
    ...(s.autoRevertPr ? [{ label: L(`자동 원복 PR #${s.autoRevertPr}`, `Auto revert PR #${s.autoRevertPr}`), state: 'done' as StepState }] : []),
    revertedBy && !revertedBy.pr.merged_at
      ? { label: L(`원복 대기 (#${revertedBy.pr.number})`, `Revert pending (#${revertedBy.pr.number})`), state: 'wait' }
      : { label: revertedBy ? L(`원복됨 (#${revertedBy.pr.number})`, `Reverted (#${revertedBy.pr.number})`) : L('유지', 'Kept'), state: revertedBy ? 'done' : merged && last?.passed ? 'done' : 'skip' },
  ]
}

export function Changes({ store }: { store: Store }) {
  const prs = store.prs.data
  const cfg = store.config.data
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>()
  const [busy, setBusy] = useState<number>()
  const revert = async (n: number) => {
    const reason = prompt(L('원복 사유 (PR 본문에 들어갑니다)', 'Reason for revert (goes into the PR body)'), L('최적화 후 성능 검증 실패', 'post-optimization validation failed'))
    if (!reason) return
    setBusy(n)
    try { const r = await api.revert(n, reason); setMsg({ ok: true, text: L(`Revert PR #${r.pr.number} 생성`, `Opened revert PR #${r.pr.number}`) }); store.reload() }
    catch (e) { setMsg({ ok: false, text: (e as Error).message }) } finally { setBusy(undefined) }
  }
  const stateText = (s: PRStatus) => s.pr.merged_at ? L('머지됨', 'merged') : s.pr.state === 'open' ? L('열림', 'open') : L('닫힘', 'closed')
  return (
    <div className="page">
      <div className="page-h">
        <h1>{L('변경 이력', 'Changes')}</h1>
        <p>{L('옵티마이저가 만든 모든 PR과 Argo CD 상태, 부하 테스트 결과입니다. DB 없이 GitHub, Argo CD, 클러스터에서 매번 다시 구성합니다.',
          'Every optimizer PR, its Argo CD state and its load-test evidence. Rebuilt from GitHub, Argo CD and the cluster on each load — there is no database.')}</p>
      </div>
      {msg && <div className={`alert ${msg.ok ? 'ok' : 'crit'}`}>{msg.text}</div>}
      {!prs ? <div className="sk sk-panel tall" /> : prs.length === 0 ? <div className="empty">{L('아직 옵티마이저 PR이 없습니다.', 'No optimizer PRs yet.')}</div> : (
        <div className="prlist">
          {prs.map((s) => {
            const merged = !!s.pr.merged_at
            const last = s.validations[s.validations.length - 1]
            const revertedBy = prs.find((x) => x.meta?.revertOf === s.pr.number)
            return (
              <article key={s.pr.number} className="pr">
                <header className="pr-h">
                  <span className={`st ${merged ? 'ok' : s.pr.state === 'open' ? 'info' : 'muted'}`}>{stateText(s)}</span>
                  <a href={s.pr.html_url} target="_blank" rel="noreferrer" className="pr-title">#{s.pr.number} {s.pr.title}</a>
                  <span className="pr-meta">
                    {ago(s.pr.created_at)}
                    {merged && <> · {L(`${span(s.pr.created_at, s.pr.merged_at!)} 후 머지`, `merged after ${span(s.pr.created_at, s.pr.merged_at!)}`)}</>}
                    {s.argo && <> · Argo CD {s.argo.sync}/{s.argo.health}</>}
                  </span>
                </header>
                <Stepper steps={lifecycle(s, prs)} />
                {s.meta && (
                  <table className="data diff">
                    <thead><tr><th>{L('컨테이너', 'Container')}</th><th>{L('항목', 'Resource')}</th><th>{L('변경 전', 'Before')}</th><th>{L('변경 후', 'After')}</th><th className="num">{L('변화', 'Change')}</th><th style={{ width: '30%' }} /></tr></thead>
                    <tbody>
                      {Object.entries(s.meta.containers).flatMap(([n, c]) => [
                        <DiffRow key={n + 'c'} name={n} label="CPU requests" before={c.before.CPUMilli} after={c.after.CPUMilli} fmt={cpu} />,
                        <DiffRow key={n + 'm'} name="" label="memory requests" before={c.before.MemBytes} after={c.after.MemBytes} fmt={mem} />,
                      ])}
                    </tbody>
                  </table>
                )}
                {s.applied === false && s.appliedNote && <p className="dim small">{tr(s.appliedNote)}</p>}
                {s.running && <p className="running-note">● {s.running === 'baseline' ? L('k6로 변경 전 기준값을 측정하고 있습니다 (옵티마이저 파드 안에서 실행).', 'Measuring the baseline with k6 (run inside the optimizer pod).') : L('k6로 변경 후 성능을 측정하고 있습니다.', 'Measuring after the change with k6.')}</p>}
                {s.baseline && !last && <p className="dim small">{L('기준값', 'Baseline')}: {s.baseline.cpuRequest} · {s.baseline.rateRps} rps · P95 {s.baseline.p95Ms.toFixed(1)}ms · {L('처리량', 'throughput')} {s.baseline.throughputRps.toFixed(1)} rps · {L('머지·반영 후 자동으로 같은 조건에서 비교합니다.', 'compared automatically under the same profile after merge and sync.')}</p>}
                {s.pr.state === 'open' && s.recheck?.state === 'stale' && (
                  <div className="alert crit">
                    ⚠ {L('재분석 결과 근거가 바뀌었습니다. 이대로 머지하지 마세요.', 'Re-analysis no longer supports this PR. Do not merge it as is.')}
                    <ul className="recheck-reasons">{(s.recheck.reasons ?? []).map((r) => <li key={r}>{trReason(r)}</li>)}</ul>
                    <span className="dim small">{L(`분석 구간 ${s.recheck.window ?? ''} · 옵티마이저는 PR을 닫거나 수정하지 않습니다.`, `window ${s.recheck.window ?? ''} · the optimizer never closes or edits PRs.`)}</span>
                  </div>
                )}
                {s.autoRevertPr && <div className="alert crit">↩ {L(`검증 실패로 옵티마이저가 Revert PR #${s.autoRevertPr}을 자동으로 열었습니다. 머지는 사람이 결정합니다.`, `Validation failed, so the optimizer opened revert PR #${s.autoRevertPr}. Merging it is a human decision.`)}</div>}
                {last && (
                  <div className="validation">
                    <div className="validation-h">
                      <b>{L('부하 테스트 검증', 'Load-test validation')}</b>
                      <span className="dim">{L(`${last.result.after.rateRps} rps · 각 ${last.result.after.duration} · ${runs(last.result.note)}회`, `${last.result.after.rateRps} rps · ${last.result.after.duration} each side · ${runs(last.result.note)} run(s)`)}</span>
                      <span className={`st ${last.result.passed ? 'ok' : 'crit'}`}>{last.result.passed ? `✓ ${L('통과', 'passed')}` : `✕ ${L('실패', 'failed')}`}</span>
                      <a href={last.url} target="_blank" rel="noreferrer" className="small">{L('PR 코멘트', 'PR comment')}</a>
                    </div>
                    <div className="validation-grid">
                      <LatencyDumbbell v={last.result} maxRatio={cfg?.validation.maxP95IncreaseRatio ?? 1.5} sloMs={cfg?.validation.maxP95Ms ?? 250} />
                      <table className="data">
                        <tbody>
                          <tr><td>{L('처리량', 'Throughput')}</td><td className="num">{last.result.before.throughputRps.toFixed(1)} → {last.result.after.throughputRps.toFixed(1)} rps</td></tr>
                          <tr><td>{L('오류율', 'Error rate')}</td><td className="num">{pct(last.result.before.errorRate, 2)} → {pct(last.result.after.errorRate, 2)}</td></tr>
                          {last.result.criteria.map((c) => (
                            <tr key={c.name} title={c.detail}><td>{tr(c.name)}</td><td className="num"><span className={`st ${c.passed ? 'ok' : 'crit'}`}>{c.passed ? '✓' : '✕'}</span></td></tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {last.result.note && <p className="dim small">{tr(last.result.note)}</p>}
                  </div>
                )}
                {merged && s.meta?.kind === 'optimize' && !revertedBy && (
                  <div className="pr-actions">
                    <button className={last && !last.result.passed ? 'primary danger' : ''} onClick={() => revert(s.pr.number)} disabled={busy === s.pr.number}>
                      {busy === s.pr.number ? L('생성 중…', 'Opening…') : L('Revert PR 생성', 'Create revert PR')}
                    </button>
                  </div>
                )}
              </article>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** One resource line: before/after numbers plus two thin bars on a shared scale. */
function DiffRow({ name, label, before, after, fmt }: { name: string; label: string; before: number; after: number; fmt: (v: number) => string }) {
  const max = Math.max(before, after) || 1
  const d = (after - before) / before
  return (
    <tr>
      <td>{name && <code>{name}</code>}</td>
      <td className="dim">{label}</td>
      <td>{fmt(before)}</td>
      <td><b>{fmt(after)}</b></td>
      <td className="num">{d > 0 ? '+' : ''}{(d * 100).toFixed(0)}%</td>
      <td>
        <div className="diffbars" title={`${fmt(before)} → ${fmt(after)}`}>
          <span className="before" style={{ width: `${(before / max) * 100}%` }} />
          <span className="after" style={{ width: `${(after / max) * 100}%` }} />
        </div>
      </td>
    </tr>
  )
}
