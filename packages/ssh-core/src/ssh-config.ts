/**
 * A small reader for ~/.ssh/config, used to offer existing hosts for import.
 *
 * This understands the subset DiskPush maps onto a connection. It is not a
 * reimplementation of OpenSSH's matching rules, and it is only ever used to
 * pre-fill a form the user then confirms.
 */

import { homedir } from 'node:os'
import { expandTilde } from './identity.js'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import type { Connection } from '@diskpush/schemas'

export type SshConfigHost = {
  alias: string
  hostName: string | null
  user: string | null
  port: number | null
  identityFile: string | null
  proxyJump: string | null
  serverAliveInterval: number | null
}

const KEYS = new Set(['hostname', 'user', 'port', 'identityfile', 'proxyjump', 'serveraliveinterval'])

export function parseSshConfig(contents: string): SshConfigHost[] {
  const hosts: SshConfigHost[] = []
  // A `Host` line can name several aliases, and every setting below it applies
  // to all of them, so the active block is a group rather than a single host.
  let group: SshConfigHost[] = []

  for (const rawLine of contents.split('\n')) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue

    const match = /^(\S+)[\s=]+(.*)$/.exec(line)
    if (!match) continue
    const key = match[1]!.toLowerCase()
    const value = unquote(match[2]!.trim())

    if (key === 'host') {
      // A wildcard block sets defaults across many hosts. Modelling that
      // properly means implementing OpenSSH's first-value-wins matching, which
      // is more than an import helper needs, so the block is skipped outright
      // and its settings are not attributed to whatever came before it.
      const aliases = value.split(/\s+/).filter((alias) => !alias.includes('*') && !alias.includes('?') && !alias.startsWith('!'))
      group = aliases.map((alias) => ({
        alias,
        hostName: null,
        user: null,
        port: null,
        identityFile: null,
        proxyJump: null,
        serverAliveInterval: null,
      }))
      hosts.push(...group)
      continue
    }

    if (group.length === 0 || !KEYS.has(key)) continue
    for (const host of group) applySetting(host, key, value)
  }

  return hosts
}

/**
 * Drops the quotes OpenSSH allows around a value.
 *
 * `IdentityFile "/path with spaces/key"` is valid ssh_config, and keeping the
 * quotes makes the path a file that cannot exist — an ENOENT naming a path
 * that is plainly right, quotes and all.
 */
function unquote(value: string): string {
  const quoted = /^"(.*)"$/.exec(value) ?? /^'(.*)'$/.exec(value)
  return quoted ? quoted[1]! : value
}

function applySetting(host: SshConfigHost, key: string, value: string): void {
  switch (key) {
    case 'hostname':
      host.hostName ??= value
      break
    case 'user':
      host.user ??= value
      break
    case 'port':
      host.port ??= Number(value) || null
      break
    case 'identityfile':
      host.identityFile ??= value
      break
    case 'proxyjump':
      host.proxyJump ??= value
      break
    case 'serveraliveinterval':
      host.serverAliveInterval ??= Number(value) || null
      break
    default:
      break
  }
}

/**
 * Git hosting services. A `Host github.com-myrepo` block exists to pick a
 * deploy key for `git push`; it has no shell, and listing thirty of them as
 * "servers" buries the real ones.
 */
const GIT_FORGES = [
  'github.com',
  'ssh.github.com',
  'gitlab.com',
  'altssh.gitlab.com',
  'bitbucket.org',
  'altssh.bitbucket.org',
  'codeberg.org',
  'git.sr.ht',
  'aur.archlinux.org',
  'ssh.dev.azure.com',
  'vs-ssh.visualstudio.com',
  'source.developers.google.com',
]

function isForgeName(name: string): boolean {
  const lower = name.toLowerCase()
  return GIT_FORGES.some((forge) => lower === forge || lower.startsWith(`${forge}-`) || lower.startsWith(`${forge}_`) || lower.endsWith(`.${forge}`))
}

/** True for an ssh_config entry that reaches a git forge rather than a server you can run commands on. */
export function isGitForgeHost(host: Pick<SshConfigHost, 'alias' | 'hostName' | 'user'>): boolean {
  if (isForgeName(host.hostName ?? host.alias)) return true
  if (!host.hostName && isForgeName(host.alias)) return true
  // `git@` and `aur@` are the forge convention; nobody runs a fleet as `git`.
  return host.user === 'git' || host.user === 'aur'
}

/** True for this machine itself. The desktop app has its own local target and the CLI has local paths. */
export function isLoopbackHost(host: Pick<SshConfigHost, 'alias' | 'hostName' | 'port'>): boolean {
  const name = (host.hostName ?? host.alias).toLowerCase()
  const loopback = name === 'localhost' || name === '::1' || name.startsWith('127.') || name === 'localhost.localdomain'
  // `HostName localhost` on a non-default port is a tunnel to somewhere else
  // (a reverse tunnel from a desktop, say), not this machine.
  return loopback && (host.port === null || host.port === 22)
}

export type SshConfigServer = SshConfigHost & {
  /** Every alias that reaches the same HostName, port and user, first one first. */
  aliases: string[]
}

/**
 * One entry per real target.
 *
 * ~/.ssh/config commonly names one box five ways (`Host dev2 dev dev2.example.com
 * 203.0.113.7 apps.buffalo`), and listing each alias as its own server makes
 * `--on all` run the command five times on the same machine. Aliases that
 * resolve to the same HostName, port and user collapse into the first one;
 * the others are kept in `aliases` so they still select it.
 *
 * Git forges and this machine itself are dropped: neither is a server.
 */
export function sshConfigServers(hosts: readonly SshConfigHost[]): SshConfigServer[] {
  const seen = new Set<string>()
  const byTarget = new Map<string, SshConfigServer>()

  for (const host of hosts) {
    if (!host.hostName && !host.user) continue
    // ~/.ssh/config really does list some aliases more than once, and the
    // first block wins, as it does for ssh(1).
    if (seen.has(host.alias)) continue
    seen.add(host.alias)
    if (isGitForgeHost(host) || isLoopbackHost(host)) continue

    const key = `${(host.hostName ?? host.alias).toLowerCase()}:${host.port ?? 22}:${host.user ?? ''}`
    const existing = byTarget.get(key)
    if (existing) existing.aliases.push(host.alias)
    else byTarget.set(key, { ...host, aliases: [host.alias] })
  }

  return [...byTarget.values()]
}

/** The path `sshConfigConnections` reads. */
export function sshConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.DISKPUSH_SSH_CONFIG ?? join(homedir(), '.ssh', 'config')
}

/** Every Host block in ~/.ssh/config, or none when it cannot be read. */
export function readSshConfigHosts(env: NodeJS.ProcessEnv = process.env): SshConfigHost[] {
  try {
    return parseSshConfig(readFileSync(sshConfigPath(env), 'utf8'))
  } catch {
    return []
  }
}

/**
 * The hosts in ~/.ssh/config, shaped as unsaved connections.
 *
 * Shared by the CLI and the desktop app so both offer the same servers. They
 * are not persisted: the id records where each came from, and a saved
 * connection of the same name takes precedence, because it carries a port, a
 * key and a default path that an ssh_config entry does not.
 *
 * One connection per target (see `sshConfigServers`): its name is the first
 * alias and `aliases` holds the rest.
 */
export function sshConfigConnections(env: NodeJS.ProcessEnv = process.env): Connection[] {
  const path = sshConfigPath(env)
  const now = new Date().toISOString()

  return sshConfigServers(readSshConfigHosts(env)).map((host): Connection => {
    const identity = host.identityFile ? expandTilde(host.identityFile) : null
    const others = host.aliases.slice(1)
    return {
      id: `ssh-config:${host.alias}`,
      kind: 'ssh',
      s3: null,
      name: host.alias,
      aliases: others,
      host: host.hostName ?? host.alias,
      port: host.port ?? 22,
      username: host.user ?? env.USER ?? 'root',
      authType: identity ? 'key' : 'agent',
      keyPath: identity,
      defaultLocalPath: null,
      defaultRemotePath: null,
      jumpHost: host.proxyJump,
      rsyncPath: null,
      connectTimeoutSeconds: 15,
      keepaliveSeconds: host.serverAliveInterval ?? 30,
      forwardAgent: false,
      tags: ['ssh-config'],
      notes: others.length > 0 ? `From ${path} (also: ${others.join(', ')})` : `From ${path}`,
      createdAt: now,
      updatedAt: now,
    }
  })
}
