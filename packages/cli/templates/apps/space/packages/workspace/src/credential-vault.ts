// THE CREDENTIAL VAULT: a credential is sealed before it reaches a SQL statement and opened after it is read, so a statement binds and returns only ciphertext.
//
// WHY. With Workers tracing on, every SQL statement's span is kept for seven days, readable by anyone in the account with access to Observability, and Cloudflare's documentation lists the values bound to the statement among
// its attributes. A credential that passes through a statement as a value (the Gmail refresh token, a browser's push keys) would be kept there. Sealed, the statement carries a string that is useless without a key that is
// never in a statement: a Worker secret (`SPACE_CREDENTIAL_KEY`), pushed by the install's instance and never stored in a database. What a statement's span would keep is only the sealed text. What a span keeps was MEASURED on
// workerd and is narrower (the text, the number of bindings, the rows read and written; no bound value and no result row: docs/install.md, "What traces keep"), and Cloudflare's own service was not measured, so this is kept
// as the safe side of either answer. A read of an old plaintext credential, which is how it is sealed, is a result row and not a binding.
//
// THE SEAL. AES-256-GCM through WebCrypto, a fresh 96-bit nonce for every seal, and the credential's PLACE as associated data: `about` names what the credential is and whose row it is (`gmail-refresh-token|<address>`),
// so a sealed value copied into another row does not open there. The AES key is derived from the secret with HKDF (SHA-256), with a label of its own, so the same secret can key other things (`mac`) without one use
// being another's. A sealed value reads `seal1.<key id>.<nonce>.<ciphertext and tag>`, the last two base64url; the key id is four bytes derived from the key (a name, never the key) so a value sealed under another key is
// told from a damaged one. A value that is not in this shape is PLAINTEXT, which is how an install's credentials were kept before sealing: `open` says so (`legacy`), and the owner of the row seals it.
//
// WHAT HAPPENS WITHOUT A KEY. Nothing that was never sealed changes. `seal` refuses (`no-key`): a credential is never written in plaintext because the key is missing, and the caller says so in words. `open` of a sealed
// value refuses too, with the reason, and of a plaintext value returns it as it always was. A key that is set and malformed is told once, loudly, and is the same as none.
//
// THE KEY IS NEVER REPLACED. A value sealed under a key cannot be opened under another. Losing or replacing the key loses every sealed value (a refresh token is gone: the mailbox is connected again, which is a click;
// a browser's push keys are gone: notifications are turned on again in that browser). That is why the script that makes the key refuses to make a second.
//
// ASYNC. WebCrypto is async and the stores' transactions are synchronous, so nothing here is called inside a transaction: a caller seals BEFORE it writes and opens AFTER it reads.

/** The Worker secret's name, in the secrets file and in the Worker, one name in both. */
export const CREDENTIAL_KEY_SECRET = 'SPACE_CREDENTIAL_KEY'

const MAGIC = 'seal1'
const SHAPE = /^seal1\.[0-9a-f]{8}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$/
const NONCE_BYTES = 12
const KEY_BYTES = 32
const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Why a credential could not be sealed or opened. */
export type CredentialFailure = 'no-key' | 'other-key' | 'wrong-place'

export class CredentialError extends Error {
  constructor(
    readonly reason: CredentialFailure,
    message: string,
  ) {
    super(message)
    this.name = 'CredentialError'
  }
}

/** What a stored credential was when read: its plaintext, and whether it was kept as plaintext (so its owner should seal it). */
export interface OpenedCredential {
  value: string
  legacy: boolean
}

export interface CredentialVault {
  /** Whether a usable key is held: sealing and opening of sealed values work. */
  readonly keyed: boolean
  /** Why there is none, when `keyed` is false and a value was set but could not be used (a sentence for the log); null when none was given or the key is good. */
  readonly problem: string | null
  /** Whether `stored` is a sealed value (the shape only; nothing is opened). */
  isSealed(stored: string): boolean
  /** Seal `plain` for `about`. Throws `CredentialError('no-key')` where no key is held. */
  seal(plain: string, about: string): Promise<string>
  /** Open a stored credential: a sealed one with the key, a plaintext one (kept before sealing existed) as it is, marked `legacy`. Throws `CredentialError` for a sealed value it cannot open. */
  open(stored: string, about: string): Promise<OpenedCredential>
  /** A keyed hash (HMAC-SHA256, hex) of `message` for `purpose`, which no one without the key can compute: for a hash of a low-entropy secret (a six-digit code) that would otherwise be worked back by trying every one. Null where no key is held. */
  mac(purpose: string, message: string): Promise<string | null>
}

const b64url = (bytes: Uint8Array): string => {
  let text = ''
  for (const byte of bytes) text += String.fromCharCode(byte)
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const fromB64url = (text: string): Uint8Array<ArrayBuffer> => {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4)
  const raw = atob(padded)
  return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

/** The key's bytes from the secret's text (base64 or base64url, 32 bytes), or why it is not one. */
export function parseCredentialKey(text: string | undefined): { bytes: Uint8Array<ArrayBuffer> } | { problem: string } | null {
  const value = (text ?? '').trim()
  if (value === '') return null
  try {
    const bytes = fromB64url(value.replace(/=+$/, ''))
    if (bytes.length === KEY_BYTES) return { bytes }
  } catch {
    // Falls through to the sentence below.
  }
  return { problem: `${CREDENTIAL_KEY_SECRET} is set but is not 32 bytes in base64, so it is not used.` }
}

/** A fresh key, as the secret holds it (base64 of 32 random bytes). The script that makes the install's key is the only caller. */
export function generateCredentialKey(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(KEY_BYTES))))
}

const without: CredentialVault = {
  keyed: false,
  problem: null,
  isSealed: (stored) => SHAPE.test(stored),
  seal: () => Promise.reject(new CredentialError('no-key', `This Worker holds no ${CREDENTIAL_KEY_SECRET}, so a credential cannot be kept.`)),
  open: async (stored) => {
    if (!SHAPE.test(stored)) return { value: stored, legacy: true }
    throw new CredentialError('no-key', `A credential here is sealed, and this Worker holds no ${CREDENTIAL_KEY_SECRET} to open it.`)
  },
  mac: async () => null,
}

/** The vault for a Worker's `SPACE_CREDENTIAL_KEY`: keyed when it is a whole key, and one that refuses to seal when it is absent or malformed. */
export function createCredentialVault(secret: string | undefined): CredentialVault {
  const parsed = parseCredentialKey(secret)
  if (parsed === null) return without
  if ('problem' in parsed) return { ...without, problem: parsed.problem }
  const raw = parsed.bytes
  // Nothing is derived until a credential is sealed or opened: an object that starts and uses none (most starts: a bridge's ask, a page's read) does no cryptography at all.
  const once = <T>(make: () => Promise<T>): (() => Promise<T>) => {
    let held: Promise<T> | undefined
    return () => (held ??= make())
  }
  const master = once(() => crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveBits']))
  const derive = async (label: string) =>
    crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: encoder.encode(`space-credential/${label}`) }, await master(), 256)
  const sealKey = once(async () => crypto.subtle.importKey('raw', await derive('seal/v1'), 'AES-GCM', false, ['encrypt', 'decrypt']))
  const macKey = once(async () => crypto.subtle.importKey('raw', await derive('mac/v1'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']))
  const keyId = once(async () => hex(new Uint8Array(await derive('id/v1')).slice(0, 4)))
  // A key that cannot be used at all (a runtime without HKDF) fails the first seal loudly rather than being taken for one that works.
  const aad = (about: string) => encoder.encode(`${MAGIC}|${about}`)

  return {
    keyed: true,
    problem: null,
    isSealed: (stored) => SHAPE.test(stored),
    async seal(plain, about) {
      const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES))
      const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad(about) }, await sealKey(), encoder.encode(plain))
      return `${MAGIC}.${await keyId()}.${b64url(nonce)}.${b64url(new Uint8Array(sealed))}`
    },
    async open(stored, about) {
      if (!SHAPE.test(stored)) return { value: stored, legacy: true }
      const [, kid, nonce, body] = stored.split('.') as [string, string, string, string]
      if (kid !== (await keyId())) throw new CredentialError('other-key', `A credential here is sealed under a different ${CREDENTIAL_KEY_SECRET} (key ${kid}, this Worker's is ${await keyId()}).`)
      try {
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(nonce), additionalData: aad(about) }, await sealKey(), fromB64url(body))
        return { value: decoder.decode(plain), legacy: false }
      } catch {
        // The key is the right one (its id matched), so this is a value that was changed or that belongs to another place.
        throw new CredentialError('wrong-place', 'A sealed credential did not open: it is damaged, or it was copied from another row.')
      }
    },
    async mac(purpose, message) {
      const signed = await crypto.subtle.sign('HMAC', await macKey(), encoder.encode(`${purpose}\n${message}`))
      return hex(new Uint8Array(signed))
    },
  }
}
