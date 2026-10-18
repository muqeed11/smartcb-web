import Dexie, { type Table } from 'dexie'
import { bytesToArrayBuffer, listSheetNames, parseWorkbook, serializeWorkbook, type LedgerRow } from '../ledger/excel'
import type { DriveBook } from '../drive/driveApi'

export type CachedBook = {
  fileId: string
  userEmail: string
  name: string
  folderId: string
  rows: LedgerRow[]
  dirty: boolean
  lastSyncedAt: number | null
  sheetName?: string
  sheets?: string[]
  mimeType?: string
  workbook?: ArrayBuffer
  revision?: number
  dirtySheets?: string[]
}

class SmartCBDatabase extends Dexie {
  books!: Table<CachedBook, [string, string]>

  constructor() {
    super('smartcb')
    this.version(1).stores({
      books: 'fileId, userEmail',
    })
    this.version(2).stores({
      books: 'fileId, userEmail',
      cachedBooks: '[userEmail+fileId], userEmail',
    }).upgrade(async (tx) => {
      const legacy = await tx.table('books').toArray() as CachedBook[]
      await tx.table('cachedBooks').bulkPut(legacy)
    })
    this.version(3).stores({ books: null })
    this.books = this.table('cachedBooks')
  }
}

export const db = new SmartCBDatabase()

export async function getCachedBook(email: string, fileId: string): Promise<CachedBook | undefined> {
  return db.books.get([email, fileId])
}

export async function listCachedBooks(email: string): Promise<CachedBook[]> {
  return db.books.where('userEmail').equals(email).toArray()
}

export async function saveCachedBook(book: CachedBook): Promise<void> {
  await db.books.put(book)
}

export function cachedWorkbook(book: CachedBook): ArrayBuffer {
  return book.workbook ?? bytesToArrayBuffer(serializeWorkbook(book.rows, null, book.sheetName ?? 'Ledger'))
}

// Merge inside a transaction: edits made while a download was pending must win.
export async function cacheDownloadedBook(
  email: string, book: DriveBook, folderId: string, buffer: ArrayBuffer,
  expectedRevision: number | undefined,
): Promise<CachedBook> {
  return db.transaction('rw', db.books, async () => {
    const current = await getCachedBook(email, book.id)
    if (current && current.revision !== expectedRevision) return current
    let workbook = buffer
    if (current?.dirty) {
      for (const name of current.dirtySheets ?? [current.sheetName ?? 'Ledger']) {
        workbook = bytesToArrayBuffer(serializeWorkbook(
          parseWorkbook(cachedWorkbook(current), name), workbook, name,
        ))
      }
    }
    const sheets = listSheetNames(workbook)
    const sheetName = current?.sheetName && sheets.includes(current.sheetName)
      ? current.sheetName
      : sheets.find((name) => parseWorkbook(workbook, name).length > 0) ?? sheets[0] ?? 'Ledger'
    const next: CachedBook = {
      ...current, fileId: book.id, userEmail: email, name: book.name, mimeType: book.mimeType,
      folderId, workbook, sheets, sheetName, rows: parseWorkbook(workbook, sheetName),
      dirty: current?.dirty ?? false, revision: (current?.revision ?? 0) + 1,
      dirtySheets: current?.dirty ? current.dirtySheets ?? [current.sheetName ?? 'Ledger'] : [],
      lastSyncedAt: current?.dirty ? current.lastSyncedAt : Date.now(),
    }
    await saveCachedBook(next)
    return next
  })
}

export async function saveSheetRows(email: string, fileId: string, sheetName: string, rows: LedgerRow[]): Promise<CachedBook> {
  return db.transaction('rw', db.books, async () => {
    const current = await getCachedBook(email, fileId)
    if (!current) throw new Error('Open this sheet before editing it')
    // A legacy cache only contains one worksheet. Fetch the full workbook first.
    if (!current.workbook) throw new Error('Reconnect to load the full workbook before editing')
    const workbook = bytesToArrayBuffer(serializeWorkbook(rows, current.workbook, sheetName))
    const next: CachedBook = {
      ...current, workbook, rows, sheetName, sheets: listSheetNames(workbook), dirty: true,
      revision: (current.revision ?? 0) + 1,
      dirtySheets: [...new Set([...(current.dirtySheets ?? (current.dirty ? [current.sheetName ?? 'Ledger'] : [])), sheetName])],
    }
    await saveCachedBook(next)
    return next
  })
}

export async function acknowledgeUpload(snapshot: CachedBook): Promise<CachedBook | undefined> {
  return db.transaction('rw', db.books, async () => {
    const current = await getCachedBook(snapshot.userEmail, snapshot.fileId)
    if (!current || current.revision !== snapshot.revision) return current
    const next = { ...current, dirty: false, dirtySheets: [], lastSyncedAt: Date.now(), revision: (current.revision ?? 0) + 1 }
    await saveCachedBook(next)
    return next
  })
}
