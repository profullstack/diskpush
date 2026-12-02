'use client'

import type { ApplyResult as CleanerApplyResult, Item as CleanerItem, Report as CleanerReport, Target as CleanerTarget } from '@diskpush/plugin-cleaner'

export type { CleanerApplyResult, CleanerItem, CleanerReport, CleanerTarget }

/**
 * The typed view of what `preload` exposed.
 *
 * Everything returns a result envelope; `unwrap` turns a failure into a thrown
 * Error so callers can use ordinary try/catch instead of checking a flag on
 * every call.
 */
export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: string }

export type FileEntry = {
  name: string
  path: string
  type: 'file' | 'directory' | 'symlink' | 'other'
  size: number
  modifiedAt: string
  mode: number
  /** Where a symlink points, when the server could tell us. */
  linkTarget?: string
  /** What it points at. Absent on a broken link, which is why it is optional. */
  targetType?: 'file' | 'directory' | 'symlink' | 'other'
}

/** Where an S3 connection points. Mirrors S3ConnectionSettings; the secret is never here. */
export type S3Settings = {
  /** Null is AWS. */
  endpoint: string | null
  region: string
  bucket: string
  /** Null decides by endpoint. */
  pathStyle: boolean | null
  /** Null reads AWS_ACCESS_KEY_ID. */
  accessKeyId: string | null
}

export type Connection = {
  id: string
  /**
   * An SSH server or an S3 bucket. Absent on older rows and ssh_config hosts,
   * which are SSH. For a bucket, `username@host` reads `bucket@endpoint-host`.
   */
  kind?: 'ssh' | 's3'
  s3?: S3Settings | null
  /** For a bucket: whether a secret access key is stored. The key itself never reaches the renderer. */
  hasSecret?: boolean
  name: string
  host: string
  port: number
  username: string
  authType: string
  defaultRemotePath: string | null
  defaultLocalPath: string | null
  /*
   * The rest of what a connection actually holds. The two-pane view never
   * asked for them, so they were absent from this type and therefore
   * uneditable anywhere in the app — `tags` most consequentially, since
   * `--on tag:production` is the thing fleet selection is built around.
   */
  keyPath?: string | null
  jumpHost?: string | null
  rsyncPath?: string | null
  notes?: string
  forwardAgent?: boolean
  connectTimeoutSeconds?: number
  keepaliveSeconds?: number | null
  tags?: string[]
}

/** An application that can open a local file. */
export type FileHandler = {
  id: string
  name: string
  isDefault: boolean
  /** Runs in a terminal; opening it from the desktop usually does nothing. */
  terminal: boolean
}

export type HandlerList = {
  /** The type the whole selection shares, or null when it is mixed. */
  contentType: string | null
  handlers: FileHandler[]
  /** Why the list is short or empty, when that is worth saying. */
  note: string | null
}

/** Progress through a one-at-a-time open. */
export type SeriesEvent =
  | { type: 'opening'; index: number; total: number; path: string }
  | {
      type: 'finished-one'
      index: number
      total: number
      path: string
      /**
       * The application handed the file to a copy that was already running, so
       * we cannot tell when it is finished and will not advance on its own.
       */
      handedOff: boolean
    }
  | { type: 'done'; opened: number; total: number; stopped: boolean }
  | { type: 'error'; message: string }

export type Change = {
  action: 'add' | 'update' | 'metadata' | 'delete' | 'unchanged' | 'error'
  path: string
  itemize: string | null
  isDirectory: boolean
}

export type PreviewResult = {
  summary: Record<Change['action'], number>
  /**
   * Capped by the main process. `deleteTotal` is the true number and is what
   * the confirm button counts, so a truncated list never understates what a
   * mirror is about to remove.
   */
  deletes: string[]
  deleteTotal: number
  changeTotal: number
  command: string
  control: string | null
  warnings: string[]
  ok: boolean
  message: string
  /** The user stopped the scan. Not a failure, and not a result to act on. */
  cancelled: boolean
}

/**
 * Live progress for a dry run that is still going.
 *
 * `total` comes from rsync's own `to-chk` counter and grows while the file
 * list is still being built, so it is shown as a moving count rather than as a
 * deadline.
 */
export type PreviewProgress = {
  checked: number
  total: number
  changes: number
  deletes: number
  currentPath: string
  elapsedSeconds: number
}

/** A saved source/destination pair with its options. Runnable from the CLI too. */
export type ProfileEndpoint =
  | { type: 'local'; path: string }
  | { type: 'ssh'; connectionId?: string; host: string; path: string }
  | { type: 's3'; connectionId?: string; name: string; bucket: string; path: string }

export type SyncProfile = {
  id: string
  name: string
  source: ProfileEndpoint
  destination: ProfileEndpoint
  options: { deleteMode: 'off' | 'delay' | 'during' | 'after' | 'before' }
  /** Which pane the source was on when saved. Older rows default to 'left'. */
  sourcePane?: 'left' | 'right'
}

export type StartedJob = { jobId: string; command: string; control: string | null; warnings: string[] }

export type TransferProgress = {
  bytesTransferred: number
  percent: number
  bytesPerSecond: number
  elapsedSeconds: number
}

export type TransferEvent =
  | { type: 'start'; command: string; args: string[] }
  | { type: 'progress'; progress: TransferProgress }
  | { type: 'change'; change: Change }
  | { type: 'stderr' | 'stdout'; line: string }
  | { type: 'exit'; code: number; resumable: boolean; message: string }

/** Per-destination events for a fleet sync: rsync events plus the orchestrator's own. */
export type FleetSyncEvent =
  | TransferEvent
  | { type: 'begin' }
  | { type: 'error'; message: string }
  | { type: 'done' }

export type FleetHostState =
  | 'pending'
  | 'connecting'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'unreachable'
  | 'timeout'
  | 'cancelled'
  | 'skipped'

export type FleetHostResult = {
  runId: string
  connectionId: string
  connectionName: string
  host: string
  state: FleetHostState
  exitCode: number | null
  stdout: string
  stderr: string
  errorSummary: string | null
  startedAt: string | null
  completedAt: string | null
  durationMs: number | null
}

export type FleetCommand = {
  id: string
  name: string
  description: string
  script: string
  interpreter: 'sh' | 'bash' | 'raw'
  sudo: boolean
  workingDirectory: string | null
  timeoutSeconds: number
  concurrency: number
  onFailure: 'continue' | 'stop'
  targets: string[]
  tags: string[]
  builtin: boolean
}

/** Everything a saved command remembers. The servers are chosen at run time. */
export type FleetCommandSave = {
  name: string
  description?: string
  script: string
  interpreter: 'sh' | 'bash' | 'raw'
  sudo: boolean
  workingDirectory: string | null
  timeoutSeconds: number
  concurrency: number
  onFailure: 'continue' | 'stop'
  targets?: string[]
}

export type Hazard = { kind: string; explanation: string; line: string; lineNumber: number }

export type FleetListMember = { connectionId: string; connectionName: string }

/** A saved set of servers. Members carry the name each had when it was saved. */
export type FleetList = {
  id: string
  name: string
  description: string
  members: FleetListMember[]
  createdAt: string
  updatedAt: string
}

export type FleetPreview = {
  servers: { id: string; name: string; host: string }[]
  hazards: Hazard[]
  command: string
}

export type HostUpdateReport = {
  connectionId: string
  connectionName: string
  host: string
  reachable: boolean
  packageManager: string
  os: string | null
  kernel: string | null
  uptimeSeconds: number | null
  updates: number | null
  securityUpdates: number | null
  rebootRequired: boolean | null
  diskUsedPercent: number | null
  error: string | null
}

export type FleetEvent =
  | { type: 'run-start'; runId: string; hosts: { connectionId: string }[]; command: string }
  | { type: 'host-start'; connectionId: string }
  | { type: 'host-stdout'; connectionId: string; line: string }
  | { type: 'host-stderr'; connectionId: string; line: string }
  | { type: 'host-exit'; connectionId: string; result: FleetHostResult }
  | { type: 'run-exit'; runId: string; state: string; succeeded: number; failed: number; skipped: number }
  /** Only the main process emits this: the run never got as far as a host. */
  | { type: 'run-error'; message: string }

export type FleetRequest = {
  connectionIds: string[]
  script: string
  interpreter: 'sh' | 'bash' | 'raw'
  sudo: boolean
  sudoPassword?: string
  workingDirectory: string | null
  timeoutSeconds: number
  concurrency: number
  onFailure: 'continue' | 'stop'
  hazardsConfirmed: boolean
  commandId: string | null
  label: string
}

/** A setting a plugin declared, as its settings dialog draws it. */
export type PluginSettingDef = {
  key: string
  label: string
  description?: string
  type: 'string' | 'enum' | 'boolean' | 'secret'
  options?: string[]
  default?: string | boolean
}

export type PluginSummary = {
  id: string
  name: string
  version: string
  description: string
  source: 'builtin' | 'external'
  enabled: boolean
  settings: PluginSettingDef[]
  tasks: { id: string; label: string; description: string }[]
  actions: { id: string; label: string; description: string }[]
}

/** A plugin action that applies to the selection a menu was opened on. */
export type PluginActionChoice = {
  pluginId: string
  pluginName: string
  actionId: string
  label: string
  description: string
}

/** A plugin's settings as the main process reports them: secrets as set or not, never their values. */
export type PluginSettingsState = {
  status: string | null
  values: Record<string, string | boolean>
  secrets: Record<string, boolean>
}

export type PluginEvent =
  | { type: 'start'; total: number | null }
  | { type: 'update'; done?: number; total?: number; message?: string; currentFile?: string }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string }
  | { type: 'exit'; ok: boolean; message: string; changed: boolean; cancelled: boolean }

type Api = {
  connections: {
    list(): Promise<IpcResult<Connection[]>>
    save(input: unknown): Promise<IpcResult<Connection>>
    remove(id: string): Promise<IpcResult<boolean>>
    test(id: string): Promise<IpcResult<unknown>>
    importSshConfig(path?: string): Promise<IpcResult<string[]>>
    sshConfigHosts(): Promise<IpcResult<Connection[]>>
  }
  fs: {
    homeLocal(): Promise<IpcResult<string>>
    listLocal(path: string): Promise<IpcResult<{ path: string; entries: FileEntry[] }>>
    listRemote(connectionId: string, path: string): Promise<IpcResult<{ path: string; entries: FileEntry[] }>>
    /**
     * The mutating operations. `connectionId` is what picks local or remote:
     * omitted means this computer, so a caller cannot forget which side it is
     * acting on the way two parallel method names invite.
     */
    mkdir(directory: string, name: string, connectionId?: string): Promise<IpcResult<boolean>>
    createFile(directory: string, name: string, connectionId?: string): Promise<IpcResult<boolean>>
    rename(directory: string, from: string, to: string, connectionId?: string): Promise<IpcResult<boolean>>
    remove(directory: string, name: string, isDirectory: boolean, connectionId?: string): Promise<IpcResult<boolean>>
    /** The applications registered for a selection, system default marked. */
    handlers(paths: string[]): Promise<IpcResult<HandlerList>>
    /** Opens local files at once; a null handler means each file's own default. */
    openWith(paths: string[], handlerId?: string | null): Promise<IpcResult<boolean>>
    /** Opens them one after another, reporting over `events.onOpenSeries`. */
    openSeries(seriesId: string, paths: string[], handlerId?: string | null): Promise<IpcResult<boolean>>
    /** Opens the next file in a series that is waiting to be advanced. */
    advanceSeries(seriesId: string): Promise<IpcResult<boolean>>
    stopSeries(seriesId: string): Promise<IpcResult<boolean>>
  }
  transfers: {
    preview(request: unknown): Promise<IpcResult<PreviewResult>>
    cancelPreview(previewId: string): Promise<IpcResult<boolean>>
    start(request: unknown): Promise<IpcResult<StartedJob>>
    cancel(jobId: string): Promise<IpcResult<boolean>>
    list(limit?: number): Promise<IpcResult<unknown[]>>
  }
  profiles: {
    list(): Promise<IpcResult<SyncProfile[]>>
    save(input: {
      name: string
      source: unknown
      destination: unknown
      options: { deleteMode: 'off' | 'delay' }
      sourcePane: 'left' | 'right'
    }): Promise<IpcResult<SyncProfile>>
    remove(id: string): Promise<IpcResult<boolean>>
  }
  fleet: {
    servers(): Promise<IpcResult<Connection[]>>
    syncSource(from?: string): Promise<
      IpcResult<{ source: string; added: string[]; updated: string[]; removed: string[]; skipped: { id: string; reason: string }[] }>
    >
    commands(): Promise<IpcResult<FleetCommand[]>>
    preview(request: FleetRequest): Promise<IpcResult<FleetPreview>>
    start(request: FleetRequest): Promise<IpcResult<{ runId: string; hosts: { connectionId: string }[] }>>
    cancel(runId: string): Promise<IpcResult<boolean>>
    check(connectionIds: string[], concurrency?: number, timeoutSeconds?: number): Promise<IpcResult<HostUpdateReport[]>>
    sync(request: unknown): Promise<IpcResult<{ syncId: string; destinations: string[] }>>
    cancelSync(syncId: string): Promise<IpcResult<boolean>>
    runs(limit?: number): Promise<IpcResult<unknown[]>>
    runDetail(runId: string): Promise<IpcResult<{ run: unknown; hosts: FleetHostResult[] } | null>>
    saveCommand(input: FleetCommandSave): Promise<IpcResult<FleetCommand>>
    removeCommand(name: string): Promise<IpcResult<boolean>>
    lists(): Promise<IpcResult<FleetList[]>>
    saveList(name: string, connectionIds: string[], description?: string): Promise<IpcResult<FleetList>>
    renameList(from: string, to: string): Promise<IpcResult<FleetList>>
    removeList(name: string): Promise<IpcResult<boolean>>
  }
  shell: { openExternal(url: string): Promise<IpcResult<boolean>> }
  plugins: {
    list(): Promise<IpcResult<{ plugins: PluginSummary[]; failures: { name: string; error: string }[] }>>
    actionsFor(dir: string, names: string[]): Promise<IpcResult<PluginActionChoice[]>>
    runAction(jobId: string, pluginId: string, actionId: string, dir: string, names: string[]): Promise<IpcResult<{ jobId: string }>>
    runTask(jobId: string, pluginId: string, taskId: string): Promise<IpcResult<{ jobId: string }>>
    cancel(jobId: string): Promise<IpcResult<boolean>>
    getSettings(pluginId: string): Promise<IpcResult<PluginSettingsState>>
    setSettings(pluginId: string, values: Record<string, string | boolean | null>): Promise<IpcResult<boolean>>
    setEnabled(pluginId: string, enabled: boolean): Promise<IpcResult<boolean>>
  }
  cleaner: {
    targets(): Promise<IpcResult<CleanerTarget[]>>
    scan(jobId: string, target: string, only?: string[], idleDays?: number): Promise<IpcResult<{ reportId: string; report: CleanerReport }>>
    apply(jobId: string, reportId: string, ids: string[]): Promise<IpcResult<CleanerApplyResult>>
    cancel(jobId: string): Promise<IpcResult<boolean>>
  }
  events: {
    onTransfer(listener: (payload: { jobId: string; event: TransferEvent }) => void): () => void
    onFleet(listener: (payload: { runId: string; event: FleetEvent }) => void): () => void
    onFleetSync(listener: (payload: { syncId: string; connectionId: string | null; event: FleetSyncEvent }) => void): () => void
    onPreview(listener: (payload: { previewId: string; progress: PreviewProgress }) => void): () => void
    onOpenSeries(listener: (payload: { seriesId: string; event: SeriesEvent }) => void): () => void
    onPluginProgress(listener: (payload: { jobId: string; event: PluginEvent }) => void): () => void
  }
}

declare global {
  interface Window {
    diskpush?: Api
  }
}

/** Null when the renderer is opened in a plain browser rather than in Electron. */
export function api(): Api | null {
  return typeof window === 'undefined' ? null : (window.diskpush ?? null)
}

export async function unwrap<T>(promise: Promise<IpcResult<T>> | undefined): Promise<T> {
  if (!promise) throw new Error('DiskPush is not running inside its desktop shell.')
  const result = await promise
  if (!result.ok) throw new Error(result.error)
  return result.data
}
