import { afterEach, describe, expect, it, vi } from 'vitest'
import { APP_VERSION, fetchLatestVersion, isNewer, versionLabel } from '../../src/lib/version'

describe('app version', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('knows its own build', () => {
    expect(Number.isNaN(new Date(APP_VERSION.built).getTime())).toBe(false)
    expect(APP_VERSION.commit).toMatch(/^[0-9a-f]{7}$|^dev$/)
  })

  it('labels a build with its local date, time and commit', () => {
    const built = new Date(2026, 10, 30, 14, 6).toISOString()
    expect(versionLabel({ built, commit: 'cfaad42' })).toBe('30.11.2026 14:06 · cfaad42')
    expect(versionLabel({ built: 'not a date', commit: 'dev' })).toBe('dev')
  })

  it('offers an update only for a later build that is not this one', () => {
    const current = { built: '2026-11-30T12:16:00.000Z', commit: 'cfaad42' }
    expect(isNewer({ built: '2026-11-30T15:00:00.000Z', commit: '1234567' }, current)).toBe(true)
    expect(isNewer(current, current)).toBe(false)
    expect(isNewer({ built: '2026-11-29T15:00:00.000Z', commit: '7654321' }, current)).toBe(false) // an older deploy still cached somewhere
    expect(isNewer(null, current)).toBe(false) // offline
    expect(isNewer({ built: '', commit: '' }, current)).toBe(false)
  })

  it('reads the deployed version from the network, and gives up quietly', async () => {
    const answer = (body: unknown, ok = true) => vi.fn(async () => ({ ok, json: async () => body }))
    vi.stubGlobal('fetch', answer({ built: '2026-11-30T15:00:00.000Z', commit: '1234567', extra: 1 }))
    expect(await fetchLatestVersion()).toEqual({ built: '2026-11-30T15:00:00.000Z', commit: '1234567' })
    expect(vi.mocked(fetch).mock.calls[0][1]).toEqual({ cache: 'no-store' })
    vi.stubGlobal('fetch', answer({ something: 'else' }))
    expect(await fetchLatestVersion()).toBeNull()
    vi.stubGlobal('fetch', answer({}, false))
    expect(await fetchLatestVersion()).toBeNull()
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('offline'))))
    expect(await fetchLatestVersion()).toBeNull()
  })
})
