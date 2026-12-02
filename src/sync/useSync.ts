import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { db, getSettings, updateSettings } from '../db/schema'
import { useSettings } from '../db/hooks'
import { SyncEngine, withTimeout, type SyncResult } from './engine'
import { getSupabase, getSyncConfig, isBuiltInConfig, resetSupabaseClient, saveSyncConfig, SupabaseRemote, type SyncConfig } from './remote'
import { SyncContext } from './syncContext'

export interface SyncUser {
  email: string
}

export interface SyncStatus {
  configured: boolean
  builtIn: boolean
  config: SyncConfig | null
  user: SyncUser | null
  ready: boolean
  syncing: boolean
  /** Whether the sync also runs by itself on this device (see `Settings.autoSync`). */
  auto: boolean
  /** Rows received so far by the running sync (0 for the usual small one). */
  progress: number
  pending: number
  online: boolean
  lastSyncAt?: string
  lastError?: string
}

let inFlight: Promise<SyncResult | null> | null = null

/** Rows received by the sync that is running, for the status line; 0 when none runs. */
let received = 0
const progressListeners = new Set<() => void>()
function setReceived(n: number): void {
  received = n
  for (const listener of progressListeners) listener()
}
function subscribeProgress(listener: () => void): () => void {
  progressListeners.add(listener)
  return () => progressListeners.delete(listener)
}

/** Reading the stored sign-in normally takes milliseconds; when it hangs, the sync must not hang with it. */
const SESSION_TIMEOUT_MS = 15_000

/** Run one sync cycle if the app is configured and signed in; concurrent calls share one run. */
export async function syncNow(): Promise<SyncResult | null> {
  if (inFlight) return inFlight
  inFlight = (async () => {
    // Everything inside the try: a run that ends early must still clear `inFlight`, or every later sync would be
    // handed this finished one and never start.
    try {
      const supabase = await getSupabase()
      if (!supabase) return null
      const { data } = await withTimeout(supabase.auth.getSession(), SESSION_TIMEOUT_MS, 'Reading the sign-in')
      if (!data.session) return null
      const engine = new SyncEngine(new SupabaseRemote(supabase), db, setReceived)
      return await engine.run()
    } catch (err) {
      const settings = await getSettings()
      await updateSettings({ sync: { ...settings.sync, cursors: settings.sync?.cursors ?? {}, lastError: (err as Error).message } })
      throw err
    } finally {
      inFlight = null
      setReceived(0)
    }
  })()
  return inFlight
}

async function pendingCount(): Promise<number> {
  const [a, b, c, u, o, t] = await Promise.all([
    db.clients.where('dirty').equals(1).count(),
    db.projects.where('dirty').equals(1).count(),
    db.entries.where('dirty').equals(1).count(),
    db.upworkTransactions.where('dirty').equals(1).count(),
    db.otherIncome.where('dirty').equals(1).count(),
    db.tombstones.count(),
  ])
  return a + b + c + u + o + t
}

const AUTO_SYNC_DEBOUNCE_MS = 4000
const PERIODIC_SYNC_MS = 5 * 60_000
/** After a failed sync (a request that got no answer, a batch the browser dropped) try again by itself, twice. */
const RETRY_AFTER_FAILURE_MS = 20_000
const RETRIES_AFTER_FAILURE = 2
/** Do not hammer the server when the user flips between apps quickly. */
const FOREGROUND_SYNC_MIN_GAP_MS = 15_000

/**
 * The single sync controller. Mounted once by <SyncProvider> at the app root so automatic sync
 * (after sign-in, after local changes, when back online, when the app comes to the foreground,
 * and periodically) runs on every screen, not only while the Data screen is open.
 */
export function useSyncController() {
  const settings = useSettings()
  const [config, setConfig] = useState<SyncConfig | null>(() => getSyncConfig())
  const [user, setUser] = useState<SyncUser | null>(null)
  const [ready, setReady] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine))
  const pending = useLiveQuery(pendingCount, [], 0)
  // The owner starts the sync with "Sync now"; it runs by itself only where they switched that on.
  const auto = settings.autoSync === true
  const autoRef = useRef(auto)
  useEffect(() => {
    autoRef.current = auto
  }, [auto])
  const progress = useSyncExternalStore(subscribeProgress, () => received)
  const syncedForUser = useRef<string | null>(null)
  const failures = useRef(0)
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const runAgain = useRef<() => void>(() => {})

  // Track the auth session.
  useEffect(() => {
    let unsubscribe = () => {}
    let cancelled = false
    ;(async () => {
      const supabase = await getSupabase()
      if (!supabase || cancelled) {
        setReady(true)
        return
      }
      const { data } = await supabase.auth.getSession()
      if (cancelled) return
      setUser(data.session?.user.email ? { email: data.session.user.email } : null)
      setReady(true)
      const sub = supabase.auth.onAuthStateChange((_event, session) => {
        setUser(session?.user.email ? { email: session.user.email } : null)
      })
      unsubscribe = () => sub.data.subscription.unsubscribe()
    })()
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [config])

  useEffect(() => {
    const up = () => setOnline(true)
    const down = () => setOnline(false)
    window.addEventListener('online', up)
    window.addEventListener('offline', down)
    return () => {
      window.removeEventListener('online', up)
      window.removeEventListener('offline', down)
    }
  }, [])

  const run = useCallback(async (): Promise<SyncResult | null> => {
    setSyncing(true)
    clearTimeout(retryTimer.current)
    try {
      const result = await syncNow()
      failures.current = 0
      return result
    } catch (err) {
      // Most failures on a phone pass by themselves (no answer after the app was put away, a network change):
      // try again shortly instead of leaving the error on the screen until something else starts a sync.
      if (autoRef.current && failures.current++ < RETRIES_AFTER_FAILURE) retryTimer.current = setTimeout(() => runAgain.current(), RETRY_AFTER_FAILURE_MS)
      throw err
    } finally {
      setSyncing(false)
    }
  }, [])
  useEffect(() => {
    runAgain.current = () => void run().catch(() => {})
    return () => clearTimeout(retryTimer.current)
  }, [run])

  // Auto sync: once right after sign-in (or app start), and whenever local changes appear (debounced).
  useEffect(() => {
    if (!auto || !user || !online) return
    const first = syncedForUser.current !== user.email
    if (!first && pending === 0) return
    const t = setTimeout(() => {
      syncedForUser.current = user.email
      void run().catch(() => {})
    }, first ? 500 : AUTO_SYNC_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [auto, user, online, pending, run])

  // Periodic pull so that changes made on other devices show up while the app stays open.
  useEffect(() => {
    if (!auto || !user || !online) return
    const interval = setInterval(() => void run().catch(() => {}), PERIODIC_SYNC_MS)
    return () => clearInterval(interval)
  }, [auto, user, online, run])

  // Pull when the app returns to the foreground (phone unlocked, tab switched back).
  useEffect(() => {
    if (!auto || !user || !online) return
    let last = Date.now()
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      if (Date.now() - last < FOREGROUND_SYNC_MIN_GAP_MS) return
      last = Date.now()
      void run().catch(() => {})
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
    }
  }, [auto, user, online, run])

  /**
   * Something was just saved that should not wait for "Sync now" (a timer entry: the record of work done, made on
   * the phone): sync in the background. Does nothing when signed out or offline, and never fails the caller; what
   * could not be sent stays "waiting" for the next sync.
   */
  const syncSoon = useCallback(() => {
    if (user && online) void run().catch(() => {})
  }, [user, online, run])

  /** Forget the pull cursors and sync: every cloud row is applied again (local unsynced edits still win). */
  const pullAll = useCallback(async () => {
    const settings = await getSettings()
    await updateSettings({ sync: { ...settings.sync, cursors: {} } })
    return run()
  }, [run])

  const signIn = useCallback(async (email: string, password: string) => {
    const supabase = await getSupabase()
    if (!supabase) throw new Error('Cloud sync is not configured')
    const { error } = await supabase.auth.signInWithPassword({ email, password })
    if (error) throw new Error(error.message)
    // Signing in is asking for the data: fetch it once, also where the sync does not run by itself.
    void run().catch(() => {})
  }, [run])

  const signUp = useCallback(async (email: string, password: string) => {
    const supabase = await getSupabase()
    if (!supabase) throw new Error('Cloud sync is not configured')
    const { data, error } = await supabase.auth.signUp({ email, password })
    if (error) throw new Error(error.message)
    return Boolean(data.session) // false when e-mail confirmation is required first
  }, [])

  const signOut = useCallback(async () => {
    const supabase = await getSupabase()
    // This device only: the default scope would sign the other devices out as well.
    await supabase?.auth.signOut({ scope: 'local' })
    setUser(null)
  }, [])

  const configure = useCallback((next: SyncConfig | null) => {
    saveSyncConfig(next)
    resetSupabaseClient()
    setUser(null)
    setConfig(getSyncConfig())
  }, [])

  const status: SyncStatus = {
    configured: config != null,
    builtIn: isBuiltInConfig(),
    config,
    user,
    ready,
    syncing,
    auto,
    progress,
    pending,
    online,
    lastSyncAt: settings.sync?.lastSyncAt,
    lastError: settings.sync?.lastError,
  }
  return { ...status, syncNow: run, syncSoon, pullAll, signIn, signUp, signOut, configure }
}

export type SyncApi = ReturnType<typeof useSyncController>

/** Read the app-wide sync state and actions provided by <SyncProvider>. */
export function useSync(): SyncApi {
  const api = useContext(SyncContext)
  if (!api) throw new Error('useSync must be used inside <SyncProvider>')
  return api
}
