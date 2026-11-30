import Dexie, { type EntityTable, type Transaction } from 'dexie'
import type { Client, OtherIncome, Project, Settings, SyncTable, TimeEntry, Tombstone, UpworkTransaction } from './types'

export const SYNC_TABLES: readonly SyncTable[] = ['clients', 'projects', 'entries', 'upworkTransactions', 'otherIncome']

type SyncedRow = Client | Project | TimeEntry | UpworkTransaction | OtherIncome

export function newUid(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID()
  // Fallback for very old browsers: RFC 4122 v4 from Math.random.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })
}

/** Transactions started by the sync engine: their writes must not be marked as local changes. */
const REMOTE_TRANSACTIONS = new WeakSet<Transaction>()

/**
 * Local database (IndexedDB) – the app works fully offline.
 * Every synced record carries a stable `uid` and a `dirty` flag; hooks keep both
 * up to date so the sync engine can find what changed without diffing.
 */
export class TimeTrackingDB extends Dexie {
  entries!: EntityTable<TimeEntry, 'id'>
  clients!: EntityTable<Client, 'id'>
  projects!: EntityTable<Project, 'id'>
  settings!: EntityTable<Settings, 'id'>
  tombstones!: EntityTable<Tombstone, 'id'>
  upworkTransactions!: EntityTable<UpworkTransaction, 'id'>
  otherIncome!: EntityTable<OtherIncome, 'id'>

  constructor(name = 'time-tracking') {
    super(name)
    this.version(1).stores({
      entries: '++id, date, clientId, projectId, isBilled, invoiceDate, importKey, [clientId+isBilled]',
      clients: '++id, &name',
      projects: '++id, clientId, [clientId+name]',
      settings: 'id',
    })
    this.version(2)
      .stores({
        entries: '++id, &uid, dirty, date, clientId, projectId, isBilled, invoiceDate, importKey, [clientId+isBilled]',
        clients: '++id, &uid, dirty, &name',
        projects: '++id, &uid, dirty, clientId, [clientId+name]',
        settings: 'id',
        tombstones: '++id, table, uid',
      })
      .upgrade(async (tx) => {
        const now = new Date().toISOString()
        for (const table of ['clients', 'projects', 'entries'] as const) {
          await tx
            .table(table)
            .toCollection()
            .modify((r: Client | Project | TimeEntry) => {
              r.uid ??= newUid()
              r.dirty = 1
              r.updatedAt ??= (r as TimeEntry).createdAt ?? now
            })
        }
      })
    // v3: money columns on entries (currency, fee, net, EUR), platform fields, Upwork transactions.
    this.version(3)
      .stores({
        entries: '++id, &uid, dirty, date, clientId, projectId, isBilled, invoiceDate, importKey, externalId, source, [clientId+isBilled]',
        clients: '++id, &uid, dirty, &name',
        projects: '++id, &uid, dirty, clientId, [clientId+name]',
        settings: 'id',
        tombstones: '++id, table, uid',
        upworkTransactions: '++id, &uid, dirty, &txId, date, type, contractId',
      })
      .upgrade(async (tx) => {
        const clients = (await tx.table('clients').toArray()) as Client[]
        const currencyOf = new Map(clients.map((c) => [c.id!, c.currency || 'EUR']))
        await tx
          .table('entries')
          .toCollection()
          .modify((e: TimeEntry) => {
            if (e.currency) return
            const currency = currencyOf.get(e.clientId) ?? 'EUR'
            const money = settleDirect(e.amount, currency)
            Object.assign(e, money)
          })
      })
    // v4: other income (rent, investments, sales, benefits) next to the billed work.
    this.version(4).stores({
      entries: '++id, &uid, dirty, date, clientId, projectId, isBilled, invoiceDate, importKey, externalId, source, [clientId+isBilled]',
      clients: '++id, &uid, dirty, &name',
      projects: '++id, &uid, dirty, clientId, [clientId+name]',
      settings: 'id',
      tombstones: '++id, table, uid',
      upworkTransactions: '++id, &uid, dirty, &txId, date, type, contractId',
      otherIncome: '++id, &uid, dirty, date, category, importKey',
    })
    // v5: no index change. Other income rows gained the owner's columns (type, amount_override, excluded) and the
    // finance app's category; rows pulled by an older version lack them and the cursor is past them, so pull that
    // table again once.
    this.version(5)
      .stores({})
      .upgrade(async (tx) => {
        const settings = (await tx.table('settings').get('app')) as Settings | undefined
        if (settings) await tx.table('settings').put(withoutCursor(settings, 'otherIncome'))
      })

    for (const table of SYNC_TABLES) {
      const t = this.table(table)
      t.hook('creating', function (_key, obj: SyncedRow, tx) {
        if (!obj.uid) obj.uid = newUid()
        if (REMOTE_TRANSACTIONS.has(tx)) {
          obj.dirty ??= 0
        } else {
          obj.dirty = 1
          obj.updatedAt ??= new Date().toISOString()
        }
      })
      t.hook('updating', function (mods: Partial<SyncedRow>, _key, _obj, tx) {
        if (REMOTE_TRANSACTIONS.has(tx)) return undefined
        return { dirty: 1, updatedAt: mods.updatedAt ?? new Date().toISOString() }
      })
    }
  }

  /**
   * Run `fn` in a read-write transaction whose writes are not marked as local changes. A read-write transaction
   * makes everything else that touches its tables wait, so pass only the tables `fn` uses; without `tables` it
   * covers all of them.
   */
  async remoteTransaction<T>(fn: (tx: Transaction) => Promise<T>, tables?: (SyncTable | 'tombstones' | 'settings')[]): Promise<T> {
    const scope = tables ?? [...SYNC_TABLES, 'settings' as const, 'tombstones' as const]
    return this.transaction('rw', scope, async (tx) => {
      REMOTE_TRANSACTIONS.add(tx)
      return fn(tx)
    })
  }

  /** Delete a synced record and remember the deletion for the next push. */
  async deleteSynced(table: SyncTable, id: number): Promise<void> {
    await this.transaction('rw', [this.table(table), this.tombstones], async () => {
      const row = (await this.table(table).get(id)) as SyncedRow | undefined
      if (!row) return
      await this.table(table).delete(id)
      if (row.uid) await this.tombstones.add({ table, uid: row.uid })
    })
  }
}

/** The settings without the pull cursor of one table, so the next sync applies all of that table's cloud rows again. */
export function withoutCursor(settings: Settings, table: SyncTable): Settings {
  const cursors = { ...settings.sync?.cursors }
  if (!(table in cursors)) return settings
  delete cursors[table]
  return { ...settings, sync: { ...settings.sync, cursors } }
}

/** Money columns for work billed directly (no platform): fee 0, net = gross, EUR at rate 1 when the currency is EUR. */
export function settleDirect(amount: number, currency: string): Pick<TimeEntry, 'currency' | 'feeAmount' | 'netAmount' | 'fxRate' | 'netAmountEur' | 'settlement'> {
  const eur = currency === 'EUR'
  return {
    currency,
    feeAmount: 0,
    netAmount: amount,
    fxRate: eur ? 1 : undefined,
    netAmountEur: eur ? amount : undefined,
    settlement: eur ? 'actual' : 'estimated',
  }
}

export const db = new TimeTrackingDB()

export const DEFAULT_SETTINGS: Settings = {
  id: 'app',
  defaultCurrency: 'EUR',
  roundingMode: 'billing',
}

export async function getSettings(database: TimeTrackingDB = db): Promise<Settings> {
  const s = await database.settings.get('app')
  return s ?? DEFAULT_SETTINGS
}

export async function updateSettings(
  patch: Partial<Settings>,
  database: TimeTrackingDB = db,
): Promise<Settings> {
  // Read and write in one transaction: the sync saves its cursors here while the owner starts or stops the timer,
  // and two interleaved read-then-write updates would drop one of the changes.
  return database.transaction('rw', database.settings, async () => {
    const current = await getSettings(database)
    const next = { ...current, ...patch, id: 'app' as const }
    await database.settings.put(next)
    return next
  })
}
