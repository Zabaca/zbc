/** The few readers every part of the store uses on a row SQLite answered: nothing from outside is assumed to be the type it claims. */

export type Row = Record<string, unknown>

/** A string, or '' for anything else: JSON from outside is never assumed to be the type it claims. */
export const text = (v: unknown): string => (typeof v === 'string' ? v : '')
export const textOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/** JSON out of a column the store itself wrote; anything unreadable is the empty value, never a throw. */
export function jsonArray<T>(v: unknown): T[] {
  if (typeof v !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(v)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}
