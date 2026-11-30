import ExcelJS from 'exceljs'
import { beforeEach, describe, expect, it } from 'vitest'
import { TimeTrackingDB, getSettings, updateSettings } from '../../src/db/schema'
import type { TimeEntry } from '../../src/db/types'
import {
  addEntry,
  effectiveRate,
  findOrCreateClient,
  findOrCreateProject,
  queryEntries,
  rateFor,
  setBilled,
  startTimer,
  stopTimer,
  suggestedRate,
  totals,
  updateEntry,
} from '../../src/db/repo'
import { importEntries } from '../../src/lib/excel/importIntoDb'
import { parseWorkbook } from '../../src/lib/excel/importWorkbook'
import { buildMasterWorkbook } from '../../src/lib/excel/exportMaster'
import { createBackup, restoreBackup } from '../../src/lib/backup'
import { buildFixtureWorkbook } from './fixtures'

let db: TimeTrackingDB
let n = 0
beforeEach(() => {
  db = new TimeTrackingDB(`test-${++n}`)
})

describe('entries', () => {
  it('computes duration and amount, and remembers the last client', async () => {
    const c = await findOrCreateClient('Acme', { defaultRate: 50 }, db)
    const id = await addEntry(
      { date: '2026-10-23', startTime: '22:00', endTime: '00:30', clientId: c.id!, hourlyRate: 50, comments: 'late', isBilled: false },
      db,
    )
    const e = (await db.entries.get(id))!
    expect(e).toMatchObject({ durationMin: 150, amount: 125, source: 'manual', isBilled: false })
    expect((await getSettings(db)).lastClientId).toBe(c.id)

    await updateEntry(id, { ...e, endTime: '23:00', isBilled: true, invoiceDate: '2026-11-01' }, db)
    const u = (await db.entries.get(id))!
    expect(u).toMatchObject({ durationMin: 60, amount: 50, isBilled: true, invoiceDate: '2026-11-01' })
    expect(u.createdAt).toBe(e.createdAt)
  })

  it('marks entries billed and filters them', async () => {
    const c = await findOrCreateClient('Acme', { defaultRate: 40 }, db)
    const ids = []
    for (const day of ['2026-09-01', '2026-09-02', '2026-10-01']) {
      ids.push(await addEntry({ date: day, startTime: '09:00', endTime: '10:00', clientId: c.id!, hourlyRate: 40, comments: '', isBilled: false }, db))
    }
    await setBilled(ids.slice(0, 2), '2026-10-01', db)
    const open = await queryEntries({ billed: false }, db)
    expect(open.map((e) => e.date)).toEqual(['2026-10-01'])
    const sept = await queryEntries({ from: '2026-09-01', to: '2026-09-30' }, db)
    expect(sept).toHaveLength(2)
    expect(totals(await queryEntries({}, db))).toMatchObject({ count: 3, durationMin: 180, amount: 120, billedAmount: 80, unbilledAmount: 40, feeEstimated: 0 })
    // A project's own rate wins over the client's rate; without one the client's rate for the date applies.
    const acme = { id: 1, name: 'Acme', defaultRate: 60, currency: 'EUR', rates: [{ from: '2026-10-01', rate: 80 }] }
    expect(suggestedRate(acme, undefined, '2026-09-30')).toBe(60)
    expect(suggestedRate(acme, { defaultRate: undefined }, '2026-10-01')).toBe(80)
    expect(suggestedRate(acme, { defaultRate: 95 }, '2026-10-01')).toBe(95)
    expect(suggestedRate(acme, { defaultRate: 0 }, '2026-10-01')).toBe(80)
    // Platform work: billed and open money are net of the fee; an entry Upwork has not invoiced yet is a fee estimate.
    const upwork = (over: Partial<TimeEntry>): TimeEntry =>
      ({ date: '2026-10-12', startTime: '00:00', endTime: '01:00', durationMin: 60, clientId: 1, hourlyRate: 100, amount: 100, feeAmount: 10, netAmount: 90, comments: '', isBilled: false, source: 'upwork', createdAt: '', updatedAt: '', ...over }) as TimeEntry
    expect(totals([upwork({ netAmountEur: 81 }), upwork({ isBilled: true, invoiceDate: '2026-10-18', netAmountEur: 80 }), upwork({ id: 3 })])).toMatchObject({
      amount: 300,
      netAmount: 270,
      feeAmount: 30,
      billedAmount: 90,
      unbilledAmount: 180,
      billedAmountEur: 80,
      unbilledAmountEur: 81,
      netAmountEur: 161,
      eurMissing: 1,
      feeEstimated: 2,
    })
  })

  it('resolves the hourly rate by date from the client rate periods', async () => {
    const c = await findOrCreateClient('Acme', { defaultRate: 50 }, db)
    expect(rateFor(c, '2026-01-01')).toBe(50)
    await db.clients.put({ ...c, rates: [{ from: '2026-03-01', rate: 70 }, { from: '2025-01-01', rate: 60 }] })
    const updated = (await db.clients.get(c.id!))!
    expect(rateFor(updated, '2024-12-31')).toBe(50)
    expect(rateFor(updated, '2025-01-01')).toBe(60)
    expect(rateFor(updated, '2026-02-28')).toBe(60)
    expect(rateFor(updated, '2026-03-01')).toBe(70)
    expect(rateFor(updated, '2030-01-01')).toBe(70)
    expect(effectiveRate(updated, '2026-06-01')).toBe(70)
    expect(rateFor(undefined, '2026-06-01')).toBe(0)
  })

  it('settles direct work trivially: client currency, no fee, EUR at rate 1', async () => {
    const eur = await findOrCreateClient('Acme', { defaultRate: 60 }, db)
    const usd = await findOrCreateClient('Overseas', { defaultRate: 100, currency: 'USD' }, db)
    const a = await addEntry({ date: '2026-10-01', startTime: '09:00', endTime: '10:00', clientId: eur.id!, hourlyRate: 60, comments: '', isBilled: false }, db)
    const b = await addEntry({ date: '2026-10-01', startTime: '09:00', endTime: '10:00', clientId: usd.id!, hourlyRate: 100, comments: '', isBilled: false }, db)
    expect((await db.entries.get(a))!).toMatchObject({ currency: 'EUR', feeAmount: 0, netAmount: 60, fxRate: 1, netAmountEur: 60, settlement: 'actual' })
    const usdEntry = (await db.entries.get(b))!
    expect(usdEntry).toMatchObject({ currency: 'USD', feeAmount: 0, netAmount: 100, settlement: 'estimated' })
    expect(usdEntry.fxRate).toBeUndefined()
    await updateEntry(a, { ...(await db.entries.get(a))!, endTime: '11:00' }, db)
    expect((await db.entries.get(a))!).toMatchObject({ amount: 120, netAmount: 120, netAmountEur: 120, currency: 'EUR' })
  })

  it('counts non-billable work in the hours but never in the amounts', async () => {
    const c = await findOrCreateClient('Acme', { defaultRate: 60 }, db)
    await addEntry({ date: '2026-09-01', startTime: '09:00', endTime: '10:00', clientId: c.id!, hourlyRate: 60, comments: '', isBilled: false }, db)
    await addEntry({ date: '2026-09-01', startTime: '10:00', endTime: '10:30', clientId: c.id!, hourlyRate: 60, comments: 'goodwill', isBilled: false, billable: false }, db)
    const t = totals(await queryEntries({}, db))
    expect(t).toMatchObject({ count: 2, billedMin: 90, nonBillableMin: 30, nonBillableCount: 1, amount: 60, unbilledAmount: 60, unbilledMin: 60 })
  })

  it('finds clients case-insensitively and projects per client', async () => {
    const a = await findOrCreateClient('Acme', {}, db)
    const b = await findOrCreateClient('acme ', {}, db)
    expect(b.id).toBe(a.id)
    const p1 = await findOrCreateProject(a.id!, 'Web', {}, db)
    const p2 = await findOrCreateProject(a.id!, 'web', {}, db)
    expect(p2.id).toBe(p1.id)
  })
})

describe('timer', () => {
  it('a second Stop while the first is saving records nothing', async () => {
    const c = await findOrCreateClient('Acme', { defaultRate: 60 }, db)
    await startTimer({ clientId: c.id!, comments: 'working' }, db)
    const end = new Date(new Date((await getSettings(db)).runningTimer!.startedAt).getTime() + 30 * 60_000)
    const ids = await Promise.all([stopTimer({ clientId: c.id!, hourlyRate: 60 }, db, end), stopTimer({ clientId: c.id!, hourlyRate: 60 }, db, end)])
    expect(ids.filter((id) => id != null)).toHaveLength(1)
    expect(await db.entries.count()).toBe(1)
    expect((await getSettings(db)).runningTimer).toBeUndefined()
  })

  it('keeps the timer when the entry cannot be saved', async () => {
    const c = await findOrCreateClient('Acme', { defaultRate: 60 }, db)
    await startTimer({ clientId: c.id!, comments: 'working' }, db)
    const original = db.entries.add.bind(db.entries)
    db.entries.add = (() => Promise.reject(new Error('disk full'))) as never
    await expect(stopTimer({ clientId: c.id!, hourlyRate: 60 }, db)).rejects.toThrow('disk full')
    db.entries.add = original
    expect((await getSettings(db)).runningTimer).toMatchObject({ comments: 'working' })
    expect(await db.entries.count()).toBe(0)
  })

  it('turns a running timer into an entry using the billing rules', async () => {
    const c = await findOrCreateClient('Acme', { defaultRate: 60 }, db)
    await startTimer({ clientId: c.id!, comments: 'working' }, db)
    const started = new Date((await getSettings(db)).runningTimer!.startedAt)
    // 47 real minutes are kept; billed as 45 minutes from a start snapped to the nearest 10-minute mark.
    const id = await stopTimer({ clientId: c.id!, hourlyRate: 60 }, db, new Date(started.getTime() + 47 * 60_000))
    const e = (await db.entries.get(id!))!
    expect(e).toMatchObject({ durationMin: 47, billedMin: 45, amount: 45, comments: 'working', source: 'timer' })
    expect(e.billable).not.toBe(false)
    expect(Number(e.billedStartTime!.slice(3)) % 10).toBe(0)
    expect((await getSettings(db)).runningTimer).toBeUndefined()
  })

  it('records short timers as actual, non-billable minutes', async () => {
    const c = await findOrCreateClient('Acme', { defaultRate: 60 }, db)
    await startTimer({ clientId: c.id!, comments: '' }, db)
    const started = new Date((await getSettings(db)).runningTimer!.startedAt)
    const id = await stopTimer({ clientId: c.id!, hourlyRate: 60 }, db, new Date(started.getTime() + 4 * 60_000))
    expect((await db.entries.get(id!))!).toMatchObject({ durationMin: 4, billedMin: 4, billable: false, amount: 4 })

    await startTimer({ clientId: c.id!, comments: '' }, db)
    const started2 = new Date((await getSettings(db)).runningTimer!.startedAt)
    const id2 = await stopTimer({ clientId: c.id!, hourlyRate: 60 }, db, started2)
    expect((await db.entries.get(id2!))!.durationMin).toBe(1)
  })

  it('derives no billed columns when normalisation is switched off', async () => {
    await updateSettings({ roundingMode: 'exact' }, db)
    const c = await findOrCreateClient('Acme', { defaultRate: 60 }, db)
    await startTimer({ clientId: c.id!, comments: '' }, db)
    const started = new Date((await getSettings(db)).runningTimer!.startedAt)
    const id = await stopTimer({ clientId: c.id!, hourlyRate: 60 }, db, new Date(started.getTime() + 16 * 60_000))
    expect((await db.entries.get(id!))!).toMatchObject({ durationMin: 16, amount: 16 })
    expect((await db.entries.get(id!))!.billedMin).toBeUndefined()
  })

  it('normalises manual entries by default but leaves old records alone when edited', async () => {
    const c = await findOrCreateClient('Acme', { defaultRate: 60 }, db)
    const id = await addEntry({ date: '2026-10-24', startTime: '14:07', endTime: '14:31', clientId: c.id!, hourlyRate: 60, comments: '', isBilled: false }, db)
    expect((await db.entries.get(id))!).toMatchObject({ durationMin: 24, billedStartTime: '14:10', billedEndTime: '14:40', billedMin: 30, amount: 30 })

    // A record from before the rules (no billed columns) keeps its real minutes even after an edit.
    const oldId = await addEntry({ date: '2020-03-02', startTime: '10:45', endTime: '11:17', clientId: c.id!, hourlyRate: 60, comments: 'old', isBilled: false, normalize: false }, db)
    const old = (await db.entries.get(oldId))!
    expect(old.billedMin).toBeUndefined()
    expect(old.amount).toBe(32)
    await updateEntry(oldId, { ...old, comments: 'old, edited' }, db)
    const edited = (await db.entries.get(oldId))!
    expect(edited.billedMin).toBeUndefined()
    expect(edited.amount).toBe(32)
    expect(totals([edited, (await db.entries.get(id))!])).toMatchObject({ durationMin: 56, billedMin: 62, amount: 62 })
  })
})

describe('import → database → master file → backup', () => {
  it('imports once, skips duplicates on re-import, exports and restores', async () => {
    const parsed = await parseWorkbook(await buildFixtureWorkbook(), { clientName: 'Polystylex', defaultRate: 0 })
    const first = await importEntries(parsed.entries, db)
    expect(first).toMatchObject({ added: 15, duplicates: 1, clients: ['Polystylex'] })
    expect(await db.projects.count()).toBe(5)
    expect((await db.clients.toArray())[0].defaultRate).toBe(60)

    const second = await importEntries(parsed.entries, db)
    expect(second).toMatchObject({ added: 0, duplicates: 16 })

    const data = { entries: await db.entries.toArray(), clients: await db.clients.toArray(), projects: await db.projects.toArray() }
    const wb = buildMasterWorkbook(data)
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Entries', 'By month', 'By client', 'By client & project', 'By invoice', 'Clients'])
    const entriesSheet = wb.getWorksheet('Entries')!
    expect(entriesSheet.rowCount).toBe(1 + 15 + 1)
    // midnight entry: end stored as 1.0 (24:00) so (End-Start)*24 works in Excel
    const midnightRow = entriesSheet.getRow(4)
    expect(midnightRow.getCell(2).value).toBeCloseTo(21.5 / 24, 9)
    expect(midnightRow.getCell(3).value).toBe(1)

    // The master file can be imported back by the same importer (round trip).
    const buf = new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer)
    const again = await parseWorkbook(buf, { clientName: 'ignored', defaultRate: 0 })
    const entriesOnly = again.entries.filter((e) => e.sheet === 'Entries')
    expect(entriesOnly).toHaveLength(15)
    expect(entriesOnly.every((e) => e.client === 'Polystylex')).toBe(true)
    expect(entriesOnly.reduce((s, e) => s + e.durationMin, 0)).toBe(data.entries.reduce((s, e) => s + e.durationMin, 0))
    expect(entriesOnly.filter((e) => e.isBilled)).toHaveLength(3)
    expect(entriesOnly.filter((e) => e.billable === false)).toHaveLength(1)
    expect(entriesOnly.find((e) => e.invoiceRef === 'Jūnijs 2023')).toBeTruthy()
    expect(await importEntries(entriesOnly, db)).toMatchObject({ added: 0, duplicates: 15 })

    const backup = await createBackup(db)
    const db2 = new TimeTrackingDB('restore-target')
    await restoreBackup(backup, db2)
    expect(await db2.entries.count()).toBe(15)
    expect(await db2.clients.count()).toBe(1)
  })

  it('writes a valid xlsx that ExcelJS can read back with formulas', async () => {
    const c = await findOrCreateClient('Acme', { defaultRate: 100 }, db)
    await addEntry({ date: '2026-01-05', startTime: '09:00', endTime: '10:30', clientId: c.id!, hourlyRate: 100, comments: 'x', isBilled: true, invoiceDate: '2026-02-01' }, db)
    const wb = buildMasterWorkbook({ entries: await db.entries.toArray(), clients: await db.clients.toArray(), projects: [] })
    const buf = await wb.xlsx.writeBuffer()
    const read = new ExcelJS.Workbook()
    await read.xlsx.load(buf as never)
    const row = read.getWorksheet('Entries')!.getRow(2)
    expect((row.getCell(4).value as { formula: string }).formula).toBe('(C2-B2)*24')
    expect(row.getCell(5).value).toBe(1.5)
    expect((row.getCell(10).value as { formula: string }).formula).toBe('E2*I2')
    expect(row.getCell(12).value).toBe('Yes')
    const inv = read.getWorksheet('By invoice')!
    expect(inv.getRow(2).getCell(1).value).toBe('2026-02-01')
  })
})
