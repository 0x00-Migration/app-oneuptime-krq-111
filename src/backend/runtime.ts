import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const UPSTREAM_VERSION = '18.3.0'
export const UPSTREAM_COMMIT = 'cad2239d37b25a7ecb9ccdcf6f5dbf744ba58e6c'
export const UPSTREAM_LICENSE = 'Apache-2.0'

export interface AppRuntime {
  applicationId: 'oneuptime'
  upstream: { version: string; commit: string; license: string }
  dataRoot: string
  paths: { root: string; services: string; logs: string; clickhouse: string }
  encryptionSecret: string
}

/**
 * Everything the app writes lives under `ACDE_APP_DATA`, which Dopame also
 * makes the working directory. The encryption secret is created once and
 * reused, so restarting the app does not invalidate stored secrets.
 */
export async function ensureRuntime(root = process.env.ACDE_APP_DATA || process.cwd()): Promise<AppRuntime> {
  const paths = {
    root,
    services: path.join(root, 'services'),
    logs: path.join(root, 'logs'),
    clickhouse: path.join(root, 'clickhouse'),
  }

  await Promise.all([
    mkdir(paths.root, { recursive: true }),
    mkdir(paths.services, { recursive: true }),
    mkdir(paths.logs, { recursive: true }),
    mkdir(paths.clickhouse, { recursive: true }),
  ])

  const secretPath = path.join(paths.services, 'encryption-secret')
  let encryptionSecret: string

  try {
    encryptionSecret = (await readFile(secretPath, 'utf8')).trim()
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error

    const generated = randomBytes(32).toString('hex')
    try {
      await writeFile(secretPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      encryptionSecret = generated
    } catch (writeError) {
      if ((writeError as NodeJS.ErrnoException)?.code !== 'EEXIST') throw writeError
      encryptionSecret = (await readFile(secretPath, 'utf8')).trim()
    }
  }

  if (!/^[a-f0-9]{64}$/.test(encryptionSecret)) {
    throw new Error('The persisted encryption secret is invalid; repair it before starting the app.')
  }

  await chmod(secretPath, 0o600).catch(() => {})

  return {
    applicationId: 'oneuptime',
    upstream: { version: UPSTREAM_VERSION, commit: UPSTREAM_COMMIT, license: UPSTREAM_LICENSE },
    dataRoot: paths.root,
    paths,
    encryptionSecret,
  }
}
