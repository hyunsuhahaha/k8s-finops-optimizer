import { useEffect, useState } from 'react'
import { useHashRoute, useStore } from './store'
import { Overview, Skeleton } from './pages/Overview'
import { WorkloadDetail, WorkloadList } from './pages/Workloads'
import { Changes } from './pages/Changes'
import { Policy } from './pages/Policy'
import { ago } from './format'
import { getLang, L, setLang } from './i18n'
import type { Lang } from './i18n'

type Theme = 'light' | 'dark'
function useTheme() {
  const [t, setT] = useState<Theme>(() => (localStorage.getItem('theme') as Theme) ??
    (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'))
  useEffect(() => { document.documentElement.dataset.theme = t; localStorage.setItem('theme', t) }, [t])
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
  const [, tick] = useState(0)
  useEffect(() => { const i = setInterval(() => tick((x) => x + 1), 15000); return () => clearInterval(i) }, [])
  const page = route[0] ?? 'overview'
  const loading = store.overview.loading || store.prs.loading
  const cfg = store.config.data
  const openPrs = store.prs.data?.filter((p) => p.pr.state === 'open').length ?? 0
  const nav = [
    { id: 'overview', label: L('개요', 'Overview') },
    { id: 'workloads', label: L('워크로드', 'Workloads'), count: store.overview.data?.analyses.length },
    { id: 'changes', label: L('변경 이력', 'Changes'), count: store.prs.data?.length, hot: openPrs },
    { id: 'policy', label: L('정책', 'Policy') },
  ]

  return (
    <div className="shell">
      <aside className="side">
        <div className="brand">
          <b>finops-optimizer</b>
          <small>{L('Kubernetes 리소스 요청 최적화', 'Kubernetes request rightsizing')}</small>
        </div>
        <nav>
          {nav.map((n) => (
            <a key={n.id} href={`#/${n.id}`} className={page === n.id ? 'on' : ''}>
              {n.label}
              {n.hot ? <span className="count hot">{L(`${n.hot} 열림`, `${n.hot} open`)}</span> : n.count != null ? <span className="count">{n.count}</span> : null}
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
              <button className={theme === 'light' ? 'on' : ''} onClick={() => setTheme('light')}>{L('라이트', 'Light')}</button>
              <button className={theme === 'dark' ? 'on' : ''} onClick={() => setTheme('dark')}>{L('다크', 'Dark')}</button>
            </div>
          </div>
        </header>
        {page === 'overview' && (store.overview.data ? <Overview store={store} go={go} /> : <Skeleton />)}
        {page === 'workloads' && !route[1] && (store.overview.data ? <WorkloadList store={store} go={go} /> : <Skeleton />)}
        {page === 'workloads' && route[1] && route[2] && <WorkloadDetail key={route.join('/')} ns={route[1]} name={route[2]} go={go} onChanged={store.reload} stamp={store.overview.at?.getTime()} />}
        {page === 'changes' && <Changes store={store} />}
        {page === 'policy' && <Policy store={store} />}
      </div>
    </div>
  )
}

function Sys({ label, ok }: { label: string; ok: boolean }) {
  return <div className={`sys-row ${ok ? 'ok' : ''}`}><i />{label}<span>{ok ? L('정상', 'ok') : '…'}</span></div>
}
