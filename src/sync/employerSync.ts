/**
 * The employer's report settings (company, employee, salary, and the EDS documents already created) follow the
 * owner to every device they are signed in on. They are one small record per account, not rows of a table, so they
 * do not go through the sync engine: the employer's report screen fetches them when it opens and sends them when
 * they are saved, as part of what the owner is doing there. The newer side wins as a whole, except the EDS
 * documents, which are joined, so no device creates a month's report a second time.
 *
 * Cloud table `employer_settings` (supabase/schema.sql): one row per user, readable only with their login. The
 * record holds a personal code and a salary; it is stored there because the owner asked for it.
 */
import { db, getSettings, updateSettings, type TimeTrackingDB } from '../db/schema'
import type { EmployerSettings } from '../lib/employerReport'
import { withTimeout } from './engine'
import { getSupabase } from './remote'

export interface EmployerRecord {
  data: EmployerSettings
  /** When that copy was last changed, ISO. */
  updatedAt: string
}

export interface EmployerRemote {
  get(): Promise<EmployerRecord | null>
  put(record: EmployerRecord): Promise<void>
}

type Documents = NonNullable<EmployerSettings['documents']>

const time = (iso: string | undefined) => (iso ? Date.parse(iso) || 0 : 0)

/**
 * Both devices' knowledge of the documents in EDS, month by month: the later note wins (a deletion is a note
 * too); notes of the same age or without a date, a submitted document over one that is not.
 */
export function joinDocuments(a: Documents | undefined, b: Documents | undefined): Documents | undefined {
  if (!a && !b) return undefined
  const out: Documents = { ...a }
  for (const [month, theirs] of Object.entries(b ?? {})) {
    const mine = out[month]
    if (!mine) out[month] = theirs
    else if (time(theirs.at) !== time(mine.at)) out[month] = time(theirs.at) > time(mine.at) ? theirs : mine
    else if (theirs.submitted && !mine.submitted) out[month] = theirs
  }
  return out
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

export interface Reconciled {
  /** What this device should hold now (undefined: nothing anywhere). */
  local?: EmployerSettings
  /** What to send to the cloud, when the cloud copy is behind. */
  push?: EmployerRecord
  outcome: 'pulled' | 'pushed' | 'same' | 'empty'
}

/**
 * Decide between this device's settings and the cloud's. Settings saved before they carried a date count as the
 * oldest, so a device that only has such a copy takes the cloud's; with no cloud copy they are sent.
 */
export function reconcile(local: EmployerSettings | undefined, remote: EmployerRecord | null, now: string): Reconciled {
  if (!local && !remote) return { outcome: 'empty' }
  if (!remote) {
    const stamped = { ...local!, updatedAt: local!.updatedAt ?? now }
    return { local: stamped, push: { data: stamped, updatedAt: stamped.updatedAt }, outcome: 'pushed' }
  }
  const remoteWins = !local || time(remote.updatedAt) > time(local.updatedAt)
  const localWins = !remoteWins && time(local!.updatedAt) > time(remote.updatedAt)
  const base = remoteWins ? remote.data : local!
  const documents = joinDocuments(local?.documents, remote.data.documents)
  // This device knows a document the cloud does not: the joined list is news for the cloud, whichever side won.
  const documentsNew = !same(documents, remote.data.documents)
  const updatedAt = documentsNew && !localWins ? now : remoteWins ? remote.updatedAt : (local!.updatedAt ?? now)
  const joined: EmployerSettings = { ...base, ...(documents ? { documents } : {}), updatedAt }
  const changedHere = !same(joined, local)
  if (localWins || documentsNew) return { local: joined, push: { data: joined, updatedAt }, outcome: remoteWins && changedHere ? 'pulled' : 'pushed' }
  return { local: joined, outcome: remoteWins && changedHere ? 'pulled' : 'same' }
}

/** Bring this device and the cloud to the same settings. Returns what happened. */
export async function syncEmployerSettings(remote: EmployerRemote, database: TimeTrackingDB = db, now: string = new Date().toISOString()): Promise<Reconciled['outcome']> {
  const cloud = await remote.get()
  const local = (await getSettings(database)).employerReport
  const result = reconcile(local, cloud, now)
  if (result.local && !same(result.local, local)) await updateSettings({ employerReport: result.local }, database)
  if (result.push) await remote.put(result.push)
  return result.outcome
}

const TABLE = 'employer_settings'

type SupabaseClient = import('@supabase/supabase-js').SupabaseClient

export class SupabaseEmployerRemote implements EmployerRemote {
  private readonly client: SupabaseClient
  private readonly userId: string

  constructor(client: SupabaseClient, userId: string) {
    this.client = client
    this.userId = userId
  }

  async get(): Promise<EmployerRecord | null> {
    const { data, error } = await this.client.from(TABLE).select('data, updated_at').eq('user_id', this.userId).maybeSingle()
    if (error) throw new Error(`${TABLE}: ${error.message}`)
    if (!data?.data) return null
    return { data: data.data as EmployerSettings, updatedAt: String(data.updated_at) }
  }

  async put(record: EmployerRecord): Promise<void> {
    const { error } = await this.client.from(TABLE).upsert({ user_id: this.userId, data: record.data, updated_at: record.updatedAt }, { onConflict: 'user_id' })
    if (error) throw new Error(`${TABLE}: ${error.message}`)
  }
}

export type EmployerSyncResult = { ok: true; outcome: Reconciled['outcome'] } | { ok: false; reason: 'signed-out' | 'failed'; error?: string }

/** Sync the settings with the account this device is signed in to. Never throws: the report works without it. */
export async function syncEmployerSettingsNow(): Promise<EmployerSyncResult> {
  try {
    const supabase = await getSupabase()
    if (!supabase) return { ok: false, reason: 'signed-out' }
    const { data } = await withTimeout(supabase.auth.getSession(), 15_000, 'Reading the sign-in')
    const userId = data.session?.user.id
    if (!userId) return { ok: false, reason: 'signed-out' }
    return { ok: true, outcome: await syncEmployerSettings(new SupabaseEmployerRemote(supabase, userId)) }
  } catch (err) {
    return { ok: false, reason: 'failed', error: err instanceof Error ? err.message : String(err) }
  }
}
