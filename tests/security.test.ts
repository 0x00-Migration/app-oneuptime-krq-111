import { describe, expect, test } from 'bun:test'
import { hashPassword, verifyPassword, hashToken, newSessionToken, parseCookies, serializeCookie } from '../src/backend/security'

describe('password hashing', () => {
  test('accepts the right password and rejects the wrong one', async () => {
    const stored = await hashPassword('correct-horse-battery')

    expect(stored.startsWith('scrypt$')).toBe(true)
    expect(stored.includes('correct-horse-battery')).toBe(false)
    expect(await verifyPassword('correct-horse-battery', stored)).toBe(true)
    expect(await verifyPassword('correct-horse-batterY', stored)).toBe(false)
  })

  test('salts every hash, so equal passwords do not look equal', async () => {
    const [first, second] = await Promise.all([hashPassword('same-password'), hashPassword('same-password')])
    expect(first).not.toBe(second)
  })

  test('rejects a malformed stored hash', async () => {
    expect(await verifyPassword('x', 'plaintext')).toBe(false)
  })
})

describe('sessions and cookies', () => {
  test('tokens are random and hashed for storage', () => {
    const first = newSessionToken()
    const second = newSessionToken()

    expect(first).not.toBe(second)
    expect(first.length).toBeGreaterThan(30)
    expect(hashToken(first)).toMatch(/^[a-f0-9]{64}$/)
    expect(hashToken(first)).toBe(hashToken(first))
  })

  test('parses a cookie header', () => {
    expect(parseCookies('ou_session=abc; theme=dark')).toEqual({ ou_session: 'abc', theme: 'dark' })
    expect(parseCookies(null)).toEqual({})
  })

  test('serializes an HttpOnly session cookie', () => {
    const cookie = serializeCookie('ou_session', 'abc', { maxAgeSeconds: 60 })

    expect(cookie).toContain('ou_session=abc')
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('Path=/')
    expect(cookie).toContain('Max-Age=60')
    expect(cookie).toContain('SameSite=Lax')
  })
})
