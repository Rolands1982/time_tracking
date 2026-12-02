import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TimeTrackingDB, getSettings } from '../../src/db/schema'
import { addEntry, deleteEntry, findOrCreateClient, findOrCreateProject, setBilled, startTimer, updateEntry } from '../../src/db/repo'
import { APPLY_BATCH, safeCursor, SyncEngine, wasInterrupted, withTimeout } from '../../src/sync/engine'
import { fetchWithTimeout, remoteTable, SupabaseRemote, type Remote, type RemoteRow } from '../../src/sync/remote'
import type { SyncTable } from '../../src/db/types'
import { createBackup, restoreBackup } from '../../src/lib/backup'
import { findDuplicates, removeDuplicates } from '../../src/db/repo'

/** In-memory stand-in for the Supabase tables, including the server-side synced_at stamp. */
class MemoryRemote implements Remote {
  tables: Record<SyncTable, Map<string, RemoteRow>> = { clients: new Map(), projects: new Map(), entries: new Map(), upworkTransactions: new Map(), otherIncome: new Map() }
  clock = 0
  calls: string[] = []
  private stamp() {
    this.clock++
    return new Date(Date.UTC(2030, 0, 1, 0, 0, this.clock)).toISOString()
  }
  async upsert(table: SyncTable, rows: Record<string, unknown>[]) {
    this.calls.push(`upsert:${table}:${rows.length}`)
    for (const r of rows) {
      const existing = this.tables[table].get(String(r.id))
      this.tables[table].set(String(r.id), { ...existing, ...r, synced_at: this.stamp() } as RemoteRow)
    }
  }
  async markDeleted(table: SyncTable, ids: string[]) {
    this.calls.push(`delete:${table}:${ids.length}`)
    for (const id of ids) {
      const row = this.tables[table].get(id)
      if (row) this.tables[table].set(id, { ...row, deleted_at: this.stamp(), synced_at: this.stamp() })
    }
  }
  async pullSince(table: SyncTable, cursor: string | undefined) {
    return [...this.tables[table].values()].filter((r) => !cursor || r.synced_at > cursor).sort((a, b) => a.synced_at.localeCompare(b.synced_at))
  }
  /** Simulate an edit made on the server / by another device. */
  edit(table: SyncTable, id: string, patch: Record<string, unknown>) {
    const row = this.tables[table].get(id)!
    this.tables[table].set(id, { ...row, ...patch, synced_at: this.stamp() })
  }
}

let n = 0
let remote: MemoryRemote
let a: TimeTrackingDB
let b: TimeTrackingDB
beforeEach(() => {
  n++
  remote = new MemoryRemote()
  a = new TimeTrackingDB(`sync-a-${n}`)
  b = new TimeTrackingDB(`sync-b-${n}`)
})

async function seed(dbx: TimeTrackingDB) {
  const client = await findOrCreateClient('Acme', { defaultRate: 50 }, dbx)
  const project = await findOrCreateProject(client.id!, 'Web', {}, dbx)
  const id = await addEntry({ date: '2026-10-20', startTime: '09:00', endTime: '10:30', clientId: client.id!, projectId: project.id, hourlyRate: 50, comments: 'first', isBilled: false }, dbx)
  return { client, project, id }
}

describe('a large pull', () => {
  /** Device a with one client and `count` entries, pushed to the cloud. */
  async function cloudWith(count: number) {
    const { client } = await seed(a)
    for (let i = 1; i < count; i++) {
      await addEntry({ date: '2026-10-21', startTime: '09:00', endTime: '09:30', clientId: client.id!, hourlyRate: 50, comments: `row ${i}`, isBilled: false }, a)
    }
    await new SyncEngine(remote, a).run()
  }
  /** The app is closed (the transaction dies) while the given batch of entries is being applied. */
  function closeAppAtBatch(database: TimeTrackingDB, batch: number) {
    const original = database.remoteTransaction.bind(database)
    let seen = 0
    database.remoteTransaction = ((fn: never, tables?: string[]) => {
      if (tables?.includes('entries') && ++seen === batch) return Promise.reject(new Error('app closed'))
      return original(fn, tables as never)
    }) as never
    return () => {
      database.remoteTransaction = original
    }
  }
  const pulls = () => {
    const log: string[] = []
    const original = remote.pullSince.bind(remote)
    remote.pullSince = async (table, cursor) => {
      const rows = await original(table, cursor)
      log.push(`${table}:${rows.length}`)
      return rows
    }
    return log
  }

  it('says which cursor is safe after a batch', () => {
    const rows = ['t1', 't2', 't2', 't2', 't3'].map((synced_at) => ({ synced_at }))
    expect(safeCursor(rows, 0)).toBeUndefined()
    expect(safeCursor(rows, 1)).toBe('t1')
    expect(safeCursor(rows, 2)).toBe('t1') // t2 continues after the batch: not complete yet
    expect(safeCursor(rows, 3)).toBe('t1')
    expect(safeCursor(rows, 4)).toBe('t2')
    expect(safeCursor(rows, 5)).toBe('t3')
    expect(safeCursor([{ synced_at: 't2' }, { synced_at: 't2' }], 1)).toBeUndefined()
  })

  it('is applied in batches and continues where it stopped when the app is closed half-way', async () => {
    const total = APPLY_BATCH * 2 + 50
    await cloudWith(total)
    const log = pulls()

    const reopen = closeAppAtBatch(b, 3)
    await expect(new SyncEngine(remote, b).run()).rejects.toThrow('app closed')
    reopen()
    expect(await b.entries.count()).toBe(APPLY_BATCH * 2)
    const sorted = [...remote.tables.entries.values()].sort((x, y) => x.synced_at.localeCompare(y.synced_at))
    expect((await getSettings(b)).sync?.cursors?.entries).toBe(sorted[APPLY_BATCH * 2 - 1].synced_at)

    await new SyncEngine(remote, b).run()
    expect(await b.entries.count()).toBe(total)
    expect(await b.entries.where('dirty').equals(1).count()).toBe(0)
    // The second run only asked for what was missing.
    expect(log.filter((l) => l.startsWith('entries'))).toEqual([`entries:${total}`, 'entries:50'])
  })

  it('does not skip the rest of a bulk write (one synced_at for many rows) after an interruption', async () => {
    const total = APPLY_BATCH * 2 + 50
    await cloudWith(total)
    for (const [id, row] of remote.tables.entries) remote.tables.entries.set(id, { ...row, synced_at: '2031-01-01T00:00:00.000Z' })

    const reopen = closeAppAtBatch(b, 3)
    await expect(new SyncEngine(remote, b).run()).rejects.toThrow('app closed')
    reopen()
    // Two batches are in, but the group is not complete: the cursor has not moved into it.
    expect(await b.entries.count()).toBe(APPLY_BATCH * 2)
    expect((await getSettings(b)).sync?.cursors?.entries).toBeUndefined()

    await new SyncEngine(remote, b).run()
    expect(await b.entries.count()).toBe(total)
    expect((await getSettings(b)).sync?.cursors?.entries).toBe('2031-01-01T00:00:00.000Z')
  })

  it('applies a batch again when the browser interrupted it', async () => {
    const total = APPLY_BATCH * 2 + 50
    await cloudWith(total)
    // What the browser reports when the phone is locked in the middle of a transaction.
    const timeout = Object.assign(new Error('Transaction timed out due to inactivity.'), { name: 'TimeoutError' })
    const original = b.remoteTransaction.bind(b)
    let seen = 0
    b.remoteTransaction = ((fn: never, tables?: string[]) => {
      if (tables?.includes('entries') && ++seen === 2) return Promise.reject(timeout)
      return original(fn, tables as never)
    }) as never
    await new SyncEngine(remote, b).run()
    expect(await b.entries.count()).toBe(total)
    expect((await getSettings(b)).sync?.lastError).toBeUndefined()

    expect(wasInterrupted(timeout)).toBe(true)
    expect(wasInterrupted({ name: 'AbortError', message: '', inner: null })).toBe(true)
    expect(wasInterrupted({ name: 'DexieError', message: 'x', inner: timeout })).toBe(true)
    expect(wasInterrupted(new Error('entries: permission denied'))).toBe(false)
    expect(wasInterrupted(undefined)).toBe(false)
  })

  it('lets the timer start and an entry be saved while it runs, and keeps both', async () => {
    await cloudWith(APPLY_BATCH * 2 + 50)
    const local = await findOrCreateClient('Local', { defaultRate: 40 }, b)
    const sync = new SyncEngine(remote, b).run()
    await startTimer({ clientId: local.id!, comments: 'started during the pull' }, b)
    const id = await addEntry({ date: '2026-10-22', startTime: '10:00', endTime: '11:00', clientId: local.id!, hourlyRate: 40, comments: 'saved during the pull', isBilled: false }, b)
    await sync
    const settings = await getSettings(b)
    expect(settings.runningTimer).toMatchObject({ comments: 'started during the pull' })
    expect(settings.sync?.cursors?.entries).toBeDefined()
    expect((await b.entries.get(id))!.comments).toBe('saved during the pull')
    expect(await b.entries.count()).toBe(APPLY_BATCH * 2 + 50 + 1)
  })
})

describe('a pull taken page by page', () => {
  /** The cloud handing out `size` rows at a time (whole synced_at groups), as the real one does with 1000. */
  class PagedRemote extends MemoryRemote {
    asked: string[] = []
    failAt = 0
    constructor(private readonly size: number) {
      super()
    }
    async pullPage(table: SyncTable, cursor: string | undefined) {
      const all = await this.pullSince(table, cursor)
      let end = Math.min(this.size, all.length)
      while (end < all.length && all[end].synced_at === all[end - 1].synced_at) end++
      this.asked.push(`${table}:${cursor ? 'from cursor' : 'from start'}:${end}`)
      if (this.asked.filter((x) => x.startsWith('entries')).length === this.failAt && table === 'entries') throw new Error('entries: no answer')
      return { rows: all.slice(0, end), done: end >= all.length }
    }
  }

  async function cloud(count: number, size: number) {
    const paged = new PagedRemote(size)
    const { client } = await seed(a)
    for (let i = 1; i < count; i++) {
      await addEntry({ date: '2026-10-21', startTime: '09:00', endTime: '09:30', clientId: client.id!, hourlyRate: 50, comments: `row ${i}`, isBilled: false }, a)
    }
    await new SyncEngine(paged, a).run()
    paged.asked = []
    return paged
  }

  it('applies and remembers each page before fetching the next, and reports how far it is', async () => {
    const paged = await cloud(250, 100)
    const progress: number[] = []
    const r = await new SyncEngine(paged, b, (n) => progress.push(n)).run()
    expect(r.pulled).toBe(1 + 1 + 250)
    expect(await b.entries.count()).toBe(250)
    expect(paged.asked.filter((x) => x.startsWith('entries'))).toEqual(['entries:from start:100', 'entries:from cursor:100', 'entries:from cursor:50'])
    expect(progress).toEqual([1, 2, 102, 202, 252]) // client, project, then the three pages of entries
  })

  it('keeps the pages it has when a later one gets no answer, and goes on from there', async () => {
    const paged = await cloud(250, 100)
    paged.failAt = 3
    await expect(new SyncEngine(paged, b).run()).rejects.toThrow('no answer')
    expect(await b.entries.count()).toBe(200)

    paged.failAt = 0
    paged.asked = []
    await new SyncEngine(paged, b).run()
    expect(await b.entries.count()).toBe(250)
    expect(paged.asked.filter((x) => x.startsWith('entries'))).toEqual(['entries:from cursor:50'])
  })

  it('does not ask for the same page for ever when the cursor cannot move', async () => {
    const paged = await cloud(30, 10)
    // A cloud that never says it is done and keeps returning rows the device already has.
    paged.pullPage = async (table) => {
      paged.asked.push(table)
      return { rows: [], done: false }
    }
    await new SyncEngine(paged, b).run()
    expect(paged.asked.filter((x) => x === 'entries')).toHaveLength(1)
  })
})

describe('time limits', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('gives up on a request that gets no answer', async () => {
    // A request left hanging, as on a phone whose network changed: it only ends when it is aborted.
    vi.stubGlobal('fetch', (_input: unknown, init?: RequestInit) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))))
    await expect(fetchWithTimeout('https://example.test/rows', {}, 20)).rejects.toMatchObject({ name: 'TimeoutError' })
  })

  it('leaves an answered request alone and still honours the caller\'s own abort', async () => {
    vi.stubGlobal('fetch', async () => new Response('ok'))
    expect(await (await fetchWithTimeout('https://example.test/rows', {}, 20)).text()).toBe('ok')

    vi.stubGlobal('fetch', (_input: unknown, init?: RequestInit) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))))
    const caller = new AbortController()
    const pending = fetchWithTimeout('https://example.test/rows', { signal: caller.signal }, 5_000)
    caller.abort(new Error('caller left'))
    await expect(pending).rejects.toThrow('caller left')
  })

  it('stops waiting for work that never comes back, as an interruption the sync retries', async () => {
    const never = new Promise<number>(() => {})
    const err = await withTimeout(never, 20, 'Saving entries').catch((e: Error) => e)
    expect(err).toMatchObject({ name: 'TimeoutError', message: 'Saving entries timed out' })
    expect(wasInterrupted(err)).toBe(true)
    expect(await withTimeout(Promise.resolve(7), 20, 'x')).toBe(7)
    await expect(withTimeout(Promise.reject(new Error('real failure')), 20, 'x')).rejects.toThrow('real failure')
  })
})

describe('local change tracking', () => {
  it('assigns uids and marks new and edited rows dirty, but not rows written by sync', async () => {
    const { id } = await seed(a)
    const e = (await a.entries.get(id))!
    expect(e.uid).toMatch(/^[0-9a-f-]{36}$/)
    expect(e.dirty).toBe(1)
    expect((await a.clients.toArray())[0].dirty).toBe(1)

    await new SyncEngine(remote, a).run()
    expect((await a.entries.get(id))!.dirty).toBe(0)
    expect((await a.clients.toArray())[0].dirty).toBe(0)

    await setBilled([id], '2026-10-31', a)
    expect((await a.entries.get(id))!.dirty).toBe(1)
  })

  it('records deletions as tombstones', async () => {
    const { id } = await seed(a)
    await deleteEntry(id, a)
    expect(await a.tombstones.toArray()).toMatchObject([{ table: 'entries' }])
  })
})

describe('push and pull between two devices', () => {
  it('replicates clients, projects and entries with relations intact', async () => {
    const { id } = await seed(a)
    const r1 = await new SyncEngine(remote, a).run()
    expect(r1).toMatchObject({ pushed: 3, deleted: 0 })
    expect(remote.calls.slice(0, 3)).toEqual(['upsert:clients:1', 'upsert:projects:1', 'upsert:entries:1'])

    const r2 = await new SyncEngine(remote, b).run()
    expect(r2).toMatchObject({ pushed: 0, pulled: 3 })
    const entryB = (await b.entries.toArray())[0]
    const clientB = (await b.clients.get(entryB.clientId))!
    const projectB = (await b.projects.get(entryB.projectId!))!
    expect(clientB.name).toBe('Acme')
    expect(projectB.name).toBe('Web')
    expect(entryB).toMatchObject({ date: '2026-10-20', startTime: '09:00', endTime: '10:30', durationMin: 90, billedStartTime: '09:00', billedEndTime: '10:30', billedMin: 90, amount: 75, comments: 'first', dirty: 0 })
    expect(entryB.uid).toBe((await a.entries.get(id))!.uid)
    expect(entryB.id).not.toBe(id + 1000) // ids are local, only uids are shared

    // Second run with nothing new pulls nothing (cursor advanced).
    expect(await new SyncEngine(remote, b).run()).toMatchObject({ pushed: 0, pulled: 0 })
    expect((await getSettings(b)).sync?.cursors?.entries).toBeTruthy()
  })

  it('replicates invoice data and rate periods of a client', async () => {
    const { client } = await seed(a)
    await a.clients.put({ ...client, businessName: 'Acme SIA', registrationNumber: '40001234567', vatNumber: 'LV40001234567', vatApplicable: false, address: 'Brīvības iela 1\nRīga', rates: [{ from: '2026-01-01', rate: 65 }] })
    await new SyncEngine(remote, a).run()
    const row = [...remote.tables.clients.values()][0]
    expect(row).toMatchObject({ business_name: 'Acme SIA', registration_number: '40001234567', vat_number: 'LV40001234567', vat_applicable: false, rates: [{ from: '2026-01-01', rate: 65 }] })
    await new SyncEngine(remote, b).run()
    const copy = (await b.clients.toArray())[0]
    expect(copy).toMatchObject({ businessName: 'Acme SIA', registrationNumber: '40001234567', vatNumber: 'LV40001234567', vatApplicable: false, address: 'Brīvības iela 1\nRīga', rates: [{ from: '2026-01-01', rate: 65 }] })
    // A server copy where the JSON column comes back as a string, or holds junk, still loads.
    remote.edit('clients', client.uid!, { rates: '[{"from":"2027-01-01","rate":"80"},{"nope":1}]', updated_at: '2040-01-01T00:00:00.000Z' })
    await new SyncEngine(remote, b).run()
    expect((await b.clients.toArray())[0].rates).toEqual([{ from: '2027-01-01', rate: 80 }])
  })

  it('replicates money columns and Upwork transactions, with the cloud table name mapped', async () => {
    const { client } = await seed(a)
    await a.entries.toCollection().modify({ currency: 'USD', feeAmount: 7.5, netAmount: 67.5, settlement: 'estimated', externalId: 'upwork:1:2026-10-20', timeless: true, source: 'upwork' })
    await a.upworkTransactions.add({ txId: '960041226', date: '2026-10-18', type: 'hourly', subtype: 'Hourly', description: '(1) Acme - 1:30 hrs @ $50.00/hr', amount: 75, currency: 'USD', contractId: '1', hours: 1.5, rate: 50, periodFrom: '2026-10-12', periodTo: '2026-10-18' })
    await new SyncEngine(remote, a).run()
    const entryRow = [...remote.tables.entries.values()][0]
    expect(entryRow).toMatchObject({ currency: 'USD', fee_amount: 7.5, net_amount: 67.5, settlement: 'estimated', external_id: 'upwork:1:2026-10-20', timeless: true, source: 'upwork' })
    expect([...remote.tables.upworkTransactions.values()][0]).toMatchObject({ tx_id: '960041226', type: 'hourly', amount: 75, contract_id: '1', hours: 1.5, period_to: '2026-10-18' })

    await new SyncEngine(remote, b).run()
    expect((await b.entries.toArray())[0]).toMatchObject({ currency: 'USD', feeAmount: 7.5, netAmount: 67.5, settlement: 'estimated', externalId: 'upwork:1:2026-10-20', timeless: true, clientId: (await b.clients.toArray())[0].id })
    const tx = (await b.upworkTransactions.toArray())[0]
    expect(tx).toMatchObject({ txId: '960041226', type: 'hourly', amount: 75, hours: 1.5, rate: 50, periodFrom: '2026-10-12', dirty: 0 })
    expect(tx.eurAmount).toBeUndefined()

    // The EUR amount typed in on device b travels back to a.
    await b.upworkTransactions.update(tx.id!, { eurAmount: 62.1, eurDate: '2026-10-20' })
    await new SyncEngine(remote, b).run()
    await new SyncEngine(remote, a).run()
    expect((await a.upworkTransactions.toArray())[0]).toMatchObject({ eurAmount: 62.1, eurDate: '2026-10-20' })
    expect(remoteTable('upworkTransactions')).toBe('upwork_transactions')
    expect(remoteTable('entries')).toBe('entries')
    void client
  })

  it('propagates edits, billing and deletions in both directions', async () => {
    const { id } = await seed(a)
    await new SyncEngine(remote, a).run()
    await new SyncEngine(remote, b).run()

    // B bills the entry and adds another one; A deletes nothing yet.
    const entryB = (await b.entries.toArray())[0]
    await setBilled([entryB.id!], '2026-10-31', b)
    await addEntry({ date: '2026-10-21', startTime: '12:00', endTime: '13:00', clientId: entryB.clientId, hourlyRate: 50, comments: 'from B', isBilled: false }, b)
    await new SyncEngine(remote, b).run()

    await new SyncEngine(remote, a).run()
    expect(await a.entries.count()).toBe(2)
    expect((await a.entries.get(id))!).toMatchObject({ isBilled: true, invoiceDate: '2026-10-31', dirty: 0 })

    // A deletes the original entry; B learns about it.
    await deleteEntry(id, a)
    expect(await new SyncEngine(remote, a).run()).toMatchObject({ deleted: 1 })
    expect(await a.tombstones.count()).toBe(0)
    await new SyncEngine(remote, b).run()
    expect(await b.entries.count()).toBe(1)
    expect((await b.entries.toArray())[0].comments).toBe('from B')
  })

  it('keeps the newer side on a conflict', async () => {
    const { id } = await seed(a)
    await new SyncEngine(remote, a).run()
    const uid = (await a.entries.get(id))!.uid!

    // Server copy edited later than the local one: server wins and the local edit is not pushed.
    const local = (await a.entries.get(id))!
    await updateEntry(id, { ...local, comments: 'older local edit' }, a)
    await a.remoteTransaction(() => a.entries.update(id, { updatedAt: '2030-01-01T00:00:00.000Z' }))
    remote.edit('entries', uid, { comments: 'server edit', updated_at: '2040-01-01T00:00:00.000Z' })
    await new SyncEngine(remote, a).run()
    expect((await a.entries.get(id))!).toMatchObject({ comments: 'server edit', dirty: 0 })
    expect(remote.tables.entries.get(uid)!.comments).toBe('server edit')

    // Local copy edited later than the server one: local wins and gets pushed.
    remote.edit('entries', uid, { comments: 'server edit 2', updated_at: '2041-01-01T00:00:00.000Z' })
    await a.remoteTransaction(() => a.entries.update(id, { comments: 'newest local', updatedAt: '2042-01-01T00:00:00.000Z', dirty: 1 }))
    await new SyncEngine(remote, a).run()
    expect((await a.entries.get(id))!.comments).toBe('newest local')
    expect(remote.tables.entries.get(uid)!.comments).toBe('newest local')
  })

  it('merges a client created with the same name on two devices', async () => {
    await findOrCreateClient('Acme', { defaultRate: 50 }, a)
    const mine = await findOrCreateClient('acme', { defaultRate: 60 }, b)
    await addEntry({ date: '2026-10-22', startTime: '08:00', endTime: '09:00', clientId: mine.id!, hourlyRate: 60, comments: 'b', isBilled: false }, b)
    await new SyncEngine(remote, a).run()
    await new SyncEngine(remote, b).run()
    expect(await b.clients.count()).toBe(1)
    expect(remote.tables.clients.size).toBe(1)
    const merged = (await b.clients.toArray())[0]
    expect(merged.defaultRate).toBe(50) // the copy already in the cloud wins
    expect((await b.entries.toArray())[0].clientId).toBe(merged.id) // B's entry still points at the merged client
    expect(remote.tables.entries.get((await b.entries.toArray())[0].uid!)!.client_id).toBe(merged.uid)
  })

  it('does not resurrect a row deleted locally while it changed on the server', async () => {
    const { id } = await seed(a)
    await new SyncEngine(remote, a).run()
    const uid = (await a.entries.get(id))!.uid!
    remote.edit('entries', uid, { comments: 'server edit', updated_at: '2040-01-01T00:00:00.000Z' })
    await deleteEntry(id, a)
    await new SyncEngine(remote, a).run()
    expect(await a.entries.count()).toBe(0)
    expect(remote.tables.entries.get(uid)!.deleted_at).toBeTruthy()
  })

  it('restored backups are pushed and cloud data is re-pulled afterwards', async () => {
    await seed(a)
    const backup = await createBackup(a)
    await restoreBackup(backup, b)
    expect((await b.entries.toArray()).every((e) => e.dirty === 1)).toBe(true)
    expect(await new SyncEngine(remote, b).run()).toMatchObject({ pushed: 3 })
    expect(remote.tables.entries.size).toBe(1)
  })

  it('a restore replaces the cloud copy instead of duplicating it', async () => {
    // Device A restores a backup without uids (as produced by the merge script) and syncs.
    const seedDb = new TimeTrackingDB(`seed-${n}`)
    await seed(seedDb)
    const backup = await createBackup(seedDb)
    const stripUids = <T extends { uid?: string; dirty?: 0 | 1 }>(rows: T[]) => rows.map(({ uid: _u, dirty: _d, ...r }) => r as T)
    const noUids = { ...backup, clients: stripUids(backup.clients), projects: stripUids(backup.projects), entries: stripUids(backup.entries) }
    await restoreBackup(noUids, a)
    await new SyncEngine(remote, a).run()
    await new SyncEngine(remote, b).run()
    expect(await b.entries.count()).toBe(1)

    // The same backup is restored again on A (new uids): the old cloud rows must be removed, not duplicated.
    await restoreBackup(noUids, a)
    expect(await a.tombstones.count()).toBe(3)
    await new SyncEngine(remote, a).run()
    expect([...remote.tables.entries.values()].filter((r) => !r.deleted_at)).toHaveLength(1)
    await new SyncEngine(remote, b).run()
    expect(await b.entries.count()).toBe(1)
    expect(await b.clients.count()).toBe(1)
    expect(await b.projects.count()).toBe(1)
  })

  it('removes duplicates and propagates the removal', async () => {
    const seedDb = new TimeTrackingDB(`seed2-${n}`)
    await seed(seedDb)
    const backup = await createBackup(seedDb)
    const stripUids = <T extends { uid?: string; dirty?: 0 | 1 }>(rows: T[]) => rows.map(({ uid: _u, dirty: _d, ...r }) => r as T)
    const noUids = { ...backup, clients: stripUids(backup.clients), projects: stripUids(backup.projects), entries: stripUids(backup.entries) }
    // Simulate the old behaviour: two devices restored the same backup independently and both pushed.
    await restoreBackup(noUids, a)
    await new SyncEngine(remote, a).run()
    await restoreBackup(noUids, b)
    await b.tombstones.clear() // pretend B restored with the old code that did not tombstone
    await new SyncEngine(remote, b).run()
    await new SyncEngine(remote, a).run()
    expect(await a.entries.count()).toBe(2)
    expect(await a.projects.count()).toBe(2)
    expect(await findDuplicates(a)).toEqual({ entries: 1, projects: 1 })

    expect(await removeDuplicates(a)).toEqual({ entries: 1, projects: 1 })
    expect(await a.entries.count()).toBe(1)
    expect(await a.projects.count()).toBe(1)
    expect((await a.entries.toArray())[0].projectId).toBe((await a.projects.toArray())[0].id)
    await new SyncEngine(remote, a).run()
    await new SyncEngine(remote, b).run()
    expect(await b.entries.count()).toBe(1)
    expect(await b.projects.count()).toBe(1)
    expect(await findDuplicates(b)).toEqual({ entries: 0, projects: 0 })
  })
})

/** A stand-in for the PostgREST query builder: filters, orders and limits in memory. */
function fakeTable(rows: RemoteRow[], log: string[]) {
  const build = (state: { filters: ((r: RemoteRow) => boolean)[]; order: (keyof RemoteRow)[]; limit?: number }) => {
    const q = {
      select: () => q,
      order: (col: keyof RemoteRow) => build({ ...state, order: [...state.order, col] }),
      limit: (n: number) => build({ ...state, limit: n }),
      gt: (col: keyof RemoteRow, v: string) => build({ ...state, filters: [...state.filters, (r) => String(r[col]) > v] }),
      eq: (col: keyof RemoteRow, v: string) => build({ ...state, filters: [...state.filters, (r) => String(r[col]) === v] }),
      then: (resolve: (v: { data: RemoteRow[]; error: null }) => void) => {
        let out = rows.filter((r) => state.filters.every((f) => f(r)))
        out = [...out].sort((a, b) => {
          for (const col of state.order) {
            const c = String(a[col]).localeCompare(String(b[col]))
            if (c) return c
          }
          return 0
        })
        if (state.limit != null) out = out.slice(0, state.limit)
        log.push(`${state.filters.length} filters, ${out.length} rows`)
        resolve({ data: out, error: null })
      },
    }
    return q
  }
  return { from: () => build({ filters: [], order: [] }) }
}

describe('Supabase remote', () => {
  it('pulls every row of a timestamp group that straddles a page boundary', async () => {
    // Three bulk writes stamped t1 (700 rows), t2 (500) and t3 (300): the first page of 1000 ends inside t2.
    const rows: RemoteRow[] = []
    const groups: [string, number][] = [
      ['2030-01-01T00:00:01.000000+00:00', 700],
      ['2030-01-01T00:00:02.000000+00:00', 500],
      ['2030-01-01T00:00:03.000000+00:00', 300],
    ]
    let n = 0
    for (const [synced_at, count] of groups) for (let i = 0; i < count; i++) rows.push({ id: `id-${String(n++).padStart(5, '0')}`, updated_at: synced_at, synced_at, deleted_at: null })
    const log: string[] = []
    const pulled = await new SupabaseRemote(fakeTable(rows, log) as never).pullSince('entries', undefined)
    expect(pulled).toHaveLength(1500)
    expect(new Set(pulled.map((r) => r.id)).size).toBe(1500)
    expect(pulled[0].id).toBe('id-00000')
    expect(pulled.at(-1)!.id).toBe('id-01499')
    // Page 1 (1000), the rest of group t2 (200), page 2 after t2 (300).
    expect(log).toEqual(['0 filters, 1000 rows', '2 filters, 200 rows', '1 filters, 300 rows'])

    // Resuming from a cursor only returns newer groups.
    const later = await new SupabaseRemote(fakeTable(rows, []) as never).pullSince('entries', groups[1][0])
    expect(later).toHaveLength(300)
  })


  it('marks deletions in batches so the request URL stays short', async () => {
    const batches: string[][] = []
    const fake = {
      from: () => ({
        update: () => ({
          in: async (_col: string, ids: string[]) => {
            batches.push(ids)
            return { error: null }
          },
        }),
      }),
    }
    const ids = Array.from({ length: 3672 }, (_, i) => `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`)
    await new SupabaseRemote(fake as never).markDeleted('entries', ids)
    expect(batches.length).toBe(37)
    expect(batches.every((b) => b.length <= 100)).toBe(true)
    expect(batches.flat()).toEqual(ids)
    expect(Math.max(...batches.map((b) => b.join(',').length))).toBeLessThan(4000)

    batches.length = 0
    await new SupabaseRemote(fake as never).markDeleted('entries', [])
    expect(batches).toEqual([])
  })
})
