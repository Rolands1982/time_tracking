import { beforeEach, describe, expect, it } from 'vitest'
import { TimeTrackingDB, getSettings, updateSettings } from '../../src/db/schema'
import { documentOf, employerSettingsFromFile, employerSettingsToFile, type EmployerSettings } from '../../src/lib/employerReport'
import { joinDocuments, reconcile, syncEmployerSettings, type EmployerRecord, type EmployerRemote } from '../../src/sync/employerSync'

// Made-up company and person.
const base: EmployerSettings = {
  taxpayerNo: '40000000001', email: 'office@example.lv', phone: '20000000', preparedBy: 'ANNA PARAUGA', personalCode: '01010112345',
  employeeName: 'ANNA   PARAUGA', gross: 1600, dependants: 1, adminHours: 5,
}
const T1 = '2026-12-01T10:00:00.000Z'
const T2 = '2026-12-10T10:00:00.000Z'
const NOW = '2026-12-17T12:00:00.000Z'

/** The cloud's one record, answering the way Postgres does (its own spelling of the time). */
class MemoryRemote implements EmployerRemote {
  record: EmployerRecord | null = null
  puts = 0
  async get() {
    return this.record ? { data: this.record.data, updatedAt: this.record.updatedAt.replace('.000Z', '+00:00') } : null
  }
  async put(record: EmployerRecord) {
    this.puts++
    this.record = JSON.parse(JSON.stringify(record)) as EmployerRecord
  }
}

describe('deciding between this device and the cloud', () => {
  it('has nothing to do when neither holds settings', () => {
    expect(reconcile(undefined, null, NOW)).toEqual({ outcome: 'empty' })
  })

  it('sends settings the cloud does not have, dating a copy saved before settings carried a date', () => {
    const r = reconcile(base, null, NOW)
    expect(r.outcome).toBe('pushed')
    expect(r.local).toEqual({ ...base, updatedAt: NOW })
    expect(r.push).toEqual({ data: { ...base, updatedAt: NOW }, updatedAt: NOW })
  })

  it('takes the cloud copy on a device that has none, or only an undated or older one', () => {
    const cloud = { data: { ...base, gross: 1700, updatedAt: T2 }, updatedAt: T2 }
    for (const local of [undefined, base, { ...base, updatedAt: T1 }]) {
      const r = reconcile(local, cloud, NOW)
      expect(r.outcome).toBe('pulled')
      expect(r.local).toMatchObject({ gross: 1700, updatedAt: T2 })
      expect(r.push).toBeUndefined()
    }
  })

  it('sends the newer copy of this device', () => {
    const local = { ...base, gross: 1800, updatedAt: T2 }
    const r = reconcile(local, { data: { ...base, updatedAt: T1 }, updatedAt: T1 }, NOW)
    expect(r.outcome).toBe('pushed')
    expect(r.local).toEqual(local)
    expect(r.push).toEqual({ data: local, updatedAt: T2 })
  })

  it('does nothing when both hold the same copy, however the time is spelled', () => {
    const local = { ...base, updatedAt: T2 }
    const r = reconcile(local, { data: local, updatedAt: '2026-12-10T10:00:00+00:00' }, NOW)
    expect(r.outcome).toBe('same')
    expect(r.push).toBeUndefined()
    expect(r.local).toEqual(local)
  })

  it('joins the EDS documents of both, so no device creates a month twice', () => {
    expect(joinDocuments(undefined, undefined)).toBeUndefined()
    expect(joinDocuments({ '2026-10': { id: 1, hours: 176 } }, { '2026-10': { id: 1, hours: 176, submitted: true }, '2026-11': { id: 2, hours: 159 } })).toEqual({
      '2026-10': { id: 1, hours: 176, submitted: true },
      '2026-11': { id: 2, hours: 159 },
    })
    // The cloud copy is newer, but this device has sent November meanwhile: the cloud's settings, both documents.
    const local = { ...base, updatedAt: T1, documents: { '2026-11': { id: 2, hours: 159, submitted: true } } }
    const cloud = { data: { ...base, gross: 1700, updatedAt: T2, documents: { '2026-10': { id: 1, hours: 176, submitted: true } } }, updatedAt: T2 }
    const r = reconcile(local, cloud, NOW)
    expect(r.outcome).toBe('pulled')
    expect(r.local).toMatchObject({ gross: 1700, updatedAt: NOW })
    expect(Object.keys(r.local!.documents!).sort()).toEqual(['2026-10', '2026-11'])
    expect(r.push?.data).toEqual(r.local)
  })
})

describe('a document deleted in EDS', () => {
  const sent = { id: 7, hours: 150, at: T1 }
  const gone = { id: 7, hours: 150, removed: true, at: T2 }
  const again = { id: 8, hours: 160, at: NOW }

  it('stays deleted: the later note about a month wins, whichever device holds it', () => {
    expect(joinDocuments({ '2026-11': gone }, { '2026-11': sent })).toEqual({ '2026-11': gone })
    expect(joinDocuments({ '2026-11': sent }, { '2026-11': gone })).toEqual({ '2026-11': gone })
    // Sent again after the deletion: the new document is the latest word.
    expect(joinDocuments({ '2026-11': gone }, { '2026-11': again })).toEqual({ '2026-11': again })
    expect(documentOf({ documents: { '2026-11': gone, '2026-10': sent } }, '2026-11')).toBeUndefined()
    expect(documentOf({ documents: { '2026-11': gone, '2026-10': sent } }, '2026-10')).toEqual(sent)
    expect(documentOf(undefined, '2026-10')).toBeUndefined()
  })

  it('is not brought back by the cloud copy that still lists it', () => {
    const local = { ...base, updatedAt: T2, documents: { '2026-11': gone } }
    const cloud = { data: { ...base, updatedAt: T1, documents: { '2026-11': sent } }, updatedAt: T1 }
    const r = reconcile(local, cloud, NOW)
    expect(r.local!.documents).toEqual({ '2026-11': gone })
    expect(r.push!.data.documents).toEqual({ '2026-11': gone })
    // Nor by another device whose older copy still has it.
    const other = reconcile({ ...base, updatedAt: T1, documents: { '2026-11': sent } }, { data: r.push!.data, updatedAt: r.push!.updatedAt }, NOW)
    expect(other.outcome).toBe('pulled')
    expect(documentOf(other.local, '2026-11')).toBeUndefined()
  })
})

describe('syncing the settings', () => {
  let n = 0
  let a: TimeTrackingDB
  let b: TimeTrackingDB
  let cloud: MemoryRemote
  beforeEach(() => {
    n++
    a = new TimeTrackingDB(`employer-a-${n}`)
    b = new TimeTrackingDB(`employer-b-${n}`)
    cloud = new MemoryRemote()
  })

  it('carries settings saved on one device to another, and a later change back', async () => {
    await updateSettings({ employerReport: base }, a)
    expect(await syncEmployerSettings(cloud, a, T1)).toBe('pushed')
    expect(await syncEmployerSettings(cloud, b, T1)).toBe('pulled')
    expect((await getSettings(b)).employerReport).toMatchObject({ personalCode: '01010112345', gross: 1600 })

    // Nothing changed: nothing is written, here or there.
    cloud.puts = 0
    expect(await syncEmployerSettings(cloud, a, T2)).toBe('same')
    expect(await syncEmployerSettings(cloud, b, T2)).toBe('same')
    expect(cloud.puts).toBe(0)

    // The salary changes on the second device, which also records a document it sent.
    const onB = (await getSettings(b)).employerReport!
    await updateSettings({ employerReport: { ...onB, gross: 1700, documents: { '2026-11': { id: 2, hours: 159 } }, updatedAt: T2 } }, b)
    expect(await syncEmployerSettings(cloud, b, T2)).toBe('pushed')
    expect(await syncEmployerSettings(cloud, a, NOW)).toBe('pulled')
    expect((await getSettings(a)).employerReport).toMatchObject({ gross: 1700, documents: { '2026-11': { id: 2, hours: 159 } } })
  })

  it('keeps the note of a deleted document through a file', () => {
    const withNote = { ...base, documents: { '2026-11': { id: 7, hours: 150, removed: true, at: T2 } } }
    expect(employerSettingsFromFile(JSON.parse(employerSettingsToFile(withNote)))!.documents).toEqual(withNote.documents)
  })

  it('leaves the other settings of the device alone', async () => {
    await updateSettings({ defaultCurrency: 'USD', autoSync: true }, b)
    cloud.record = { data: { ...base, updatedAt: T1 }, updatedAt: T1 }
    await syncEmployerSettings(cloud, b, NOW)
    expect(await getSettings(b)).toMatchObject({ defaultCurrency: 'USD', autoSync: true, employerReport: { taxpayerNo: '40000000001' } })
  })
})
