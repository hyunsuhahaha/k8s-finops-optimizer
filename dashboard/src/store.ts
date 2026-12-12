import { useCallback, useEffect, useState } from 'react'
import { api } from './api'
import type { Config, Overview, PRStatus } from './api'

export interface Remote<T> { data?: T; err?: string; loading: boolean; at?: Date }

function useRemote<T>(fn: () => Promise<T>) {
  const [s, set] = useState<Remote<T>>({ loading: true })
  const reload = useCallback(() => {
    set((p) => ({ ...p, loading: true }))
    fn().then((data) => set({ data, loading: false, at: new Date() }))
      .catch((e: Error) => set((p) => ({ ...p, err: e.message, loading: false })))
  }, [fn])
  useEffect(reload, [reload])
  return [s, reload] as const
}

/** One shared fetch of each source system; pages read from here and the top bar refreshes all. */
export function useStore() {
  const [overview, reloadOverview] = useRemote<Overview>(api.overview)
  const [prs, reloadPrs] = useRemote<PRStatus[]>(api.prs)
  const [config] = useRemote<Config>(api.config)
  const reload = useCallback(() => { reloadOverview(); reloadPrs() }, [reloadOverview, reloadPrs])
  return { overview, prs, config, reload }
}

export type Store = ReturnType<typeof useStore>

export function useHashRoute(): [string[], (path: string) => void] {
  const parse = () => window.location.hash.replace(/^#\/?/, '').split('/').filter(Boolean)
  const [parts, setParts] = useState(parse)
  useEffect(() => {
    const on = () => { setParts(parse()); window.scrollTo(0, 0) }
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  return [parts, (p: string) => { window.location.hash = '/' + p }]
}
