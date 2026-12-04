import { describe, expect, test } from 'bun:test'
import { CompatibleCache, encodeCommand, encodeReply, parseCommands } from '../src/backend/cache'

describe('RESP2 encoding', () => {
  test('encodes a command the way redis-cli does', () => {
    expect(encodeCommand(['SET', 'key', 'value'])).toBe('*3\r\n$3\r\nSET\r\n$3\r\nkey\r\n$5\r\nvalue\r\n')
  })

  test('round-trips commands, including a trailing partial command', () => {
    const stream = encodeCommand(['SET', 'a', '1']) + encodeCommand(['GET', 'a']) + '*2\r\n$3\r\nGET\r\n$3\r\nab'
    const { commands, rest } = parseCommands(stream)

    expect(commands).toEqual([
      ['SET', 'a', '1'],
      ['GET', 'a'],
    ])
    expect(rest).toBe('*2\r\n$3\r\nGET\r\n$3\r\nab')
  })

  test('encodes replies with the Redis prefixes', () => {
    expect(encodeReply({ type: 'simple', value: 'OK' })).toBe('+OK\r\n')
    expect(encodeReply({ type: 'integer', value: 3 })).toBe(':3\r\n')
    expect(encodeReply({ type: 'bulk', value: null })).toBe('$-1\r\n')
    expect(encodeReply({ type: 'bulk', value: 'hi' })).toBe('$2\r\nhi\r\n')
    expect(encodeReply({ type: 'error', value: 'ERR nope' })).toBe('-ERR nope\r\n')
  })
})

describe('command semantics', () => {
  test('SET, GET, DEL, EXISTS', () => {
    const cache = new CompatibleCache()

    expect(cache.execute(['SET', 'a', '1'])).toEqual({ type: 'simple', value: 'OK' })
    expect(cache.execute(['GET', 'a'])).toEqual({ type: 'bulk', value: '1' })
    expect(cache.execute(['GET', 'missing'])).toEqual({ type: 'bulk', value: null })
    expect(cache.execute(['EXISTS', 'a', 'missing'])).toEqual({ type: 'integer', value: 1 })
    expect(cache.execute(['DEL', 'a'])).toEqual({ type: 'integer', value: 1 })
    expect(cache.execute(['GET', 'a'])).toEqual({ type: 'bulk', value: null })
  })

  test('INCR is atomic and rejects non-integers', () => {
    const cache = new CompatibleCache()

    expect(cache.execute(['INCR', 'n'])).toEqual({ type: 'integer', value: 1 })
    expect(cache.execute(['INCR', 'n'])).toEqual({ type: 'integer', value: 2 })

    cache.execute(['SET', 'text', 'abc'])
    expect(cache.execute(['INCR', 'text']).type).toBe('error')
  })

  test('SET NX does not overwrite', () => {
    const cache = new CompatibleCache()

    cache.execute(['SET', 'lock', '1'])
    expect(cache.execute(['SET', 'lock', '2', 'NX'])).toEqual({ type: 'bulk', value: null })
    expect(cache.get('lock')).toBe('1')
  })

  test('TTL semantics: -2 missing, -1 no expiry, expiry removes the key', async () => {
    const cache = new CompatibleCache()

    expect(cache.execute(['TTL', 'missing'])).toEqual({ type: 'integer', value: -2 })

    cache.execute(['SET', 'forever', 'x'])
    expect(cache.execute(['TTL', 'forever'])).toEqual({ type: 'integer', value: -1 })

    cache.execute(['SET', 'short', 'x', 'PX', '10'])
    expect(cache.execute(['GET', 'short'])).toEqual({ type: 'bulk', value: 'x' })

    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(cache.execute(['GET', 'short'])).toEqual({ type: 'bulk', value: null })
    expect(cache.execute(['TTL', 'short'])).toEqual({ type: 'integer', value: -2 })
  })

  test('unknown commands answer with an error instead of pretending', () => {
    const cache = new CompatibleCache()
    const reply = cache.execute(['LPUSH', 'q', '1'])

    expect(reply.type).toBe('error')
    expect(encodeReply(reply)).toContain('unknown command')
  })
})
