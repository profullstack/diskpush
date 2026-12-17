/**
 * The cleaner end to end: the real scan and apply programs run in a real
 * shell against a fixture home, with docker, npm, journalctl, crontab and
 * pgrep replaced by shims on PATH so nothing on the machine running the
 * tests is looked at or touched.
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Every test runs the real programs in a real shell: seconds, not milliseconds.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 })
import type { BaseContext } from '@diskpush/plugin-api'
import { applyClean, scanTarget, sshArgs, type CleanOptions } from './api.js'
import { serveMcp } from './mcp.js'
import { buildReport, classifyDir, dockerTime, mountOf, parseDockerSize, growthSince, parseCategories, parseRecords } from './model.js'
import { applyScript, scanScript, DEFAULT_SCRIPT_OPTIONS } from './script.js'

const base = mkdtempSync(join(tmpdir(), 'diskpush-cleaner-test-'))
afterAll(() => rmSync(base, { recursive: true, force: true }))

const OLD = (Date.now() - 10 * 86400_000) / 1000

function write(path: string, content: string | Buffer = 'x'): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
}

/** Every file and directory under `dir` gets an mtime 10 days ago. */
function age(dir: string): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) age(path)
    utimesSync(path, OLD, OLD)
  }
  utimesSync(dir, OLD, OLD)
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-C', cwd, ...args], { stdio: 'ignore' })
}

function project(dir: string, options: { builds: string[]; ignore?: string[]; cargo?: boolean }): void {
  write(join(dir, options.cargo ? 'Cargo.toml' : 'package.json'), options.cargo ? '[package]\nname="x"\n' : '{}')
  write(join(dir, 'src', 'index.js'), 'console.log(1)')
  write(join(dir, '.gitignore'), `${(options.ignore ?? options.builds).join('\n')}\n`)
  for (const build of options.builds) write(join(dir, build, 'blob.bin'), Buffer.alloc(64 * 1024, 1))
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q')
  git(dir, 'add', '.gitignore', 'src')
}

let n = 0
type Fixture = { root: string; home: string; shims: string; calls: string; log: string; lock: string; mounts: string; ctx: BaseContext; options: CleanOptions }

function shim(dir: string, name: string, body: string): void {
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(dir, name), 0o755)
}

/** A fresh home with every case the guards must tell apart. */
function fixture(): Fixture {
  const root = join(base, `f${++n}`)
  const home = join(root, 'home')
  const shims = join(root, 'bin')
  const calls = join(root, 'calls.txt')
  const log = join(root, 'log')
  mkdirSync(shims, { recursive: true })
  writeFileSync(calls, '')

  const src = join(home, 'src')
  project(join(src, 'idle'), { builds: ['node_modules', '.next', 'dist'] })
  project(join(src, 'rusty'), { builds: ['target'], cargo: true })
  project(join(src, 'committed-dist'), { builds: ['node_modules', 'dist'], ignore: ['node_modules'] })
  project(join(src, 'active'), { builds: ['node_modules'] })
  project(join(src, 'busy'), { builds: ['node_modules'] })
  project(join(src, 'wired'), { builds: ['node_modules'] })
  write(join(src, 'not-a-project', 'node_modules', 'blob.bin'), Buffer.alloc(4096, 1))
  write(join(home, 'Downloads', 'dead.iso.partial'), Buffer.alloc(8192, 1))
  write(join(home, 'Downloads', 'fresh.iso.partial'), Buffer.alloc(8192, 1))
  write(join(home, '.npm', '_cacache', 'content', 'blob'), Buffer.alloc(16384, 1))
  write(join(log, 'app.log.1'), Buffer.alloc(1100 * 1024, 65))
  write(join(log, 'app.log'), Buffer.alloc(1100 * 1024, 65))
  for (const dir of ['idle', 'rusty', 'committed-dist', 'busy', 'wired', 'not-a-project']) age(join(src, dir))
  age(join(home, 'Downloads'))
  utimesSync(join(home, 'Downloads', 'fresh.iso.partial'), new Date(), new Date())
  age(log)
  utimesSync(join(log, 'app.log'), new Date(), new Date())

  shim(shims, 'docker', `echo "docker $*" >> '${calls}'
case "$1" in
  info) [ "$2" = --format ] && echo '${root}/docker'; exit 0 ;;
  system) echo '{"Images":[{"Containers":"0","CreatedAt":"2020-01-01 00:00:00 +0000 UTC","Size":"3GB","UniqueSize":"2GB"},{"Containers":"0","CreatedAt":"2999-01-01 00:00:00 +0000 UTC","Size":"1GB","UniqueSize":"1GB"},{"Containers":"1","CreatedAt":"2020-01-01 00:00:00 +0000 UTC","Size":"9GB"}],"Containers":[{"State":"exited","Size":"500MB"}],"Volumes":[{"Name":"app_pgdata","Links":"0","Size":"40GB"},{"Name":"used","Links":"1","Size":"1GB"}],"BuildCache":[{"InUse":"false","Size":"5GB"},{"InUse":"true","Size":"1GB"}]}' ;;
  ps) exit 0 ;;
  *) exit 0 ;;
esac`)
  shim(shims, 'npm', `echo "npm $*" >> '${calls}'
[ "$1 $2" = "cache clean" ] && rm -rf "$HOME/.npm/_cacache"
exit 0`)
  shim(shims, 'journalctl', `echo "journalctl $*" >> '${calls}'
[ "$1" = --disk-usage ] && echo "Archived and active journals take up 3.0G in the file system."
exit 0`)
  shim(shims, 'crontab', `[ "$1" = -l ] && echo "0 * * * * cd '${join(src, 'wired')}' && npm start"; exit 0`)
  shim(shims, 'pgrep', 'exit 1')
  shim(shims, 'sudo', 'exit 1')

  const settings = new Map<string, unknown>()
  const ctx: BaseContext = {
    settings: { get: async (key, fallback) => (settings.has(key) ? (settings.get(key) as never) : fallback), set: async (key, value) => void settings.set(key, value) },
    secrets: { get: async () => null, set: async () => {} },
    progress: { start() {}, update() {}, log() {} },
    openUrl: async () => {},
    signal: new AbortController().signal,
    surface: 'cli',
    env: { ...process.env, HOME: home, PATH: `${shims}:/usr/bin:/bin`, XDG_RUNTIME_DIR: root, npm_config_cache: '' },
  }
  // The machine running the tests may have attached volumes of its own: never look at them.
  const mounts = join(root, 'mounts')
  writeFileSync(mounts, '/dev/fakeroot / ext4 rw 0 0\n')
  const options: CleanOptions = {
    sampleSeconds: 0,
    buildRoots: [src],
    partialRoots: [home],
    topRoots: [home],
    logDir: log,
    mountsFile: mounts,
  }
  return { root, home, shims, calls, log, lock: join(root, 'lock'), mounts, ctx, options }
}

let f: Fixture
let busy: ChildProcess | null = null

beforeEach(() => {
  busy?.kill()
  f = fixture()
  // A process working inside "busy": its build output must stay.
  busy = spawn('sleep', ['60'], { cwd: join(f.home, 'src', 'busy'), stdio: 'ignore' })
  // "active" has a file changed just now.
  write(join(f.home, 'src', 'active', 'src', 'new.js'), 'x')
})
afterAll(() => busy?.kill())

const src = (...parts: string[]) => join(f.home, 'src', ...parts)

describe('scan', () => {
  it('finds exactly the eligible build output, partials, caches, docker and logs, and explains the rest', async () => {
    const report = await scanTarget(f.ctx, 'local', f.options)
    const eligible = report.items.filter((i) => i.eligible).map((i) => i.id).sort()
    expect(eligible).toEqual(
      [
        `build:${src('idle', '.next')}`,
        `build:${src('idle', 'dist')}`,
        `build:${src('idle', 'node_modules')}`,
        `build:${src('rusty', 'target')}`,
        `build:${src('committed-dist', 'node_modules')}`,
        'cache:npm',
        'docker:buildcache',
        'docker:images',
        `log:${join(f.log, 'app.log.1')}`,
        `partial:${join(f.home, 'Downloads', 'dead.iso.partial')}`,
      ].sort(),
    )
    const why = (path: string) => report.kept.find((k) => k.root === path || k.root === src(path))?.reason
    expect(why(src('active'))).toMatch(/changed in the last 3 days/)
    expect(why(src('busy'))).toMatch(/running process/)
    expect(why(src('wired'))).toMatch(/cron job/)
    expect(why(src('committed-dist', 'dist'))).toMatch(/not git-ignored/)
    // A node_modules outside any project is not even listed.
    expect(JSON.stringify(report)).not.toContain('not-a-project')
    const fresh = report.items.find((i) => i.id.endsWith('fresh.iso.partial'))!
    expect(fresh.eligible).toBe(false)
    expect(fresh.why).toMatch(/may still be in progress/)

    // Docker numbers: unused cache only, images older than 72h and unused only.
    expect(report.items.find((i) => i.id === 'docker:buildcache')!.bytes).toBe(5e9)
    expect(report.items.find((i) => i.id === 'docker:images')!.bytes).toBe(2e9)
    // Volumes, stopped containers and a journal that needs root are never eligible.
    const volume = report.items.find((i) => i.id === 'volume:app_pgdata')!
    expect(volume.safety).toBe('human')
    expect(volume.eligible).toBe(false)
    expect(volume.suggested).toContain('docker volume rm app_pgdata')
    expect(report.items.find((i) => i.id === 'volume:used')).toBeUndefined()
    expect(report.items.find((i) => i.id === 'docker:containers')!.eligible).toBe(false)
    expect(report.items.find((i) => i.id === 'journal')!.eligible).toBe(false)

    // Ranked: bytes per unit of risk, safe classes before humans.
    const scores = report.items.filter((i) => i.safety !== 'human').map((i) => i.score)
    expect([...scores].sort((a, b) => b - a)).toEqual(scores)
    expect(report.plan.ids[0]).toBe('docker:buildcache')
    expect(report.topDirs.map((d) => d.path)).toContain(join(f.home, 'src'))
  })

  it('remembers a snapshot and reports growth on the next full scan', async () => {
    const options = { ...f.options, phases: ['fs', 'top'] as const }
    const first = await scanTarget(f.ctx, 'local', { ...options, phases: [...options.phases] })
    expect(first.growth).toBeNull()
    write(join(f.home, 'src', 'grow.bin'), Buffer.alloc(512 * 1024, 1))
    await new Promise((r) => setTimeout(r, 1100))
    const second = await scanTarget(f.ctx, 'local', { ...options, phases: [...options.phases] })
    expect(second.growth).not.toBeNull()
    expect(second.growth!.dirs.find((d) => d.path === join(f.home, 'src'))!.deltaBytes).toBeGreaterThan(400 * 1024)
  })
})

describe('apply', () => {
  const survivors = () => [
    src('active', 'node_modules'),
    src('busy', 'node_modules'),
    src('wired', 'node_modules'),
    src('committed-dist', 'dist'),
    src('not-a-project', 'node_modules'),
    src('idle', 'src', 'index.js'),
    src('idle', 'package.json'),
    join(f.home, 'Downloads', 'fresh.iso.partial'),
    join(f.log, 'app.log'),
  ]

  it('a dry run deletes nothing and lists exactly the eligible set', async () => {
    const report = await scanTarget(f.ctx, 'local', f.options)
    const result = await applyClean(f.ctx, report, { apply: false, lockDir: f.lock })
    expect(result.dryRun).toBe(true)
    expect(result.results).toEqual([])
    expect(result.wouldRemove.map((i) => i.id).sort()).toEqual(report.items.filter((i) => i.eligible).map((i) => i.id).sort())
    for (const item of report.items) if (item.path && item.category !== 'docker') expect(existsSync(item.path), item.path).toBe(true)
    expect(readFileSync(f.calls, 'utf8')).not.toMatch(/prune|cache clean|vacuum/)
  })

  it('apply removes exactly the eligible set and nothing else', async () => {
    const report = await scanTarget(f.ctx, 'local', f.options)
    const result = await applyClean(f.ctx, report, { apply: true, lockDir: f.lock })
    expect(result.results.filter((r) => r.status !== 'ok')).toEqual([])
    for (const id of report.items.filter((i) => i.eligible && (i.category === 'build' || i.category === 'partials')).map((i) => i.path!)) {
      expect(existsSync(id), id).toBe(false)
    }
    for (const path of survivors()) expect(existsSync(path), path).toBe(true)
    expect(existsSync(join(f.log, 'app.log.1'))).toBe(false)
    expect(existsSync(join(f.log, 'app.log.1.gz'))).toBe(true)
    expect(existsSync(join(f.home, '.npm', '_cacache'))).toBe(false)
    const calls = readFileSync(f.calls, 'utf8')
    expect(calls).toContain('docker builder prune -f')
    expect(calls).toContain('docker image prune -a -f --filter until=72h')
    expect(calls).not.toMatch(/volume|docker rm|journalctl --vacuum/)
    expect(existsSync(f.lock)).toBe(false)
  })

  it('only touches the chosen categories', async () => {
    const report = await scanTarget(f.ctx, 'local', f.options)
    await applyClean(f.ctx, report, { apply: true, only: 'partials', lockDir: f.lock })
    expect(existsSync(join(f.home, 'Downloads', 'dead.iso.partial'))).toBe(false)
    expect(existsSync(src('idle', 'node_modules'))).toBe(true)
    expect(readFileSync(f.calls, 'utf8')).not.toContain('prune')
  })

  it('re-checks every guard at deletion time: a project that became active is skipped', async () => {
    const report = await scanTarget(f.ctx, 'local', { ...f.options, only: ['build'] })
    write(src('idle', 'src', 'touched.js'), 'now')
    const result = await applyClean(f.ctx, report, { apply: true, only: ['build'], lockDir: f.lock })
    const idle = result.results.filter((r) => r.id.includes('/idle/'))
    expect(idle.length).toBe(3)
    for (const r of idle) {
      expect(r.status).toBe('skipped')
      expect(r.message).toMatch(/changed in the last 3 days/)
    }
    expect(existsSync(src('idle', 'node_modules'))).toBe(true)
    expect(existsSync(src('rusty', 'target'))).toBe(false)
  })

  it('never runs two cleans at once', async () => {
    const report = await scanTarget(f.ctx, 'local', { ...f.options, only: ['partials'] })
    mkdirSync(f.lock)
    writeFileSync(join(f.lock, 'pid'), String(process.pid))
    const result = await applyClean(f.ctx, report, { apply: true, lockDir: f.lock })
    expect(result.locked).toBe(true)
    expect(existsSync(join(f.home, 'Downloads', 'dead.iso.partial'))).toBe(true)
  })

  it('threshold mode does nothing while enough space is free', async () => {
    const report = await scanTarget(f.ctx, 'local', { ...f.options, only: ['partials'] })
    const result = await applyClean(f.ctx, report, { apply: true, minFreeGb: 0.0001, lockDir: f.lock })
    expect(result.stopped).toBe(true)
    expect(result.results).toEqual([])
    expect(existsSync(join(f.home, 'Downloads', 'dead.iso.partial'))).toBe(true)
  })
})

describe('mcp', () => {
  it('lists the tools and treats clean_apply without apply: true as a dry run', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    let text = ''
    output.on('data', (chunk) => (text += chunk))
    const ctx = { ...f.ctx, settings: f.ctx.settings }
    // Route the MCP scans through the fixture's roots.
    const served = serveMcp(ctx, input, output, { version: 'test' }, async (server, script, opts) => {
      const { defaultRunner } = await import('./api.js')
      return defaultRunner(server, script.replace(/^build_roots\(\).*$/m, `build_roots() { printf '%s\\n' '${src()}'; }`).replace(/^partial_roots\(\).*$/m, `partial_roots() { printf '%s\\n' '${f.home}'; }`).replace(/^top_roots\(\).*$/m, `top_roots() { printf '%s\\n' '${f.home}'; }`).replace(/^LOG_DIR=.*$/m, `LOG_DIR='${f.log}'`), opts)
    })
    const send = (message: object) => input.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
    send({ method: 'notifications/initialized' })
    send({ id: 2, method: 'tools/list' })
    send({ id: 3, method: 'tools/call', params: { name: 'clean_apply', arguments: { only: ['build', 'partials'], sampleSeconds: 0 } } })
    input.end()
    await served
    const replies = text.trim().split('\n').map((line) => JSON.parse(line))
    expect(replies.find((r) => r.id === 1).result.serverInfo.name).toBe('diskpush-cleaner')
    expect(replies.find((r) => r.id === 2).result.tools.map((t: { name: string }) => t.name)).toEqual(['clean_targets', 'clean_report', 'clean_apply'])
    const call = replies.find((r) => r.id === 3).result
    expect(call.isError).toBeUndefined()
    expect(call.structuredContent.dryRun).toBe(true)
    expect(call.structuredContent.wouldRemove.length).toBeGreaterThan(0)
    expect(call.content[0].text).toContain('apply: true')
    expect(existsSync(src('idle', 'node_modules'))).toBe(true)
  })
})

describe('pieces', () => {
  it('parses docker sizes and times', () => {
    expect(parseDockerSize('1.5GB (40%)')).toBe(1.5e9)
    expect(parseDockerSize('225kB')).toBe(225e3)
    expect(parseDockerSize('0B')).toBe(0)
    expect(dockerTime('2026-11-11 09:56:23 +0000 UTC')).toBe(Date.parse('2026-11-11T09:56:23Z') / 1000)
    expect(dockerTime('2026-11-11 09:49:27.393197051 +0100 CET')).toBe(Date.parse('2026-11-11T08:49:27Z') / 1000)
  })

  it('keeps what a timed-out du had counted as a lower bound, and ranks unknown sizes first', () => {
    const raw = parseRecords(['META\t1000\tLinux\t1700000000\t0\t/h', 'TOP\t/h/a', 'SIZE\t/h/a\t100\t0', 'TOP\t/h/big', 'SIZE\t/h/big\t5000\t1', 'TOP\t/h/huge', 'SIZE\t/h/huge\t0\t1', 'TOP\t/h/complete', 'SIZE\t/h/complete\t90000\t0', 'TOP\t/h/slow', 'SIZE\t/h/slow\t10\t1', 'END'].join('\n'))
    const report = buildReport(raw, { target: 'local', idleDays: 3, partialHours: 24, journalCap: '1G', imageAge: '72h', useSudo: false })
    // A folder du could not finish lists before any finished one, even with a tiny lower bound.
    expect(report.topDirs.map((d) => [d.path, d.bytes, d.timedOut])).toEqual([
      ['/h/huge', -1, true],
      ['/h/big', 5000 * 1024, true],
      ['/h/slow', 10 * 1024, true],
      ['/h/complete', 90000 * 1024, false],
      ['/h/a', 100 * 1024, false],
    ])
  })

  it('classifies big directories for a human', () => {
    expect(classifyDir('/srv/app/pgdata', null)).toBe('database')
    expect(classifyDir('/home/u/Backups', null)).toBe('backups')
    expect(classifyDir('/home/u/Videos', null)).toBe('media')
    expect(classifyDir('/var/lib/docker', null)).toBe('docker')
    expect(classifyDir('/home/u/src', null)).toBeNull()
  })

  it('computes growth between snapshots', () => {
    const growth = growthSince({ at: '2026-01-01T00:00:00Z', fs: { '/': 100 }, dirs: { '/a': 10 } }, { at: '2026-01-01T01:00:00Z', fs: { '/': 3700 }, dirs: { '/a': 30 } })
    expect(growth!.fs[0]).toEqual({ mount: '/', deltaBytes: 3600, bytesPerHour: 3600 })
    expect(growth!.dirs[0]).toEqual({ path: '/a', deltaBytes: 20 })
  })

  it('rejects unknown categories and bad option values', () => {
    expect(parseCategories('cache,build')).toEqual(['caches', 'build'])
    expect(() => parseCategories('volumes')).toThrow(/not a category/)
    expect(() => scanScript({ ...DEFAULT_SCRIPT_OPTIONS, imageAge: '1; rm -rf /' })).toThrow(/not valid/)
  })

  it('quotes every path it is handed', () => {
    const script = applyScript({ ...DEFAULT_SCRIPT_OPTIONS, stopAtKb: 0, stopPath: '/' }, [{ kind: 'build', id: 'build:x', path: "/a/it's $(reboot)/node_modules" }])
    expect(script).toContain(`go && do_build build:x '/a/it'\\''s $(reboot)/node_modules'`)
  })

  it('builds a non-interactive ssh command', () => {
    const args = sshArgs({ name: 'box', host: 'box.example', port: 2222, username: 'me', keyPath: null, jumpHost: null, sshConfigAlias: null, passwordAuth: false })
    expect(args).toContain('BatchMode=yes')
    expect(args.slice(-4)).toEqual(['2222', 'me@box.example', '--', 'sh -s'])
  })
})

/**
 * An attached volume, faked: a directory the mounts file names as /dev/fakevol1
 * and a `df` shim that agrees (200 GiB, half free). On it, everything the
 * volume rules must tell apart. Also in the mounts file: a volume whose mount
 * point is gone, one that is listed but not mounted (df shows the root device),
 * and one too small to count.
 */
function volume(fx: Fixture) {
  const vol = join(fx.root, 'mnt', 'vol')
  const small = join(fx.root, 'mnt', 'small')
  const unmounted = join(fx.root, 'mnt', 'unmounted')
  const outside = join(fx.root, 'outside')
  const p = (...parts: string[]) => join(vol, ...parts)

  // Plainly regenerable: idle projects in a source folder, and a c0mpute SOURCE checkout.
  project(p('src', 'idle'), { builds: ['node_modules'] })
  project(p('src', 'rusty'), { builds: ['target'], cargo: true })
  project(p('src', 'c0mpute'), { builds: ['target'], cargo: true })
  // Idle source, but the build output itself was written to just now (a build driven from elsewhere).
  project(p('src', 'building'), { builds: ['target'], cargo: true })
  // Idle files, but someone staged or committed here today (the index changed).
  project(p('src', 'committing'), { builds: ['node_modules'] })
  // A tracked file that only looks like a partial download.
  project(p('src', 'tracked'), { builds: ['node_modules'] })
  write(p('src', 'tracked', 'template.part'), Buffer.alloc(4096, 1))
  git(p('src', 'tracked'), 'add', 'template.part')
  write(p('stale.img.partial'), Buffer.alloc(8192, 1))

  // Off limits whatever it looks like.
  const offLimits = [
    p('c0mpute', 'shards', 'ab', 'proj'),
    p('c0mpute', 'apps', 'web'),
    p('c0mpute-containers', 'job'),
    p('src', 'c0mpute-data', 'proj'), // c0mpute in the name, not a git checkout
    p('node7', 'proj'), // shards + hosting beside it: a node's data by content
    p('docker', 'overlay2', 'abc', 'diff', 'app'),
    p('dkr', 'overlay2', 'abc', 'diff', 'app'), // a data root by content, under another name
    p('postgresql', '16', 'main', 'tool'),
    p('pgroot', 'tool'), // PG_VERSION beside it
    p('pitbot-archive', 'proj'),
    p('backups', 'proj'),
    p('sites', 'shop'),
    p('torrents', 'proj'),
    p('Downloads', 'proj'),
    p('.config', 'app'),
    p('src', 'nested', '.config', 'app'),
  ]
  for (const dir of offLimits) project(dir, { builds: ['node_modules'] })
  mkdirSync(p('node7', 'shards'), { recursive: true })
  mkdirSync(p('node7', 'hosting'), { recursive: true })
  mkdirSync(p('dkr', 'image'), { recursive: true })
  write(p('pgroot', 'PG_VERSION'), '16\n')
  write(p('Downloads', 'movie.mkv.part'), Buffer.alloc(8192, 1))
  write(p('torrents', 'seedbox.img.partial'), Buffer.alloc(8192, 1))
  write(p('c0mpute', 'seeding', 'blob.partial'), Buffer.alloc(8192, 1))

  // Outside the volume, reachable from it only through a symbolic link.
  project(join(outside, 'proj'), { builds: ['node_modules'] })
  write(join(outside, 'big.iso.partial'), Buffer.alloc(8192, 1))
  // Listed in the mounts file, not mounted.
  project(join(unmounted, 'src', 'proj'), { builds: ['node_modules'] })
  project(join(small, 'src', 'proj'), { builds: ['node_modules'] })

  for (const dir of [vol, outside, unmounted, small]) age(dir)
  write(p('src', 'building', 'target', 'debug', 'new.o'), 'x')
  utimesSync(p('src', 'committing', '.git', 'index'), new Date(), new Date())
  symlinkSync(outside, p('src', 'link'))
  symlinkSync(join(outside, 'big.iso.partial'), p('linked.iso.partial'))

  writeFileSync(
    fx.mounts,
    [
      '/dev/fakeroot / ext4 rw 0 0',
      'tmpfs /run tmpfs rw 0 0',
      `/dev/fakevol1 ${vol} ext4 rw 0 0`,
      `overlay ${p('docker', 'rootfs')} overlay rw 0 0`,
      `/dev/fakevol2 ${join(fx.root, 'mnt', 'gone')} ext4 rw 0 0`,
      `/dev/fakevol3 ${unmounted} ext4 rw 0 0`,
      `/dev/fakevol4 ${small} ext4 rw 0 0`,
      `/dev/loop7 ${p('src')} squashfs ro 0 0`,
      '',
    ].join('\n'),
  )
  const realDf = existsSync('/usr/bin/df') ? '/usr/bin/df' : '/bin/df'
  shim(fx.shims, 'df', `for a; do last=$a; done
head='Filesystem 1024-blocks Used Available Capacity Mounted on'
case "$last" in
  '${vol}'|'${vol}'/*) echo "$head"; echo "/dev/fakevol1 209715200 104857600 104857600 50% ${vol}"; exit 0 ;;
  '${small}'|'${small}'/*) echo "$head"; echo "/dev/fakevol4 5242880 1024 5241856 1% ${small}"; exit 0 ;;
esac
exec ${realDf} "$@"`)

  const { buildRoots: _b, partialRoots: _p, ...rest } = fx.options
  return { vol, p, outside, unmounted, small, offLimits, options: rest as CleanOptions }
}

describe('attached volumes', () => {
  it('finds a volume the way the fleet agent does, and skips one that is not mounted, without a warning', async () => {
    const v = volume(f)
    const report = await scanTarget(f.ctx, 'local', v.options)
    expect(report.attachedVolumes.map((a) => ({ mount: a.mount, device: a.device, fs: a.fs, large: a.large, sizeBytes: a.sizeBytes, availBytes: a.availBytes }))).toEqual([
      { mount: v.vol, device: '/dev/fakevol1', fs: 'ext4', large: true, sizeBytes: 200 * 1024 ** 3, availBytes: 100 * 1024 ** 3 },
    ])
    expect(report.warnings).toEqual([])
    expect(JSON.stringify(report.items)).not.toContain(v.unmounted)
    expect(JSON.stringify(report.items)).not.toContain(v.small)
    // --no-volumes: the usual places only.
    const without = await scanTarget(f.ctx, 'local', { ...v.options, volumes: false })
    expect(without.attachedVolumes).toEqual([])
    expect(JSON.stringify(without.items)).not.toContain(v.vol)
  })

  it('lists idle build output and stale partials on a volume, each item saying which volume it is on', async () => {
    const v = volume(f)
    const report = await scanTarget(f.ctx, 'local', v.options)
    const onVolume = report.items.filter((i) => i.volume === v.vol)
    expect(onVolume.filter((i) => i.eligible).map((i) => i.id).sort()).toEqual(
      [`build:${v.p('src', 'c0mpute', 'target')}`, `build:${v.p('src', 'idle', 'node_modules')}`, `build:${v.p('src', 'rusty', 'target')}`, `build:${v.p('src', 'tracked', 'node_modules')}`, `partial:${v.p('stale.img.partial')}`].sort(),
    )
    for (const i of onVolume) expect(i.safety, i.id).toBe('safe-if-idle')
    // The usual places are still cleaned, and say where they are.
    const home = report.items.find((i) => i.id === `build:${src('idle', 'node_modules')}`)!
    expect(home.eligible).toBe(true)
    expect(home.volume).not.toBe(v.vol)
    expect(home.volume).toMatch(/^\//)
    // Build output being written to stays, even though the project's own files are idle.
    expect(report.kept.find((k) => k.root === v.p('src', 'building'))?.reason).toMatch(/build output itself was written/)
    // So does the build output of a checkout whose git index changed, though no file did.
    expect(report.kept.find((k) => k.root === v.p('src', 'committing'))?.reason).toMatch(/git checkout was used/)
    const text = (await import('./format.js')).formatReport(report, { limit: Infinity }).join('\n')
    expect(text).toContain('Attached volumes')
    expect(text).toContain(`[on ${v.vol}]`)
  })

  it('never lists anything under c0mpute data, docker and database data, archives, sites, downloads or .config', async () => {
    const v = volume(f)
    const report = await scanTarget(f.ctx, 'local', v.options)
    const everything = JSON.stringify({ items: report.items, kept: report.kept })
    for (const dir of v.offLimits) expect(everything, dir).not.toContain(dir)
    for (const name of ['movie.mkv.part', 'seedbox.img.partial', 'blob.partial', 'template.part']) expect(everything, name).not.toContain(name)
    const kept = Object.fromEntries(report.attachedVolumes[0]!.kept.map((k) => [k.path.slice(v.vol.length + 1), k.reason]))
    expect(kept).toMatchObject({
      c0mpute: 'c0mpute data',
      'c0mpute-containers': 'c0mpute data',
      node7: 'c0mpute data',
      docker: 'a Docker or containerd data root',
      dkr: 'a Docker or containerd data root',
      postgresql: 'database data',
      pgroot: 'database data',
      'pitbot-archive': 'pitbot archives',
      backups: 'backups or archives',
      sites: 'deployed sites',
      torrents: 'torrent, seed or download data',
      Downloads: 'torrent, seed or download data',
      '.config': 'a .config tree',
    })
    expect(kept.src).toBeUndefined()

    const result = await applyClean(f.ctx, report, { apply: true, lockDir: f.lock, mountsFile: f.mounts })
    expect(result.results.filter((r) => r.status === 'failed')).toEqual([])
    for (const dir of v.offLimits) expect(existsSync(join(dir, 'node_modules', 'blob.bin')), dir).toBe(true)
    for (const file of [v.p('Downloads', 'movie.mkv.part'), v.p('torrents', 'seedbox.img.partial'), v.p('c0mpute', 'seeding', 'blob.partial'), v.p('src', 'tracked', 'template.part')]) expect(existsSync(file), file).toBe(true)
    expect(existsSync(v.p('src', 'building', 'target', 'blob.bin'))).toBe(true)
    expect(existsSync(v.p('src', 'committing', 'node_modules', 'blob.bin'))).toBe(true)
    // What was plainly regenerable is gone, sources stay.
    expect(existsSync(v.p('src', 'idle', 'node_modules'))).toBe(false)
    expect(existsSync(v.p('src', 'c0mpute', 'target'))).toBe(false)
    expect(existsSync(v.p('src', 'c0mpute', 'Cargo.toml'))).toBe(true)
    expect(existsSync(v.p('stale.img.partial'))).toBe(false)
    // Freed space is reported per filesystem, with free space before and after.
    const onVol = result.volumes.find((x) => x.mount === v.vol)!
    expect(onVol).toMatchObject({ attached: true, beforeAvailBytes: 100 * 1024 ** 3, afterAvailBytes: 100 * 1024 ** 3, items: 5 })
    expect(onVol.freedBytes).toBeGreaterThan(0)
    const root = result.volumes.find((x) => x.mount === '/')!
    expect(root.attached).toBe(false)
    expect(root.beforeAvailBytes).toBeGreaterThan(0)
    expect(result.results.find((r) => r.id === `build:${v.p('src', 'idle', 'node_modules')}`)!.volume).toBe(v.vol)
    expect(result.volumes.reduce((sum, x) => sum + x.freedBytes, 0)).toBe(result.freedBytes)
    const text = (await import('./format.js')).formatApply(result, new Map()).join('\n')
    expect(text).toMatch(/Per filesystem:/)
    expect(text).toContain('(attached volume)')
  })

  it('never follows a symbolic link off a volume, at scan time or at delete time', async () => {
    const v = volume(f)
    const report = await scanTarget(f.ctx, 'local', v.options)
    const everything = JSON.stringify({ items: report.items, kept: report.kept })
    expect(everything).not.toContain(v.outside)
    expect(everything).not.toContain(v.p('src', 'link'))
    expect(everything).not.toContain('linked.iso.partial')
    // Between the report and the clean, a listed project turns into a link to somewhere else.
    const id = `build:${v.p('src', 'idle', 'node_modules')}`
    expect(report.items.find((i) => i.id === id)?.eligible).toBe(true)
    renameSync(v.p('src', 'idle'), join(v.outside, 'moved'))
    symlinkSync(join(v.outside, 'moved'), v.p('src', 'idle'))
    const result = await applyClean(f.ctx, report, { apply: true, ids: [id], lockDir: f.lock, mountsFile: f.mounts })
    expect(result.results).toMatchObject([{ id, status: 'skipped', message: 'reached through a symbolic link' }])
    expect(existsSync(join(v.outside, 'moved', 'node_modules', 'blob.bin'))).toBe(true)
    expect(existsSync(join(v.outside, 'proj', 'node_modules', 'blob.bin'))).toBe(true)
    expect(existsSync(join(v.outside, 'big.iso.partial'))).toBe(true)
  })

  it('re-checks the volume rules at delete time: a directory that became off limits is skipped', async () => {
    const v = volume(f)
    const report = await scanTarget(f.ctx, 'local', v.options)
    const id = `build:${v.p('src', 'rusty', 'target')}`
    // The folder above it starts holding a database.
    write(v.p('src', 'PG_VERSION'), '16\n')
    const result = await applyClean(f.ctx, report, { apply: true, ids: [id], lockDir: f.lock, mountsFile: f.mounts })
    expect(result.results).toMatchObject([{ id, status: 'skipped', message: 'off limits on an attached volume: database data' }])
    expect(existsSync(v.p('src', 'rusty', 'target', 'blob.bin'))).toBe(true)
  })

  it('prunes the build cache but not unused images when docker keeps its data on a volume', async () => {
    const v = volume(f)
    // Docker's data root is the volume's docker directory.
    shim(f.shims, 'docker', `echo "docker $*" >> '${f.calls}'
case "$1" in
  info) [ "$2" = --format ] && echo '${v.p('docker')}'; exit 0 ;;
  system) echo '{"Images":[{"Containers":"0","CreatedAt":"2020-01-01 00:00:00 +0000 UTC","Size":"3GB","UniqueSize":"2GB"}],"Containers":[],"Volumes":[],"BuildCache":[{"InUse":"false","Size":"5GB"}]}' ;;
  *) exit 0 ;;
esac`)
    const report = await scanTarget(f.ctx, 'local', v.options)
    const images = report.items.find((i) => i.id === 'docker:images')!
    expect(images).toMatchObject({ volume: v.vol, eligible: false })
    expect(images.why).toMatch(/attached volume .* never pruned automatically/)
    expect(report.items.find((i) => i.id === 'docker:buildcache')).toMatchObject({ volume: v.vol, eligible: true })
    expect(report.plan.ids).not.toContain('docker:images')
    const result = await applyClean(f.ctx, report, { apply: true, only: ['docker'], lockDir: f.lock, mountsFile: f.mounts })
    expect(result.results.map((r) => r.id)).toEqual(['docker:buildcache'])
    const calls = readFileSync(f.calls, 'utf8')
    expect(calls).toContain('docker builder prune -f')
    expect(calls).not.toContain('image prune')
  })

  it('says which filesystem a path is on', () => {
    const volumes = [{ mount: '/mnt/vdb' }, { mount: '/mnt/vdb/inner' }]
    expect(mountOf('/mnt/vdb/src/x/target', volumes, ['/', '/mnt/vdb'])).toBe('/mnt/vdb')
    expect(mountOf('/mnt/vdb/inner/x', volumes, ['/'])).toBe('/mnt/vdb/inner')
    expect(mountOf('/mnt/vdbx/y', volumes, ['/'])).toBe('/')
    expect(mountOf('/home/u/src/x', volumes, ['/', '/home'])).toBe('/home')
    expect(mountOf(null, volumes, ['/'])).toBeNull()
  })
})
