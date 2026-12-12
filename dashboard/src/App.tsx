import { useEffect, useMemo, useRef, useState } from 'react'
import { useHashRoute, useStore } from './store'
import type { Store } from './store'
import { Overview, Skeleton, statusText } from './pages/Overview'
import { WorkloadDetail, WorkloadList } from './pages/Workloads'
import { Changes } from './pages/Changes'
import { Policy } from './pages/Policy'
import { ago } from './format'
import { getLang, L, setLang } from './i18n'
import type { Lang } from './i18n'

type Theme = 'light' | 'dark'
function useTheme() {
  // Dark first; light is a deliberate choice that persists.
  const [t, setT] = useState<Theme>(() => (localStorage.getItem('theme') as Theme) ?? 'dark')
  // Set synchronously during render: child effects (the WebGL scene reads CSS tokens) run before ours.
  document.documentElement.dataset.theme = t
  useEffect(() => { localStorage.setItem('theme', t) }, [t])
  return [t, setT] as const
}

export default function App() {
  // Language lives in a module variable; bumping this state re-mounts the tree.
  const [lang, setLangState] = useState<Lang>(getLang())
  const switchLang = (l: Lang) => { setLang(l); setLangState(l) }
  return <Shell key={lang} lang={lang} setLang={switchLang} />
}

function Shell({ lang, setLang }: { lang: Lang; setLang: (l: Lang) => void }) {
  const store = useStore()
  const [route, go] = useHashRoute()
  const [theme, setTheme] = useTheme()
  const [palette, setPalette] = useState(false)
  const [, tick] = useState(0)
  useEffect(() => { const i = setInterval(() => tick((x) => x + 1), 15000); return () => clearInterval(i) }, [])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette((p) => !p) }
      const t = e.target as HTMLElement
      if (palette || e.ctrlKey || e.metaKey || e.altKey || t.closest('input, textarea')) return
      const map: Record<string, string> = { '1': 'overview', '2': 'workloads', '3': 'changes', '4': 'policy' }
      if (map[e.key]) go(map[e.key])
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [palette, go])
  const page = route[0] ?? 'overview'
  const loading = store.overview.loading || store.prs.loading
  const cfg = store.config.data
  const openPrs = store.prs.data?.filter((p) => p.pr.state === 'open').length ?? 0
  const nav = [
    { id: 'overview', key: '1', label: L('클러스터', 'Cluster') },
    { id: 'workloads', key: '2', label: L('워크로드', 'Workloads'), count: store.overview.data?.analyses.length },
    { id: 'changes', key: '3', label: L('변경 이력', 'Changes'), count: store.prs.data?.length, hot: openPrs },
    { id: 'policy', key: '4', label: L('정책 실험실', 'Policy lab') },
  ]

  return (
    <div className="shell">
      <aside className="side">
        <div className="brand">
          <b>finops-optimizer</b>
          <small>{L('Kubernetes 리소스 요청 최적화', 'Kubernetes request rightsizing')}</small>
        </div>
        <button className="cmdk" onClick={() => setPalette(true)}><span>{L('이동, 실행…', 'Go to, run…')}</span><kbd>Ctrl K</kbd></button>
        <nav>
          {nav.map((n) => (
            <a key={n.id} href={`#/${n.id}`} className={page === n.id ? 'on' : ''}>
              {n.label}
              {n.hot ? <span className="count hot">{L(`${n.hot} 열림`, `${n.hot} open`)}</span> : n.count != null ? <span className="count">{n.count}</span> : <kbd className="navkey">{n.key}</kbd>}
            </a>
          ))}
        </nav>
        <div className="side-foot">
          <div className="side-label">{L('연결 상태', 'Connections')}</div>
          <Sys label="Prometheus" ok={!!store.overview.data && !store.overview.err} />
          <Sys label="Kubernetes API" ok={!!store.overview.data} />
          <Sys label="GitHub" ok={!!store.prs.data && !store.prs.err} />
          <Sys label="Argo CD" ok={!!store.prs.data?.some((p) => p.argo && !p.argo.error)} />
          {cfg && <a className="repo" href={`https://github.com/${cfg.github.owner}/${cfg.github.repo}`} target="_blank" rel="noreferrer">{cfg.github.owner}/{cfg.github.repo}</a>}
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <div className="topbar-l">
            {cfg?.demoMode && <span className="demo" title={L('로컬 k3d 클러스터에서 짧은 관측 구간을 씁니다. 실측 데이터지만 장기 운영 사용량을 대표하지는 않습니다.', 'Short observation windows on a local k3d cluster. Measured data, not long-term production usage.')}>{L('데모 모드 (로컬 k3d)', 'Demo mode (local k3d)')}</span>}
            <span className="dim">{store.overview.at ? L(`${ago(store.overview.at.toISOString())} 분석`, `analysed ${ago(store.overview.at.toISOString())}`) : L('분석 중…', 'analysing…')}</span>
            {(store.overview.err || store.prs.err) && <span className="err">{store.overview.err ?? store.prs.err}</span>}
          </div>
          <div className="topbar-r">
            <button onClick={store.reload} disabled={loading}>{loading ? L('분석 중…', 'Analysing…') : L('다시 분석', 'Re-analyse')}</button>
            <div className="seg" aria-label={L('언어', 'Language')}>
              <button className={lang === 'ko' ? 'on' : ''} onClick={() => setLang('ko')}>한국어</button>
              <button className={lang === 'en' ? 'on' : ''} onClick={() => setLang('en')}>EN</button>
            </div>
            <div className="seg" aria-label={L('테마', 'Theme')}>
              <button className={theme === 'dark' ? 'on' : ''} onClick={() => setTheme('dark')}>{L('다크', 'Dark')}</button>
              <button className={theme === 'light' ? 'on' : ''} onClick={() => setTheme('light')}>{L('라이트', 'Light')}</button>
            </div>
          </div>
        </header>
        {page === 'overview' && (store.overview.data ? <Overview store={store} go={go} theme={theme} /> : <Skeleton />)}
        {page === 'workloads' && !route[1] && (store.overview.data ? <WorkloadList store={store} go={go} /> : <Skeleton />)}
        {page === 'workloads' && route[1] && route[2] && <WorkloadDetail key={route.join('/')} ns={route[1]} name={route[2]} go={go} onChanged={store.reload} stamp={store.overview.at?.getTime()} />}
        {page === 'changes' && <Changes store={store} />}
        {page === 'policy' && <Policy store={store} go={go} />}
      </div>
      {palette && <Palette store={store} go={go} close={() => setPalette(false)} actions={{
        reload: store.reload,
        theme: () => setTheme(theme === 'dark' ? 'light' : 'dark'),
        lang: () => setLang(lang === 'ko' ? 'en' : 'ko'),
      }} />}
    </div>
  )
}

interface Cmd { id: string; group: string; label: string; hint?: string; run: () => void }

function Palette({ store, go, close, actions }: { store: Store; go: (p: string) => void; close: () => void; actions: { reload: () => void; theme: () => void; lang: () => void } }) {
  const [q, setQ] = useState('')
  const [i, setI] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => input.current?.focus(), [])
  const all = useMemo<Cmd[]>(() => [
    { id: 'p-o', group: L('페이지', 'Pages'), label: L('클러스터 (3D)', 'Cluster (3D)'), hint: '1', run: () => go('overview') },
    { id: 'p-w', group: L('페이지', 'Pages'), label: L('워크로드', 'Workloads'), hint: '2', run: () => go('workloads') },
    { id: 'p-c', group: L('페이지', 'Pages'), label: L('변경 이력', 'Changes'), hint: '3', run: () => go('changes') },
    { id: 'p-p', group: L('페이지', 'Pages'), label: L('정책 실험실', 'Policy lab'), hint: '4', run: () => go('policy') },
    ...(store.overview.data?.analyses ?? []).map((a) => ({
      id: 'w-' + a.workload.namespace + a.workload.name, group: L('워크로드', 'Workloads'),
      label: a.workload.name, hint: `${a.workload.namespace} · ${statusText(a.status)}`,
      run: () => go(`workloads/${a.workload.namespace}/${a.workload.name}`),
    })),
    ...(store.prs.data ?? []).map((p) => ({ id: 'pr-' + p.pr.number, group: 'PR', label: `#${p.pr.number} ${p.pr.title}`, hint: p.pr.state, run: () => go('changes') })),
    { id: 'a-r', group: L('실행', 'Actions'), label: L('다시 분석', 'Re-analyse'), run: actions.reload },
    { id: 'a-t', group: L('실행', 'Actions'), label: L('테마 전환', 'Toggle theme'), run: actions.theme },
    { id: 'a-l', group: L('실행', 'Actions'), label: L('Switch to English', '한국어로 전환'), run: actions.lang },
  ], [store, go, actions])
  const list = all.filter((c) => (c.label + ' ' + (c.hint ?? '')).toLowerCase().includes(q.toLowerCase())).slice(0, 14)
  const run = (c?: Cmd) => { if (c) { close(); c.run() } }
  return (
    <div className="pal-bg" onMouseDown={close}>
      <div className="pal" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label={L('명령 팔레트', 'Command palette')}>
        <input ref={input} value={q} placeholder={L('워크로드, 페이지, PR, 명령 검색', 'Search workloads, pages, PRs, actions')}
          onChange={(e) => { setQ(e.target.value); setI(0) }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') close()
            if (e.key === 'ArrowDown') { e.preventDefault(); setI((x) => Math.min(list.length - 1, x + 1)) }
            if (e.key === 'ArrowUp') { e.preventDefault(); setI((x) => Math.max(0, x - 1)) }
            if (e.key === 'Enter') run(list[i])
          }} />
        <ul>
          {list.map((c, k) => (
            <li key={c.id} className={k === i ? 'on' : ''} onMouseEnter={() => setI(k)} onClick={() => run(c)}>
              {(k === 0 || list[k - 1].group !== c.group) && <div className="pal-g">{c.group}</div>}
              <div className="pal-row"><span>{c.label}</span>{c.hint && <small>{c.hint}</small>}</div>
            </li>
          ))}
          {!list.length && <li className="pal-empty">{L('결과 없음', 'No results')}</li>}
        </ul>
        <div className="pal-foot"><kbd>↑↓</kbd> {L('이동', 'move')} <kbd>Enter</kbd> {L('실행', 'run')} <kbd>Esc</kbd> {L('닫기', 'close')}</div>
      </div>
    </div>
  )
}

function Sys({ label, ok }: { label: string; ok: boolean }) {
  return <div className={`sys-row ${ok ? 'ok' : ''}`}><i />{label}<span>{ok ? L('정상', 'ok') : '…'}</span></div>
}
