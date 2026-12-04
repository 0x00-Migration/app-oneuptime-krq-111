/**
 * Redis / Valkey replacement.
 *
 * OneUptime stores sessions, rate-limit counters and short-lived cache entries
 * in Redis. Shipping a second server binary would add tens of megabytes and a
 * supervisor, so the same semantics are implemented in this process, including
 * the RESP2 wire encoding, so the behaviour is testable against the protocol
 * Redis clients speak instead of an ad-hoc JavaScript API.
 *
 * Supported commands: PING, GET, SET (with EX/PX, NX, XX), DEL, EXISTS, INCR,
 * EXPIRE, TTL, DBSIZE. Everything the core flows use is in that list; commands
 * outside it answer with an error instead of silently pretending to work.
 */

export type CacheReply =
  | { readonly type: 'simple'; readonly value: string }
  | { readonly type: 'error'; readonly value: string }
  | { readonly type: 'integer'; readonly value: number }
  | { readonly type: 'bulk'; readonly value: string | null }

interface Entry {
  value: string
  expiresAt: number | null
}

const ok: CacheReply = { type: 'simple', value: 'OK' }
const none: CacheReply = { type: 'bulk', value: null }

function integer(value: number): CacheReply {
  return { type: 'integer', value }
}

function failure(message: string): CacheReply {
  return { type: 'error', value: message }
}

export class CompatibleCache {
  readonly #entries = new Map<string, Entry>()
  readonly #commands = new Map<string, number>()

  #entry(key: string): Entry | null {
    const entry = this.#entries.get(key)
    if (!entry) return null

    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      this.#entries.delete(key)
      return null
    }

    return entry
  }

  #count(name: string): void {
    this.#commands.set(name, (this.#commands.get(name) ?? 0) + 1)
  }

  execute(args: readonly string[]): CacheReply {
    const name = (args[0] ?? '').toUpperCase()
    if (!name) return failure('ERR empty command')
    this.#count(name)

    switch (name) {
      case 'PING':
        return { type: 'simple', value: 'PONG' }

      case 'GET': {
        const entry = this.#entry(args[1] ?? '')
        return entry ? { type: 'bulk', value: entry.value } : none
      }

      case 'SET': {
        const key = args[1] ?? ''
        const value = args[2] ?? ''
        let ttl: number | null = null
        let onlyIfMissing = false
        let onlyIfPresent = false

        for (let index = 3; index < args.length; index += 1) {
          const option = (args[index] ?? '').toUpperCase()
          if (option === 'EX') {
            ttl = Number(args[index + 1]) * 1000
            index += 1
          } else if (option === 'PX') {
            ttl = Number(args[index + 1])
            index += 1
          } else if (option === 'NX') {
            onlyIfMissing = true
          } else if (option === 'XX') {
            onlyIfPresent = true
          } else {
            return failure(`ERR syntax error near '${option}'`)
          }
        }

        if (ttl !== null && (!Number.isFinite(ttl) || ttl <= 0)) {
          return failure('ERR invalid expire time in set')
        }

        const existing = this.#entry(key)
        if (onlyIfMissing && existing) return none
        if (onlyIfPresent && !existing) return none

        this.#entries.set(key, { value, expiresAt: ttl === null ? null : Date.now() + ttl })
        return ok
      }

      case 'DEL': {
        let removed = 0
        for (const key of args.slice(1)) {
          if (this.#entry(key)) removed += 1
          this.#entries.delete(key)
        }
        return integer(removed)
      }

      case 'EXISTS':
        return integer(args.slice(1).filter((key) => this.#entry(key) !== null).length)

      case 'INCR': {
        const key = args[1] ?? ''
        const entry = this.#entry(key)
        const current = entry ? Number(entry.value) : 0

        if (!Number.isInteger(current)) {
          return failure('ERR value is not an integer or out of range')
        }

        const next = current + 1
        this.#entries.set(key, { value: String(next), expiresAt: entry?.expiresAt ?? null })
        return integer(next)
      }

      case 'EXPIRE': {
        const entry = this.#entry(args[1] ?? '')
        if (!entry) return integer(0)

        const seconds = Number(args[2])
        if (!Number.isFinite(seconds)) return failure('ERR value is not an integer or out of range')

        if (seconds <= 0) {
          this.#entries.delete(args[1] as string)
          return integer(1)
        }

        entry.expiresAt = Date.now() + seconds * 1000
        return integer(1)
      }

      case 'TTL': {
        const entry = this.#entry(args[1] ?? '')
        if (!entry) return integer(-2)
        if (entry.expiresAt === null) return integer(-1)
        return integer(Math.max(0, Math.ceil((entry.expiresAt - Date.now()) / 1000)))
      }

      case 'DBSIZE':
        return integer([...this.#entries.keys()].filter((key) => this.#entry(key) !== null).length)

      default:
        return failure(`ERR unknown command '${name}'`)
    }
  }

  get(key: string): string | null {
    const reply = this.execute(['GET', key])
    return reply.type === 'bulk' ? reply.value : null
  }

  set(key: string, value: string, ttlSeconds?: number): void {
    const args = ['SET', key, value]
    if (ttlSeconds !== undefined) args.push('EX', String(ttlSeconds))
    this.execute(args)
  }

  delete(key: string): boolean {
    const reply = this.execute(['DEL', key])
    return reply.type === 'integer' && reply.value > 0
  }

  increment(key: string, ttlSeconds?: number): number {
    const reply = this.execute(['INCR', key])
    const value = reply.type === 'integer' ? reply.value : 0
    if (ttlSeconds !== undefined && value === 1) this.execute(['EXPIRE', key, String(ttlSeconds)])
    return value
  }

  stats(): Record<string, number> {
    return Object.fromEntries([...this.#commands.entries()].sort(([a], [b]) => a.localeCompare(b)))
  }
}

/** Encodes one command the way a RESP2 client sends it. */
export function encodeCommand(args: readonly string[]): string {
  let output = `*${args.length}\r\n`
  for (const arg of args) {
    output += `$${Buffer.byteLength(arg, 'utf8')}\r\n${arg}\r\n`
  }
  return output
}

/** Encodes a reply the way Redis answers, so tests can assert real wire format. */
export function encodeReply(reply: CacheReply): string {
  switch (reply.type) {
    case 'simple':
      return `+${reply.value}\r\n`
    case 'error':
      return `-${reply.value}\r\n`
    case 'integer':
      return `:${reply.value}\r\n`
    case 'bulk':
      return reply.value === null
        ? '$-1\r\n'
        : `$${Buffer.byteLength(reply.value, 'utf8')}\r\n${reply.value}\r\n`
  }
}

/**
 * Parses a RESP2 stream of client commands. Returns the commands that are
 * complete and the bytes of a command still in flight.
 */
export function parseCommands(input: string): { commands: string[][]; rest: string } {
  const commands: string[][] = []
  let offset = 0

  const line = (from: number): { text: string; next: number } | null => {
    const end = input.indexOf('\r\n', from)
    if (end === -1) return null
    return { text: input.slice(from, end), next: end + 2 }
  }

  while (offset < input.length) {
    if (input[offset] !== '*') break

    const header = line(offset + 1)
    if (!header) break

    const count = Number(header.text)
    if (!Number.isInteger(count) || count < 0) break

    let cursor = header.next
    const args: string[] = []
    let incomplete = false

    for (let index = 0; index < count; index += 1) {
      if (input[cursor] !== '$') {
        incomplete = true
        break
      }

      const size = line(cursor + 1)
      if (!size) {
        incomplete = true
        break
      }

      const length = Number(size.text)
      const start = size.next
      const end = start + length

      if (input.length < end + 2) {
        incomplete = true
        break
      }

      args.push(input.slice(start, end))
      cursor = end + 2
    }

    if (incomplete) break

    commands.push(args)
    offset = cursor
  }

  return { commands, rest: input.slice(offset) }
}
