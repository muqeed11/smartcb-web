import { acknowledgeUpload, getCachedBook, type CachedBook } from '../db/localDb'

type Upload = (snapshot: CachedBook) => Promise<void>

// Both the target and data come from one durable snapshot, never from the open UI.
export function createBookSync(upload: Upload) {
  const pending = new Map<string, Promise<CachedBook | undefined>>()
  return function sync(email: string, fileId: string): Promise<CachedBook | undefined> {
    const key = JSON.stringify([email, fileId])
    const existing = pending.get(key)
    if (existing) return existing
    const run = async () => {
      const current = await getCachedBook(email, fileId)
      if (!current?.dirty) return current
      if (!current.workbook) throw new Error('Reconnect to load the full workbook before syncing')
      await upload(current)
      return acknowledgeUpload(current)
    }
    // Serialize uploads across browser tabs as well as within this app instance.
    const task = (typeof navigator !== 'undefined' && navigator.locks
      ? navigator.locks.request(`smartcb.sync.${key}`, run)
      : run()).finally(() => pending.delete(key))
    pending.set(key, task)
    return task
  }
}
