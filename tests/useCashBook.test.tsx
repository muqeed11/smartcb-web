// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { act, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { useCashBook } from '../src/hooks/useCashBook'
import { db, getCachedBook } from '../src/db/localDb'
import { AuthExpiredError, ensureFreshToken, type Session } from '../src/auth/googleAuth'
import { downloadBook, findOrCreateFolder, listBooks, uploadBook, GOOGLE_SHEET_MIME } from '../src/drive/driveApi'
import { bytesToArrayBuffer, parseWorkbook, serializeWorkbook } from '../src/ledger/excel'

vi.mock('../src/auth/googleAuth', async (original) => ({ ...await original<object>(), ensureFreshToken: vi.fn() }))
vi.mock('../src/drive/driveApi', async (original) => ({
  ...await original<object>(), downloadBook: vi.fn(), findOrCreateFolder: vi.fn(), listBooks: vi.fn(), uploadBook: vi.fn(),
}))

const session = { email: 'test@example.com', accessToken: 'token' } as Session
const books = ['a', 'b'].map((id) => ({ id, name: id, mimeType: GOOGLE_SHEET_MIME }))
const buffer = (description: string) => bytesToArrayBuffer(serializeWorkbook([
  { date: '2026-10-18', description, cashIn: 10, cashOut: 0, balance: 10 },
]))
let api: ReturnType<typeof useCashBook>
let root: Root
function Probe() {
  const value = useCashBook(session)
  useEffect(() => { api = value })
  return null
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}
async function waitFor(check: () => boolean) {
  const deadline = Date.now() + 4000
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for async work')
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
  }
}
beforeEach(async () => {
  vi.resetAllMocks()
  // fake-indexeddb uses Node's structuredClone, so use the same ArrayBuffer realm.
  vi.stubGlobal('ArrayBuffer', structuredClone(new ArrayBuffer(0)).constructor)
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  localStorage.clear()
  await db.delete()
  await db.open()
  vi.mocked(ensureFreshToken).mockResolvedValue(session)
  vi.mocked(findOrCreateFolder).mockResolvedValue('folder')
  vi.mocked(listBooks).mockResolvedValue(books)
  vi.mocked(downloadBook).mockImplementation(async (_token, fileId) => buffer(fileId))
  vi.mocked(uploadBook).mockImplementation(async (_token, _id, _name, rows, previous, sheet) =>
    bytesToArrayBuffer(serializeWorkbook(rows, previous, sheet)))
  root = createRoot(document.createElement('div'))
  await act(async () => { root.render(<Probe />) })
  await waitFor(() => api.books.length === 2)
})
afterEach(async () => {
  await act(async () => { root.unmount() })
  await db.delete()
})

test('a late download for A never replaces the open book B', async () => {
  const delayed = deferred<ArrayBuffer>()
  vi.mocked(downloadBook).mockImplementation(async (_token, fileId) => fileId === 'a' ? delayed.promise : buffer('B rows'))
  let opening!: Promise<void>
  await act(async () => { opening = api.selectBook('a') })
  await waitFor(() => vi.mocked(downloadBook).mock.calls.length === 1)
  await act(async () => { api.closeBook(); await api.selectBook('b') })
  await act(async () => { delayed.resolve(buffer('A rows')); await opening })
  expect(api.activeId).toBe('b')
  expect(api.rows[0].description).toBe('B rows')
  expect(api.loading).toBe(false)
  expect((await getCachedBook(session.email, 'a'))?.rows[0].description).toBe('A rows')
})

test('only uploads the open book when Sync is requested', async () => {
  await act(async () => { await api.selectBook('a') })
  await act(async () => { await api.addEntry({ description: 'A pending entry', amount: 20, kind: 'in' }) })
  await act(async () => { api.closeBook(); await api.selectBook('b') })
  const delayed = deferred<ArrayBuffer>()
  vi.mocked(uploadBook).mockImplementationOnce(async () => delayed.promise)
  await act(async () => {
    window.dispatchEvent(new Event('online'))
    await api.reconnect()
    await api.reload()
    await api.selectBook('a')
  })
  expect(vi.mocked(uploadBook)).not.toHaveBeenCalled()
  expect(api.syncStatus).toBe('local')
  let syncing!: Promise<boolean>
  await act(async () => { syncing = api.sync() })
  await waitFor(() => vi.mocked(uploadBook).mock.calls.length === 1)
  await act(async () => { api.closeBook(); await api.selectBook('b') })
  const upload = vi.mocked(uploadBook).mock.calls[0]
  expect(upload[1]).toBe('a')
  expect(upload[3].at(-1)?.description).toBe('A pending entry')
  expect(parseWorkbook(upload[4]!, 'Ledger').at(-1)?.description).toBe('A pending entry')
  expect(api.rows[0].description).toBe('b')
  await act(async () => { await api.addEntry({ description: 'B pending entry', amount: 30, kind: 'out' }) })
  expect(api.syncStatus).toBe('local')
  await act(async () => { delayed.resolve(buffer('A uploaded')); await syncing })
  await waitFor(() => api.syncStatus === 'local')
  expect(api.activeId).toBe('b')
  expect(api.rows.at(-1)?.description).toBe('B pending entry')
  expect((await getCachedBook(session.email, 'b'))?.dirty).toBe(true)
})

test('opens a cached book with an expired token and renews access on Sync', async () => {
  await act(async () => { await api.selectBook('a') })
  const token = vi.mocked(ensureFreshToken)
  token.mockClear()
  let renewed = false
  token.mockImplementation(async (options) => {
    if (options?.interactive) renewed = true
    if (renewed) return session
    throw new AuthExpiredError()
  })
  await act(async () => { api.closeBook(); await api.selectBook('a') })
  expect(api.rows[0].description).toBe('a')
  expect(api.authExpired).toBe(true)
  expect(token.mock.calls).toEqual([[]])
  await act(async () => {
    await api.addEntry({ description: 'Local entry', amount: 10, kind: 'in' })
    await api.sync()
  })
  expect(token).toHaveBeenCalledWith({ interactive: true })
  expect(uploadBook).toHaveBeenCalledTimes(1)
  expect(api.authExpired).toBe(false)
})

test('reuses a stored Google token until expiry or rejection', async () => {
  const auth = await vi.importActual<typeof import('../src/auth/googleAuth')>('../src/auth/googleAuth')
  const stored = { ...session, expiresAt: Date.now() + 30_000 }
  localStorage.setItem('smartcb.session.v2', JSON.stringify(stored))
  await expect(auth.ensureFreshToken()).resolves.toEqual(stored)
  auth.expireAccessToken('older-token')
  await expect(auth.ensureFreshToken()).resolves.toEqual(stored)
  auth.expireAccessToken(stored.accessToken)
  expect(auth.getSession()?.email).toBe(stored.email)
  await expect(auth.ensureFreshToken()).rejects.toBeInstanceOf(AuthExpiredError)
})

test('closing a book invalidates pending loads and never reopens it', async () => {
  const delayed = deferred<ArrayBuffer>()
  vi.mocked(downloadBook).mockReturnValue(delayed.promise)
  let opening!: Promise<void>
  await act(async () => { opening = api.selectBook('a') })
  await waitFor(() => vi.mocked(downloadBook).mock.calls.length === 1)
  await act(async () => { api.closeBook(); delayed.resolve(buffer('late')); await opening })
  expect(api.activeId).toBeNull()
  expect(api.rows).toEqual([])
  expect(api.syncStatus).toBe('idle')
})
