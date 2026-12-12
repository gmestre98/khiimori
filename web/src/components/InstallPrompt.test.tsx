import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { InstallPrompt } from './InstallPrompt'

const DISMISS_KEY = 'khiimori:install-dismissed'

// Fire a synthetic beforeinstallprompt with a stub prompt()/userChoice so the
// component takes its Chromium (native-prompt) code path.
function fireBeforeInstallPrompt(outcome: 'accepted' | 'dismissed' = 'accepted') {
  const e = new Event('beforeinstallprompt') as Event & {
    prompt: () => Promise<void>
    userChoice: Promise<{ outcome: string }>
  }
  e.prompt = vi.fn(async () => {})
  e.userChoice = Promise.resolve({ outcome })
  window.dispatchEvent(e)
  return e
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('InstallPrompt', () => {
  it('renders nothing until the platform signals it is installable', () => {
    const { container } = render(<InstallPrompt />)
    expect(container.firstChild).toBeNull()
  })

  it('shows an Install button once beforeinstallprompt fires', async () => {
    render(<InstallPrompt />)
    fireBeforeInstallPrompt()
    expect(await screen.findByRole('button', { name: 'Install' })).toBeInTheDocument()
  })

  it('stays hidden when the user dismissed it recently', () => {
    localStorage.setItem(DISMISS_KEY, String(Date.now() - 24 * 60 * 60 * 1000))
    const { container } = render(<InstallPrompt />)
    fireBeforeInstallPrompt()
    expect(container.querySelector('.install-prompt')).toBeNull()
  })

  it('comes back two weeks after it was dismissed', async () => {
    localStorage.setItem(DISMISS_KEY, String(Date.now() - 15 * 24 * 60 * 60 * 1000))
    render(<InstallPrompt />)
    fireBeforeInstallPrompt()
    expect(await screen.findByRole('button', { name: 'Install' })).toBeInTheDocument()
  })

  it('shows again for an old-style dismissal (saved as "1")', async () => {
    localStorage.setItem(DISMISS_KEY, '1')
    render(<InstallPrompt />)
    fireBeforeInstallPrompt()
    expect(await screen.findByRole('button', { name: 'Install' })).toBeInTheDocument()
  })

  it('persists dismissal and hides the banner on "Not now"', async () => {
    render(<InstallPrompt />)
    fireBeforeInstallPrompt()
    await screen.findByRole('button', { name: 'Install' })

    await userEvent.click(screen.getByRole('button', { name: 'Not now' }))

    await waitFor(() => expect(screen.queryByText('Install Khiimori')).not.toBeInTheDocument())
    expect(Number(localStorage.getItem(DISMISS_KEY))).toBeGreaterThan(Date.now() - 60_000)
  })

  it('stays hidden while offline (defers to offline/sync indicators)', () => {
    const spy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const { container } = render(<InstallPrompt />)
    fireBeforeInstallPrompt()
    expect(container.querySelector('.install-prompt')).toBeNull()
    spy.mockRestore()
  })

  it('triggers the native prompt and hides on Install', async () => {
    render(<InstallPrompt />)
    const event = fireBeforeInstallPrompt('accepted')
    await screen.findByRole('button', { name: 'Install' })

    await userEvent.click(screen.getByRole('button', { name: 'Install' }))

    expect(event.prompt).toHaveBeenCalledOnce()
    await waitFor(() => expect(screen.queryByText('Install Khiimori')).not.toBeInTheDocument())
  })

  describe('on iPhone', () => {
    const SAFARI =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
    const CHROME = SAFARI.replace('Version/18.1', 'CriOS/131.0.6778.73')
    const INSTAGRAM =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 350.0.0'
    const useUA = (ua: string) => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua)

    it('tells Safari users to Share → Add to Home Screen', () => {
      useUA(SAFARI)
      render(<InstallPrompt />)
      expect(screen.getByText(/then “Add to Home Screen”/)).toBeInTheDocument()
    })

    it('shows the instructions in Chrome on iPhone too', () => {
      useUA(CHROME)
      render(<InstallPrompt />)
      expect(screen.getByText(/next to the address bar/)).toBeInTheDocument()
    })

    it('asks people in an app’s built-in browser to open Safari', () => {
      useUA(INSTAGRAM)
      render(<InstallPrompt />)
      expect(screen.getByText(/Open this page in Safari/)).toBeInTheDocument()
    })
  })
})
