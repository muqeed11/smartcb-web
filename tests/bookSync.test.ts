import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { afterAll, beforeEach, expect, test, vi } from 'vitest'
import { acknowledgeUpload, cacheDownloadedBook, cachedWorkbook, db, getCachedBook, saveCachedBook, saveSheetRows } from '../src/db/localDb'
import { createBookSync } from '../src/drive/bookSync'
import { createBook, GOOGLE_SHEET_MIME, uploadBook } from '../src/drive/driveApi'
import { bytesToArrayBuffer, parseWorkbook, serializeWorkbook, type LedgerRow } from '../src/ledger/excel'

const email = 'owner@example.com'
const rows = (description: string): LedgerRow[] => [{ date: '2026-10-18', description, cashIn: 10, cashOut: 0, balance: 10 }]
function workbook() {
  return bytesToArrayBuffer(serializeWorkbook(rows('second tab'),
    bytesToArrayBuffer(serializeWorkbook(rows('first tab'), null, 'First')), 'Second'))
}
async function seed(fileId = 'a', account = email) {
  return cacheDownloadedBook(account, { id: fileId, name: fileId, mimeType: GOOGLE_SHEET_MIME }, 'folder', workbook(), undefined)
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}
beforeEach(async () => {
  vi.unstubAllGlobals()
  await db.delete()
  await db.open()
})
afterAll(async () => { await db.delete() })

test('migrates legacy caches without losing pending edits', async () => {
  await db.delete()
  const legacy = new Dexie('smartcb')
  legacy.version(1).stores({ books: 'fileId, userEmail' })
  await legacy.table('books').put({ fileId: 'a', userEmail: email, name: 'Old', folderId: 'folder', rows: rows('unsynced'), dirty: true, lastSyncedAt: null, sheetName: 'First' })
  legacy.close()
  await db.open()
  expect((await getCachedBook(email, 'a'))?.rows).toEqual(rows('unsynced'))
  const merged = await seed()
  expect(parseWorkbook(cachedWorkbook(merged), 'First')).toEqual(rows('unsynced'))
  expect(parseWorkbook(cachedWorkbook(merged), 'Second')).toEqual(rows('second tab'))
  expect(merged.dirty).toBe(true)
  const edited = await saveSheetRows(email, 'a', 'Second', rows('second offline edit'))
  const reloaded = await cacheDownloadedBook(email, { id: 'a', name: 'Old' }, 'folder', workbook(), edited.revision)
  expect(parseWorkbook(reloaded.workbook!, 'First')).toEqual(rows('unsynced'))
  expect(parseWorkbook(reloaded.workbook!, 'Second')).toEqual(rows('second offline edit'))
})

test('isolates accounts, files and every worksheet, including offline tab edits', async () => {
  await seed('a')
  await seed('b')
  await seed('a', 'other@example.com')
  await saveSheetRows(email, 'a', 'First', rows('A first edit'))
  const edited = await saveSheetRows(email, 'a', 'Second', rows('A second edit'))
  expect(parseWorkbook(cachedWorkbook(edited), 'First')).toEqual(rows('A first edit'))
  expect(parseWorkbook(cachedWorkbook(edited), 'Second')).toEqual(rows('A second edit'))
  expect((await getCachedBook(email, 'b'))?.rows).toEqual(rows('first tab'))
  expect((await getCachedBook('other@example.com', 'a'))?.dirty).toBe(false)
  db.close()
  await db.open()
  expect((await getCachedBook(email, 'a'))?.dirtySheets).toEqual(['First', 'Second'])
})

test('keeps edits made during an upload pending until the next manual sync', async () => {
  await seed()
  await saveSheetRows(email, 'a', 'First', rows('version one'))
  const started = deferred(), finish = deferred()
  const upload = vi.fn(async () => {
    if (upload.mock.calls.length === 1) { started.resolve(); await finish.promise }
  })
  const sync = createBookSync(upload)
  const first = sync(email, 'a')
  expect(sync(email, 'a')).toBe(first)
  await started.promise
  await saveSheetRows(email, 'a', 'Second', rows('version two'))
  finish.resolve()
  await first
  expect(upload).toHaveBeenCalledTimes(1)
  expect((await getCachedBook(email, 'a'))?.dirty).toBe(true)
  await sync(email, 'a')
  expect(upload).toHaveBeenCalledTimes(2)
  const latest = await getCachedBook(email, 'a')
  expect(latest?.dirty).toBe(false)
  expect(parseWorkbook(latest!.workbook!, 'First')).toEqual(rows('version one'))
  expect(parseWorkbook(latest!.workbook!, 'Second')).toEqual(rows('version two'))
})

test('a pending upload uses the correct file snapshot while another file changes', async () => {
  await seed('a'); await seed('b')
  await saveSheetRows(email, 'a', 'First', rows('A data'))
  const started = deferred(), finish = deferred()
  const snapshots: { id: string; data: string }[] = []
  const sync = createBookSync(async (snapshot) => {
    started.resolve()
    if (snapshot.fileId === 'a') await finish.promise
    snapshots.push({ id: snapshot.fileId, data: snapshot.rows[0].description })
  })
  const pending = sync(email, 'a')
  await started.promise
  await saveSheetRows(email, 'b', 'Second', rows('B data'))
  await sync(email, 'b')
  finish.resolve()
  await pending
  expect(snapshots).toEqual([{ id: 'b', data: 'B data' }, { id: 'a', data: 'A data' }])
})

test('late downloads cannot replace edits or revert a completed upload', async () => {
  const original = await seed()
  const changed = await saveSheetRows(email, 'a', 'First', rows('local edit'))
  expect((await cacheDownloadedBook(email, { id: 'a', name: 'a' }, 'folder', workbook(), original.revision)).rows).toEqual(changed.rows)
  await acknowledgeUpload(changed)
  const result = await cacheDownloadedBook(email, { id: 'a', name: 'a' }, 'folder', workbook(), changed.revision)
  expect(parseWorkbook(result.workbook!, 'First')).toEqual(rows('local edit'))
  expect(result.dirty).toBe(false)
})

test('failed uploads retain dirty data and clean books never upload', async () => {
  await seed()
  const upload = vi.fn(async () => { throw new Error('offline') })
  const sync = createBookSync(upload)
  await sync(email, 'a')
  expect(upload).not.toHaveBeenCalled()
  await saveSheetRows(email, 'a', 'First', rows('pending'))
  await expect(sync(email, 'a')).rejects.toThrow('offline')
  expect((await getCachedBook(email, 'a'))?.dirty).toBe(true)
})

test('legacy incomplete workbooks cannot sync until other worksheets are recovered', async () => {
  await saveCachedBook({ fileId: 'a', userEmail: email, name: 'Old', folderId: 'folder', rows: rows('local'), dirty: true, lastSyncedAt: null })
  const upload = vi.fn()
  await expect(createBookSync(upload)(email, 'a')).rejects.toThrow('full workbook')
  expect(upload).not.toHaveBeenCalled()
})

test('creates a native Google Sheet and keeps that type on subsequent uploads', async () => {
  const fetch = vi.fn(async () => new Response(JSON.stringify({ id: 'new', name: 'Cash', mimeType: GOOGLE_SHEET_MIME })))
  vi.stubGlobal('fetch', fetch)
  await createBook('token', 'folder', 'Cash.xlsx')
  const request = fetch.mock.calls[0] as unknown as [string, RequestInit]
  expect(request[0]).toContain('uploadType=multipart')
  const body = await (request[1].body as Blob).text()
  expect(body).toContain(JSON.stringify({ name: 'Cash', mimeType: GOOGLE_SHEET_MIME, parents: ['folder'] }))
  await uploadBook('token', 'new', 'Cash', rows('entry'), workbook(), 'First', GOOGLE_SHEET_MIME)
  const update = fetch.mock.calls[1] as unknown as [string, RequestInit]
  expect(update[0]).toContain('/files/new?')
  expect(await (update[1].body as Blob).text()).toContain(JSON.stringify({ name: 'Cash', mimeType: GOOGLE_SHEET_MIME }))
})
