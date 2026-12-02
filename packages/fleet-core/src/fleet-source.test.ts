import { describe, expect, it } from 'vitest'
import type { Connection } from '@diskpush/schemas'
import { parseSshConfig } from '@diskpush/ssh-core'
import {
  applyFleetPlan,
  FleetSourceError,
  loadFleetSource,
  mergeSshConfigConnections,
  parseOpenDevice,
  planFleetConnections,
  resolveFleetSource,
  type FleetSyncStore,
} from './fleet-source.js'
import { selectConnections } from './select.js'

const FLEET = {
  $schema: 'https://logicsrc.com/docs/opendevice',
  updated: '2026-12-02T16:00:00Z',
  devices: [
    {
      id: 'dev2',
      name: 'apps.buffalo',
      status: 'active',
      hostnames: ['apps.buffalo.example.com', 'dev2.example.com'],
      addresses: { ipv4: ['203.0.113.7'] },
      tags: ['prod', 'apps'],
      aliases: ['dev2'],
      access: [
        { name: 'dev2', host: 'dev2.example.com', port: 22, user: 'anthony', gives: 'shell', auth: 'key', identity_file: '/keys/id' },
        { name: 'dev2-root', host: 'dev2.example.com', user: 'root', gives: 'root' },
      ],
    },
    {
      id: 'bbs',
      status: 'active',
      hostnames: ['bbs.example.com'],
      tags: ['bbs'],
      access: [
        { name: 'bbs-root', host: 'bbs.example.com', port: 2202, user: 'root', gives: 'root' },
        { name: 'bbs', host: 'bbs.example.com', port: 22, user: 'anthony', gives: 'agentbbs menu' },
      ],
    },
    {
      id: 'desk',
      status: 'active',
      profile: 'desktop',
      tags: ['desktop'],
      access: [{ name: 'desk', host: 'localhost', port: 2222, user: 'me', gives: 'shell', jump: 'dev2' }],
    },
    { id: 'plain', hostnames: ['plain.example.com'] },
    { id: 'old', name: 'old box', status: 'retired', hostnames: ['old.example.com'] },
    { id: 'epyc', name: 'EPYC (on order)', status: 'standby' },
    { id: 'ghost', status: 'active' },
    'not a device',
    { name: 'no id' },
  ],
}

const env = { USER: 'tester', HOME: '/home/tester' }

describe('parseOpenDevice', () => {
  it('reads devices and drops malformed ones', () => {
    const fleet = parseOpenDevice(FLEET)
    expect(fleet.updated).toBe('2026-12-02T16:00:00Z')
    expect(fleet.devices.map((d) => d.id)).toEqual(['dev2', 'bbs', 'desk', 'plain', 'old', 'epyc', 'ghost'])
    expect(fleet.devices[0]!.access![0]).toMatchObject({ name: 'dev2', user: 'anthony', identity_file: '/keys/id' })
  })

  it('accepts a JSON string', () => {
    expect(parseOpenDevice(JSON.stringify(FLEET)).devices).toHaveLength(7)
  })

  it('refuses a document without devices', () => {
    expect(() => parseOpenDevice({ servers: [] })).toThrow(FleetSourceError)
    expect(() => parseOpenDevice(null)).toThrow(FleetSourceError)
  })
})

describe('planFleetConnections', () => {
  it('leaves out retired and standby devices and devices with no address', () => {
    const plan = planFleetConnections(parseOpenDevice(FLEET), { env })
    expect(plan.connections.map((c) => c.name)).toEqual(['apps.buffalo', 'bbs', 'desk', 'plain'])
    expect(plan.skipped).toEqual([
      { id: 'old', reason: 'status retired' },
      { id: 'epyc', reason: 'status standby' },
      { id: 'ghost', reason: 'no address and no ssh access entry' },
    ])
  })

  it('tags every server fleet, its own tags and device:<id>', () => {
    const plan = planFleetConnections(parseOpenDevice(FLEET), { env })
    expect(plan.connections[0]!.tags).toEqual(['fleet', 'prod', 'apps', 'device:dev2'])
    expect(plan.connections[3]!.tags).toEqual(['fleet', 'device:plain'])
  })

  it('uses the shell access entry, not an app bound to port 22', () => {
    const plan = planFleetConnections(parseOpenDevice(FLEET), { env })
    const dev2 = plan.connections.find((c) => c.name === 'apps.buffalo')!
    expect(dev2).toMatchObject({ host: 'dev2.example.com', port: 22, username: 'anthony', authType: 'key', keyPath: '/keys/id' })
    const bbs = plan.connections.find((c) => c.name === 'bbs')!
    expect(bbs).toMatchObject({ host: 'bbs.example.com', port: 2202, username: 'root' })
  })

  it('keeps a jump host from the access entry', () => {
    const plan = planFleetConnections(parseOpenDevice(FLEET), { env })
    expect(plan.connections.find((c) => c.name === 'desk')).toMatchObject({ host: 'localhost', port: 2222, jumpHost: 'dev2' })
  })

  it('falls back to the first hostname as the current user', () => {
    const plan = planFleetConnections(parseOpenDevice(FLEET), { env })
    expect(plan.connections.find((c) => c.name === 'plain')).toMatchObject({
      host: 'plain.example.com',
      username: 'tester',
      authType: 'agent',
    })
  })

  it('prefers how this machine reaches a box in ~/.ssh/config', () => {
    const sshConfig = parseSshConfig(`
Host desk
  HostName localhost
  Port 2222
  User me
Host dev2 dev
  HostName dev2-direct.example.com
  User anthony
Host plainbox
  HostName plain.example.com
  User ops
  Port 2200
Host github.com-plain
  HostName github.com
  User git
`)
    const plan = planFleetConnections(parseOpenDevice(FLEET), { env, sshConfig })
    // A Host named like the access entry wins, and its lack of ProxyJump is the truth here.
    expect(plan.connections.find((c) => c.name === 'desk')).toMatchObject({ host: 'localhost', port: 2222, jumpHost: null })
    // The access entry's key is kept when ssh_config names none.
    expect(plan.connections.find((c) => c.name === 'apps.buffalo')).toMatchObject({
      host: 'dev2-direct.example.com',
      keyPath: '/keys/id',
      authType: 'key',
    })
    // No access entry: matched by HostName.
    expect(plan.connections.find((c) => c.name === 'plain')).toMatchObject({ host: 'plain.example.com', port: 2200, username: 'ops' })
  })

  it('uses the id when the display name is not a usable server name', () => {
    const plan = planFleetConnections(parseOpenDevice({ devices: [{ id: 'box1', name: 'Big box (rack 2)', hostnames: ['b.example.com'] }] }), { env })
    expect(plan.connections[0]!.name).toBe('box1')
  })
})

describe('applyFleetPlan', () => {
  function memoryStore(initial: Connection[]): FleetSyncStore & { rows: Connection[] } {
    const rows = [...initial]
    return {
      rows,
      async listConnections() {
        return [...rows]
      },
      async saveConnection(input) {
        const now = new Date().toISOString()
        const index = rows.findIndex((row) => row.id === input.id || row.name === input.name)
        const row = { ...input, id: input.id ?? `id-${input.name}`, createdAt: now, updatedAt: now } as Connection
        if (index >= 0) rows[index] = row
        else rows.push(row)
        return row
      },
      async deleteConnection(nameOrId) {
        const index = rows.findIndex((row) => row.id === nameOrId || row.name === nameOrId)
        if (index < 0) return false
        rows.splice(index, 1)
        return true
      },
    }
  }

  const saved = (name: string, tags: string[], extra: Partial<Connection> = {}): Connection => ({
    id: `id-${name}`,
    kind: 'ssh',
    s3: null,
    name,
    host: `${name}.example.com`,
    port: 22,
    username: 'u',
    authType: 'agent',
    keyPath: null,
    defaultLocalPath: null,
    defaultRemotePath: null,
    jumpHost: null,
    rsyncPath: null,
    connectTimeoutSeconds: 15,
    keepaliveSeconds: 30,
    forwardAgent: false,
    tags,
    notes: '',
    createdAt: '',
    updatedAt: '',
    ...extra,
  })

  it('adds, updates and removes only fleet connections', async () => {
    const store = memoryStore([
      saved('bbs', ['fleet'], { defaultRemotePath: '/srv' }),
      saved('seed1', ['fleet', 'device:seed1']),
      saved('handmade', ['imported']),
    ])
    const plan = planFleetConnections(parseOpenDevice(FLEET), { env })
    const result = await applyFleetPlan(store, plan)

    expect(result.added).toEqual(['apps.buffalo', 'desk', 'plain'])
    expect(result.updated).toEqual(['bbs'])
    expect(result.removed).toEqual(['seed1'])
    expect(store.rows.map((row) => row.name).sort()).toEqual(['apps.buffalo', 'bbs', 'desk', 'handmade', 'plain'])
    // An update keeps the paths someone set on the connection.
    expect(store.rows.find((row) => row.name === 'bbs')!.defaultRemotePath).toBe('/srv')
  })

  it('keeps stale fleet connections with prune off', async () => {
    const store = memoryStore([saved('seed1', ['fleet'])])
    const result = await applyFleetPlan(store, planFleetConnections(parseOpenDevice(FLEET), { env }), { prune: false })
    expect(result.removed).toEqual([])
    expect(store.rows.some((row) => row.name === 'seed1')).toBe(true)
  })

  it('never overwrites a saved bucket', async () => {
    const store = memoryStore([saved('bbs', [], { kind: 's3' })])
    const result = await applyFleetPlan(store, planFleetConnections(parseOpenDevice(FLEET), { env }))
    expect(result.skipped).toContainEqual({ id: 'bbs', reason: 'a saved bucket already has this name' })
    expect(store.rows.find((row) => row.name === 'bbs')!.kind).toBe('s3')
  })
})

describe('mergeSshConfigConnections + selecting the fleet', () => {
  const conn = (name: string, host: string, tags: string[], extra: Partial<Connection> = {}): Connection => ({
    id: extra.id ?? `id-${name}`,
    kind: 'ssh',
    s3: null,
    name,
    host,
    port: 22,
    username: 'anthony',
    authType: 'agent',
    keyPath: null,
    defaultLocalPath: null,
    defaultRemotePath: null,
    jumpHost: null,
    rsyncPath: null,
    connectTimeoutSeconds: 15,
    keepaliveSeconds: 30,
    forwardAgent: false,
    tags,
    notes: '',
    createdAt: '',
    updatedAt: '',
    ...extra,
  })

  it('folds an ssh_config host into the saved connection that reaches the same target', () => {
    const merged = mergeSshConfigConnections(
      [conn('handmade', 'h.example.com', []), conn('apps.buffalo', 'dev2.example.com', ['fleet'])],
      [
        conn('dev2', 'dev2.example.com', ['ssh-config'], { id: 'ssh-config:dev2', aliases: ['dev', 'apps.buffalo'] }),
        conn('other', 'o.example.com', ['ssh-config'], { id: 'ssh-config:other' }),
      ],
    )
    expect(merged.map((c) => c.name)).toEqual(['apps.buffalo', 'handmade', 'other'])
    expect(merged[0]!.aliases).toEqual(['dev2', 'dev'])

    // --on fleet is the synced fleet; an ssh_config alias still finds the saved server.
    expect(selectConnections(merged, ['fleet']).matched.map((c) => c.name)).toEqual(['apps.buffalo'])
    expect(selectConnections(merged, ['tag:fleet']).matched.map((c) => c.name)).toEqual(['apps.buffalo'])
    expect(selectConnections(merged, ['dev']).matched.map((c) => c.name)).toEqual(['apps.buffalo'])
  })

  it('reports `fleet` as unmatched when nothing is synced', () => {
    expect(selectConnections([conn('a', 'a.example.com', [])], ['fleet']).unmatched).toEqual(['fleet'])
  })
})

describe('sources', () => {
  it('resolves explicit, then env, then saved, then the default file', () => {
    const none = () => false
    expect(resolveFleetSource('x.json', 'saved.json', { DISKPUSH_FLEET_SOURCE: 'env.json' }, none)).toBe('x.json')
    expect(resolveFleetSource(null, 'saved.json', { DISKPUSH_FLEET_SOURCE: 'env.json' }, none)).toBe('env.json')
    expect(resolveFleetSource(null, 'saved.json', {}, none)).toBe('saved.json')
    expect(resolveFleetSource(null, null, { HOME: '/h' }, none)).toBeNull()
    expect(resolveFleetSource(null, null, { HOME: '/h' }, () => true)).toBe(
      '/h/src/profullstack/profullstack-web/ops/fleet/opendevice.json',
    )
  })

  it('fetches a URL with a bearer token', async () => {
    let seen: { url: string; auth: string | undefined } | null = null
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      seen = { url, auth: (init?.headers as Record<string, string>).authorization }
      return new Response(JSON.stringify(FLEET), { status: 200 })
    }) as unknown as typeof fetch
    const fleet = await loadFleetSource('https://w3bs.example/api/fleet', { token: 't0k', fetch: fakeFetch })
    expect(fleet.devices).toHaveLength(7)
    expect(seen).toEqual({ url: 'https://w3bs.example/api/fleet', auth: 'Bearer t0k' })
  })

  it('refuses to send a token over http and reports a bad status', async () => {
    await expect(loadFleetSource('http://x.example/f', { token: 't' })).rejects.toThrow(/plain http/)
    const notFound = (async () => new Response('nope', { status: 404 })) as unknown as typeof fetch
    await expect(loadFleetSource('https://x.example/f', { fetch: notFound })).rejects.toThrow(/404/)
  })

  it('names the file it could not read', async () => {
    await expect(loadFleetSource('/nonexistent/fleet.json')).rejects.toThrow(/\/nonexistent\/fleet.json/)
  })
})
