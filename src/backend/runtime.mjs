import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const UPSTREAM_VERSION = '18.3.0'
export const UPSTREAM_COMMIT = 'cad2239d37b25a7ecb9ccdcf6f5dbf744ba58e6c'

export async function ensureRuntime(root = process.env.ACDE_APP_DATA || process.cwd()) {
  const paths = {
    root,
    services: path.join(root, 'services'),
    logs: path.join(root, 'logs'),
    sockets: process.env.ACDE_APP_SOCKETS || path.join(root, 'sockets'),
  }

  await Promise.all([
    mkdir(paths.root, { recursive: true }),
    mkdir(paths.services, { recursive: true }),
    mkdir(paths.logs, { recursive: true }),
    mkdir(paths.sockets, { recursive: true }),
  ])

  const secretPath = path.join(paths.services, 'encryption-secret')
  let encryptionSecret

  try {
    encryptionSecret = (await readFile(secretPath, 'utf8')).trim()
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error

    const generated = randomBytes(32).toString('hex')
    try {
      await writeFile(secretPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      encryptionSecret = generated
    } catch (writeError) {
      if (writeError?.code !== 'EEXIST') throw writeError
      encryptionSecret = (await readFile(secretPath, 'utf8')).trim()
    }
  }

  if (!/^[a-f0-9]{64}$/.test(encryptionSecret)) {
    throw new Error('The persisted encryption secret is invalid; repair it before starting core services.')
  }

  await chmod(secretPath, 0o600).catch(() => {})

  return {
    applicationId: 'oneuptime',
    upstreamVersion: UPSTREAM_VERSION,
    upstreamCommit: UPSTREAM_COMMIT,
    paths,
    encryptionSecret,
  }
}

export function migrationStatus(runtime) {
  return {
    stage: 'foundation',
    applicationId: runtime.applicationId,
    upstream: {
      version: runtime.upstreamVersion,
      commit: runtime.upstreamCommit,
      license: 'Apache-2.0',
    },
    persistence: {
      initialized: true,
      secretLoaded: Boolean(runtime.encryptionSecret),
    },
    coreFeatures: [
      { id: 'registration-login', label: 'Registration and login', ready: false },
      { id: 'http-monitor', label: 'HTTP monitor for a test endpoint', ready: false },
      { id: 'automatic-incident', label: 'Automatic incident on monitor failure', ready: false },
      { id: 'status-page', label: 'Status page showing a monitor', ready: false },
    ],
    services: {
      postgresql: 'planned',
      clickhouse: 'planned',
      redis: 'planned',
      app: 'planned',
      probe: 'planned',
    },
  }
}
