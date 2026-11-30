/**
 * Which build this is, and whether a newer one has been deployed. The app works offline from a cached copy and
 * switches to a new version only on a later start, so a device can run an old version without showing it; the
 * Data screen shows the version and offers the update.
 */
export interface AppVersion {
  /** When the app was built, ISO. */
  built: string
  /** Short commit id, or "dev". */
  commit: string
}

export const APP_VERSION: AppVersion = { built: __BUILD_TIME__, commit: __BUILD_COMMIT__ }

const two = (n: number) => String(n).padStart(2, '0')

/** "30.11.2026 14:16 · cfaad42", the time in the device's own zone. */
export function versionLabel(v: AppVersion): string {
  const d = new Date(v.built)
  if (Number.isNaN(d.getTime())) return v.commit
  return `${two(d.getDate())}.${two(d.getMonth() + 1)}.${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())} · ${v.commit}`
}

/** A deployed build that is not this one and was built later. */
export function isNewer(latest: AppVersion | null | undefined, current: AppVersion = APP_VERSION): boolean {
  if (!latest?.built || !latest.commit) return false
  if (latest.commit === current.commit && latest.built === current.built) return false
  return latest.built > current.built
}

/** The deployed version, straight from the network; null when offline or the answer is not a version. */
export async function fetchLatestVersion(): Promise<AppVersion | null> {
  try {
    const r = await fetch(`${import.meta.env.BASE_URL}version.json`, { cache: 'no-store' })
    if (!r.ok) return null
    const v = (await r.json()) as Partial<AppVersion>
    return typeof v.built === 'string' && typeof v.commit === 'string' ? { built: v.built, commit: v.commit } : null
  } catch {
    return null
  }
}

/** Fetch the new version into the offline copy if it is not there yet, then restart the app on it. */
export async function updateApp(): Promise<void> {
  const registration = await navigator.serviceWorker?.getRegistration().catch(() => undefined)
  if (registration) {
    await registration.update().catch(() => undefined)
    const worker = registration.installing ?? registration.waiting
    if (worker && worker.state !== 'activated') {
      await new Promise<void>((resolve) => {
        worker.addEventListener('statechange', () => {
          if (worker.state === 'activated' || worker.state === 'redundant') resolve()
        })
        setTimeout(resolve, 15_000)
      })
    }
  }
  location.reload()
}
