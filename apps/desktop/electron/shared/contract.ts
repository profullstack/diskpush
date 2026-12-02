import { z } from 'zod'

/**
 * The IPC contract.
 *
 * Shared by the main process and the renderer so both sides agree, and
 * validated in the main process on every call. The renderer is treated as
 * untrusted input: a compromised renderer must not be able to turn an IPC
 * message into a shell command or an arbitrary filesystem read.
 */

export const IPC = {
  connectionsList: 'connections:list',
  connectionsSave: 'connections:save',
  connectionsRemove: 'connections:remove',
  connectionsTest: 'connections:test',
  connectionsImport: 'connections:import',
  connectionsSshConfig: 'connections:ssh-config',

  fsListLocal: 'fs:list-local',
  fsListRemote: 'fs:list-remote',
  fsHomeLocal: 'fs:home-local',
  fsMkdirRemote: 'fs:mkdir-remote',
  fsRenameRemote: 'fs:rename-remote',
  fsDeleteRemote: 'fs:delete-remote',
  fsCreateFileRemote: 'fs:create-file-remote',
  fsMkdirLocal: 'fs:mkdir-local',
  fsRenameLocal: 'fs:rename-local',
  fsDeleteLocal: 'fs:delete-local',
  fsCreateFileLocal: 'fs:create-file-local',
  fsHandlers: 'fs:handlers',
  fsOpenWith: 'fs:open-with',
  fsOpenSeries: 'fs:open-series',
  fsOpenSeriesAdvance: 'fs:open-series-advance',
  fsOpenSeriesStop: 'fs:open-series-stop',

  transfersPreview: 'transfers:preview',
  transfersPreviewCancel: 'transfers:preview-cancel',
  transfersStart: 'transfers:start',
  transfersCancel: 'transfers:cancel',
  transfersList: 'transfers:list',

  profilesList: 'profiles:list',
  profilesSave: 'profiles:save',
  profilesRemove: 'profiles:remove',

  fleetServers: 'fleet:servers',
  /** Load the fleet file (OpenDevice) and save its active devices as connections tagged `fleet`. */
  fleetSource: 'fleet:source-sync',
  fleetCommands: 'fleet:commands',
  fleetPreview: 'fleet:preview',
  fleetStart: 'fleet:start',
  fleetCancel: 'fleet:cancel',
  fleetCheck: 'fleet:check',
  fleetRuns: 'fleet:runs',
  fleetCommandSave: 'fleet:command-save',
  fleetCommandRemove: 'fleet:command-remove',
  fleetLists: 'fleet:lists',
  fleetListSave: 'fleet:list-save',
  fleetListRename: 'fleet:list-rename',
  fleetListRemove: 'fleet:list-remove',
  fleetRunDetail: 'fleet:run-detail',

  /** Sync one path from a source host to many fleet hosts at once. */
  fleetSync: 'fleet:sync',
  fleetSyncCancel: 'fleet:sync-cancel',

  shellOpenExternal: 'shell:open-external',

  pluginsList: 'plugins:list',
  pluginsActionsFor: 'plugins:actions-for',
  pluginsRunAction: 'plugins:run-action',
  pluginsRunTask: 'plugins:run-task',
  pluginsCancel: 'plugins:cancel',
  pluginsGetSettings: 'plugins:get-settings',
  pluginsSetSettings: 'plugins:set-settings',
  pluginsSetEnabled: 'plugins:set-enabled',

  /** The Cleaner tab: free disk space on this machine or a server (plugin `cleaner`). */
  cleanerTargets: 'cleaner:targets',
  cleanerScan: 'cleaner:scan',
  cleanerApply: 'cleaner:apply',
  cleanerCancel: 'cleaner:cancel',

  /** Main -> renderer, progress and the outcome of a plugin action or task. */
  eventPlugin: 'plugins:progress',

  /** Main -> renderer, one channel carrying every job event. */
  eventTransfer: 'event:transfer',
  /** Main -> renderer, progress through a one-at-a-time open. */
  eventOpenSeries: 'event:open-series',
  /** Main -> renderer, one channel carrying every fleet event. */
  eventFleet: 'event:fleet',
  /** Main -> renderer, per-destination progress for a fleet sync. */
  eventFleetSync: 'event:fleet-sync',
  /**
   * Main -> renderer, live progress for a dry run that has not finished yet.
   *
   * A preview is a full scan of both sides and there is no upper bound on how
   * long that takes. Without this the dialog could only sit on a spinner, so
   * an eight-minute scan and a wedged one looked exactly alike.
   */
  eventPreview: 'event:preview',
} as const

/** A path the renderer asked for. Length-capped, and never joined by the renderer. */
export const PathSchema = z.string().min(1).max(4096)

export const ConnectionIdSchema = z.string().min(1).max(128)

/**
 * A single entry name inside a directory — never a path.
 *
 * Every mutating operation takes a directory plus one of these and joins them
 * in the main process, so the renderer cannot walk out of the folder it is
 * showing. `..`, a separator or a NUL would each be a way to do exactly that.
 */
export const EntryNameSchema = z
  .string()
  .min(1)
  .max(255)
  .refine((name) => !name.includes('/') && !name.includes('\\') && !name.includes('\0'), {
    message: 'A name cannot contain a path separator.',
  })
  .refine((name) => name !== '.' && name !== '..', { message: 'That name is reserved.' })
  .refine((name) => name.trim() === name, { message: 'A name cannot begin or end with a space.' })

/**
 * One side of a transfer, as the renderer names it.
 *
 * `ssh` is the *remote connection* ref, whatever the connection is: an SSH
 * server or an S3 bucket. The main process looks the saved connection up and
 * decides by its `kind`, so the renderer cannot claim a server is a bucket
 * (or the reverse), and the bucket name always comes from the saved row.
 */
export const EndpointRefSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('local'), path: PathSchema }),
  z.object({ type: z.literal('ssh'), connectionId: ConnectionIdSchema, path: PathSchema }),
])
export type EndpointRef = z.infer<typeof EndpointRefSchema>

/**
 * S3 settings as the renderer sends them. Mirrors S3ConnectionSettingsSchema in
 * @diskpush/schemas, with length caps and a scheme check: the endpoint is a URL
 * the main process will send signed requests to, so only http(s) is accepted.
 */
export const S3SettingsInputSchema = z.object({
  /** Null is AWS. */
  endpoint: z
    .string()
    .max(2048)
    .url()
    .refine((value) => /^https?:\/\//i.test(value), { message: 'The endpoint must be an http:// or https:// URL.' })
    .nullable()
    .default(null),
  /** `auto` for Cloudflare R2. */
  region: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9-]+$/, { message: 'A region is letters, digits and hyphens, e.g. us-east-1 or auto.' })
    .default('us-east-1'),
  bucket: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[A-Za-z0-9._-]+$/, { message: 'A bucket name is letters, digits, dots, hyphens and underscores.' }),
  /** Null decides: path-style for custom endpoints, virtual-hosted for AWS. */
  pathStyle: z.boolean().nullable().default(null),
  /** Null reads AWS_ACCESS_KEY_ID. */
  accessKeyId: z.string().min(1).max(256).regex(/^\S+$/, { message: 'An access key ID has no spaces.' }).nullable().default(null),
})

/**
 * A connection to save: an SSH server or an S3 bucket.
 *
 * For `kind: 's3'`, `host`, `username` and `port` are not the renderer's to
 * set; the main process derives them from the endpoint and bucket (so lists
 * read `bucket@host`), and they may be omitted.
 *
 * `s3SecretAccessKey` is write-only: it goes into the store's secret rows and
 * is never part of anything sent back. Absent or empty keeps the saved secret;
 * `null` clears it.
 */
export const ConnectionInputSchema = z
  .object({
    id: ConnectionIdSchema.optional(),
    kind: z.enum(['ssh', 's3']).default('ssh'),
    s3: S3SettingsInputSchema.nullable().default(null),
    s3SecretAccessKey: z.string().max(1024).nullable().optional(),
    name: z.string().min(1).max(128),
    host: z.string().min(1).max(255).optional(),
    port: z.number().int().min(1).max(65535).default(22),
    username: z.string().min(1).max(128).optional(),
    authType: z.enum(['agent', 'key', 'key-passphrase', 'password']).default('agent'),
    keyPath: PathSchema.nullable().default(null),
    defaultLocalPath: PathSchema.nullable().default(null),
    defaultRemotePath: PathSchema.nullable().default(null),
    jumpHost: z.string().max(255).nullable().default(null),
    rsyncPath: PathSchema.nullable().default(null),
    connectTimeoutSeconds: z.number().int().min(1).max(600).default(15),
    keepaliveSeconds: z.number().int().min(1).max(3600).nullable().default(30),
    forwardAgent: z.boolean().default(false),
    tags: z.array(z.string().max(64)).max(32).default([]),
    notes: z.string().max(4096).default(''),
  })
  .superRefine((input, ctx) => {
    if (input.kind === 's3') {
      if (!input.s3) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['s3'], message: 'An S3 connection needs a bucket.' })
      return
    }
    if (!input.host) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['host'], message: 'Required' })
    if (!input.username) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['username'], message: 'Required' })
    if (input.s3) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['s3'], message: 'Only an S3 connection has S3 settings.' })
  })
export type ConnectionInput = z.infer<typeof ConnectionInputSchema>

/**
 * Transfer options the renderer may set.
 *
 * Deliberately a subset of the engine's option model: the renderer cannot
 * supply raw rsync arguments, a remote shell, or an rsync binary path. Those
 * come from the saved connection in the main process.
 */
export const TransferOptionsSchema = z.object({
  archive: z.boolean().default(true),
  checksum: z.boolean().default(false),
  compression: z.enum(['auto', 'off', 'zlib', 'zstd']).default('auto'),
  deleteMode: z.enum(['off', 'delay']).default('off'),
  hardLinks: z.boolean().default(false),
  acls: z.boolean().default(false),
  xattrs: z.boolean().default(false),
  numericIds: z.boolean().default(false),
  update: z.boolean().default(false),
  ignoreExisting: z.boolean().default(false),
  existingOnly: z.boolean().default(false),
  inplace: z.boolean().default(false),
  excludes: z.array(z.string().min(1).max(512)).max(500).default([]),
  includes: z.array(z.string().min(1).max(512)).max(500).default([]),
  bwlimit: z.string().regex(/^\d+(\.\d+)?[kKmMgG]?$/).nullable().default(null),
  maxSize: z.string().regex(/^\d+(\.\d+)?[kKmMgGtT]?$/).nullable().default(null),
  minSize: z.string().regex(/^\d+(\.\d+)?[kKmMgGtT]?$/).nullable().default(null),
})
export type TransferOptions = z.infer<typeof TransferOptionsSchema>

export const TransferRequestSchema = z.object({
  source: EndpointRefSchema,
  destination: EndpointRefSchema,
  options: TransferOptionsSchema,
  /** Only meaningful for a delete-enabled job, and only after a preview. */
  deletesConfirmed: z.boolean().default(false),
  /**
   * The entries the user picked in the source pane. Empty means the whole
   * directory, which is what every transfer used to be.
   *
   * Names, never paths, and validated as such: the main process turns them
   * into an rsync `--files-from` list rooted at the source directory, so a
   * renderer that could put `../` or an absolute path in here would be
   * choosing which files leave the machine. That is why this reuses
   * EntryNameSchema rather than PathSchema.
   */
  selection: z.array(EntryNameSchema).max(10000).default([]),
})
export type TransferRequest = z.infer<typeof TransferRequestSchema>

export const JobIdSchema = z.string().uuid()

/**
 * A preview, carrying the id the renderer will cancel it by.
 *
 * The id is chosen by the renderer rather than returned by the call, because
 * the call does not return until the scan is over -- which is exactly the
 * window in which it has to be cancellable.
 */
export const PreviewRequestSchema = TransferRequestSchema.extend({
  previewId: JobIdSchema,
})
export type PreviewRequest = z.infer<typeof PreviewRequestSchema>

/**
 * Saving the current pane pair and options as a named profile.
 *
 * The renderer sends the same endpoint references a transfer takes, so a
 * profile can name a saved connection but never a host of its own. The main
 * process resolves them and stores the full endpoints, which is what makes a
 * profile runnable from the CLI too.
 */
export const ProfileSaveSchema = z.object({
  name: z.string().min(1).max(128).refine((value) => value.trim() === value, {
    message: 'A name cannot begin or end with a space.',
  }),
  source: EndpointRefSchema,
  destination: EndpointRefSchema,
  options: TransferOptionsSchema,
  /** Which pane the source was on, so loading puts both back where they were. */
  sourcePane: z.enum(['left', 'right']).default('left'),
})

/**
 * Opening a local file, optionally with a chosen application.
 *
 * `handlerId` is a desktop entry id and is checked as a bare filename in the
 * main process before anything is launched: a renderer that could pass a path
 * here would be choosing which program runs.
 */
const HandlerIdSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^/\\\0]+\.desktop$/, 'That is not an application id.')
  .nullable()
  .default(null)

/**
 * The files to open, and what to open them with.
 *
 * A list rather than a single path: the handler is chosen once for the whole
 * selection, because being asked which application to use twelve times in a
 * row is not a feature.
 */
export const OpenWithRequestSchema = z.object({
  paths: z.array(PathSchema).min(1).max(500),
  handlerId: HandlerIdSchema,
})

/** Opening a list one at a time, carrying the id it is advanced and stopped by. */
export const OpenSeriesRequestSchema = z.object({
  seriesId: JobIdSchema,
  paths: z.array(PathSchema).min(1).max(500),
  handlerId: HandlerIdSchema,
})

export const RemotePathRequestSchema = z.object({
  connectionId: ConnectionIdSchema,
  path: PathSchema,
})

export const RenameRequestSchema = z.object({
  connectionId: ConnectionIdSchema,
  from: PathSchema,
  to: PathSchema,
})

/** Create a directory or an empty file: `name` inside `directory`. */
export const CreateEntryRequestSchema = z.object({
  connectionId: ConnectionIdSchema.optional(),
  directory: PathSchema,
  name: EntryNameSchema,
})

/** Rename `from` to `to`, both inside `directory`. */
export const RenameEntryRequestSchema = z.object({
  connectionId: ConnectionIdSchema.optional(),
  directory: PathSchema,
  from: EntryNameSchema,
  to: EntryNameSchema,
})

/**
 * Delete `name` from `directory`.
 *
 * `isDirectory` is not a hint — the main process refuses when it disagrees
 * with what is actually on disk, so a mislabelled request cannot turn a
 * single unlink into a recursive delete.
 */
export const DeleteEntryRequestSchema = z.object({
  connectionId: ConnectionIdSchema.optional(),
  directory: PathSchema,
  name: EntryNameSchema,
  isDirectory: z.boolean(),
})

/**
 * A fleet request.
 *
 * The renderer names connections by id and supplies script text; it does not
 * assemble a command line, choose an interpreter binary, or supply a remote
 * shell. The main process turns those into an invocation — the same one the
 * CLI builds — so a compromised renderer's worst case is a script running
 * where the user already has a shell, not a command line of its own design.
 */
export const FleetRequestSchema = z.object({
  connectionIds: z.array(ConnectionIdSchema).min(1).max(500),
  script: z.string().min(1).max(256 * 1024),
  interpreter: z.enum(['sh', 'bash', 'raw']).default('sh'),
  sudo: z.boolean().default(false),
  /**
   * Held in memory for one run and written to `sudo -S` on stdin.
   *
   * Never stored, never logged, and never echoed back to the renderer. The
   * cap is here so a renderer cannot use this field to push megabytes through
   * the boundary.
   */
  sudoPassword: z.string().max(1024).optional(),
  workingDirectory: PathSchema.nullable().default(null),
  timeoutSeconds: z.number().int().min(1).max(86400).default(900),
  concurrency: z.number().int().min(1).max(64).default(4),
  onFailure: z.enum(['continue', 'stop']).default('continue'),
  /**
   * The user saw the hazard list and chose to continue.
   *
   * Checked again in the main process rather than trusted from the dialog:
   * `false` here means a script matching a destructive pattern is refused,
   * whatever the renderer believes it showed.
   */
  hazardsConfirmed: z.boolean().default(false),
  /** A saved command this came from, recorded with the run. */
  commandId: z.string().min(1).max(128).nullable().default(null),
  label: z.string().min(1).max(200),
})
export type FleetRequest = z.infer<typeof FleetRequestSchema>

export const FleetCheckRequestSchema = z.object({
  connectionIds: z.array(ConnectionIdSchema).min(1).max(500),
  concurrency: z.number().int().min(1).max(64).default(4),
  timeoutSeconds: z.number().int().min(1).max(3600).default(180),
})

export const FleetRunIdSchema = z.string().min(1).max(128)

/**
 * A saved set of servers.
 *
 * The renderer sends the ids it has ticked; the main process resolves them and
 * stores each member's current name alongside its id, so a list stays readable
 * after a connection is deleted.
 */
export const FleetListNameSchema = z.string().min(1).max(128).refine((name) => name.trim() === name, {
  message: 'A name cannot begin or end with a space.',
})

/**
 * Saving a command from the Fleet view.
 *
 * The same shape the run request takes, minus the servers and the password:
 * a saved command is the *settings*, and which servers to point them at is a
 * separate choice made at run time (or remembered as `targets`).
 */
export const FleetCommandSaveSchema = z.object({
  name: z.string().min(1).max(128).refine((value) => value.trim() === value, {
    message: 'A name cannot begin or end with a space.',
  }),
  description: z.string().max(500).default(''),
  script: z.string().min(1).max(256 * 1024),
  interpreter: z.enum(['sh', 'bash', 'raw']).default('sh'),
  sudo: z.boolean().default(false),
  workingDirectory: PathSchema.nullable().default(null),
  timeoutSeconds: z.number().int().min(1).max(86400).default(900),
  concurrency: z.number().int().min(1).max(64).default(4),
  onFailure: z.enum(['continue', 'stop']).default('continue'),
  /** Remembered so a saved command can carry the servers it is usually for. */
  targets: z.array(z.string().min(1).max(128)).max(500).default([]),
})

export const FleetListSaveSchema = z.object({
  name: FleetListNameSchema,
  description: z.string().max(500).default(''),
  connectionIds: z.array(ConnectionIdSchema).min(1).max(500),
})

export const FleetListRenameSchema = z.object({
  from: FleetListNameSchema,
  to: FleetListNameSchema,
})

/**
 * Sync one source path out to many fleet hosts at once.
 *
 * The renderer names the source (a saved connection + a path, or the local
 * machine) and the destination connections by id; the main process resolves
 * them, builds one server-to-server (or local-to-remote) transfer per
 * destination, and runs them with bounded concurrency. As with a normal
 * transfer, the renderer supplies a subset of options and never a raw rsync
 * command, a remote shell, or an rsync binary path — those come from the saved
 * connections. `delete` is intentionally NOT exposed here: a mirror that prunes
 * the destination is a per-host, previewed decision, not a fan-out default.
 */
export const FleetSyncRequestSchema = z.object({
  source: EndpointRefSchema,
  destinationConnectionIds: z.array(ConnectionIdSchema).min(1).max(500),
  /** Where it lands on each destination; defaults to the source path. */
  destinationPath: PathSchema,
  options: TransferOptionsSchema,
  concurrency: z.number().int().min(1).max(64).default(4),
})
export type FleetSyncRequest = z.infer<typeof FleetSyncRequestSchema>

export const FleetSyncIdSchema = z.string().min(1).max(128)

/**
 * Plugins.
 *
 * Plugin code runs in the main process, never here in the renderer's reach,
 * so these requests name a plugin and an action by id and the files by a
 * directory plus bare entry names -- the same rule every file operation
 * follows. A renderer cannot hand a plugin `../`, an absolute path of its own
 * choosing, or a remote path: the directory must be an absolute local one and
 * each name a single entry inside it.
 */
export const PluginIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'That is not a plugin id.')
export const PluginPartIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'That is not an action id.')

/** An absolute local directory: `/home/me/photos`, `C:\\Users\\me`, or `~/photos`. */
export const LocalDirectorySchema = PathSchema.refine(
  (path) => path.startsWith('/') || path.startsWith('~') || /^[A-Za-z]:[\\/]/.test(path),
  { message: 'A plugin works on an absolute local directory.' },
).refine((path) => !path.includes('\0'), { message: 'A path cannot contain NUL.' })

export const PluginSelectionSchema = z.object({
  dir: LocalDirectorySchema,
  names: z.array(EntryNameSchema).min(1).max(10000),
})

export const PluginActionRequestSchema = PluginSelectionSchema.extend({
  /** Chosen by the renderer, like a preview's, so events are never ahead of the id they belong to. */
  jobId: JobIdSchema,
  pluginId: PluginIdSchema,
  actionId: PluginPartIdSchema,
})
export type PluginActionRequest = z.infer<typeof PluginActionRequestSchema>

export const PluginTaskRequestSchema = z.object({
  jobId: JobIdSchema,
  pluginId: PluginIdSchema,
  taskId: PluginPartIdSchema,
})

/**
 * Settings the renderer may write. Only keys the plugin declared are
 * accepted (checked in the main process against the plugin's own list), and
 * a secret is write-only: it can be set or cleared, never read back.
 */
export const PluginSettingsSetSchema = z.object({
  pluginId: PluginIdSchema,
  values: z
    .record(z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/), z.union([z.string().max(4096), z.boolean(), z.null()]))
    .refine((values) => Object.keys(values).length <= 64, { message: 'Too many settings at once.' }),
})

/**
 * The Cleaner tab. The renderer names a target (`local` or a server name the
 * main process looks up) and, to apply, the id of a report the main process
 * produced plus item ids from it. It never sends a path: what is removed is
 * whatever the main process's own scan found, re-checked on the target.
 */
export const CleanerTargetSchema = z.string().regex(/^[A-Za-z0-9_.@:-]{1,128}$/, 'That is not a target name.')
export const CleanerCategorySchema = z.enum(['caches', 'docker', 'logs', 'build', 'partials'])

export const CleanerScanRequestSchema = z.object({
  jobId: JobIdSchema,
  target: CleanerTargetSchema,
  only: z.array(CleanerCategorySchema).max(5).default([]),
  idleDays: z.number().int().min(1).max(3650).optional(),
})
export type CleanerScanRequest = z.infer<typeof CleanerScanRequestSchema>

export const CleanerApplyRequestSchema = z.object({
  jobId: JobIdSchema,
  reportId: z.string().regex(/^[a-z0-9-]{1,64}$/),
  ids: z.array(z.string().min(1).max(8192)).min(1).max(50000),
})
export type CleanerApplyRequest = z.infer<typeof CleanerApplyRequestSchema>

/** Only http(s) may be handed to the system browser. */
export const ExternalUrlSchema = z.string().url().refine((value) => /^https?:\/\//i.test(value), {
  message: 'Only http and https URLs can be opened externally.',
})

export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: string }
