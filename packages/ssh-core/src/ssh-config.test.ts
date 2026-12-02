import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isGitForgeHost, isLoopbackHost, parseSshConfig, sshConfigConnections, sshConfigServers } from './ssh-config.js'

const CONFIG = `
# personal
Host production
    HostName 203.0.113.10
    User deploy
    Port 2222
    IdentityFile ~/.ssh/id_prod

Host media-01 backup-02
    User anthony
    ProxyJump bastion
    ServerAliveInterval 30

Host *.internal
    User root

Host *
    ServerAliveInterval 60
`

describe('parseSshConfig', () => {
  it('reads a host block', () => {
    const hosts = parseSshConfig(CONFIG)
    expect(hosts.find((h) => h.alias === 'production')).toMatchObject({
      hostName: '203.0.113.10',
      user: 'deploy',
      port: 2222,
      identityFile: '~/.ssh/id_prod',
    })
  })

  it('expands multiple aliases on one Host line', () => {
    const hosts = parseSshConfig(CONFIG).map((h) => h.alias)
    expect(hosts).toContain('media-01')
    expect(hosts).toContain('backup-02')
  })

  it('skips wildcard patterns, which are not importable as one connection', () => {
    const hosts = parseSshConfig(CONFIG).map((h) => h.alias)
    expect(hosts).not.toContain('*')
    expect(hosts).not.toContain('*.internal')
  })

  it('reads ProxyJump and ServerAliveInterval', () => {
    const backup = parseSshConfig(CONFIG).find((h) => h.alias === 'backup-02')
    expect(backup).toMatchObject({ proxyJump: 'bastion', serverAliveInterval: 30 })
  })

  it('applies a multi-alias Host block to every alias it names', () => {
    const hosts = parseSshConfig(CONFIG)
    expect(hosts.find((h) => h.alias === 'media-01')).toMatchObject({ user: 'anthony', proxyJump: 'bastion' })
    expect(hosts.find((h) => h.alias === 'backup-02')).toMatchObject({ user: 'anthony', proxyJump: 'bastion' })
  })

  it('does not leak a skipped wildcard block into the host before it', () => {
    const backup = parseSshConfig(CONFIG).find((h) => h.alias === 'backup-02')
    expect(backup!.serverAliveInterval).toBe(30)
  })

  it('accepts the key=value form OpenSSH also allows', () => {
    const hosts = parseSshConfig('Host web\n  HostName=198.51.100.4\n  Port=2200\n')
    expect(hosts[0]).toMatchObject({ hostName: '198.51.100.4', port: 2200 })
  })

  it('returns nothing for an empty config', () => {
    expect(parseSshConfig('')).toEqual([])
  })
})

describe('quoted values', () => {
  /**
   * `IdentityFile "/path with spaces/key"` is valid ssh_config. Keeping the
   * quotes makes the path a file that cannot exist, and the ENOENT names a
   * path that looks plainly correct — quotes and all.
   */
  it('drops double quotes around a value', () => {
    const [host] = parseSshConfig('Host a\n  IdentityFile "/home/you/.ssh/my key"\n')
    expect(host?.identityFile).toBe('/home/you/.ssh/my key')
  })

  it('drops single quotes too', () => {
    const [host] = parseSshConfig("Host a\n  HostName 'example.com'\n")
    expect(host?.hostName).toBe('example.com')
  })

  it('leaves an unquoted value untouched', () => {
    const [host] = parseSshConfig('Host a\n  IdentityFile ~/.ssh/id_rsa\n')
    expect(host?.identityFile).toBe('~/.ssh/id_rsa')
  })
})

const REAL_WORLD = `
Host localhost 127.0.0.1
    User root
Host dev2 dev dev2.example.com 203.0.113.7 apps.buffalo
    HostName dev2.example.com
    User anthony
Host github.com-acme__site
  HostName github.com
  User git
  IdentityFile ~/.ssh/deploy-keys/acme__site
Host aur.archlinux.org
	User aur
Host gitlab-work
	HostName gitlab.com
	User git
Host dev2 dev
	HostName dev2.example.com
	User anthony
	Port 22
Host seed3
	HostName seed3.example.net
	User anthony
Host desk
    HostName localhost
    Port 2222
    User me
Host bbs bbs1
	HostName bbs.example.com
	User anthony
Host bbs-root
	HostName bbs.example.com
	User root
	Port 2202
`

describe('sshConfigServers', () => {
  const servers = sshConfigServers(parseSshConfig(REAL_WORLD))

  it('drops forges and this machine, keeps a tunnel on localhost', () => {
    expect(servers.map((s) => s.alias)).toEqual(['dev2', 'seed3', 'desk', 'bbs', 'bbs-root'])
  })

  it('collapses aliases that reach the same HostName, port and user', () => {
    expect(servers[0]!.aliases).toEqual(['dev2', 'dev', 'dev2.example.com', '203.0.113.7', 'apps.buffalo'])
    expect(servers.find((s) => s.alias === 'bbs')!.aliases).toEqual(['bbs', 'bbs1'])
  })

  it('keeps a different user or port as its own server', () => {
    expect(servers.find((s) => s.alias === 'bbs-root')).toMatchObject({ port: 2202, user: 'root', aliases: ['bbs-root'] })
  })
})

describe('forge and loopback detection', () => {
  it('knows the forges', () => {
    expect(isGitForgeHost({ alias: 'github.com-x', hostName: 'github.com', user: null })).toBe(true)
    expect(isGitForgeHost({ alias: 'codeberg.org', hostName: null, user: null })).toBe(true)
    expect(isGitForgeHost({ alias: 'mirror', hostName: 'code.example.com', user: 'git' })).toBe(true)
    expect(isGitForgeHost({ alias: 'web', hostName: 'web.example.com', user: 'deploy' })).toBe(false)
  })

  it('treats only port 22 on loopback as this machine', () => {
    expect(isLoopbackHost({ alias: 'localhost', hostName: null, port: null })).toBe(true)
    expect(isLoopbackHost({ alias: 'x', hostName: '127.0.0.1', port: 22 })).toBe(true)
    expect(isLoopbackHost({ alias: 'tunnel', hostName: 'localhost', port: 2222 })).toBe(false)
  })
})

describe('sshConfigConnections', () => {
  it('lists one connection per server, with the other names as aliases', () => {
    const dir = mkdtempSync(join(tmpdir(), 'diskpush-ssh-config-'))
    try {
      const path = join(dir, 'config')
      writeFileSync(path, REAL_WORLD)
      const connections = sshConfigConnections({ DISKPUSH_SSH_CONFIG: path, USER: 'tester' })
      expect(connections.map((c) => c.id)).toEqual([
        'ssh-config:dev2',
        'ssh-config:seed3',
        'ssh-config:desk',
        'ssh-config:bbs',
        'ssh-config:bbs-root',
      ])
      expect(connections[0]!.aliases).toEqual(['dev', 'dev2.example.com', '203.0.113.7', 'apps.buffalo'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
