import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Photo, Trip } from '../lib/api'
import * as api from '../lib/api'
import { TripExportDialog } from './TripExportDialog'
import * as builder from './tripPage/buildTripPage'
import * as loader from './tripPage/tripPageData'

const trip = {
  id: 't1',
  name: 'Porto',
  destinations: [],
  start_date: '2024-06-10',
  end_date: '2024-06-10',
  base_currency: 'EUR',
} as unknown as Trip

function mockTrip(photoCount: number) {
  const photos = Array.from({ length: photoCount }, (_, i) => ({
    id: `p${i}`,
    size_bytes: 4_000_000,
  })) as Photo[]
  vi.spyOn(loader, 'loadTripPage').mockResolvedValue({
    trip,
    days: [{ day: { id: 'd1' } as api.Day, voices: [], photos }],
    people: [],
    rollup: null,
  })
  return vi.spyOn(builder, 'buildTripPage').mockResolvedValue({
    file: new File(['x'], 'Porto.html', { type: 'text/html' }),
    photosIn: photoCount,
    photosTotal: photoCount,
    failed: 0,
  })
}

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:page')
  URL.revokeObjectURL = vi.fn()
  render(<TripExportDialog trip={trip} onClose={() => {}} />)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const make = () => fireEvent.click(screen.getByRole('button', { name: 'Make the page' }))

describe('TripExportDialog', () => {
  it('makes a small trip straight away and offers the file', async () => {
    const build = mockTrip(3)
    fireEvent.click(screen.getByLabelText('Budget and prices'))
    make()
    const link = await screen.findByRole('link', { name: 'Download to this device' })
    expect(link).toHaveAttribute('download', 'Porto.html')
    expect(build.mock.calls[0][1]).toMatchObject({ quality: 'phone', limit: Infinity })
    expect(vi.mocked(loader.loadTripPage).mock.calls[0][1]).toEqual({
      photos: true,
      diary: true,
      people: true,
      prices: false,
    })
  })

  it('asks for a size when the file would be big', async () => {
    const build = mockTrip(200)
    make()
    // 200 phone photos: about 107 MB, plus the page itself.
    fireEvent.click(await screen.findByLabelText(/^50% · 54 MB/))
    make()
    await waitFor(() => expect(build).toHaveBeenCalled())
    expect(build.mock.calls[0][1].limit).toBeCloseTo(53_833_400, -5)
  })

  it('takes a custom size, but not below one photo per day', async () => {
    const build = mockTrip(200)
    make()
    fireEvent.click(await screen.findByLabelText(/^Custom/))
    fireEvent.change(screen.getByLabelText(/in MB/), { target: { value: '0.5' } })
    make()
    expect(await screen.findByRole('alert')).toHaveTextContent(/smallest this file can be is 2 MB/)
    expect(build).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText(/in MB/), { target: { value: '80' } })
    make()
    await waitFor(() => expect(build.mock.calls[0]?.[1].limit).toBe(80_000_000))
  })

  it('says so when the trip can’t be read', async () => {
    vi.spyOn(loader, 'loadTripPage').mockRejectedValue(new Error('offline'))
    make()
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /check your connection.*\(offline\)/i,
    )
  })

  it('exports every trip when no trip is given', async () => {
    cleanup()
    render(<TripExportDialog onClose={() => {}} />)
    const build = mockTrip(3)
    const trips = vi.spyOn(api, 'fetchTrips')
    trips.mockResolvedValue({ current: [], upcoming: [], past: [] })
    make()
    expect(await screen.findByRole('alert')).toHaveTextContent('You have no trips to export yet.')
    const book = await loader.loadTripPage(trip, {} as never, new AbortController().signal)
    vi.spyOn(loader, 'loadAllTrips').mockResolvedValue([book, book])
    make()
    expect(await screen.findByText('Your trips are ready')).toBeInTheDocument()
    expect(build.mock.calls[0][0]).toHaveLength(2)
    expect(build.mock.calls[0][1]).toMatchObject({ all: true })
  })

  it('hands over to the Google Docs export', async () => {
    vi.spyOn(api, 'fetchDriveConnection').mockResolvedValue({ connected: true })
    fireEvent.click(screen.getByLabelText(/Google Docs/))
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(
      await screen.findByRole('heading', { name: 'Export to Google Docs' }),
    ).toBeInTheDocument()
  })
})
