/**
 * The two shell programs the cleaner runs ON the target: a read-only scan and
 * an apply that deletes only what it is handed AND still passes every guard.
 *
 * Both are plain POSIX sh, fed to `sh -s` on stdin, so the same text runs on
 * this machine and on any server over ssh, with nothing installed there.
 * Neither writes a scratch file: a scan has to work on a disk that is 100%
 * full, which is exactly when it is needed. State lives in shell variables;
 * the one thing written is the apply lock, under $XDG_RUNTIME_DIR (a tmpfs)
 * when there is one.
 *
 * Output is one record per line, fields separated by tabs. Paths holding a
 * tab or a newline are skipped outright rather than escaped.
 */

/** Shell `${...}` has to be written `\${...}` inside a JS template; this undoes the backslash. */
function unescape(text: string): string {
  return text.replaceAll('\\${', '${')
}

/** Directory names that can be build output, and what makes each one provably so. */
export const BUILD_NAMES = ['node_modules', '.next', '.nuxt', '.turbo', '.svelte-kit', '.parcel-cache', '.output', 'target', 'dist', 'build'] as const

/** Partial-download suffixes. */
export const PARTIAL_PATTERNS = ['*.partial', '*.part', '*.crdownload'] as const

export const CACHE_IDS = ['npm', 'pnpm', 'yarn', 'bun', 'uv', 'pip', 'cargo', 'cargo-src', 'go'] as const
export type CacheId = (typeof CACHE_IDS)[number]

export type ScriptOptions = {
  idleDays: number
  partialHours: number
  /** Seconds between the two /proc io samples. 0 skips writers. */
  sampleSeconds: number
  duTimeoutSeconds: number
  findTimeoutSeconds: number
  parallel: number
  /** Directories searched for projects. Empty: the usual ones under $HOME. */
  buildRoots: readonly string[]
  /** Directories searched for stale partial files. Empty: $HOME. */
  partialRoots: readonly string[]
  /** Directories whose children are sized for the report. Empty: the usual system ones. */
  topRoots: readonly string[]
  /** Where rotated logs are looked for. */
  logDir: string
  /** `journalctl --vacuum-size` cap, e.g. 1G. */
  journalCap: string
  /** `docker image prune --filter until=` age, e.g. 72h. */
  imageAge: string
  /** Allow `sudo -n` for the root-only categories (docker without the group, journald, system logs). */
  useSudo: boolean
  /** Which phases to run. */
  phases: readonly Phase[]
  /** Apply only: the lock directory. Default: $XDG_RUNTIME_DIR or /tmp. */
  lockDir?: string
  /**
   * Also clean attached volumes (extra disks mounted next to the root filesystem), with the
   * volume rules: hard exclusions, no symlinks, stricter idle checks. False: the usual places only.
   */
  volumes: boolean
  /** Where mounts are read from. Tests only. */
  mountsFile: string
}

export type Phase = 'fs' | 'top' | 'writers' | 'caches' | 'docker' | 'logs' | 'build' | 'partials'
export const ALL_PHASES: readonly Phase[] = ['fs', 'top', 'writers', 'caches', 'docker', 'logs', 'build', 'partials']

export const DEFAULT_SCRIPT_OPTIONS: ScriptOptions = {
  idleDays: 3,
  partialHours: 24,
  sampleSeconds: 3,
  duTimeoutSeconds: 20,
  findTimeoutSeconds: 180,
  parallel: 6,
  buildRoots: [],
  partialRoots: [],
  topRoots: [],
  logDir: '/var/log',
  journalCap: '1G',
  imageAge: '72h',
  useSudo: false,
  phases: ALL_PHASES,
  volumes: true,
  mountsFile: '/proc/self/mounts',
}

/** Single-quotes a word for sh. */
export function shq(word: string): string {
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`
}

/** `name() { printf '%s\n' a b; }`: a list, with `$HOME` left for the target's shell to expand. */
function listFunction(name: string, items: readonly string[], fallback: string): string {
  const words = items.map((item) => (item === '~' ? '"$HOME"' : item.startsWith('~/') ? `"$HOME"/${shq(item.slice(2))}` : shq(item)))
  return `${name}() { ${items.length ? `printf '%s\\n' ${words.join(' ')}` : fallback}; }`
}

function positiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a whole number of 0 or more.`)
  return value
}

function sizeWord(value: string, name: string, pattern: RegExp): string {
  if (!pattern.test(value)) throw new Error(`${name} "${value}" is not valid.`)
  return value
}

/** Variables and helpers both programs share. */
export function prelude(options: ScriptOptions): string {
  const o = options
  return [
    'LC_ALL=C; export LC_ALL',
    `IDLE_DAYS=${positiveInt(o.idleDays, 'idleDays')}`,
    `PARTIAL_MIN=${positiveInt(o.partialHours, 'partialHours') * 60}`,
    `SAMPLE=${positiveInt(o.sampleSeconds, 'sampleSeconds')}`,
    `DU_TIMEOUT=${Math.max(1, positiveInt(o.duTimeoutSeconds, 'duTimeoutSeconds'))}; export DU_TIMEOUT`,
    `FIND_TIMEOUT=${Math.max(1, positiveInt(o.findTimeoutSeconds, 'findTimeoutSeconds'))}`,
    `PAR=${Math.max(1, Math.min(32, positiveInt(o.parallel, 'parallel')))}`,
    `LOG_DIR=${shq(o.logDir)}`,
    `JOURNAL_CAP=${sizeWord(o.journalCap, 'journalCap', /^[0-9]+[KMGT]?$/)}`,
    `IMAGE_AGE=${sizeWord(o.imageAge, 'imageAge', /^[0-9]+[smh]$/)}`,
    `USE_SUDO=${o.useSudo ? 1 : 0}`,
    `VOLUMES_ON=${o.volumes ? 1 : 0}`,
    `MOUNTS_FILE=${shq(o.mountsFile)}`,
    // Whole volumes are searched only when the usual places were asked for (no explicit roots).
    `VOL_BUILD=${o.buildRoots.length ? 0 : 1}`,
    `VOL_PARTIAL=${o.partialRoots.length ? 0 : 1}`,
    `VOL_TOP=${o.topRoots.length ? 0 : 1}`,
    listFunction(
      'build_roots',
      o.buildRoots,
      `for d in src code projects dev work repos git worktrees scratch Developer; do printf '%s\\n' "$HOME/$d"; done`,
    ),
    listFunction('partial_roots', o.partialRoots, `printf '%s\\n' "$HOME"`),
    listFunction(
      'top_roots',
      o.topRoots,
      `printf '%s\\n' "$HOME" /home /root /var/lib /var/log /var/cache /var/tmp /tmp /opt /srv /usr/local /var/www`,
    ),
    SHARED,
    VOLUME_LIB,
  ].join('\n')
}

/**
 * Helpers. Kept as one raw block so the shell reads exactly what is here.
 *
 * BUILD_FIND is the find(1) predicate for every build-output name; ACTIVE_PRUNE
 * is what an "is this project idle" search skips (build output and .git),
 * so a fresh `npm install` does not count as someone working on it.
 */
const SHARED = unescape(String.raw`
have() { command -v "$1" >/dev/null 2>&1; }
tmo() { t=$1; shift; if have timeout; then timeout "$t" "$@"; else "$@"; fi; }
emit() { printf '%s' "$1"; shift; for f in "$@"; do printf '\t%s' "$f"; done; printf '\n'; }
step() { emit STEP "$*"; }
okpath() { case "$1" in *'	'*|*'
'*|'') return 1 ;; esac; return 0; }
clean_text() { tr '\t\n\r' '   ' | cut -c1-160; }
avail_kb() { df -kP -- "$1" 2>/dev/null | awk 'NR==2{print $4}'; }
is_root() { [ "$(id -u)" = 0 ]; }
SUDO=
if ! is_root && [ "$USE_SUDO" = 1 ] && have sudo && sudo -n true 2>/dev/null; then SUDO='sudo -n'; fi
can_root() { is_root || [ -n "$SUDO" ]; }

# Sizes, in KiB, of paths on stdin (one per line), several du at once, each
# bounded. A du that runs out of time still printed every subfolder it
# finished, so their sum is reported as a lower bound (last field 1) instead
# of nothing: "at least 120 GB, still counting" is what finds a culprit.
SIZE_ONE='p=$1; [ -n "$p" ] || exit 0
if command -v timeout >/dev/null 2>&1; then o=$(timeout "$DU_TIMEOUT" du -xk -d 1 -- "$p" 2>/dev/null); rc=$?; else o=$(du -xk -d 1 -- "$p" 2>/dev/null); rc=$?; fi
if [ "$rc" = 124 ] || [ "$rc" = 137 ]; then
  k=$(printf "%s\n" "$o" | awk -F "\t" -v p="$p" "\$2!=p && \$1 ~ /^[0-9]+\$/ {s+=\$1} END{print s+0}"); printf "SIZE\t%s\t%s\t1\n" "$p" "$k"
else
  k=$(printf "%s\n" "$o" | awk -F "\t" -v p="$p" "\$2==p {k=\$1} END{print (k==\"\" ? -1 : k)}"); printf "SIZE\t%s\t%s\t0\n" "$p" "$k"
fi'
sizes() { tr '\n' '\0' | xargs -0 -P "$PAR" -n 1 sh -c "$SIZE_ONE" sh; }

# Every path some process works in or runs from right now.
# One ls over /proc, not a readlink per process: on a box with thousands of
# processes the loop takes tens of seconds, the ls a fraction of one.
live_paths() { ls -l /proc/[0-9]*/cwd /proc/[0-9]*/exe 2>/dev/null | sed -n 's/^.* -> //p' | sed 's/ (deleted)$//' | sort -u; }
# stdin: paths. True when one is $1 itself or inside it.
any_under() { awk -v r="$1" '$0==r || index($0, r "/")==1 {f=1; exit} END{exit !f}'; }
# stdin: text. True when $1 appears as a whole path (not a prefix of a longer name).
mentions() {
  awk -v r="$1" '{ s=$0; while ((i=index(s, r)) > 0) { c=substr(s, i+length(r), 1); if (c=="" || c !~ /[A-Za-z0-9._-]/) {f=1; exit}; s=substr(s, i+1) } } END{exit !f}'
}

DOCKER=
docker_init() {
  have docker || return 0
  if tmo 15 docker info >/dev/null 2>&1; then DOCKER=docker
  elif [ "$USE_SUDO" = 1 ] && [ -n "$SUDO" ] && tmo 15 sudo -n docker info >/dev/null 2>&1; then DOCKER='sudo -n docker'
  else DOCKER_DENIED=1; fi
  [ -n "$DOCKER" ] && DOCKER_ROOT=$(tmo 15 $DOCKER info --format '{{.DockerRootDir}}' 2>/dev/null)
  [ -z "$DOCKER_ROOT" ] && [ -r /etc/docker/daemon.json ] && DOCKER_ROOT=$(tr -d '\n' < /etc/docker/daemon.json 2>/dev/null | sed -n 's/.*"data-root"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
  return 0
}

# What wires a project to the running system: commands linked into a bin
# directory, crontabs, systemd units, and directories bind-mounted into
# running containers. A project any of these names is never cleaned.
wired_text() {
  for d in "$HOME/.local/bin" "$HOME/bin" "$HOME/.bun/bin" "$HOME/.bun/install/global/node_modules" "$HOME/.cargo/bin" "$HOME/go/bin" "$HOME/.npm-global/bin" "$HOME/.npm-global/lib/node_modules" "$HOME/.local/share/pnpm" /usr/local/bin /usr/local/lib/node_modules; do
    [ -d "$d" ] || continue
    for f in "$d"/* "$d"/@*/*; do [ -L "$f" ] && readlink -f -- "$f" 2>/dev/null; done
  done
  if have npm; then g=$(tmo 15 npm root -g 2>/dev/null); [ -d "$g" ] && for f in "$g"/* "$g"/@*/*; do [ -L "$f" ] && readlink -f -- "$f" 2>/dev/null; done; fi
  if have pnpm; then g=$(tmo 15 pnpm root -g 2>/dev/null); [ -d "$g" ] && for f in "$g"/* "$g"/@*/*; do [ -L "$f" ] && readlink -f -- "$f" 2>/dev/null; done; fi
  crontab -l 2>/dev/null
  cat /etc/crontab /etc/cron.d/* 2>/dev/null
  cat /etc/systemd/system/*.service /etc/systemd/system/*.d/*.conf "$HOME"/.config/systemd/user/*.service 2>/dev/null
  if [ -n "$DOCKER" ]; then ids=$(tmo 15 $DOCKER ps -q 2>/dev/null); [ -n "$ids" ] && tmo 30 $DOCKER inspect --format '{{range .Mounts}}{{.Source}}
{{end}}' $ids 2>/dev/null; fi
}

BUILD_FIND='( -name node_modules -o -name .next -o -name .nuxt -o -name .turbo -o -name .svelte-kit -o -name .parcel-cache -o -name .output -o -name target -o -name dist -o -name build )'
is_build_name() { case "$1" in node_modules|.next|.nuxt|.turbo|.svelte-kit|.parcel-cache|.output|target|dist|build) return 0 ;; esac; return 1; }

# Why build dir $1 must stay, or nothing (and true) when it is provably build output.
build_shape() {
  a=$1; d=\${a%/*}; n=\${a##*/}
  [ -L "$a" ] && { echo "a symlink"; return 1; }
  [ -d "$a" ] || { echo "gone"; return 1; }
  is_build_name "$n" || { echo "not a build-output name"; return 1; }
  case "$n" in
    target) [ -f "$d/Cargo.toml" ] || [ -f "$a/CACHEDIR.TAG" ] || { echo "no Cargo.toml or CACHEDIR.TAG"; return 1; } ;;
    *) [ -f "$d/package.json" ] || { echo "no package.json next to it"; return 1; } ;;
  esac
  if git -C "$d" rev-parse --git-dir >/dev/null 2>&1; then
    git -C "$d" check-ignore -q -- "$a" 2>/dev/null || { echo "not git-ignored (it may be committed)"; return 1; }
  else
    case "$n" in dist|build|.output) echo "not in a git repository, so nothing proves $n is generated"; return 1 ;; esac
  fi
  return 0
}

project_root() { git -C "$1" rev-parse --show-toplevel 2>/dev/null || echo "$1"; }

# Why project $1 is busy, or nothing (and true) when it is idle.
# Needs LIVE and WIRED set.
project_busy() {
  r=$1
  printf '%s\n' "$LIVE" | any_under "$r" && { echo "a running process works in it"; return 1; }
  printf '%s\n' "$WIRED" | mentions "$r" && { echo "a service, cron job, container mount or linked command uses it"; return 1; }
  f=$(find "$r" -xdev \( -name .git -o $BUILD_FIND \) -prune -o -type f -mtime -"$IDLE_DAYS" -print 2>/dev/null | head -n 1)
  [ -n "$f" ] && { echo "files changed in the last $IDLE_DAYS days"; return 1; }
  return 0
}

# Is file $1 open by any process we can see?
is_open() {
  if have fuser; then fuser -s -- "$1" 2>/dev/null && return 0; return 1; fi
  ls -l /proc/[0-9]*/fd/ 2>/dev/null | sed -n 's/^.* -> //p' | grep -qxF -- "$1"
}
is_partial_name() { case "\${1##*/}" in *.partial|*.part|*.crdownload) return 0 ;; esac; return 1; }
is_rotated_log() {
  case "$1" in "$LOG_DIR"/*) ;; *) return 1 ;; esac
  case "$1" in *.gz|*.xz|*.zst|*.bz2|*.lz4) return 1 ;; esac
  case "\${1##*/}" in *.[0-9]|*.[0-9][0-9]|*.log.[0-9]*|*-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]) return 0 ;; esac
  return 1
}

# Where each cache lives on this machine.
cache_path() {
  case "$1" in
    npm) echo "\${npm_config_cache:-$HOME/.npm}/_cacache" ;;
    pnpm) p=; have pnpm && p=$(tmo 15 pnpm store path 2>/dev/null); echo "\${p:-$HOME/.local/share/pnpm/store}" ;;
    yarn) p=; have yarn && p=$(tmo 15 yarn cache dir 2>/dev/null); echo "\${p:-$HOME/.cache/yarn}" ;;
    bun) echo "\${BUN_INSTALL_CACHE_DIR:-$HOME/.bun/install/cache}" ;;
    uv) echo "\${UV_CACHE_DIR:-$HOME/.cache/uv}" ;;
    pip) echo "\${PIP_CACHE_DIR:-$HOME/.cache/pip}" ;;
    cargo) echo "\${CARGO_HOME:-$HOME/.cargo}/registry/cache" ;;
    cargo-src) echo "\${CARGO_HOME:-$HOME/.cargo}/registry/src" ;;
    go) p=; have go && p=$(tmo 15 go env GOCACHE 2>/dev/null); echo "\${p:-$HOME/.cache/go-build}" ;;
  esac
}
# The program whose own command empties the cache (and that must not be running).
cache_tool() { case "$1" in cargo|cargo-src) echo cargo ;; *) echo "$1" ;; esac; }
cache_busy() { have pgrep && pgrep -x "$(cache_tool "$1")" >/dev/null 2>&1; }
`)

/**
 * Attached volumes: finding them, and the rules for anything on one.
 *
 * The definition is the W3BS fleet agent's (w3bs.org, w3bs-cli volumes.rs), so
 * the fleet page and the cleaner always mean the same disks: a real filesystem
 * on a /dev block device other than the root filesystem's device, not a system
 * mount, at least 10 GiB; the same device mounted twice counts once, at its
 * shortest mount point; at most 16. Keep the two in step.
 *
 * A volume is shared ground: other programs and other people keep data there
 * that looks like a project from outside. So on a volume (and outside $HOME)
 * every candidate also has to pass vol_guard, at scan time and again at the
 * moment of deleting:
 *
 *   - never through a symbolic link, never on another filesystem;
 *   - never under an off-limits directory, whatever it holds (vol_excluded):
 *     c0mpute data, Docker and containerd data roots, database data, pitbot
 *     archives, backups, deployed sites, torrent/seed/download and media
 *     directories, .config trees;
 *   - never something another user owns, or in a git checkout git cannot read;
 *   - unused Docker images are not pruned when Docker's data root is on a volume
 *     (the build cache still is: it is a cache);
 *   - build output only when git ignores it, the whole project can be read, the
 *     checkout itself was not used in the idle period (its git index or HEAD did
 *     not change: a commit, a checkout, a stage), and the build output ITSELF
 *     has not been written to for the idle period (on a shared volume builds
 *     are often driven from somewhere else).
 */
export const VOLUME_MIN_KIB = 10 * 1024 * 1024
export const VOLUME_LARGE_BYTES = 100 * 1024 ** 3

const VOLUME_LIB = unescape(String.raw`
df_dev() { df -kP -- "$1" 2>/dev/null | awk 'NR==2{print $1}'; }
df_mount() { df -kP -- "$1" 2>/dev/null | awk 'NR==2{m=$6; for (i=7;i<=NF;i++) m=m " " $i; print m}'; }
detect_volumes() {
  [ "$VOLUMES_ON" = 1 ] || return 0
  v_root=
  [ -r "$MOUNTS_FILE" ] && v_root=$(awk '$2=="/" {d=$1} END{print d}' "$MOUNTS_FILE" 2>/dev/null)
  v_rootdf=$(df_dev /)
  if [ -r "$MOUNTS_FILE" ]; then awk 'NF>=3 {print $1 "\t" $2 "\t" $3}' "$MOUNTS_FILE" 2>/dev/null
  elif [ "$(uname -s)" = Darwin ]; then df -kP 2>/dev/null | awk 'NR>1 && $1 ~ /^\/dev\// { m=$6; for (i=7;i<=NF;i++) m=m " " $i; if (index(m, "/Volumes/")==1) print $1 "\t" m "\t-" }'
  fi | while IFS='	' read -r v_dev v_mnt v_fs; do
    case "$v_mnt$v_dev" in *'\040'*) v_mnt=$(printf '%s' "$v_mnt" | sed 's/\\040/ /g'); v_dev=$(printf '%s' "$v_dev" | sed 's/\\040/ /g') ;; esac
    case "$v_mnt$v_dev" in *\\*) continue ;; esac
    okpath "$v_mnt" && okpath "$v_dev" || continue
    case "$v_mnt" in /|/efi|/run|/sys|/proc|/dev|/boot*|/snap/*|/var/lib/docker/*|/run/*|/sys/*|/proc/*|/dev/*|/efi/*) continue ;; /*) ;; *) continue ;; esac
    case "$v_fs" in tmpfs|devtmpfs|overlay|squashfs|efivarfs|proc|sysfs|devpts|cgroup|cgroup2|ramfs|autofs|debugfs|tracefs|securityfs|pstore|bpf|configfs|fusectl|mqueue|hugetlbfs|iso9660|nfs*|fuse.*|cifs|smbfs|9p|ceph|afs|nsfs|binfmt_misc) continue ;; esac
    case "$v_dev" in /dev/|/dev/loop*|/dev/ram*|/dev/zram*|/dev/sr*|/dev/fd*) continue ;; /dev/*) ;; *) continue ;; esac
    [ "$v_dev" = "$v_root" ] && continue
    [ -d "$v_mnt" ] && [ ! -L "$v_mnt" ] || continue
    # What is mounted there right now. A stale line, a mount hidden under another one, or the
    # root filesystem seen through a second path, is not a volume.
    v_line=$(df -kP -- "$v_mnt" 2>/dev/null | awk 'NR==2{print $1 "\t" $2 "\t" $4}')
    [ -n "$v_line" ] || continue
    v_now=\${v_line%%	*}; v_rest=\${v_line#*	}; v_total=\${v_rest%%	*}; v_avail=\${v_rest#*	}
    [ "$v_now" = "$v_dev" ] && [ "$v_now" != "$v_rootdf" ] || continue
    [ "$v_total" -ge ${VOLUME_MIN_KIB} ] 2>/dev/null || continue
    printf '%s\t%s\t%s\t%s\t%s\n' "$v_dev" "$v_mnt" "$v_fs" "$v_total" "$v_avail"
  done | awk -F '\t' '{ if (!($1 in m) || length($2) < length(m[$1]) || (length($2) == length(m[$1]) && $2 < m[$1])) { m[$1]=$2; l[$1]=$0 } } END { for (d in l) print l[d] }' | sort -t '	' -k2,2 | head -n 16
}
VOLS=$(detect_volumes)
vol_mounts() { [ -n "$VOLS" ] && printf '%s\n' "$VOLS" | awk -F '\t' '{print $2}'; return 0; }

# The attached volume holding $1. False for the usual places: anything not on a
# volume, and $HOME itself when home lives on one (the usual rules cover it).
vol_of() {
  [ -n "$VOLS" ] || return 1
  printf '%s\n' "$VOLS" | awk -F '\t' -v p="$1" -v h="$HOME" 'function under(a, b) { return a == b || index(a, b "/") == 1 }
    under(p, $2) && length($2) > length(best) { best = $2 }
    END { if (best == "" || (under(h, best) && under(p, h))) exit 1; print best }'
}

# What a directory name on a volume says it holds, or nothing.
vol_name_kind() {
  printf '%s\n' "$1" | awk '{ n = tolower($0) }
    n ~ /c0mpute/ { print "c0mpute"; exit }
    n ~ /^(\.?docker|docker[-_.]data|\.?containerd|overlay2|buildkit|containers|podman|kubelet|k3s|lxc|lxd)$/ { print "docker"; exit }
    n ~ /(^|[-_.])(postgres(ql)?|pgdata|pg_?wal|mysql|mariadb|mongo(db)?|redis|clickhouse|elasticsearch|opensearch|influxdb|cassandra|etcd|supabase[-_]?db)([-_.]|$)/ || n ~ /\.(sqlite3?|db)$/ { print "database"; exit }
    n ~ /^\.?pitbot/ { print "pitbot"; exit }
    n ~ /(^|[-_.])(backups?|bak|dumps?|snapshots?|archives?)([-_.]|$)/ { print "backups"; exit }
    n ~ /^(sites?|www|public_html|htdocs)$/ { print "sites"; exit }
    n ~ /(^|[-_.])(torrents?|seed(s|ing|box)?|downloads?|incoming)([-_.]|$)/ { print "downloads"; exit }
    n ~ /^(videos?|movies|music|pictures|photos|media|recordings)$/ { print "media"; exit }
    n ~ /^\.config/ { print "config"; exit }
    n == "lost+found" { print "system"; exit }'
}
vol_kind_why() {
  case "$1" in
    c0mpute) echo "c0mpute data" ;;
    docker) echo "a Docker or containerd data root" ;;
    database) echo "database data" ;;
    pitbot) echo "pitbot archives" ;;
    backups) echo "backups or archives" ;;
    sites) echo "deployed sites" ;;
    downloads) echo "torrent, seed or download data" ;;
    media) echo "media" ;;
    config) echo "a .config tree" ;;
    *) echo "a system directory" ;;
  esac
}
# What directory $1 is by what it holds. Sets V_WHY and is true when it is off limits.
DOCKER_ROOT=
vol_struct() {
  if { [ -d "$1/overlay2" ] && [ -d "$1/image" ]; } || [ -d "$1/io.containerd.content.v1.content" ] || [ -d "$1/io.containerd.snapshotter.v1.overlayfs" ] || { [ -n "$DOCKER_ROOT" ] && [ "$1" = "$DOCKER_ROOT" ]; }; then V_WHY="a Docker or containerd data root"; return 0; fi
  if [ -e "$1/PG_VERSION" ] || [ -e "$1/ibdata1" ] || [ -e "$1/dump.rdb" ] || [ -d "$1/appendonlydir" ] || [ -e "$1/WiredTiger" ]; then V_WHY="database data"; return 0; fi
  if [ -d "$1/shards" ] && { [ -d "$1/hosting" ] || [ -d "$1/seeding" ] || [ -d "$1/swarm" ] || [ -d "$1/apps" ]; }; then V_WHY="c0mpute data"; return 0; fi
  return 1
}
# Is $1 (on volume $2) under a directory that is off limits whatever it holds?
# Every directory between the volume and $1 is judged by name and by content;
# $1's own name is not. Sets V_WHY, and V_INGIT=1 when one of them is a git checkout.
# A directory with c0mpute in its name is off limits at the volume's top level,
# and below it unless it is a git checkout (source, not a node's data).
vol_excluded() {
  V_WHY=; V_INGIT=0
  x_cur=$2; x_rel=\${1#"$2"}; x_rel=\${x_rel#/}; x_depth=0
  vol_struct "$x_cur" && return 0
  while :; do
    case "$x_rel" in */*) x_c=\${x_rel%%/*}; x_rel=\${x_rel#*/} ;; *) break ;; esac
    [ -n "$x_c" ] || continue
    x_depth=$((x_depth + 1)); x_cur="$x_cur/$x_c"
    x_kind=$(vol_name_kind "$x_c")
    case "$x_kind" in
      '') ;;
      c0mpute) if [ "$x_depth" = 1 ] || [ ! -e "$x_cur/.git" ]; then V_WHY="c0mpute data"; return 0; fi ;;
      *) V_WHY=$(vol_kind_why "$x_kind"); return 0 ;;
    esac
    vol_struct "$x_cur" && return 0
    [ -e "$x_cur/.git" ] && V_INGIT=1
  done
  return 1
}
# May $1 (a build directory or a partial file, $3 says which) on volume $2 be
# considered at all? False: V_WHY says why not, and V_HARD=1 when it is off
# limits outright (never listed) rather than just kept for now.
vol_guard() {
  g_p=$1; g_d=\${1%/*}; V_HARD=1
  g_r=$(cd "$g_d" 2>/dev/null && pwd -P) && [ "$g_r" = "$g_d" ] || { V_WHY="reached through a symbolic link"; return 1; }
  [ "$(df_dev "$g_p")" = "$(df_dev "$2")" ] || { V_WHY="on another filesystem than its volume"; return 1; }
  vol_excluded "$g_p" "$2" && { V_WHY="off limits on an attached volume: $V_WHY"; return 1; }
  V_HARD=0
  is_root || { [ -O "$g_p" ] && [ -O "$g_d" ]; } || { V_WHY="owned by another user"; return 1; }
  if [ "$V_INGIT" = 1 ]; then
    git -C "$g_d" rev-parse --git-dir >/dev/null 2>&1 || { V_WHY="in a git checkout that git cannot read from this account"; return 1; }
    case "$3" in
      build) git -C "$g_d" check-ignore -q -- "$g_p" 2>/dev/null || { V_WHY="not git-ignored (it may be committed)"; return 1; } ;;
      partial) git -C "$g_d" ls-files --error-unmatch -- "$g_p" >/dev/null 2>&1 && { V_WHY="tracked by git"; return 1; } ;;
    esac
  fi
  return 0
}
# True when every directory of project $1 (outside build output and .git) can be read.
vol_readable() {
  q=$( { tmo "$FIND_TIMEOUT" find "$1" -xdev \( -name .git -o $BUILD_FIND \) -prune -o -type d -print >/dev/null; echo "rc=$?"; } 2>&1 | head -n 1)
  [ "$q" = "rc=0" ]
}
# True unless the git checkout at $1 was used in the idle period: its own index or
# HEAD changed (a stage, a commit, a checkout; for a linked worktree, that
# worktree's). A fetch into the shared repository does not count.
vol_git_quiet() {
  gq=$(git -C "$1" rev-parse --absolute-git-dir 2>/dev/null) || return 0
  [ -d "$gq" ] || return 0
  q=$(find "$gq/index" "$gq/HEAD" -prune -mtime -"$IDLE_DAYS" -print 2>/dev/null | head -n 1)
  [ -z "$q" ]
}
# True when nothing in $1 was written in the idle period and all of it can be read.
vol_quiet() {
  q=$( { tmo "$FIND_TIMEOUT" find "$1" -xdev \( -type f -o -type d \) -mtime -"$IDLE_DAYS" -print; echo "rc=$?"; } 2>&1 | head -n 1)
  [ "$q" = "rc=0" ]
}
# find(1) over attached volume $1 for build directories ($2 = build) or partial
# files ($2 = partial): never off the volume (-xdev), never through a symbolic
# link (find's default), never into an off-limits directory or $HOME.
vol_find() {
  vf=$1; vm=$2
  set -- -name .git
  for vt in "$vf"/* "$vf"/.[!.]* "$vf"/..?*; do
    [ -d "$vt" ] && [ ! -L "$vt" ] || continue
    case "$vt" in *[][*?\\]*) continue ;; esac
    if vol_excluded "$vt/x" "$vf"; then set -- "$@" -o -path "$vt"; fi
  done
  case "$HOME" in "$vf"/*) case "$HOME" in *[][*?\\]*) ;; *) set -- "$@" -o -path "$HOME" ;; esac ;; esac
  set -- "$@" -o -iname docker -o -iname .docker -o -iname containerd -o -iname overlay2 -o -iname '.config*' -o -iname sites -o -iname www -o -iname 'pitbot*' -o -iname torrents -o -iname downloads -o -iname postgres -o -iname postgresql -o -iname pgdata -o -iname mysql -o -iname backups -o -iname lost+found
  set -- "$@" -o '(' -type d -iname '*c0mpute*' -exec sh -c '[ ! -e "$1/.git" ]' sh '{}' ';' ')'
  if [ "$vm" = build ]; then
    tmo "$FIND_TIMEOUT" find "$vf" -xdev '(' "$@" ')' -prune -o -type d $BUILD_FIND -prune -print 2>/dev/null
  else
    tmo "$FIND_TIMEOUT" find "$vf" -xdev '(' "$@" -o -name node_modules -o -name .cache -o -name .rustup -o -name .cargo ')' -prune -o -type f '(' -name '*.partial' -o -name '*.part' -o -name '*.crdownload' ')' -print 2>/dev/null
  fi
}
`)

/** The read-only scan. Prints records; deletes nothing, writes nothing. */
export function scanScript(options: ScriptOptions): string {
  const phases = new Set(options.phases)
  const parts = [prelude(options), SCAN_HEAD]
  if (phases.has('fs')) parts.push(SCAN_FS)
  if (phases.has('docker') || phases.has('build')) parts.push('docker_init; [ -n "${DOCKER_DENIED:-}" ] && emit DOCKERSTATE denied; [ -n "$DOCKER" ] && emit DOCKERSTATE ok')
  // After docker_init: a volume directory that is Docker's data root is off limits by that fact alone.
  parts.push(SCAN_VOLUMES)
  if (phases.has('writers')) parts.push(SCAN_WRITERS)
  if (phases.has('top')) parts.push(SCAN_TOP)
  if (phases.has('caches')) parts.push(SCAN_CACHES)
  if (phases.has('docker')) parts.push(SCAN_DOCKER)
  if (phases.has('logs')) parts.push(SCAN_LOGS)
  if (phases.has('build')) parts.push(SCAN_BUILD)
  if (phases.has('partials')) parts.push(SCAN_PARTIALS)
  parts.push('emit END')
  return parts.join('\n')
}

const SCAN_HEAD = unescape(String.raw`
emit META "$(id -u)" "$(uname -s)" "$(date +%s)" "$([ -n "$SUDO" ] && echo 1 || echo 0)" "$HOME"
emit HOMEFS "$(df -kP -- "$HOME" 2>/dev/null | awk 'NR==2{print $6}')"
`)

const SCAN_FS = unescape(String.raw`
step "filesystems"
df -kP 2>/dev/null | awk 'NR>1 && NF>=6 {m=$6; for (i=7;i<=NF;i++) m=m" "$i; printf "FS\t%s\t%s\t%s\t%s\t%s\n", $1, $2, $3, $4, m}'
`)

/** The attached volumes, and the top-level directories on each that are off limits. */
const SCAN_VOLUMES = unescape(String.raw`
if [ -n "$VOLS" ]; then
  step "attached volumes"
  printf '%s\n' "$VOLS" | while IFS='	' read -r dev mnt fs total avail; do
    emit VOLUME "$dev" "$mnt" "$fs" "$total" "$avail"
    for t in "$mnt"/* "$mnt"/.[!.]* "$mnt"/..?*; do
      [ -d "$t" ] && [ ! -L "$t" ] && okpath "$t" || continue
      vol_excluded "$t/x" "$mnt" && emit VOLKEEP "$mnt" "$t" "$V_WHY"
    done
  done
fi
`)

const SCAN_WRITERS = unescape(String.raw`
if [ "$SAMPLE" -gt 0 ] && [ -r /proc/self/io ]; then
  step "sampling disk writers for $SAMPLE s"
  wa=$(grep -H '^write_bytes' /proc/[0-9]*/io 2>/dev/null)
  sleep "$SAMPLE"
  wb=$(grep -H '^write_bytes' /proc/[0-9]*/io 2>/dev/null)
  NAMES=
  [ -n "$DOCKER" ] && NAMES=$(tmo 15 $DOCKER ps --no-trunc --format '{{.ID}} {{.Names}}' 2>/dev/null)
  { printf '%s\n' "$wa" | sed 's/^/A /'; printf '%s\n' "$wb" | sed 's/^/B /'; } \
    | awk -v s="$SAMPLE" '{ split($2, p, "/"); pid=p[3]; v=$3+0; if ($1=="A") a[pid]=v; else if (pid in a) { d=v-a[pid]; if (d>0) print pid, int(d/s) } }' \
    | sort -k2 -nr | head -n 12 | while read -r pid rate; do
      comm=$(cat "/proc/$pid/comm" 2>/dev/null | clean_text)
      cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | clean_text)
      cid=$(grep -oE '[0-9a-f]{64}' "/proc/$pid/cgroup" 2>/dev/null | head -n 1)
      cname=
      [ -n "$cid" ] && cname=$(printf '%s\n' "$NAMES" | awk -v c="$cid" '$1==c {print $2; exit}')
      [ -n "$cid" ] && [ -z "$cname" ] && cname=$(printf '%.12s' "$cid")
      emit WRITER "$pid" "$rate" "$comm" "$cname" "$cmd"
    done
fi
`)

const SCAN_TOP = unescape(String.raw`
step "sizing the biggest directories"
# One bounded du per root sizes all its children in a single pass. When it runs
# out of time, the children it finished keep their exact sizes and only the
# rest are sized one by one (several at a time, each bounded, a lower bound
# when even that runs out). A root that holds another root (/home holding
# $HOME) goes folder by folder from the start, skipping that root.
ROOTS=$(top_roots; [ "$VOL_TOP" = 1 ] && vol_mounts)
per_child() {
  done_list=$2
  kids=$(for c in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    [ -d "$c" ] && [ ! -L "$c" ] && okpath "$c" || continue
    printf '%s\n' "$ROOTS" | grep -qxF -- "$c" && continue
    [ -n "$done_list" ] && printf '%s\n' "$done_list" | grep -qxF -- "$c" && continue
    printf '%s\n' "$c"
  done | head -n 400)
  printf '%s\n' "$kids" | while IFS= read -r c; do [ -n "$c" ] && emit TOP "$c"; done
  printf '%s\n' "$kids" | sizes
}
printf '%s\n' "$ROOTS" | while IFS= read -r r; do
  [ -d "$r" ] && [ ! -L "$r" ] || continue
  okpath "$r" || continue
  case "$r" in /proc|/proc/*|/sys|/sys/*|/dev|/dev/*|/run|/run/*) continue ;; esac
  step "sizing $r"
  if printf '%s\n' "$ROOTS" | awk -v r="$r" 'index($0, r "/")==1 && substr($0, length(r)+2) !~ /\// {f=1} END{exit !f}'; then
    per_child "$r" ""
    continue
  fi
  out=$(tmo $((DU_TIMEOUT * 3)) du -xak -d 1 -- "$r" 2>/dev/null; echo "rc=$?")
  rc=\${out##*rc=}
  printf '%s\n' "$out" | awk -F '\t' -v r="$r" 'NF==2 && $2!=r && $1 ~ /^[0-9]+$/ { printf "TOP\t%s\nSIZE\t%s\t%s\t0\n", $2, $2, $1 }'
  if [ "$rc" = 124 ] || [ "$rc" = 137 ]; then
    emit WARN "$r is too big to size in one pass; sized the rest of its folders one by one"
    per_child "$r" "$(printf '%s\n' "$out" | awk -F '\t' -v r="$r" 'NF==2 && $2!=r {print $2}')"
  fi
done
`)

const SCAN_CACHES = unescape(String.raw`
step "package-manager caches"
for id in npm pnpm yarn bun uv pip cargo cargo-src go; do
  p=$(cache_path "$id")
  [ -d "$p" ] && [ ! -L "$p" ] && okpath "$p" || continue
  if vol=$(vol_of "$p") && vol_excluded "$p/x" "$vol"; then continue; fi
  avail=0; have "$(cache_tool "$id")" && avail=1
  busy=0; cache_busy "$id" && busy=1
  emit CACHE "$id" "$p" "$avail" "$busy"
  printf '%s\n' "$p" | sizes
done
`)

const SCAN_DOCKER = unescape(String.raw`
if [ -n "$DOCKER" ]; then
  # One verbose call carries images (with ages), containers, volumes and the
  # build cache. It can take minutes on a busy host; the summary is the fallback.
  step "docker disk usage (can take a few minutes on a busy host)"
  v=$(tmo 240 $DOCKER system df -v --format '{{json .}}' 2>/dev/null | tr -d '\n\t')
  if [ -n "$v" ]; then emit DOCKERV "$v"
  else tmo 120 $DOCKER system df --format '{{json .}}' 2>/dev/null | while IFS= read -r l; do emit DOCKERDF "$l"; done; fi
  root=$(tmo 15 $DOCKER info --format '{{.DockerRootDir}}' 2>/dev/null)
  [ -n "$root" ] && emit DOCKERROOT "$root"
fi
`)

const SCAN_LOGS = unescape(String.raw`
step "logs"
if have journalctl; then
  u=$(journalctl --disk-usage 2>/dev/null | grep -oE '[0-9.]+[BKMGT]' | head -n 1)
  [ -n "$u" ] && emit JOURNAL "$u" "$(can_root && echo 1 || echo 0)"
fi
if [ -d "$LOG_DIR" ]; then
  OUT=$(tmo "$FIND_TIMEOUT" find "$LOG_DIR" -xdev -type f -size +1024k 2>/dev/null | while IFS= read -r f; do
    okpath "$f" && is_rotated_log "$f" || continue
    w=0; { [ -w "$f" ] && [ -w "\${f%/*}" ]; } && w=1; [ "$w" = 0 ] && can_root && w=2
    open=0; is_open "$f" && open=1
    emit ROTLOG "$f" "$w" "$open"
  done)
  printf '%s\n' "$OUT"
  printf '%s\n' "$OUT" | awk -F '\t' '$1=="ROTLOG" {print $2}' | sizes
fi
`)

const SCAN_BUILD = unescape(String.raw`
step "finding build output"
LIVE=$(live_paths)
WIRED=$(wired_text)
OUT=$({
  build_roots | while IFS= read -r r; do
    [ -d "$r" ] || continue
    tmo "$FIND_TIMEOUT" find "$r" -xdev -name .git -prune -o -type d $BUILD_FIND -prune -print 2>/dev/null
    [ $? = 124 ] && emit WARN "the search of $r ran out of time; some build output may be missing"
  done
  [ "$VOL_BUILD" = 1 ] && vol_mounts | while IFS= read -r r; do
    vol_find "$r" build
    [ $? = 124 ] && emit WARN "the search of $r ran out of time; some build output may be missing"
  done
} | awk '!seen[$0]++' | {
  VERDICTS=
  while IFS= read -r a; do
    case "$a" in WARN'	'*) printf '%s\n' "$a"; continue ;; esac
    okpath "$a" || continue
    # On an attached volume the volume rules come first: what is off limits is not even listed.
    vol=$(vol_of "$a") || vol=
    vkeep=
    if [ -n "$vol" ] && ! vol_guard "$a" "$vol" build; then
      [ "$V_HARD" = 1 ] && continue
      vkeep=$V_WHY
    fi
    if ! why=$(build_shape "$a"); then
      # Not a project at all (a node_modules in a random folder): not worth a line.
      case "$why" in "no package.json next to it"|"no Cargo.toml or CACHEDIR.TAG") ;; *) emit KEPT "$a" "$a" "$why" ;; esac
      continue
    fi
    root=$(project_root "\${a%/*}")
    if [ -n "$vkeep" ]; then emit KEPT "$a" "$root" "$vkeep"; continue; fi
    if ! v=$(printf '%s' "$VERDICTS" | awk -F '\t' -v r="$root" '$1==r {print $2; f=1; exit} END{exit !f}'); then
      v=$(project_busy "$root") && v=idle
      if [ "$v" = idle ] && [ -n "$vol" ] && ! vol_readable "$root"; then v="part of the project cannot be read from this account"; fi
      if [ "$v" = idle ] && [ -n "$vol" ] && ! vol_git_quiet "$root"; then v="the git checkout was used in the last $IDLE_DAYS days (its index or HEAD changed)"; fi
      VERDICTS="$VERDICTS$root	$v
"
    fi
    if [ "$v" != idle ]; then emit KEPT "$a" "$root" "$v"
    elif [ -n "$vol" ] && ! vol_quiet "$a"; then emit KEPT "$a" "$root" "the build output itself was written to in the last $IDLE_DAYS days, or part of it cannot be read"
    else emit BUILD "$a" "$root"; fi
  done
})
printf '%s\n' "$OUT"
printf '%s\n' "$OUT" | awk -F '\t' '$1=="BUILD" {print $2}' | sizes
`)

const SCAN_PARTIALS = unescape(String.raw`
step "stale partial files"
OUT=$({
  partial_roots | while IFS= read -r r; do
    [ -d "$r" ] || continue
    tmo "$FIND_TIMEOUT" find "$r" -xdev \( -name .git -o -name node_modules -o -name .cache -o -name .rustup -o -name .cargo \) -prune -o -type f \( -name '*.partial' -o -name '*.part' -o -name '*.crdownload' \) -print 2>/dev/null
  done
  [ "$VOL_PARTIAL" = 1 ] && vol_mounts | while IFS= read -r r; do vol_find "$r" partial; done
} | awk '!seen[$0]++' | while IFS= read -r f; do
  okpath "$f" && [ ! -L "$f" ] || continue
  if vol=$(vol_of "$f") && ! vol_guard "$f" "$vol" partial; then continue; fi
  if [ -z "$(find "$f" -mmin +"$PARTIAL_MIN" 2>/dev/null)" ]; then s=recent; elif is_open "$f"; then s=open; else s=stale; fi
  emit PARTIAL "$f" "$s"
done)
printf '%s\n' "$OUT"
printf '%s\n' "$OUT" | awk -F '\t' '$1=="PARTIAL" {print $2}' | sizes
`)

/** One thing to remove, as the apply program takes it. */
export type ApplyStep =
  | { kind: 'build'; id: string; path: string }
  | { kind: 'partial'; id: string; path: string }
  | { kind: 'log'; id: string; path: string }
  | { kind: 'cache'; id: string; cache: CacheId }
  | { kind: 'docker'; id: string; what: 'buildcache' | 'images' }
  | { kind: 'journal'; id: string }

export type ApplyOptions = ScriptOptions & {
  /** Stop once this many KiB are free on `stopPath`. 0: do every step. */
  stopAtKb: number
  stopPath: string
}

/**
 * The apply program. Every step is checked again here, on the target, at
 * the moment of deleting: a project that became active since the scan, a
 * partial file someone opened, a path that turned into a symlink, are all
 * skipped. Commands come from a fixed table keyed by id, never from input.
 */
export function applyScript(options: ApplyOptions, steps: readonly ApplyStep[]): string {
  const lines = [prelude(options), applyHead(options)]
  for (const s of steps) {
    const id = shq(s.id)
    switch (s.kind) {
      case 'build':
      case 'partial':
      case 'log':
        lines.push(`go && do_${s.kind} ${id} ${shq(s.path)}`)
        break
      case 'cache':
        if (!(CACHE_IDS as readonly string[]).includes(s.cache)) throw new Error(`Unknown cache ${s.cache}.`)
        lines.push(`go && do_cache ${id} ${s.cache}`)
        break
      case 'docker':
        if (s.what !== 'buildcache' && s.what !== 'images') throw new Error(`Unknown docker step ${s.what}.`)
        lines.push(`go && do_docker ${id} ${s.what}`)
        break
      case 'journal':
        lines.push(`go && do_journal ${id}`)
        break
    }
  }
  lines.push('space after', 'emit END')
  return lines.join('\n')
}

function applyHead(options: ApplyOptions): string {
  return [
    `STOP_AT_KB=${positiveInt(options.stopAtKb, 'stopAtKb')}`,
    `STOP_PATH=${shq(options.stopPath || '/')}`,
    `LOCKD=${options.lockDir ? shq(options.lockDir) : '"${XDG_RUNTIME_DIR:-/tmp}/diskpush-cleaner-$(id -u).lock"'}`,
    APPLY_LIB,
  ].join('\n')
}

const APPLY_LIB = unescape(String.raw`
# One clean at a time per user per machine: a cron run and a click never overlap.
if ! mkdir "$LOCKD" 2>/dev/null; then
  op=$(cat "$LOCKD/pid" 2>/dev/null)
  if [ -n "$op" ] && kill -0 "$op" 2>/dev/null; then emit LOCKED "$op"; exit 75; fi
  rm -rf "$LOCKD"; mkdir "$LOCKD" 2>/dev/null || { emit LOCKED unknown; exit 75; }
fi
echo $$ > "$LOCKD/pid" 2>/dev/null
trap 'rm -rf "$LOCKD"' EXIT
trap 'exit 130' INT TERM
docker_init
LIVE=$(live_paths)
WIRED=$(wired_text)
STOPPED=0
go() {
  [ "$STOPPED" = 1 ] && return 1
  if [ "$STOP_AT_KB" -gt 0 ]; then
    av=$(avail_kb "$STOP_PATH")
    if [ -n "$av" ] && [ "$av" -ge "$STOP_AT_KB" ]; then emit STOPPED "$av"; STOPPED=1; return 1; fi
  fi
  return 0
}
# Free space on the root filesystem, the home filesystem and every attached volume,
# before the first step and after the last: SPACE before|after MOUNT AVAIL_KB.
space() {
  { echo /; df_mount "$HOME"; vol_mounts; } | awk 'NF && !seen[$0]++' | while IFS= read -r m; do
    okpath "$m" && emit SPACE "$1" "$m" "$(avail_kb "$m")"
  done
}
space before
# result ID ok|skipped|failed BEFORE_KB AFTER_KB MESSAGE (avail on the path's filesystem)
result() { emit RESULT "$@"; }
do_build() {
  id=$1; a=$2
  okpath "$a" || { result "$id" skipped 0 0 "unusable path"; return 0; }
  vol=$(vol_of "$a") || vol=
  if [ -n "$vol" ]; then vol_guard "$a" "$vol" build || { result "$id" skipped 0 0 "$V_WHY"; return 0; }; fi
  why=$(build_shape "$a") || { result "$id" skipped 0 0 "$why"; return 0; }
  root=$(project_root "\${a%/*}")
  why=$(project_busy "$root") || { result "$id" skipped 0 0 "$why"; return 0; }
  if [ -n "$vol" ]; then
    vol_readable "$root" || { result "$id" skipped 0 0 "part of the project cannot be read from this account"; return 0; }
    vol_git_quiet "$root" || { result "$id" skipped 0 0 "the git checkout was used in the last $IDLE_DAYS days (its index or HEAD changed)"; return 0; }
    vol_quiet "$a" || { result "$id" skipped 0 0 "the build output itself was written to in the last $IDLE_DAYS days, or part of it cannot be read"; return 0; }
  fi
  b=$(avail_kb "\${a%/*}")
  step "removing $a"
  if rm -rf -- "$a" 2>/dev/null; then result "$id" ok "$b" "$(avail_kb "\${a%/*}")" "removed"
  else result "$id" failed "$b" "$(avail_kb "\${a%/*}")" "partly removed: some files are not yours to delete"; fi
}
do_partial() {
  id=$1; f=$2
  okpath "$f" && [ -f "$f" ] && [ ! -L "$f" ] && is_partial_name "$f" || { result "$id" skipped 0 0 "not a partial file any more"; return 0; }
  if vol=$(vol_of "$f"); then vol_guard "$f" "$vol" partial || { result "$id" skipped 0 0 "$V_WHY"; return 0; }; fi
  [ -n "$(find "$f" -mmin +"$PARTIAL_MIN" 2>/dev/null)" ] || { result "$id" skipped 0 0 "written to recently"; return 0; }
  is_open "$f" && { result "$id" skipped 0 0 "a process has it open"; return 0; }
  b=$(avail_kb "\${f%/*}")
  if rm -f -- "$f"; then result "$id" ok "$b" "$(avail_kb "\${f%/*}")" "removed"; else result "$id" failed "$b" "$b" "could not remove"; fi
}
do_log() {
  id=$1; f=$2
  okpath "$f" && [ -f "$f" ] && [ ! -L "$f" ] && is_rotated_log "$f" || { result "$id" skipped 0 0 "not a rotated log"; return 0; }
  is_open "$f" && { result "$id" skipped 0 0 "a process has it open"; return 0; }
  have gzip || { result "$id" skipped 0 0 "no gzip"; return 0; }
  run=; { [ -w "$f" ] && [ -w "\${f%/*}" ]; } || run=$SUDO
  { [ -w "$f" ] && [ -w "\${f%/*}" ]; } || [ -n "$run" ] || is_root || { result "$id" skipped 0 0 "needs root"; return 0; }
  b=$(avail_kb "\${f%/*}")
  if $run gzip -9 -- "$f" 2>/dev/null; then result "$id" ok "$b" "$(avail_kb "\${f%/*}")" "compressed"; else result "$id" failed "$b" "$(avail_kb "\${f%/*}")" "gzip failed"; fi
}
do_cache() {
  id=$1; c=$2; p=$(cache_path "$c"); t=$(cache_tool "$c")
  [ -d "$p" ] && [ ! -L "$p" ] || { result "$id" skipped 0 0 "no cache at $p"; return 0; }
  if vol=$(vol_of "$p") && vol_excluded "$p/x" "$vol"; then result "$id" skipped 0 0 "off limits on an attached volume: $V_WHY"; return 0; fi
  cache_busy "$c" && { result "$id" skipped 0 0 "$t is running"; return 0; }
  b=$(avail_kb "$p")
  step "emptying the $c cache"
  case "$c" in
    npm) if have npm; then npm cache clean --force >/dev/null 2>&1; else rm -rf -- "$p"; fi ;;
    pnpm) if have pnpm; then pnpm store prune >/dev/null 2>&1; else result "$id" skipped 0 0 "pnpm is not installed, and its store is pruned only by pnpm"; return 0; fi ;;
    yarn) if have yarn; then yarn cache clean >/dev/null 2>&1; else rm -rf -- "$p"; fi ;;
    bun) if have bun; then bun pm cache rm >/dev/null 2>&1; else rm -rf -- "$p"; fi ;;
    uv) if have uv; then uv cache clean >/dev/null 2>&1; else rm -rf -- "$p"; fi ;;
    pip) if have pip; then pip cache purge >/dev/null 2>&1; elif have python3; then python3 -m pip cache purge >/dev/null 2>&1; else rm -rf -- "$p"; fi ;;
    cargo|cargo-src) rm -rf -- "$p" ;;
    go) if have go; then go clean -cache >/dev/null 2>&1; else rm -rf -- "$p"; fi ;;
  esac
  result "$id" ok "$b" "$(avail_kb "$p")" "emptied"
}
do_docker() {
  id=$1; w=$2
  [ -n "$DOCKER" ] || { result "$id" skipped 0 0 "docker is not reachable$( [ -n "\${DOCKER_DENIED:-}" ] && echo ' (permission denied)')"; return 0; }
  r=$(tmo 15 $DOCKER info --format '{{.DockerRootDir}}' 2>/dev/null); [ -d "$r" ] || r=/
  # A Docker data root on an attached volume: the build cache is a cache and goes, but an
  # unused image may be the only copy of something built here, so images stay.
  if [ "$w" = images ] && vol=$(vol_of "$r"); then result "$id" skipped 0 0 "Docker keeps its data on the attached volume $vol: unused images there are reported, not pruned"; return 0; fi
  b=$(avail_kb "$r")
  case "$w" in
    buildcache) step "pruning the docker build cache"; tmo 1800 $DOCKER builder prune -f >/dev/null 2>&1 ;;
    images) step "pruning unused docker images older than $IMAGE_AGE"; tmo 1800 $DOCKER image prune -a -f --filter "until=$IMAGE_AGE" >/dev/null 2>&1 ;;
  esac
  if [ $? = 0 ]; then result "$id" ok "$b" "$(avail_kb "$r")" "pruned"; else result "$id" failed "$b" "$(avail_kb "$r")" "docker prune failed"; fi
}
do_journal() {
  id=$1
  have journalctl || { result "$id" skipped 0 0 "no journalctl"; return 0; }
  can_root || { result "$id" skipped 0 0 "needs root"; return 0; }
  b=$(avail_kb /var/log)
  if $SUDO journalctl --vacuum-size="$JOURNAL_CAP" >/dev/null 2>&1; then result "$id" ok "$b" "$(avail_kb /var/log)" "vacuumed to $JOURNAL_CAP"; else result "$id" failed "$b" "$(avail_kb /var/log)" "journalctl failed"; fi
}
`)
