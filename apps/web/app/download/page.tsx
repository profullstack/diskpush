import type { Metadata } from 'next'
import { Code } from '@/components/chrome'
import { SITE } from '@/lib/site'
import { latestRelease } from '@/lib/releases'

export const metadata: Metadata = {
  title: 'Download',
  description: 'Download DiskPush for Linux and macOS, or install the CLI. AppImage, .deb, and build-from-source instructions.',
  alternates: { canonical: '/download' },
}

// Release metadata is fetched server-side rather than embedded in the client
// or stored in a database.
//
// Rendered per request, NOT prerendered. With a `revalidate` alone this page
// is generated at BUILD time, so the version and the download links freeze to
// whatever was latest when the site was last built -- and because that HTML
// ships inside the image, every container restart reverts to it. The site sat
// on v0.1.3 through four releases that way, offering downloads four versions
// old while `install.sh`, which asks the GitHub API at run time, was handing
// out the current one.
//
// The fetch in latestRelease() keeps its own cache, so per-request rendering
// costs a render and not a GitHub call. That cache is 60s rather than an hour:
// a release is the one thing a visitor here is looking for, and v0.1.8 was
// published and downloadable while this page still offered v0.1.7. Next
// revalidates lazily -- on the first request after the window lapses, not on a
// timer -- so the ceiling is 60 GitHub calls an hour and the real number
// tracks traffic. If GitHub refuses the request, latestRelease() checks the
// release assets for this build's version before rendering an empty state.
export const dynamic = 'force-dynamic'

export default async function DownloadPage() {
  const release = await latestRelease()

  return (
    <div className="mx-auto max-w-4xl px-5 py-16">
      <h1 className="text-3xl font-bold tracking-tight">Download DiskPush</h1>
      <p className="mt-3 text-muted">
        {release
          ? release.publishedAt
            ? `Current stable version ${release.version}, released ${new Date(release.publishedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}.`
            : `Current stable version ${release.version}.`
          : 'Builds are published to GitHub Releases. Until the first tagged release, install from source.'}
      </p>

      <section className="mt-10">
        <h2 className="text-lg font-semibold">Install</h2>
        <p className="mt-2 text-sm text-muted">
          Installs the CLI, and the desktop app when this machine has a desktop to run it on.
          Everything lands under your home directory: no root, no package manager, no system files
          touched.
        </p>
        <div className="mt-4">
          <Code label="linux and macos">{`curl -fsSL https://diskpush.com/install.sh | sh`}</Code>
        </div>
        <ul className="mt-4 space-y-1.5 text-sm text-muted">
          <li>
            <code className="font-mono text-xs">--cli-only</code> skips the desktop app; a server
            gets the CLI and nothing else.
          </li>
          <li>
            <code className="font-mono text-xs">diskpush update</code> upgrades in place,{' '}
            <code className="font-mono text-xs">diskpush uninstall</code> removes it and keeps your
            connections.
          </li>
          <li>
            Piping a script into a shell is a real decision. It is short enough to read first:{' '}
            <a className="text-accent hover:underline" href="/install.sh">
              read install.sh
            </a>
            .
          </li>
        </ul>
      </section>

      <section className="mt-10">
        <h2 className="text-lg font-semibold">Requirements</h2>
        <p className="mt-2 text-sm leading-relaxed text-muted">
          DiskPush drives rsync and SSH rather than reimplementing them, so both need to exist on
          this machine, and rsync needs to exist on any server you transfer to or from.
        </p>
        <div className="mt-4">
          <Code label="debian / ubuntu">{`sudo apt install rsync openssh-client`}</Code>
        </div>
      </section>

      <section className="mt-10">
        <h2 className="text-lg font-semibold">Desktop</h2>
        <div className="mt-4 grid gap-px overflow-hidden rounded-xl border border-line bg-line sm:grid-cols-2">
          <Asset name="Linux AppImage" note="x86_64, no install required" href={release?.assets.linuxAppImage ?? null} />
          <Asset name="Debian / Ubuntu (.deb)" note="amd64" href={release?.assets.linuxDeb ?? null} />
          <Asset name="macOS, Apple silicon (.zip)" note="arm64; or use install.sh" href={release?.assets.macArm64Zip ?? null} />
          <Asset name="macOS, Intel (.zip)" note="x64; or use install.sh" href={release?.assets.macX64Zip ?? null} />
          <Asset name="Windows" note="Planned; needs WSL2 rsync" href={release?.assets.windowsExe ?? null} />
        </div>
        <p className="mt-3 text-xs text-muted">
          Linux is the reference platform. The macOS app is not notarized: install it with
          install.sh, or after unzipping a download run{' '}
          <code>xattr -dr com.apple.quarantine DiskPush.app</code>. Checksums are published
          alongside each release.
        </p>
      </section>

      <section className="mt-10">
        <h2 className="text-lg font-semibold">CLI</h2>
        <p className="mt-2 text-sm text-muted">
          The CLI is a first-class surface, sharing the same engine, connections and profiles as the
          desktop app.
        </p>
        <div className="mt-4 space-y-3">
          <Code label="from source">{`git clone ${SITE.repo}
cd diskpush
pnpm install
pnpm build
node apps/cli/dist/bin.js --help`}</Code>
        </div>
        <p className="mt-3 text-xs text-muted">
          A desktop install already contains the CLI and runs it on the Node inside Electron, so
          nothing else is needed. A CLI-only install is a plain Node program and needs Node 24 or
          newer.
        </p>
      </section>

      <section className="mt-10">
        <h2 className="text-lg font-semibold">All releases</h2>
        <p className="mt-2 text-sm">
          <a className="text-accent hover:underline" href={SITE.releases} rel="noreferrer" target="_blank">
            GitHub Releases →
          </a>
        </p>
      </section>
    </div>
  )
}

function Asset({ name, note, href }: { name: string; note: string; href: string | null }) {
  if (!href) {
    return (
      <div className="bg-ink p-5">
        <div className="font-medium text-muted">{name}</div>
        <div className="mt-1 text-sm text-muted">{note}</div>
        <div className="mt-3 text-xs uppercase tracking-wider text-muted">Not yet published</div>
      </div>
    )
  }
  return (
    <a className="block bg-ink p-5 transition-colors hover:bg-surface" href={href} rel="noreferrer">
      <div className="font-medium">{name}</div>
      <div className="mt-1 text-sm text-muted">{note}</div>
      <div className="mt-3 text-xs font-medium uppercase tracking-wider text-accent">Download →</div>
    </a>
  )
}
