import { contextBridge, ipcRenderer } from 'electron'
import { IPC, type IpcResult } from '../shared/contract.js'

/**
 * The entire surface the renderer can see.
 *
 * Named operations only. No `invoke(channel, args)` escape hatch, because that
 * would make the allowlist advisory rather than actual.
 */
function call<T>(channel: string, payload?: unknown): Promise<IpcResult<T>> {
  return ipcRenderer.invoke(channel, payload)
}

const api = {
  connections: {
    list: () => call(IPC.connectionsList),
    save: (input: unknown) => call(IPC.connectionsSave, input),
    remove: (id: string) => call(IPC.connectionsRemove, { id }),
    test: (id: string) => call(IPC.connectionsTest, { id }),
    importSshConfig: (path?: string) => call(IPC.connectionsImport, path ? { path } : {}),
    sshConfigHosts: () => call(IPC.connectionsSshConfig),
  },
  fs: {
    homeLocal: () => call<string>(IPC.fsHomeLocal),
    listLocal: (path: string) => call(IPC.fsListLocal, { path }),
    listRemote: (connectionId: string, path: string) => call(IPC.fsListRemote, { connectionId, path }),
    // Mutations name an entry inside a directory; the main process joins them.
    mkdir: (directory: string, name: string, connectionId?: string) =>
      call<boolean>(connectionId ? IPC.fsMkdirRemote : IPC.fsMkdirLocal, { connectionId, directory, name }),
    createFile: (directory: string, name: string, connectionId?: string) =>
      call<boolean>(connectionId ? IPC.fsCreateFileRemote : IPC.fsCreateFileLocal, { connectionId, directory, name }),
    rename: (directory: string, from: string, to: string, connectionId?: string) =>
      call<boolean>(connectionId ? IPC.fsRenameRemote : IPC.fsRenameLocal, { connectionId, directory, from, to }),
    handlers: (paths: string[]) => call(IPC.fsHandlers, { paths }),
    openWith: (paths: string[], handlerId: string | null = null) =>
      call<boolean>(IPC.fsOpenWith, { paths, handlerId }),
    openSeries: (seriesId: string, paths: string[], handlerId: string | null = null) =>
      call<boolean>(IPC.fsOpenSeries, { seriesId, paths, handlerId }),
    advanceSeries: (seriesId: string) => call<boolean>(IPC.fsOpenSeriesAdvance, { seriesId }),
    stopSeries: (seriesId: string) => call<boolean>(IPC.fsOpenSeriesStop, { seriesId }),
    remove: (directory: string, name: string, isDirectory: boolean, connectionId?: string) =>
      call<boolean>(connectionId ? IPC.fsDeleteRemote : IPC.fsDeleteLocal, {
        connectionId,
        directory,
        name,
        isDirectory,
      }),
  },
  transfers: {
    preview: (request: unknown) => call(IPC.transfersPreview, request),
    cancelPreview: (previewId: string) => call<boolean>(IPC.transfersPreviewCancel, { previewId }),
    start: (request: unknown) => call(IPC.transfersStart, request),
    cancel: (jobId: string) => call(IPC.transfersCancel, { jobId }),
    list: (limit = 50) => call(IPC.transfersList, { limit }),
  },
  profiles: {
    list: () => call(IPC.profilesList),
    save: (input: unknown) => call(IPC.profilesSave, input),
    remove: (id: string) => call<boolean>(IPC.profilesRemove, { id }),
  },
  fleet: {
    servers: () => call(IPC.fleetServers),
    syncSource: (from?: string) => call(IPC.fleetSource, from ? { from } : undefined),
    commands: () => call(IPC.fleetCommands),
    preview: (request: unknown) => call(IPC.fleetPreview, request),
    start: (request: unknown) => call(IPC.fleetStart, request),
    cancel: (runId: string) => call<boolean>(IPC.fleetCancel, { runId }),
    check: (connectionIds: string[], concurrency = 4, timeoutSeconds = 180) =>
      call(IPC.fleetCheck, { connectionIds, concurrency, timeoutSeconds }),
    sync: (request: unknown) => call(IPC.fleetSync, request),
    cancelSync: (syncId: string) => call<boolean>(IPC.fleetSyncCancel, { syncId }),
    runs: (limit = 25) => call(IPC.fleetRuns, { limit }),
    saveCommand: (input: unknown) => call(IPC.fleetCommandSave, input),
    removeCommand: (name: string) => call<boolean>(IPC.fleetCommandRemove, { name }),
    lists: () => call(IPC.fleetLists),
    saveList: (name: string, connectionIds: string[], description = '') =>
      call(IPC.fleetListSave, { name, connectionIds, description }),
    renameList: (from: string, to: string) => call(IPC.fleetListRename, { from, to }),
    removeList: (name: string) => call<boolean>(IPC.fleetListRemove, { name }),
    runDetail: (runId: string) => call(IPC.fleetRunDetail, { runId }),
  },
  shell: {
    openExternal: (url: string) => call(IPC.shellOpenExternal, { url }),
  },
  // Plugin code runs in the main process; these only name what to run.
  plugins: {
    list: () => call(IPC.pluginsList),
    actionsFor: (dir: string, names: string[]) => call(IPC.pluginsActionsFor, { dir, names }),
    runAction: (jobId: string, pluginId: string, actionId: string, dir: string, names: string[]) =>
      call(IPC.pluginsRunAction, { jobId, pluginId, actionId, dir, names }),
    runTask: (jobId: string, pluginId: string, taskId: string) => call(IPC.pluginsRunTask, { jobId, pluginId, taskId }),
    cancel: (jobId: string) => call<boolean>(IPC.pluginsCancel, { jobId }),
    getSettings: (pluginId: string) => call(IPC.pluginsGetSettings, { pluginId }),
    setSettings: (pluginId: string, values: Record<string, string | boolean | null>) =>
      call<boolean>(IPC.pluginsSetSettings, { pluginId, values }),
    setEnabled: (pluginId: string, enabled: boolean) => call<boolean>(IPC.pluginsSetEnabled, { pluginId, enabled }),
  },
  // The Cleaner tab: targets by name, applies by report id + item ids. Never a path.
  cleaner: {
    targets: () => call(IPC.cleanerTargets),
    scan: (jobId: string, target: string, only: string[] = [], idleDays?: number) =>
      call(IPC.cleanerScan, { jobId, target, only, ...(idleDays ? { idleDays } : {}) }),
    apply: (jobId: string, reportId: string, ids: string[]) => call(IPC.cleanerApply, { jobId, reportId, ids }),
    cancel: (jobId: string) => call<boolean>(IPC.cleanerCancel, { jobId }),
  },
  events: {
    /**
     * Returns an unsubscribe function. The listener is wrapped so the
     * renderer never receives Electron's IpcRendererEvent, which carries a
     * `sender` that would widen this surface considerably.
     */
    onTransfer(listener: (payload: { jobId: string; event: unknown }) => void): () => void {
      const wrapped = (_event: unknown, payload: { jobId: string; event: unknown }) => listener(payload)
      ipcRenderer.on(IPC.eventTransfer, wrapped)
      return () => ipcRenderer.off(IPC.eventTransfer, wrapped)
    },
    onFleet(listener: (payload: { runId: string; event: unknown }) => void): () => void {
      const wrapped = (_event: unknown, payload: { runId: string; event: unknown }) => listener(payload)
      ipcRenderer.on(IPC.eventFleet, wrapped)
      return () => ipcRenderer.off(IPC.eventFleet, wrapped)
    },
    onFleetSync(listener: (payload: { syncId: string; connectionId: string | null; event: unknown }) => void): () => void {
      const wrapped = (_event: unknown, payload: { syncId: string; connectionId: string | null; event: unknown }) =>
        listener(payload)
      ipcRenderer.on(IPC.eventFleetSync, wrapped)
      return () => ipcRenderer.off(IPC.eventFleetSync, wrapped)
    },
    onOpenSeries(listener: (payload: { seriesId: string; event: unknown }) => void): () => void {
      const wrapped = (_event: unknown, payload: { seriesId: string; event: unknown }) => listener(payload)
      ipcRenderer.on(IPC.eventOpenSeries, wrapped)
      return () => ipcRenderer.off(IPC.eventOpenSeries, wrapped)
    },
    onPluginProgress(listener: (payload: { jobId: string; event: unknown }) => void): () => void {
      const wrapped = (_event: unknown, payload: { jobId: string; event: unknown }) => listener(payload)
      ipcRenderer.on(IPC.eventPlugin, wrapped)
      return () => ipcRenderer.off(IPC.eventPlugin, wrapped)
    },
    onPreview(listener: (payload: { previewId: string; progress: unknown }) => void): () => void {
      const wrapped = (_event: unknown, payload: { previewId: string; progress: unknown }) => listener(payload)
      ipcRenderer.on(IPC.eventPreview, wrapped)
      return () => ipcRenderer.off(IPC.eventPreview, wrapped)
    },
  },
}

contextBridge.exposeInMainWorld('diskpush', api)

export type DiskPushApi = typeof api
