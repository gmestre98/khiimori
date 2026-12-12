import { useCallback, useEffect, useState } from 'react'

// useInstallPrompt surfaces the "add to home screen" affordance so a first-time
// visitor can install the PWA without hunting through the browser menu. There
// are two paths because the platforms differ:
//
//   • Chromium (Android / desktop): fires `beforeinstallprompt`, which we
//     capture and replay on demand as a one-tap native install dialog.
//   • iOS Safari: has no such event — the only way in is the manual Share →
//     "Add to Home Screen" flow — so we expose a flag to show instructions.
//
// In both cases we suppress the offer once the app is already installed
// (launched standalone) or has just been installed this session.

// beforeinstallprompt isn't in the standard DOM lib types; declare the slice we
// use. The event is single-use: once prompt() is called it can't be reused.
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>
}

// isStandalone reports whether we're already running as an installed app
// (launched from the home screen), in which case there's nothing to offer.
function isStandalone(): boolean {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    // iOS Safari exposes installed state via the non-standard navigator.standalone.
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  )
}

// iosInstallMode says how a page can be added to the home screen on this
// iPhone/iPad, or null when it isn't iOS:
//   • 'safari'  — Safari: Share → "Add to Home Screen".
//   • 'browser' — Chrome, Edge or Firefox on iOS: since iOS 16.4 they can add
//     to the home screen too, from their own Share menu.
//   • 'inapp'   — a browser inside another app (Instagram, Facebook, TikTok…),
//     which can't: the page has to be opened in Safari first.
// iPadOS 13+ reports a Mac UA, so touch points tell an iPad apart.
export type IOSInstallMode = 'safari' | 'browser' | 'inapp'

export function iosInstallMode(ua = navigator.userAgent): IOSInstallMode | null {
  const ios =
    /iphone|ipad|ipod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  if (!ios) return null
  if (/FBAN|FBAV|Instagram|Line\/|LinkedInApp|Snapchat|musical_ly|TikTok|Twitter/i.test(ua)) {
    return 'inapp'
  }
  if (/crios|fxios|edgios/i.test(ua)) return 'browser'
  if (/safari/i.test(ua)) return 'safari'
  // No "Safari" token: an app's own web view.
  return 'inapp'
}

export interface InstallState {
  /** A native install prompt is available (Chromium); call install() to show it. */
  canInstall: boolean
  /** iOS — no native prompt; show manual Add-to-Home-Screen instructions. */
  showIOSInstructions: boolean
  /** Which instructions fit this iOS browser (see iosInstallMode). */
  iosMode: IOSInstallMode | null
  /** Triggers the native prompt; resolves to the user's choice. */
  install: () => Promise<'accepted' | 'dismissed' | 'unavailable'>
}

export function useInstallPrompt(): InstallState {
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null)
  // iOS detection is static (platform/UA based), so it's computed once at mount
  // rather than in the effect; it's withdrawn only if the app gets installed.
  const [iosMode, setIOSMode] = useState<IOSInstallMode | null>(() =>
    isStandalone() ? null : iosInstallMode(),
  )

  useEffect(() => {
    if (isStandalone()) return

    function onBeforeInstall(e: Event) {
      // Stop Chrome's default mini-infobar; we present our own affordance.
      e.preventDefault()
      setDeferred(e as BeforeInstallPromptEvent)
    }
    function onInstalled() {
      // Once installed, withdraw both offers.
      setDeferred(null)
      setIOSMode(null)
    }

    window.addEventListener('beforeinstallprompt', onBeforeInstall)
    window.addEventListener('appinstalled', onInstalled)

    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall)
      window.removeEventListener('appinstalled', onInstalled)
    }
  }, [])

  const install = useCallback(async () => {
    if (!deferred) return 'unavailable' as const
    await deferred.prompt()
    const { outcome } = await deferred.userChoice
    // The event is single-use; drop it so the button hides afterward.
    setDeferred(null)
    return outcome
  }, [deferred])

  return {
    canInstall: deferred !== null,
    showIOSInstructions: iosMode !== null,
    iosMode,
    install,
  }
}
