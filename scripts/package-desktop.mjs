#!/usr/bin/env node
/**
 * Builds the desktop packages.
 *
 * electron-builder cannot pack a pnpm workspace app directly: the workspace
 * dependencies are symlinks pointing outside the app directory, and asar
 * refuses any path that is not under it. `pnpm deploy` materialises them into
 * a staging directory whose node_modules is self-contained, and the build runs
 * from there.
 *
 * Run scripts/package-cli.mjs first: it produces the CLI copy this embeds.
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const desktop = join(root, 'apps/desktop')
const outDir = process.argv[2] ? resolve(process.argv[2]) : join(root, 'release')

// Under the home cache, not /tmp: this machine's /tmp is a tmpfs too small for
// an unpacked Electron app plus the squashfs the AppImage target stages there.
const cache = join(homedir(), '.cache')
const stage = join(cache, 'diskpush-desktop-stage')
const buildTmp = join(cache, 'diskpush-build-tmp')

function run(command, args, cwd, env = {}) {
  execFileSync(command, args, { stdio: 'inherit', cwd, env: { ...process.env, CI: 'true', ...env } })
}

if (!existsSync(join(desktop, 'resources/cli/dist/bin.js'))) {
  console.error('resources/cli is missing. Run scripts/package-cli.mjs first.')
  process.exit(1)
}

// A stale Next cache from a previous build crashes webpack's wasm hashing
// with "Cannot read properties of undefined (reading 'length')", which reads
// as a code error rather than the cache problem it is.
console.log('cleaning previous build output...')
for (const dir of ['out', '.next', 'dist-electron', 'tsconfig.tsbuildinfo']) {
  rmSync(join(desktop, dir), { recursive: true, force: true })
}

console.log('building renderer and electron...')
run('pnpm', ['--filter', '@diskpush/desktop', 'build'], root)

console.log('staging a self-contained app...')
rmSync(stage, { recursive: true, force: true })
run('pnpm', ['deploy', '--filter', '@diskpush/desktop', '--legacy', stage], root)

// pnpm deploy applies npm-packlist rules and drops nested node_modules.
// Restore the CLI tree after deploy so resources/cli keeps the workspace
// packages and production dependencies built by package-cli.
const stagedCli = join(stage, 'resources/cli')
rmSync(stagedCli, { recursive: true, force: true })
mkdirSync(join(stage, 'resources'), { recursive: true })
cpSync(join(desktop, 'resources/cli'), stagedCli, { recursive: true, verbatimSymlinks: true })

const stagedCliDatabase = join(stagedCli, 'node_modules/@diskpush/database/package.json')
if (!existsSync(stagedCliDatabase)) {
  console.error('staged desktop CLI is missing @diskpush/database. Run scripts/package-cli.mjs first.')
  process.exit(1)
}
console.log('checking the staged CLI starts...')
run('node', [join(stagedCli, 'dist/bin.js'), '--version'], stage)

mkdirSync(buildTmp, { recursive: true })
const mac = process.platform === 'darwin'
// On macOS only the unpacked .app is built here; scripts/package-mac.sh signs
// and zips it. See that script for why electron-builder does not do either.
const defaults = mac ? ['dir'] : ['AppImage', 'deb', 'tar.gz']
const targets = process.argv.slice(3).length > 0 ? process.argv.slice(3) : defaults

console.log(`packaging: ${targets.join(', ')}`)
// --publish never: CI=true (needed so pnpm does not stop for a TTY prompt)
// also makes electron-builder try to upload to a draft GitHub release, which
// fails the build after every artifact has already been written correctly.
run(
  './node_modules/.bin/electron-builder',
  [mac ? '--mac' : '--linux', ...targets, '--publish', 'never', `-c.directories.output=${outDir}`],
  stage,
  { TMPDIR: buildTmp, ...(mac ? { CSC_IDENTITY_AUTO_DISCOVERY: 'false' } : {}) },
)

const macDir = join(outDir, process.arch === 'arm64' ? 'mac-arm64' : 'mac')
const macApp = mac ? readdirSync(macDir).find((name) => name.endsWith('.app')) : null
if (mac && !macApp) {
  console.error(`no .app in ${macDir}: ${readdirSync(macDir).join(', ')}`)
  process.exit(1)
}
const packagedCli = mac
  ? join(macDir, macApp, 'Contents/Resources/cli')
  : join(outDir, 'linux-unpacked/resources/cli')
const packagedCliDatabase = join(packagedCli, 'node_modules/@diskpush/database/package.json')
if (!existsSync(packagedCliDatabase)) {
  console.error('electron-builder omitted the CLI runtime dependencies from resources/cli.')
  for (const dir of [join(stagedCli, 'node_modules/@diskpush'), join(packagedCli, '..'), packagedCli, join(packagedCli, 'node_modules'), join(packagedCli, 'node_modules/@diskpush')]) {
    try { execFileSync('ls', ['-la', dir], { stdio: 'inherit' }) } catch {}
  }
  process.exit(1)
}
console.log('checking the packaged CLI starts...')
run('node', [join(packagedCli, 'dist/bin.js'), '--version'], outDir)

console.log(`\nartifacts in ${outDir}`)
