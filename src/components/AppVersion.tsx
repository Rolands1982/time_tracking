import { useState } from 'react'
import { APP_VERSION, isNewer, updateApp, versionLabel, type AppVersion } from '../lib/version'
import { useToast } from './toastContext'

function UpdateButton() {
  const [busy, setBusy] = useState(false)
  return (
    <button
      className="btn primary"
      disabled={busy}
      onClick={() => {
        setBusy(true)
        void updateApp()
      }}
      data-testid="app-update"
    >
      {busy ? 'Updating…' : 'Update now'}
    </button>
  )
}

/** Shown at the top of the Data screen only when a newer version has been deployed. */
export function UpdateNotice({ latest }: { latest: AppVersion | null }) {
  if (!isNewer(latest)) return null
  return (
    <div className="card stack" data-testid="app-update-notice">
      <strong>A newer version of the app is available</strong>
      <span className="muted small">
        This device runs {versionLabel(APP_VERSION)}; the latest is {versionLabel(latest!)}.
      </span>
      <UpdateButton />
    </div>
  )
}

/** Which version this device runs, with a check for a newer one. */
export function AppVersionCard({ latest, check }: { latest: AppVersion | null; check: () => Promise<AppVersion | null> }) {
  const toast = useToast()
  const [checking, setChecking] = useState(false)
  const newer = isNewer(latest)
  const onCheck = async () => {
    setChecking(true)
    try {
      const v = await check()
      toast(v == null ? 'Could not reach the server: check the connection' : isNewer(v) ? 'A newer version is available' : 'This is the latest version')
    } finally {
      setChecking(false)
    }
  }
  return (
    <>
      <h2>App version</h2>
      <div className="card stack" data-testid="app-version">
        <div className="row between wrap">
          <span>{versionLabel(APP_VERSION)}</span>
          <button className="btn small" onClick={onCheck} disabled={checking} data-testid="app-version-check">
            {checking ? 'Checking…' : 'Check for update'}
          </button>
        </div>
        {newer && (
          <>
            <span className="muted small">The latest is {versionLabel(latest!)}.</span>
            <UpdateButton />
          </>
        )}
      </div>
    </>
  )
}
