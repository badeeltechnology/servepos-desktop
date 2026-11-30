// Fingerprint approval with the computer's own sensor: Touch ID on macOS, Windows Hello on Windows.
//
// The operating system says only that an enrolled finger was used, not whose: so enrol only the
// supervisors' fingers on a POS computer, and the supervisor still picks their name before touching.
// Windows Hello may also offer its own PIN in the same prompt; keep that PIN known to supervisors only.

import { systemPreferences } from 'electron'
import { execFile } from 'child_process'

export type BiometricKind = 'touch-id' | 'windows-hello' | null

const WINDOWS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Security.Credentials.UI.UserConsentVerifier, Windows.Security.Credentials.UI, ContentType = WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation` + '`' + String.raw`1' })[0]
function Await($op, $type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $null = $t.Wait(-1); $t.Result }
$avail = Await ([Windows.Security.Credentials.UI.UserConsentVerifier]::CheckAvailabilityAsync()) ([Windows.Security.Credentials.UI.UserConsentVerifierAvailability])
if ($env:SERVEPOS_BIO_CHECK -eq '1') { Write-Output "availability:$avail"; exit 0 }
if ("$avail" -ne 'Available') { Write-Output "availability:$avail"; exit 0 }
$r = Await ([Windows.Security.Credentials.UI.UserConsentVerifier]::RequestVerificationAsync($env:SERVEPOS_BIO_REASON)) ([Windows.Security.Credentials.UI.UserConsentVerificationResult])
Write-Output "result:$r"
`

function runWindows(env: Record<string, string>, timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_SCRIPT],
      { env: { ...process.env, ...env }, timeout: timeoutMs, windowsHide: true },
      (err, stdout) => resolve(err ? `error:${err.message}` : String(stdout || '').trim())
    )
  })
}

let windowsAvailable: boolean | null = null

export async function biometricAvailable(): Promise<BiometricKind> {
  if (process.platform === 'darwin') {
    try { return systemPreferences.canPromptTouchID() ? 'touch-id' : null } catch { return null }
  }
  if (process.platform === 'win32') {
    if (windowsAvailable === null) {
      const out = await runWindows({ SERVEPOS_BIO_CHECK: '1' }, 15000)
      windowsAvailable = out.trim() === 'availability:Available'
    }
    return windowsAvailable ? 'windows-hello' : null
  }
  return null
}

/** Ask for a fingerprint. Resolves { ok } and, when it fails, a short reason to show. */
export async function biometricVerify(reason: string): Promise<{ ok: boolean; error?: string }> {
  const text = (reason || 'Approve this action').slice(0, 120)
  if (process.platform === 'darwin') {
    try {
      await systemPreferences.promptTouchID(text)
      return { ok: true }
    } catch (e: any) {
      return { ok: false, error: e?.message || 'Touch ID was cancelled' }
    }
  }
  if (process.platform === 'win32') {
    const out = await runWindows({ SERVEPOS_BIO_REASON: text }, 120000)
    if (out === 'result:Verified') return { ok: true }
    windowsAvailable = null // check again next time (the reader may have been unplugged)
    if (out.startsWith('availability:')) return { ok: false, error: 'Windows Hello is not set up on this computer' }
    if (out === 'result:Canceled') return { ok: false, error: 'Fingerprint cancelled' }
    if (out.startsWith('result:')) return { ok: false, error: `Not verified (${out.slice(7)})` }
    return { ok: false, error: 'Windows Hello did not answer' }
  }
  return { ok: false, error: 'No fingerprint reader on this computer' }
}
