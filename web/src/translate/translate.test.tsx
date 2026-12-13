import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as api from '../lib/api'
import { LanguageSheet } from './JournalLanguage'
import { textKey, translateAll } from './translate'

vi.mock('../lib/api', async (orig) => {
  const actual = await orig<typeof import('../lib/api')>()
  return { ...actual, translateTexts: vi.fn() }
})

function setOnline(value: boolean) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value })
}

beforeEach(() => {
  vi.clearAllMocks()
  setOnline(true)
})
afterEach(() => {
  cleanup()
  setOnline(true)
})

describe('textKey', () => {
  it('tells texts apart and is stable', () => {
    expect(textKey('Olá Accra')).toBe(textKey('Olá Accra'))
    expect(textKey('Olá Accra')).not.toBe(textKey('Olá Acra'))
  })
})

describe('translateAll', () => {
  it('asks the server once per distinct text, then serves them from the phone', async () => {
    vi.mocked(api.translateTexts).mockImplementation(async (texts) =>
      texts.map((t) => ({ text: `EN ${t}`, source: 'pt' })),
    )
    const first = await translateAll(['Dia ótimo', 'Dia ótimo', '', 'Mercado'], 'en-ta1')
    expect(first.status).toBe('done')
    expect(api.translateTexts).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.translateTexts).mock.calls[0][0]).toEqual(['Dia ótimo', 'Mercado'])
    expect(first.result.get('Mercado')).toEqual({ text: 'EN Mercado', source: 'pt' })

    // Offline now: what was translated before is still there.
    setOnline(false)
    const again = await translateAll(['Mercado'], 'en-ta1')
    expect(again.status).toBe('done')
    expect(again.result.get('Mercado')?.text).toBe('EN Mercado')
    expect(api.translateTexts).toHaveBeenCalledTimes(1)
  })

  it('says offline for texts it has never translated, without asking', async () => {
    setOnline(false)
    const out = await translateAll(['Nunca visto'], 'fr-ta2')
    expect(out.status).toBe('offline')
    expect(out.result.size).toBe(0)
    expect(api.translateTexts).not.toHaveBeenCalled()
  })

  it('reports when translation is unavailable on the server', async () => {
    vi.mocked(api.translateTexts).mockRejectedValue(new api.TranslationUnavailableError())
    const out = await translateAll(['Olá'], 'de-ta3')
    expect(out.status).toBe('unavailable')
  })
})

describe('LanguageSheet', () => {
  it('picks the original or a searched language', async () => {
    const user = userEvent.setup()
    const onPick = vi.fn()
    render(<LanguageSheet open lang="fr" recent={['fr']} onPick={onPick} onClose={() => {}} />)
    expect(screen.getByRole('button', { name: /Français/ })).toHaveAttribute('aria-pressed', 'true')
    await user.click(screen.getByRole('button', { name: 'As you wrote it' }))
    expect(onPick).toHaveBeenLastCalledWith(null)

    await user.type(screen.getByLabelText('Search'), 'ewe')
    await user.click(screen.getByRole('button', { name: /Eʋegbe/ }))
    expect(onPick).toHaveBeenLastCalledWith('ee')
  })
})
