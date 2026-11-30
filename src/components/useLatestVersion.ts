import { useEffect, useState } from 'react'
import { fetchLatestVersion, type AppVersion } from '../lib/version'

/** The deployed version, looked up once when the screen opens (null until known, or when offline). */
export function useLatestVersion(): [AppVersion | null, () => Promise<AppVersion | null>] {
  const [latest, setLatest] = useState<AppVersion | null>(null)
  const check = async () => {
    const v = await fetchLatestVersion()
    setLatest(v)
    return v
  }
  useEffect(() => {
    let cancelled = false
    void fetchLatestVersion().then((v) => {
      if (!cancelled) setLatest(v)
    })
    return () => {
      cancelled = true
    }
  }, [])
  return [latest, check]
}
