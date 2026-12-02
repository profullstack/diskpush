import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Connection } from '@diskpush/schemas'
import { expandTilde, isGitForgeHost, type SshConfigHost } from '@diskpush/ssh-core'

/**
 * The fleet, read from an inventory instead of guessed from ~/.ssh/config.
 *
 * ~/.ssh/config knows how to reach a box, but not which boxes are the fleet:
 * it also holds deploy-key aliases, five names for one server, and boxes that
 * were cancelled months ago. An OpenDevice file (https://logicsrc.com/docs/opendevice)
 * is the list of machines someone actually runs, with a status for each, so
 * `diskpush fleet sync` saves exactly the active ones as connections tagged
 * `fleet`, and `--on fleet` reaches all of them and nothing else.
 *
 * Shared by the CLI (`diskpush fleet sync`) and the desktop Fleet tab.
 */

/** One `access` entry: how to log in to a device (OpenDevice 0.2). Secrets only by reference. */
export type OpenDeviceAccess = {
  name?: string
  protocol?: string
  host?: string
  port?: number
  user?: string
  auth?: string
  identity_file?: string
  jump?: string
  gives?: string
}

export type OpenDevice = {
  id: string
  name?: string
  status?: string
  profile?: string
  role?: string
  hostnames?: string[]
  addresses?: { ipv4?: string[]; ipv6?: string[] }
  tags?: string[]
  aliases?: string[]
  access?: OpenDeviceAccess[]
}

export type OpenDeviceFleet = {
  updated?: string
  devices: OpenDevice[]
}

export class FleetSourceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FleetSourceError'
  }
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : []

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined)

/**
 * Reads an OpenDevice document leniently: unknown fields are ignored and a
 * malformed device is dropped, but a document with no `devices` array is an
 * error, because "synced zero servers" from a wrong file looks like success.
 */
export function parseOpenDevice(input: unknown): OpenDeviceFleet {
  const doc = typeof input === 'string' ? (JSON.parse(input) as unknown) : input
  if (!doc || typeof doc !== 'object' || !Array.isArray((doc as { devices?: unknown }).devices)) {
    throw new FleetSourceError('Not an OpenDevice fleet file: it has no "devices" array.')
  }

  const devices: OpenDevice[] = []
  for (const raw of (doc as { devices: unknown[] }).devices) {
    if (!raw || typeof raw !== 'object') continue
    const d = raw as Record<string, unknown>
    const id = text(d.id)
    if (!id) continue
    const addresses = (d.addresses && typeof d.addresses === 'object' ? d.addresses : {}) as Record<string, unknown>
    const access = Array.isArray(d.access)
      ? d.access
          .filter((a): a is Record<string, unknown> => !!a && typeof a === 'object')
          .map((a) => ({
            name: text(a.name),
            protocol: text(a.protocol),
            host: text(a.host),
            port: typeof a.port === 'number' ? a.port : undefined,
            user: text(a.user),
            auth: text(a.auth),
            identity_file: text(a.identity_file),
            jump: text(a.jump),
            gives: text(a.gives),
          }))
      : []
    devices.push({
      id,
      name: text(d.name),
      status: text(d.status),
      profile: text(d.profile),
      role: text(d.role),
      hostnames: strings(d.hostnames),
      addresses: { ipv4: strings(addresses.ipv4), ipv6: strings(addresses.ipv6) },
      tags: strings(d.tags),
      aliases: strings(d.aliases),
      access,
    })
  }

  return { updated: text((doc as { updated?: unknown }).updated), devices }
}

/** Only an active device (or one with no status at all) is part of the fleet. Standby and retired boxes are not. */
export function isActiveDevice(device: OpenDevice): boolean {
  return device.status === undefined || device.status === 'active'
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** The connection name: the device's display name when it is usable as one, else its id. */
export function deviceConnectionName(device: OpenDevice): string {
  return device.name && SAFE_NAME.test(device.name) ? device.name : device.id
}

/**
 * The access entry to log in with: the first ssh one that gives a shell,
 * else the first that gives root. One whose `gives` is anything else (an
 * application menu bound to port 22, say) is never a shell to run commands in.
 */
export function shellAccess(device: OpenDevice): OpenDeviceAccess | null {
  const ssh = (device.access ?? []).filter((a) => !a.protocol || a.protocol === 'ssh')
  return ssh.find((a) => !a.gives || a.gives === 'shell') ?? ssh.find((a) => a.gives === 'root') ?? null
}

export type FleetConnectionInput = Omit<Connection, 'id' | 'createdAt' | 'updatedAt'>

export type FleetPlan = {
  connections: FleetConnectionInput[]
  /** Devices left out, and why. */
  skipped: { id: string; reason: string }[]
}

export type FleetPlanOptions = {
  /** ~/.ssh/config hosts on this machine. They know how *this* machine reaches a box (a tunnel, a jump). */
  sshConfig?: readonly SshConfigHost[]
  /** Shown in each connection's notes. */
  origin?: string
  env?: NodeJS.ProcessEnv
}

/**
 * Turns a fleet file into connections to save.
 *
 * The ssh target comes from, in order:
 *  1. the ~/.ssh/config Host named like the device's shell access entry,
 *  2. that access entry itself (host, port, user, key, jump),
 *  3. a ~/.ssh/config Host whose alias or HostName is one of the device's
 *     names or addresses,
 *  4. the device's first hostname or IPv4, as the current user.
 * A device with none of those is skipped with a reason, not guessed at.
 */
export function planFleetConnections(fleet: OpenDeviceFleet, options: FleetPlanOptions = {}): FleetPlan {
  const env = options.env ?? process.env
  const sshHosts = (options.sshConfig ?? []).filter((host) => !isGitForgeHost(host))
  const firstByAlias = new Map<string, SshConfigHost>()
  for (const host of sshHosts) if (!firstByAlias.has(host.alias)) firstByAlias.set(host.alias, host)

  const connections: FleetConnectionInput[] = []
  const skipped: FleetPlan['skipped'] = []
  const usedNames = new Set<string>()

  for (const device of fleet.devices) {
    if (!isActiveDevice(device)) {
      skipped.push({ id: device.id, reason: `status ${device.status}` })
      continue
    }

    const names = [device.id, ...(device.aliases ?? []), ...(device.hostnames ?? []), ...(device.addresses?.ipv4 ?? [])]
    const access = shellAccess(device)
    const viaAlias = access?.name ? firstByAlias.get(access.name) : undefined
    const viaNames = access
      ? undefined
      : (names.map((name) => firstByAlias.get(name)).find(Boolean) ??
        sshHosts.find((host) => host.hostName !== null && names.includes(host.hostName)))
    const fromSsh = viaAlias ?? viaNames

    let host: string | undefined
    let port = 22
    let username: string | undefined
    let identity: string | undefined
    let jump: string | undefined
    let via: string

    if (fromSsh) {
      host = fromSsh.hostName ?? fromSsh.alias
      port = fromSsh.port ?? access?.port ?? 22
      username = fromSsh.user ?? access?.user
      identity = fromSsh.identityFile ?? access?.identity_file
      jump = fromSsh.proxyJump ?? undefined
      via = `~/.ssh/config Host ${fromSsh.alias}`
    } else if (access) {
      host = access.host ?? device.hostnames?.[0] ?? device.addresses?.ipv4?.[0]
      port = access.port ?? 22
      username = access.user
      identity = access.identity_file
      jump = access.jump
      via = `access ${access.name ?? host ?? ''}`.trim()
    } else {
      host = device.hostnames?.[0] ?? device.addresses?.ipv4?.[0]
      via = 'first hostname'
    }

    if (!host) {
      skipped.push({ id: device.id, reason: 'no address and no ssh access entry' })
      continue
    }

    const name = deviceConnectionName(device)
    if (usedNames.has(name)) {
      skipped.push({ id: device.id, reason: `another device is already named ${name}` })
      continue
    }
    usedNames.add(name)

    const keyPath = identity ? expandTilde(identity) : null
    const aliases = [...new Set(names.filter((alias) => alias !== name))]
    connections.push({
      kind: 'ssh',
      s3: null,
      name,
      aliases,
      host,
      port,
      username: username ?? env.USER ?? 'root',
      authType: access?.auth === 'password' && !keyPath ? 'password' : keyPath ? 'key' : 'agent',
      keyPath,
      defaultLocalPath: null,
      defaultRemotePath: null,
      jumpHost: jump ?? null,
      rsyncPath: null,
      connectTimeoutSeconds: 15,
      keepaliveSeconds: 30,
      forwardAgent: false,
      tags: [...new Set(['fleet', ...(device.tags ?? []), `device:${device.id}`])],
      notes: `Fleet device ${device.id}${options.origin ? ` from ${options.origin}` : ''}, via ${via}.${
        device.role ? ` ${device.role}` : ''
      }`,
    })
  }

  return { connections, skipped }
}

// --- where the fleet file comes from ----------------------------------------

/** The settings key `diskpush fleet sync --from` remembers its source under. */
export const FLEET_SOURCE_SETTING = 'fleet.source'

/** Used when nothing else names a source and this file exists. */
export const DEFAULT_FLEET_FILE = join('src', 'profullstack', 'profullstack-web', 'ops', 'fleet', 'opendevice.json')

/**
 * The source to read: an explicit one, then DISKPUSH_FLEET_SOURCE, then the
 * saved `fleet.source` setting, then ~/src/profullstack/profullstack-web/ops/fleet/opendevice.json
 * if it exists. Null when there is none.
 */
export function resolveFleetSource(
  explicit: string | null | undefined,
  saved: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string | null {
  if (explicit) return explicit
  if (env.DISKPUSH_FLEET_SOURCE) return env.DISKPUSH_FLEET_SOURCE
  if (saved) return saved
  const fallback = join(env.HOME ?? homedir(), DEFAULT_FLEET_FILE)
  return exists(fallback) ? fallback : null
}

export type LoadFleetOptions = {
  /** Sent as `Authorization: Bearer …` to an https source. Never to a file, never stored. */
  token?: string | null
  fetch?: typeof fetch
}

/** Reads a fleet file from a path or an http(s) URL. */
export async function loadFleetSource(source: string, options: LoadFleetOptions = {}): Promise<OpenDeviceFleet> {
  if (/^https?:\/\//i.test(source)) {
    if (/^http:\/\//i.test(source) && options.token) {
      throw new FleetSourceError('Refusing to send a token over plain http. Use an https URL.')
    }
    const doFetch = options.fetch ?? fetch
    const response = await doFetch(source, {
      headers: {
        accept: 'application/json',
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      },
      signal: AbortSignal.timeout(20_000),
    })
    if (!response.ok) throw new FleetSourceError(`${source} answered ${response.status} ${response.statusText}`.trim())
    try {
      return parseOpenDevice(await response.json())
    } catch (error) {
      if (error instanceof FleetSourceError) throw error
      throw new FleetSourceError(`${source} did not return JSON: ${(error as Error).message}`)
    }
  }

  const path = expandTilde(source.replace(/^file:\/\//, ''))
  let contents: string
  try {
    contents = readFileSync(path, 'utf8')
  } catch (error) {
    throw new FleetSourceError(`Could not read ${path}: ${(error as Error).message}`)
  }
  try {
    return parseOpenDevice(contents)
  } catch (error) {
    if (error instanceof FleetSourceError) throw new FleetSourceError(`${path}: ${error.message}`)
    throw new FleetSourceError(`${path} is not valid JSON: ${(error as Error).message}`)
  }
}

// --- saving -----------------------------------------------------------------

/** The part of the store sync needs, so the CLI and the desktop pass the same thing. */
export type FleetSyncStore = {
  listConnections(): Promise<Connection[]>
  saveConnection(input: FleetConnectionInput & { id?: string }): Promise<Connection>
  deleteConnection(nameOrId: string): Promise<boolean>
}

export type FleetSyncResult = {
  added: string[]
  updated: string[]
  /** Fleet connections whose device is gone from the file, or no longer active. */
  removed: string[]
  skipped: FleetPlan['skipped']
}

/**
 * Upserts the plan's connections and removes fleet connections the file no
 * longer lists.
 *
 * Only connections tagged `fleet` are ever removed, so a server someone saved
 * by hand is never deleted by a sync. A saved connection with the same name
 * is updated in place, and keeps the default paths and rsync path it had.
 */
export async function applyFleetPlan(
  store: FleetSyncStore,
  plan: FleetPlan,
  options: { prune?: boolean } = {},
): Promise<FleetSyncResult> {
  const existing = await store.listConnections()
  const byName = new Map(existing.map((connection) => [connection.name, connection]))
  const result: FleetSyncResult = { added: [], updated: [], removed: [], skipped: [...plan.skipped] }

  for (const input of plan.connections) {
    const current = byName.get(input.name)
    if (current?.kind === 's3') {
      result.skipped.push({ id: input.name, reason: 'a saved bucket already has this name' })
      continue
    }
    await store.saveConnection({
      ...input,
      ...(current
        ? {
            id: current.id,
            defaultLocalPath: current.defaultLocalPath,
            defaultRemotePath: current.defaultRemotePath,
            rsyncPath: current.rsyncPath,
          }
        : {}),
    })
    ;(current ? result.updated : result.added).push(input.name)
  }

  if (options.prune !== false) {
    const wanted = new Set(plan.connections.map((connection) => connection.name))
    for (const connection of existing) {
      if (!connection.tags.includes('fleet') || wanted.has(connection.name)) continue
      if (await store.deleteConnection(connection.id)) result.removed.push(connection.name)
    }
  }

  return result
}

// --- listing ----------------------------------------------------------------

const targetKey = (connection: Connection) => `${connection.username}@${connection.host.toLowerCase()}:${connection.port}`

/**
 * Saved connections plus the ~/.ssh/config hosts no saved one already covers.
 *
 * Order: the synced fleet, then other saved connections, then ssh_config.
 * An ssh_config host is folded into a saved connection that has one of its
 * names or reaches the same user@host:port, and its names become that
 * connection's aliases, so `--on dev2` still finds the box after
 * `fleet sync` saved it as `apps.buffalo`.
 */
export function mergeSshConfigConnections(saved: readonly Connection[], sshConfig: readonly Connection[]): Connection[] {
  const own = saved.map((connection) => ({ ...connection, aliases: [...(connection.aliases ?? [])] }))
  const byName = new Map(own.map((connection) => [connection.name, connection]))
  const byTarget = new Map(own.filter((connection) => connection.kind !== 's3').map((connection) => [targetKey(connection), connection]))

  const rest: Connection[] = []
  for (const host of sshConfig) {
    const names = [host.name, ...(host.aliases ?? [])]
    const owner = names.map((name) => byName.get(name)).find(Boolean) ?? byTarget.get(targetKey(host))
    if (!owner) {
      rest.push(host)
      continue
    }
    for (const name of names) if (name !== owner.name && !owner.aliases.includes(name)) owner.aliases.push(name)
  }

  const fleet = own.filter((connection) => connection.tags.includes('fleet'))
  const others = own.filter((connection) => !connection.tags.includes('fleet'))
  return [...fleet, ...others, ...rest]
}
