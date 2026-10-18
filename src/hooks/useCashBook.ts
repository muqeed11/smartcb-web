import { useCallback, useEffect, useRef, useState } from 'react'
import { AuthExpiredError, ensureFreshToken, signIn, type Session } from '../auth/googleAuth'
import { cacheDownloadedBook, cachedWorkbook, getCachedBook, listCachedBooks, saveSheetRows, type CachedBook } from '../db/localDb'
import { createBookSync } from '../drive/bookSync'
import {
  createBook,
  downloadBook,
  DriveAuthError,
  findOrCreateFolder,
  getBook,
  listBooks,
  uploadBook,
  type DriveBook,
} from '../drive/driveApi'
import { pickWorkbooks } from '../drive/picker'
import {
  formatDateTime,
  parseWorkbook,
  recomputeBalances,
  type LedgerRow,
} from '../ledger/excel'

export type SyncStatus = 'idle' | 'local' | 'syncing' | 'synced' | 'offline' | 'error'

const LAST_BOOK_KEY = 'smartcb.lastBookId'
const CATALOG_KEY = 'smartcb.catalog.v1'

type BookCatalog = { folderId: string; books: DriveBook[] }

function lastBookKey(email: string): string {
  return `${LAST_BOOK_KEY}.${email}`
}

function catalogKey(email: string): string {
  return `${CATALOG_KEY}.${email}`
}

function loadCatalog(email: string): BookCatalog | null {
  try {
    const raw = localStorage.getItem(catalogKey(email))
    if (!raw) return null
    const parsed = JSON.parse(raw) as BookCatalog
    if (!parsed.folderId || !Array.isArray(parsed.books)) return null
    return parsed
  } catch {
    return null
  }
}

function saveCatalog(email: string, folderId: string, books: DriveBook[]): void {
  localStorage.setItem(catalogKey(email), JSON.stringify({ folderId, books }))
}

function pickedKey(email: string): string {
  return `smartcb.pickedFileIds.${email}`
}

function loadPickedIds(email: string): string[] {
  try {
    const raw = localStorage.getItem(pickedKey(email))
    const parsed = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

function savePickedIds(email: string, ids: string[]): void {
  localStorage.setItem(pickedKey(email), JSON.stringify([...new Set(ids)]))
}

function mergeBooks(current: DriveBook[], extra: DriveBook[]): DriveBook[] {
  const byId = new Map(current.map((book) => [book.id, book]))
  for (const book of extra) byId.set(book.id, book)
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name))
}

async function loadPickedBooks(token: string, email: string): Promise<DriveBook[]> {
  const books: DriveBook[] = []
  for (const fileId of loadPickedIds(email)) {
    try {
      books.push(await getBook(token, fileId))
    } catch {
      // Picked file may have been deleted or access revoked.
    }
  }
  return books
}

export function useCashBook(session: Session | null, onAuthExpired?: () => void) {
  const email = session?.email
  const initialCatalog = email ? loadCatalog(email) : null

  const [books, setBooks] = useState<DriveBook[]>(initialCatalog?.books ?? [])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [lastBookId, setLastBookId] = useState<string | null>(() =>
    email ? localStorage.getItem(lastBookKey(email)) : null,
  )
  const [rows, setRows] = useState<LedgerRow[]>([])
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('idle')
  const [syncError, setSyncError] = useState<string | null>(null)
  const [listing, setListing] = useState(!initialCatalog?.books.length)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [authExpired, setAuthExpired] = useState(false)
  const [sheets, setSheets] = useState<string[]>([])
  const [activeSheet, setActiveSheet] = useState<string | null>(null)

  const rowsRef = useRef<LedgerRow[]>([])
  const booksRef = useRef<DriveBook[]>(initialCatalog?.books ?? [])
  const folderRef = useRef<string | null>(initialCatalog?.folderId ?? null)
  const activeRef = useRef<string | null>(null)
  const sheetRef = useRef<string | null>(null)
  const currentBookRef = useRef<CachedBook | null>(null)
  const timersRef = useRef(new Map<string, number>())
  const selectionRef = useRef(0)
  const mountedRef = useRef(true)
  const [syncBook] = useState(() => createBookSync(async (snapshot) => {
      const fresh = await ensureFreshToken()
      if (fresh.email !== snapshot.userEmail) throw new AuthExpiredError()
      await uploadBook(fresh.accessToken, snapshot.fileId, snapshot.name, snapshot.rows,
        snapshot.workbook, snapshot.sheetName ?? 'Ledger', snapshot.mimeType)
    }))
  const onAuthExpiredRef = useRef(onAuthExpired)

  useEffect(() => { onAuthExpiredRef.current = onAuthExpired }, [onAuthExpired])

  const rememberBook = useCallback((email: string, fileId: string) => {
    localStorage.setItem(lastBookKey(email), fileId)
    setLastBookId(fileId)
  }, [])

  const handleAuthError = useCallback((error: unknown) => {
    if (error instanceof DriveAuthError || error instanceof AuthExpiredError) {
      setAuthExpired(true)
      onAuthExpiredRef.current?.()
      return true
    }
    return false
  }, [])

  const pushToDrive = useCallback(async (fileId: string, interactive = false): Promise<boolean> => {
    if (!email || !navigator.onLine) {
      if (activeRef.current === fileId) setSyncStatus('offline')
      return false
    }
    const isActive = () => mountedRef.current && activeRef.current === fileId
    if (isActive()) {
      setSyncStatus('syncing')
      setSyncError(null)
    }
    try {
      const fresh = await ensureFreshToken({ interactive })
      if (fresh.email !== email) throw new AuthExpiredError()
      const synced = await syncBook(email, fileId)
      if (isActive()) {
        const latest = await getCachedBook(email, fileId)
        if (isActive()) {
          setSyncStatus(latest?.dirty ? 'local' : synced ? 'synced' : 'idle')
          setAuthExpired(false)
        }
      }
      return true
    } catch (error) {
      if (!mountedRef.current) return false
      if (handleAuthError(error)) {
        if (isActive()) setSyncStatus('offline')
        return false
      }
      if (isActive()) {
        setSyncStatus('error')
        setSyncError(error instanceof Error ? error.message : 'Could not sync to Drive')
      }
      return false
    }
  }, [email, handleAuthError, syncBook])

  const scheduleSync = useCallback((fileId: string) => {
    window.clearTimeout(timersRef.current.get(fileId))
    timersRef.current.set(fileId, window.setTimeout(() => {
      timersRef.current.delete(fileId)
      void pushToDrive(fileId)
    }, 1500))
  }, [pushToDrive])

  const applyCachedLedger = useCallback((cached: CachedBook) => {
    const sheet = cached.sheetName ?? 'Ledger'
    const names = cached.sheets?.length ? cached.sheets : [sheet]
    setSheets(names)
    setActiveSheet(sheet)
    sheetRef.current = sheet
    currentBookRef.current = cached
    rowsRef.current = cached.rows
    setRows(cached.rows)
    setSyncError(null)
    setSyncStatus(cached.dirty ? 'local' : navigator.onLine ? 'synced' : 'offline')
    if (cached.folderId) {
      folderRef.current = cached.folderId
    }
  }, [])

  const loadBook = useCallback(
    async (token: string, email: string, book: DriveBook, selection: number) => {
      const cached = await getCachedBook(email, book.id)
      const folder = folderRef.current ?? ''
      if (!book.mimeType) book = await getBook(token, book.id)
      const buffer = await downloadBook(token, book.id, book.mimeType)
      const next = await cacheDownloadedBook(email, book, folder, buffer, cached?.revision)
      if (mountedRef.current && selectionRef.current === selection && activeRef.current === book.id) {
        // Keep the selected worksheet if the user changed tabs during this download.
        const name = sheetRef.current
        applyCachedLedger(name && next.sheets?.includes(name)
          ? { ...next, sheetName: name, rows: parseWorkbook(cachedWorkbook(next), name) } : next)
        setAuthExpired(false)
      }
      if (next.dirty && mountedRef.current) scheduleSync(book.id)
    },
    [applyCachedLedger, scheduleSync],
  )

  const rememberCatalog = useCallback((email: string, folder: string, listed: DriveBook[]) => {
    folderRef.current = folder
    setBooks(listed)
    booksRef.current = listed
    saveCatalog(email, folder, listed)
    setLastBookId(localStorage.getItem(lastBookKey(email)))
    setAuthExpired(false)
  }, [])

  const hydrateLocal = useCallback(async (email: string): Promise<boolean> => {
    setLastBookId(localStorage.getItem(lastBookKey(email)))
    const catalog = loadCatalog(email)
    if (catalog) {
      folderRef.current = catalog.folderId
      setBooks(catalog.books)
      booksRef.current = catalog.books
      return catalog.books.length > 0
    }
    const cached = await listCachedBooks(email)
    if (cached.length === 0) return false
    const folder = cached.find((item) => item.folderId)?.folderId ?? ''
    const listed = cached.map((item) => ({ id: item.fileId, name: item.name, mimeType: item.mimeType }))
    if (folder) {
      folderRef.current = folder
    }
    setBooks(listed)
    booksRef.current = listed
    return true
  }, [])

  const refreshFromDrive = useCallback(
    async (interactive = false) => {
      const fresh = await ensureFreshToken({ interactive })
      const folder = await findOrCreateFolder(fresh.accessToken)
      const listed = mergeBooks(
        await listBooks(fresh.accessToken, folder),
        await loadPickedBooks(fresh.accessToken, fresh.email),
      )
      rememberCatalog(fresh.email, folder, listed)
      return fresh
    },
    [rememberCatalog],
  )

  const bootstrap = useCallback(async () => {
    if (!email) {
      setListing(false)
      return
    }
    setActiveId(null)
    activeRef.current = null
    selectionRef.current += 1
    currentBookRef.current = null
    rowsRef.current = []
    setRows([])
    setSheets([])
    setActiveSheet(null)
    sheetRef.current = null
    setLoadError(null)
    const hadCache = await hydrateLocal(email)
    setListing(!hadCache)
    try {
      await refreshFromDrive(false)
    } catch (error) {
      if (handleAuthError(error)) return
      if (!hadCache) {
        setLoadError(error instanceof Error ? error.message : 'Could not read sheets in SmartCB')
      }
    } finally {
      setListing(false)
    }
  }, [email, handleAuthError, hydrateLocal, refreshFromDrive])

  useEffect(() => {
    mountedRef.current = true
    void bootstrap()
    const timers = timersRef.current
    return () => {
      mountedRef.current = false
      selectionRef.current += 1
      for (const timer of timers.values()) window.clearTimeout(timer)
      timers.clear()
    }
  }, [bootstrap])

  useEffect(() => {
    const resumePending = async () => {
      if (!email || !navigator.onLine) return
      const cached = await listCachedBooks(email)
      if (!mountedRef.current) return
      for (const book of cached) {
        if (book.dirty && book.workbook) void pushToDrive(book.fileId)
      }
    }
    const onOnline = () => { void resumePending() }
    void resumePending()
    const onOffline = () => setSyncStatus('offline')
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    }
  }, [email, pushToDrive])

  const selectBook = useCallback(
    async (fileId: string) => {
      if (!session) return
      const book = booksRef.current.find((item) => item.id === fileId)
      if (!book) return
      const selection = ++selectionRef.current
      setActiveId(fileId)
      activeRef.current = fileId
      currentBookRef.current = null
      rowsRef.current = []
      sheetRef.current = null
      setRows([])
      setSheets([])
      setActiveSheet(null)
      setSyncStatus('idle')
      setSyncError(null)
      setLoading(true)
      setLoadError(null)
      const cached = await getCachedBook(session.email, fileId)
      const isCurrent = () => mountedRef.current && selectionRef.current === selection
      if (!isCurrent()) return
      const hasCache = cached?.userEmail === session.email
      if (hasCache && cached) applyCachedLedger(cached)
      setLoading(!hasCache)
      try {
        const fresh = await ensureFreshToken({ interactive: true })
        if (fresh.email !== session.email) throw new AuthExpiredError()
        await loadBook(fresh.accessToken, fresh.email, book, selection)
        if (!isCurrent()) return
        rememberBook(session.email, fileId)
        setAuthExpired(false)
      } catch (error) {
        if (!isCurrent()) return
        if (hasCache) {
          if (!handleAuthError(error)) {
            setSyncStatus('error')
            setSyncError(error instanceof Error ? error.message : 'Could not refresh this sheet')
          }
          rememberBook(session.email, fileId)
          if (cached?.dirty && cached.workbook) scheduleSync(fileId)
          return
        }
        if (handleAuthError(error)) {
          setActiveId(null)
          activeRef.current = null
          return
        }
        setLoadError(error instanceof Error ? error.message : 'Could not open this sheet')
        setActiveId(null)
        activeRef.current = null
      } finally {
        if (isCurrent()) setLoading(false)
      }
    },
    [applyCachedLedger, handleAuthError, loadBook, rememberBook, scheduleSync, session],
  )

  const createNewBook = useCallback(
    async (rawName: string) => {
      if (!session) return
      const fresh = await ensureFreshToken({ interactive: true })
      const folder = folderRef.current ?? (await findOrCreateFolder(fresh.accessToken))
      folderRef.current = folder
      const created = await createBook(fresh.accessToken, folder, rawName)
      const listed = mergeBooks(booksRef.current, [created])
      rememberCatalog(fresh.email, folder, listed)
      await selectBook(created.id)
    },
    [rememberCatalog, selectBook, session],
  )

  const importFromDrive = useCallback(async () => {
    if (!session) return
    const fresh = await ensureFreshToken({ interactive: true })
    const picked = await pickWorkbooks(fresh.accessToken)
    if (picked.length === 0) return
    savePickedIds(fresh.email, [...loadPickedIds(fresh.email), ...picked.map((book) => book.id)])
    const listed = mergeBooks(booksRef.current, picked)
    const folder = folderRef.current ?? (await findOrCreateFolder(fresh.accessToken))
    rememberCatalog(fresh.email, folder, listed)
  }, [rememberCatalog, session])

  const closeBook = useCallback(() => {
    setActiveId(null)
    activeRef.current = null
    selectionRef.current += 1
    currentBookRef.current = null
    rowsRef.current = []
    setLoading(false)
    setRows([])
    setSheets([])
    setActiveSheet(null)
    sheetRef.current = null
    setSyncStatus('idle')
    setSyncError(null)
    setLoadError(null)
  }, [])

  const selectSheet = useCallback(
    async (name: string) => {
      const fileId = activeRef.current
      if (!email || !fileId || name === sheetRef.current) return
      const selection = selectionRef.current
      const cached = await getCachedBook(email, fileId)
      if (!cached || selectionRef.current !== selection || !cached.sheets?.includes(name)) return
      if (!cached.workbook && name !== cached.sheetName) {
        setSyncError('Reconnect to load all worksheets before switching tabs')
        return
      }
      setActiveSheet(name)
      sheetRef.current = name
      const parsed = parseWorkbook(cachedWorkbook(cached), name)
      currentBookRef.current = { ...cached, sheetName: name, rows: parsed }
      rowsRef.current = parsed
      setRows(parsed)
    },
    [email],
  )

  const commitRows = useCallback(
    async (next: LedgerRow[]) => {
      const fileId = activeRef.current
      const sheetName = sheetRef.current
      if (!email || !fileId || !sheetName || !currentBookRef.current) return
      const selection = selectionRef.current
      const saved = await saveSheetRows(email, fileId, sheetName, next)
      if (selectionRef.current === selection && sheetRef.current === sheetName) {
        rowsRef.current = next
        setRows(next)
        currentBookRef.current = saved
        setSyncStatus(navigator.onLine ? 'local' : 'offline')
      }
      scheduleSync(fileId)
    },
    [email, scheduleSync],
  )

  const addEntry = useCallback(
    async (entry: { description: string; amount: number; kind: 'in' | 'out' }) => {
      await commitRows(
        recomputeBalances([
          ...rowsRef.current,
          {
            date: formatDateTime(),
            description: entry.description.trim(),
            cashIn: entry.kind === 'in' ? entry.amount : 0,
            cashOut: entry.kind === 'out' ? entry.amount : 0,
            balance: 0,
          },
        ]),
      )
    },
    [commitRows],
  )

  const updateLatest = useCallback(
    async (entry: { description: string; amount: number; kind: 'in' | 'out' }) => {
      const current = rowsRef.current
      if (current.length === 0) return
      const last = current.at(-1)
      if (!last) return
      await commitRows(
        recomputeBalances([
          ...current.slice(0, -1),
          {
            date: last.date,
            description: entry.description.trim(),
            cashIn: entry.kind === 'in' ? entry.amount : 0,
            cashOut: entry.kind === 'out' ? entry.amount : 0,
            balance: 0,
          },
        ]),
      )
    },
    [commitRows],
  )

  const reconnect = useCallback(async () => {
    if (!email) return
    try {
      await signIn('')
    } catch {
      await signIn('select_account')
    }
    setAuthExpired(false)
    const fresh = await refreshFromDrive(false)
    if (fresh.email !== email) throw new AuthExpiredError()
    const fileId = activeRef.current
    const book = booksRef.current.find((item) => item.id === fileId)
    if (book) await loadBook(fresh.accessToken, fresh.email, book, selectionRef.current)
    for (const cached of await listCachedBooks(email)) {
      if (cached.dirty && cached.workbook) void pushToDrive(cached.fileId)
    }
  }, [email, loadBook, pushToDrive, refreshFromDrive])

  return {
    books,
    activeId,
    lastBookId,
    rows,
    syncStatus,
    syncError,
    listing,
    loading,
    loadError,
    authExpired,
    sheets,
    activeSheet,
    selectBook,
    selectSheet,
    createNewBook,
    importFromDrive,
    closeBook,
    addEntry,
    updateLatest,
    reconnect,
    retrySync: () => activeRef.current ? pushToDrive(activeRef.current, true) : Promise.resolve(false),
    reload: bootstrap,
  }
}
