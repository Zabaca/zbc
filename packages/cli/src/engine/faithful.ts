/**
 * Keeping a value and its type through a write of a whole file. sops reads YAML
 * its own way: unquoted, `2024-06-20` is a date to it, `1_000` a thousand.
 */

import { Document, visit } from 'yaml'

/**
 * `source` as the YAML sops is given: every string and key quoted. A `Document`
 * keeps its comments.
 */
export function yamlForSops(source: Record<string, unknown> | Document): string {
  const document =
    source instanceof Document
      ? source
      : new Document(source, { aliasDuplicateObjects: false, version: '1.2' })
  visit(document, {
    Scalar(position, node) {
      // sops takes no key that is not a string.
      if (position === 'key' && typeof node.value !== 'string') {
        node.value = node.source ?? String(node.value)
      }
      if (typeof node.value === 'string') node.type = 'QUOTE_DOUBLE'
    },
  })
  return (
    document
      .toString({ lineWidth: 0, doubleQuotedAsJSON: true })
      // What JSON leaves as it is and YAML does not take, or folds as a line end.
      .replace(
        /[\u007f-\u009f\u2028\u2029\ufeff]/g,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
      )
  )
}

/** `value` with each integer a number where a number holds it, else as it was read. */
export function exact<T>(value: T): T {
  if (typeof value === 'bigint') {
    return (Number.isSafeInteger(Number(value)) ? Number(value) : value) as T
  }
  if (Array.isArray(value)) return value.map(exact) as T
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, exact(item)])) as T
}

/**
 * The dotted paths where `read` is not `meant`, in value or in type. An integer
 * too large for a number is read as its digits.
 */
export function differences(meant: unknown, read: unknown, path: string[] = []): string[] {
  if (typeof meant === 'bigint') return read === String(meant) ? [] : [path.join('.')]
  if (meant === null || typeof meant !== 'object') {
    return Object.is(meant, read) || meant === read ? [] : [path.join('.')]
  }
  if (read === null || typeof read !== 'object' || Array.isArray(meant) !== Array.isArray(read)) {
    return [path.join('.')]
  }
  const [was, is] = [meant as Record<string, unknown>, read as Record<string, unknown>]
  return [...new Set([...Object.keys(was), ...Object.keys(is)])].flatMap((key) =>
    differences(was[key], is[key], [...path, key]),
  )
}

/**
 * What a sops document shows of its values with no key: every path, each
 * encrypted value's type and length, and each plain value.
 */
export function outline(document: Record<string, unknown>): string {
  const { sops: _, ...values } = document
  return JSON.stringify(values, (_key, value) =>
    typeof value === 'string'
      ? value.replace(
          /^ENC\[AES256_GCM,data:(.*),iv:.+,tag:.+,type:(.+)\]$/,
          (_all, data: string, type: string) => `ENC ${type} ${data.length}`,
        )
      : value,
  )
}
