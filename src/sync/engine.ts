/**
 * Two-way sync between the local Dexie database and the cloud.
 *
 * Pull first: rows whose server synced_at is newer than the stored cursor are applied
 * locally; a row that is also dirty locally keeps whichever side has the newer
 * updated_at (last writer wins). Then push: tombstones are soft-deleted remotely and
 * rows still flagged dirty are upserted (clients → projects → entries). Pulling first
 * guarantees a stale local edit can never overwrite a newer server copy. Local numeric
 * ids never leave the device; relations are carried by the UUID `uid`.
 *
 * Pulled rows are applied in small batches, each in a short transaction on its own table, and the cursor is saved
 * as it goes. A first sync or "Pull everything again" brings thousands of rows: applied in one transaction they
 * blocked every read and write for minutes on a phone (the timer would not stop, an entry would not open), and
 * an app closed half-way started over from the beginning the next time.
 */
import { db, getSettings, SYNC_TABLES, updateSettings, type TimeTrackingDB } from '../db/schema'
import type { Client, IncomeCategory, OtherIncome, Project, SyncTable, TimeEntry, RatePeriod, UpworkTransaction, UpworkTxType } from '../db/types'
import { INCOME_CATEGORIES } from '../db/income'
import type { Remote, RemoteRow } from './remote'

type SyncedRow = Client | Project | TimeEntry | UpworkTransaction | OtherIncome

/** Rows applied per transaction: short enough that a tap waiting behind it is not noticed. */
export const APPLY_BATCH = 200

/** Let whatever queued up meanwhile (a tap, a screen reading its data) run before the next batch. */
const breathe = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/**
 * The cursor to store once `rows[0..end)` are applied, the rows being in `synced_at` order: the newest `synced_at`
 * all of whose rows are in. A bulk write gives many rows the same `synced_at`; a cursor in the middle of such a
 * group would skip the rest of it after an interruption, so the group counts only when complete.
 */
export function safeCursor(rows: { synced_at: string }[], end: number): string | undefined {
  if (end <= 0) return undefined
  const last = rows[end - 1].synced_at
  if (end >= rows.length || rows[end].synced_at !== last) return last
  for (let i = end - 2; i >= 0; i--) if (rows[i].synced_at !== last) return rows[i].synced_at
  return undefined
}

/**
 * The browser gave up on a transaction: "Transaction timed out due to inactivity" when the phone was locked or the
 * app left the screen in the middle of a batch, an abort when the page was frozen. Nothing of that batch was
 * written, so it can simply be applied again.
 */
export function wasInterrupted(err: unknown): boolean {
  const seen: unknown[] = []
  for (let e = err as { name?: string; message?: string; inner?: unknown } | undefined; e && !seen.includes(e); e = e.inner as typeof e) {
    seen.push(e)
    if (e.name === 'TimeoutError' || e.name === 'AbortError' || e.name === 'TransactionInactiveError') return true
    if (/timed out|inactiv|aborted/i.test(e.message ?? '')) return true
  }
  return false
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** A batch takes well under a second; one that has not come back by then never will (see `withTimeout`). */
export const BATCH_TIMEOUT_MS = 45_000

/**
 * `work`, or a TimeoutError once `ms` have passed. A database transaction the browser dropped while the app was
 * put away may never report back; waiting for it for ever would leave the sync running for ever.
 */
export function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error(`${what} timed out`), { name: 'TimeoutError' })), ms)
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err: unknown) => {
        clearTimeout(timer)
        reject(err as Error)
      },
    )
  })
}

export interface SyncResult {
  pushed: number
  deleted: number
  pulled: number
  at: string
}

const str = (v: unknown): string | undefined => (v == null || v === '' ? undefined : String(v))
const num = (v: unknown): number => (v == null ? 0 : Number(v))
const hm = (v: unknown): string => String(v ?? '00:00').slice(0, 5)

// ---------------------------------------------------------------- local → remote

function clientToRemote(c: Client) {
  return {
    id: c.uid!,
    name: c.name,
    default_rate: c.defaultRate,
    rates: c.rates && c.rates.length ? c.rates : null,
    currency: c.currency,
    email: c.email ?? null,
    business_name: c.businessName ?? null,
    registration_number: c.registrationNumber ?? null,
    vat_number: c.vatNumber ?? null,
    vat_applicable: c.vatApplicable ?? null,
    address: c.address ?? null,
    notes: c.notes ?? null,
    platform: c.platform ?? null,
    upwork_client_id: c.upworkClientId ?? null,
    archived: Boolean(c.archived),
    updated_at: c.updatedAt ?? new Date().toISOString(),
    deleted_at: null,
  }
}

function projectToRemote(p: Project, clientUid: string) {
  return {
    id: p.uid!,
    client_id: clientUid,
    name: p.name,
    upwork_contract_id: p.upwork?.contractId ?? null,
    upwork_type: p.upwork?.type ?? null,
    archived: Boolean(p.archived),
    updated_at: p.updatedAt ?? new Date().toISOString(),
    deleted_at: null,
  }
}

function entryToRemote(e: TimeEntry, clientUid: string, projectUid: string | null) {
  return {
    id: e.uid!,
    date: e.date,
    start_time: e.startTime,
    end_time: e.endTime,
    duration_min: e.durationMin,
    client_id: clientUid,
    project_id: projectUid,
    hourly_rate: e.hourlyRate,
    amount: e.amount,
    comments: e.comments ?? '',
    is_billed: e.isBilled,
    invoice_date: e.invoiceDate ?? null,
    invoice_ref: e.invoiceRef ?? null,
    billable: e.billable !== false,
    billed_start_time: e.billedStartTime ?? null,
    billed_end_time: e.billedEndTime ?? null,
    billed_min: e.billedMin ?? null,
    category: e.category ?? null,
    source: e.source,
    import_key: e.importKey ?? null,
    currency: e.currency ?? null,
    fee_amount: e.feeAmount ?? null,
    net_amount: e.netAmount ?? null,
    fx_rate: e.fxRate ?? null,
    net_amount_eur: e.netAmountEur ?? null,
    settlement: e.settlement ?? null,
    payout_id: e.payoutId ?? null,
    external_id: e.externalId ?? null,
    timeless: e.timeless ?? null,
    estimated_hours: e.estimatedHours ?? null,
    created_at: e.createdAt,
    updated_at: e.updatedAt,
    deleted_at: null,
  }
}

// ---------------------------------------------------------------- remote → local

function clientFromRemote(r: RemoteRow): Omit<Client, 'id'> {
  return {
    uid: r.id,
    name: String(r.name),
    defaultRate: num(r.default_rate),
    rates: ratePeriods(r.rates),
    currency: String(r.currency ?? 'EUR'),
    email: str(r.email),
    businessName: str(r.business_name),
    registrationNumber: str(r.registration_number),
    vatNumber: str(r.vat_number),
    vatApplicable: r.vat_applicable == null ? undefined : Boolean(r.vat_applicable),
    address: str(r.address),
    notes: str(r.notes),
    platform: r.platform === 'upwork' ? 'upwork' : undefined,
    upworkClientId: str(r.upwork_client_id),
    archived: Boolean(r.archived),
    updatedAt: r.updated_at,
    dirty: 0,
  }
}

/** Rate periods come back as JSON; keep only well-formed ones, sorted. */
function ratePeriods(v: unknown): RatePeriod[] | undefined {
  const raw = typeof v === 'string' ? (JSON.parse(v) as unknown) : v
  if (!Array.isArray(raw)) return undefined
  const list = raw
    .filter((p): p is { from: string; rate: unknown } => typeof p === 'object' && p !== null && typeof (p as { from?: unknown }).from === 'string')
    .map((p) => ({ from: p.from, rate: Number(p.rate) || 0 }))
    .sort((a, b) => a.from.localeCompare(b.from))
  return list.length ? list : undefined
}

function projectFromRemote(r: RemoteRow, clientId: number): Omit<Project, 'id'> {
  return {
    uid: r.id,
    clientId,
    name: String(r.name),
    upwork: r.upwork_contract_id ? { contractId: String(r.upwork_contract_id), type: r.upwork_type === 'fixed' ? 'fixed' : 'hourly' } : undefined,
    archived: Boolean(r.archived),
    updatedAt: r.updated_at,
    dirty: 0,
  }
}

function entryFromRemote(r: RemoteRow, clientId: number, projectId: number | undefined): Omit<TimeEntry, 'id'> {
  return {
    uid: r.id,
    date: String(r.date),
    startTime: hm(r.start_time),
    endTime: hm(r.end_time),
    durationMin: num(r.duration_min),
    clientId,
    projectId,
    hourlyRate: num(r.hourly_rate),
    amount: num(r.amount),
    comments: String(r.comments ?? ''),
    isBilled: Boolean(r.is_billed),
    invoiceDate: str(r.invoice_date),
    invoiceRef: str(r.invoice_ref),
    billable: r.billable === false ? false : undefined,
    billedStartTime: r.billed_start_time == null ? undefined : hm(r.billed_start_time),
    billedEndTime: r.billed_end_time == null ? undefined : hm(r.billed_end_time),
    billedMin: r.billed_min == null ? undefined : num(r.billed_min),
    category: str(r.category),
    source: (str(r.source) as TimeEntry['source']) ?? 'manual',
    importKey: str(r.import_key),
    currency: str(r.currency),
    feeAmount: optNum(r.fee_amount),
    netAmount: optNum(r.net_amount),
    fxRate: optNum(r.fx_rate),
    netAmountEur: optNum(r.net_amount_eur),
    settlement: r.settlement === 'actual' || r.settlement === 'estimated' ? r.settlement : undefined,
    payoutId: str(r.payout_id),
    externalId: str(r.external_id),
    timeless: r.timeless ? true : undefined,
    estimatedHours: r.estimated_hours ? true : undefined,
    createdAt: String(r.created_at ?? r.updated_at),
    updatedAt: r.updated_at,
    dirty: 0,
  }
}

function upworkTxToRemote(t: UpworkTransaction) {
  return {
    id: t.uid!,
    tx_id: t.txId,
    date: t.date,
    type: t.type,
    subtype: t.subtype,
    description: t.description,
    amount: t.amount,
    currency: t.currency,
    client_name: t.clientName ?? null,
    contract_id: t.contractId ?? null,
    term_id: t.termId ?? null,
    period_from: t.periodFrom ?? null,
    period_to: t.periodTo ?? null,
    hours: t.hours ?? null,
    rate: t.rate ?? null,
    fee_base: t.feeBase ?? null,
    fee_percent: t.feePercent ?? null,
    eur_amount: t.eurAmount ?? null,
    eur_date: t.eurDate ?? null,
    reversed: t.reversed ?? null,
    updated_at: t.updatedAt ?? new Date().toISOString(),
    deleted_at: null,
  }
}

function upworkTxFromRemote(r: RemoteRow): Omit<UpworkTransaction, 'id'> {
  return {
    uid: r.id,
    txId: String(r.tx_id),
    date: String(r.date),
    type: String(r.type) as UpworkTxType,
    subtype: String(r.subtype ?? ''),
    description: String(r.description ?? ''),
    amount: num(r.amount),
    currency: String(r.currency ?? 'USD'),
    clientName: str(r.client_name),
    contractId: str(r.contract_id),
    termId: str(r.term_id),
    periodFrom: str(r.period_from),
    periodTo: str(r.period_to),
    hours: optNum(r.hours),
    rate: optNum(r.rate),
    feeBase: optNum(r.fee_base),
    feePercent: optNum(r.fee_percent),
    eurAmount: optNum(r.eur_amount),
    eurDate: str(r.eur_date),
    reversed: r.reversed ? true : undefined,
    updatedAt: r.updated_at,
    dirty: 0,
  }
}

function optNum(v: unknown): number | undefined {
  return v == null ? undefined : num(v)
}

function incomeToRemote(o: OtherIncome) {
  return {
    id: o.uid!,
    date: o.date,
    category: o.category,
    amount: o.amount,
    currency: o.currency,
    source: o.source ?? null,
    notes: o.notes ?? '',
    source_category: o.sourceCategory ?? null,
    import_key: o.importKey ?? null,
    type: o.type ?? null,
    amount_override: o.amountOverride ?? null,
    excluded: o.excluded ?? null,
    created_at: o.createdAt,
    updated_at: o.updatedAt ?? new Date().toISOString(),
    deleted_at: null,
  }
}

function incomeFromRemote(r: RemoteRow): Omit<OtherIncome, 'id'> {
  const category = String(r.category) as IncomeCategory
  return {
    uid: r.id,
    date: String(r.date),
    category: category in INCOME_CATEGORIES ? category : 'other',
    amount: num(r.amount),
    currency: String(r.currency ?? 'EUR'),
    source: str(r.source),
    notes: String(r.notes ?? ''),
    sourceCategory: str(r.source_category),
    importKey: str(r.import_key),
    type: str(r.type),
    amountOverride: optNum(r.amount_override),
    excluded: r.excluded ? true : undefined,
    createdAt: String(r.created_at ?? r.updated_at),
    updatedAt: r.updated_at,
    dirty: 0,
  }
}

// ---------------------------------------------------------------- engine

export class SyncEngine {
  private readonly remote: Remote
  private readonly database: TimeTrackingDB
  /** Called with the number of rows received so far, as a long pull goes on. */
  private readonly onProgress?: (received: number) => void

  constructor(remote: Remote, database: TimeTrackingDB = db, onProgress?: (received: number) => void) {
    this.remote = remote
    this.database = database
    this.onProgress = onProgress
  }

  async run(): Promise<SyncResult> {
    const result: SyncResult = { pushed: 0, deleted: 0, pulled: 0, at: new Date().toISOString() }
    result.pulled = await this.pull()
    result.deleted = await this.pushDeletes()
    result.pushed = await this.pushChanges()
    const settings = await getSettings(this.database)
    await updateSettings({ sync: { ...settings.sync, cursors: settings.sync?.cursors ?? {}, lastSyncAt: result.at, lastError: undefined } }, this.database)
    return result
  }

  async pendingCount(): Promise<number> {
    const d = this.database
    const [a, b, c, u, o, t] = await Promise.all([
      d.clients.where('dirty').equals(1).count(),
      d.projects.where('dirty').equals(1).count(),
      d.entries.where('dirty').equals(1).count(),
      d.upworkTransactions.where('dirty').equals(1).count(),
      d.otherIncome.where('dirty').equals(1).count(),
      d.tombstones.count(),
    ])
    return a + b + c + u + o + t
  }

  private async pushDeletes(): Promise<number> {
    const tombstones = await this.database.tombstones.toArray()
    if (!tombstones.length) return 0
    // Children first so the server never sees a dangling reference window.
    for (const table of ['otherIncome', 'upworkTransactions', 'entries', 'projects', 'clients'] as SyncTable[]) {
      const ids = tombstones.filter((t) => t.table === table).map((t) => t.uid)
      if (ids.length) await this.remote.markDeleted(table, ids)
    }
    await this.database.tombstones.bulkDelete(tombstones.map((t) => t.id!))
    return tombstones.length
  }

  private async pushChanges(): Promise<number> {
    const d = this.database
    let pushed = 0
    const clients = await d.clients.where('dirty').equals(1).toArray()
    if (clients.length) {
      await this.remote.upsert('clients', clients.map(clientToRemote))
      await this.clearDirty('clients', clients.map((c) => c.id!))
      pushed += clients.length
    }
    const clientUid = new Map((await d.clients.toArray()).map((c) => [c.id!, c.uid!]))

    const projects = (await d.projects.where('dirty').equals(1).toArray()).filter((p) => clientUid.has(p.clientId))
    if (projects.length) {
      await this.remote.upsert('projects', projects.map((p) => projectToRemote(p, clientUid.get(p.clientId)!)))
      await this.clearDirty('projects', projects.map((p) => p.id!))
      pushed += projects.length
    }
    const projectUid = new Map((await d.projects.toArray()).map((p) => [p.id!, p.uid!]))

    const entries = (await d.entries.where('dirty').equals(1).toArray()).filter((e) => clientUid.has(e.clientId))
    if (entries.length) {
      await this.remote.upsert(
        'entries',
        entries.map((e) => entryToRemote(e, clientUid.get(e.clientId)!, e.projectId != null ? (projectUid.get(e.projectId) ?? null) : null)),
      )
      await this.clearDirty('entries', entries.map((e) => e.id!))
      pushed += entries.length
    }
    const txs = await d.upworkTransactions.where('dirty').equals(1).toArray()
    if (txs.length) {
      await this.remote.upsert('upworkTransactions', txs.map(upworkTxToRemote))
      await this.clearDirty('upworkTransactions', txs.map((t) => t.id!))
      pushed += txs.length
    }
    const income = await d.otherIncome.where('dirty').equals(1).toArray()
    if (income.length) {
      await this.remote.upsert('otherIncome', income.map(incomeToRemote))
      await this.clearDirty('otherIncome', income.map((o) => o.id!))
      pushed += income.length
    }
    return pushed
  }

  private async clearDirty(table: SyncTable, ids: number[]): Promise<void> {
    for (let i = 0; i < ids.length; i += APPLY_BATCH) {
      const batch = ids.slice(i, i + APPLY_BATCH)
      await this.database.remoteTransaction(() => this.database.table(table).where(':id').anyOf(batch).modify({ dirty: 0 }), [table])
    }
  }

  private async pull(): Promise<number> {
    let applied = 0
    let received = 0
    for (const table of SYNC_TABLES) {
      let saved = (await getSettings(this.database)).sync?.cursors?.[table] ?? ''
      // Page by page where the cloud offers it: each page is applied and remembered before the next is fetched.
      for (;;) {
        const page = this.remote.pullPage ? await this.remote.pullPage(table, saved || undefined) : { rows: await this.remote.pullSince(table, saved || undefined), done: true }
        // In synced_at order, so the cursor can follow the batches (a row edited while it was being pulled may
        // arrive out of place).
        const rows = page.rows.sort((a, b) => (a.synced_at < b.synced_at ? -1 : a.synced_at > b.synced_at ? 1 : 0))
        received += rows.length
        if (rows.length) this.onProgress?.(received)
        const before = saved
        for (let start = 0; start < rows.length; start += APPLY_BATCH) {
          const end = Math.min(start + APPLY_BATCH, rows.length)
          applied += await this.applyOrRetry(table, rows.slice(start, end))
          const reached = safeCursor(rows, end)
          if (reached && reached > saved) {
            saved = reached
            const settings = await getSettings(this.database)
            await updateSettings({ sync: { ...settings.sync, cursors: { ...settings.sync?.cursors, [table]: saved } } }, this.database)
          }
          if (end < rows.length) await breathe()
        }
        // A page that did not move the cursor would be asked for again and again.
        if (page.done || saved === before) break
        await breathe()
      }
    }
    return applied
  }

  /** A batch the browser interrupted is applied again, twice at most, before the sync gives up. */
  private async applyOrRetry(table: SyncTable, rows: RemoteRow[]): Promise<number> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await withTimeout(this.apply(table, rows), BATCH_TIMEOUT_MS, `Saving ${table}`)
      } catch (err) {
        if (attempt >= 3 || !wasInterrupted(err)) throw err
        await pause(300 * attempt)
      }
    }
  }

  /**
   * Apply one batch of pulled rows in a transaction on its own table that bypasses the dirty-tracking hooks.
   * Clients and projects are read before it, so entries being applied do not make those tables wait.
   */
  private async apply(table: SyncTable, rows: RemoteRow[]): Promise<number> {
    const d = this.database
    const clientIdByUid = new Map((await d.clients.toArray()).map((c) => [c.uid!, c.id!]))
    const projectIdByUid = table === 'entries' ? new Map((await d.projects.toArray()).map((p) => [p.uid!, p.id!])) : new Map<string, number>()
    return d.remoteTransaction(async () => {
      let n = 0
      // Rows deleted locally but not yet pushed must not be resurrected by the pull.
      const deletedLocally = new Set((await d.tombstones.where('table').equals(table).toArray()).map((t) => t.uid))
      // One read for the whole batch instead of one per row.
      const found = (await d.table(table).where('uid').anyOf(rows.map((r) => r.id)).toArray()) as SyncedRow[]
      const existingByUid = new Map(found.map((e) => [e.uid!, e]))
      // Entries, ledger rows and income are written together at the end of the batch (thousands of single writes
      // are what makes a first pull slow); clients and projects one by one, since later rows need their new ids.
      const bulk = table !== 'clients' && table !== 'projects'
      const puts: object[] = []
      const deletes: number[] = []
      for (const row of rows) {
        if (deletedLocally.has(row.id)) continue
        const existing = existingByUid.get(row.id)
        if (row.deleted_at) {
          if (existing) {
            if (bulk) deletes.push(existing.id!)
            else await d.table(table).delete(existing.id!)
            n++
          }
          continue
        }
        // Local unsynced edit that is newer than the server copy wins; it will be pushed next time.
        if (existing?.dirty === 1 && (existing.updatedAt ?? '') > row.updated_at) continue

        let mapped: Omit<Client, 'id'> | Omit<Project, 'id'> | Omit<TimeEntry, 'id'> | Omit<UpworkTransaction, 'id'> | Omit<OtherIncome, 'id'>
        if (table === 'clients') {
          mapped = clientFromRemote(row)
        } else if (table === 'upworkTransactions') {
          mapped = upworkTxFromRemote(row)
        } else if (table === 'otherIncome') {
          mapped = incomeFromRemote(row)
        } else if (table === 'projects') {
          const clientId = clientIdByUid.get(String(row.client_id))
          if (clientId == null) continue
          mapped = projectFromRemote(row, clientId)
        } else {
          const clientId = clientIdByUid.get(String(row.client_id))
          if (clientId == null) continue
          const projectId = row.project_id ? projectIdByUid.get(String(row.project_id)) : undefined
          mapped = entryFromRemote(row, clientId, projectId)
        }

        if (bulk) {
          puts.push(existing ? { ...mapped, id: existing.id } : mapped)
        } else if (existing) {
          await d.table(table).put({ ...mapped, id: existing.id })
        } else if (table === 'clients' && 'name' in mapped) {
          // Same client created on two devices before syncing: merge by name instead of failing on the unique index.
          const sameName = await d.clients.where('name').equalsIgnoreCase(mapped.name).first()
          if (sameName) {
            await d.clients.put({ ...sameName, ...mapped, id: sameName.id })
            clientIdByUid.set(row.id, sameName.id!)
          } else {
            const id = (await d.clients.add(mapped as Client)) as number
            clientIdByUid.set(row.id, id)
          }
        } else {
          const id = (await d.table(table).add(mapped)) as number
          if (table === 'projects') projectIdByUid.set(row.id, id)
        }
        n++
      }
      if (deletes.length) await d.table(table).bulkDelete(deletes)
      if (puts.length) await d.table(table).bulkPut(puts)
      return n
    }, [table, 'tombstones'])
  }
}
