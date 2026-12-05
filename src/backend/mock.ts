/**
 * Built-in test endpoints ("failure drill range").
 *
 * Upstream OneUptime is a hosted multi-tenant service, so it has nothing for
 * a person to point a monitor at inside the app itself. On a single-user
 * local machine there is: this module serves three tiny HTTP endpoints the
 * monitoring loop can exercise without the network, which makes the whole
 * monitor → incident → recovery chain verifiable offline and on demand.
 *
 *   /mock/ok         always 200, optional ?delayMs
 *   /mock/unstable   200 while healthy, 503 while a drill is active
 *   /mock/slow       200 after a deliberate delay (default 6s, ?delayMs to override)
 *
 * The unstable toggle is deliberate process state, not user data: it resets
 * when the backend restarts, so a drill can never silently persist.
 *
 * Dopame backends have no TCP port, so the probe cannot fetch
 * http://localhost:3000/... over the wire. `isLoopbackMockUrl` recognises
 * the app's own mock URLs, and the probe answers them in-process through
 * `handleMockRequest` instead — the check still measures the real elapsed
 * time, including the deliberate delay.
 */

const MAX_DELAY_MS = 30_000
const SLOW_DEFAULT_MS = 6_000

/** The port the backend believes it listens on (acde.config.jsonc: backend.port). */
export const MOCK_PORT = Number(process.env.PORT ?? 3000)

const state = { unstableFailing: false }

export function isUnstableFailing(): boolean {
  return state.unstableFailing
}

export function setUnstableFailing(failing: boolean): void {
  state.unstableFailing = failing
}

/** Tests reset the drill state so one test never leaks into the next. */
export function resetMockState(): void {
  state.unstableFailing = false
}

export function mockEndpointUrls(): { ok: string; unstable: string; slow: string } {
  const base = `http://localhost:${MOCK_PORT}`
  return {
    ok: `${base}/mock/ok`,
    unstable: `${base}/mock/unstable`,
    slow: `${base}/mock/slow`,
  }
}

/**
 * True for URLs that address this app's own mock endpoints: a loopback host
 * on the backend's own port, or the page origin (http://acde.local). Only
 * /mock/ paths qualify, so a monitor of a real local service on the same
 * port is never rerouted.
 */
export function isLoopbackMockUrl(url: URL): boolean {
  if (!url.pathname.startsWith('/mock/')) return false

  const host = url.hostname
  const port = url.port === '' ? (url.protocol === 'https:' ? '443' : '80') : url.port
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'

  return (loopback && port === String(MOCK_PORT)) || host === 'acde.local'
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('aborted', 'AbortError'))
      return
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)

    function onAbort(): void {
      clearTimeout(timer)
      reject(signal?.reason ?? new DOMException('aborted', 'AbortError'))
    }

    signal?.addEventListener('abort', onAbort)
  })
}

function clampDelay(raw: string | null, fallback: number): number {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(MAX_DELAY_MS, Math.max(0, Math.round(parsed)))
}

function text(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  })
}

export async function handleMockRequest(url: URL, options: { signal?: AbortSignal } = {}): Promise<Response> {
  const delayMs = clampDelay(url.searchParams.get('delayMs'), url.pathname === '/mock/slow' ? SLOW_DEFAULT_MS : 0)

  switch (url.pathname) {
    case '/mock/ok':
      await sleep(delayMs, options.signal)
      return text('ok — built-in test endpoint of OneUptime for Dopame OS')

    case '/mock/unstable':
      if (state.unstableFailing) {
        return text('unstable endpoint is failing (failure drill active)', 503)
      }
      await sleep(delayMs, options.signal)
      return text('unstable endpoint is healthy')

    case '/mock/slow':
      await sleep(delayMs, options.signal)
      return text('slow endpoint answered after a deliberate delay')

    default:
      return text('no such built-in test endpoint', 404)
  }
}
