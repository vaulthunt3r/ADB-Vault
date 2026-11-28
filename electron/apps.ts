import type { SignatureDatabase } from './signature-database.js'
import { AppsCollector, sameAppsConnection } from './apps-collector.js'
import { emptyApps, type AppsSnapshot, type AppsLoadingMode, type AppsOptions } from './apps-protocol.js'
import type { BackendEvent, ConnectionSnapshot, DeviceRecord } from './contracts.js'
import { run, type Runner } from './process.js'
import { AppDetailsReader } from './app-details.js'
import { appBadgeEvidence, type AppDetails } from './app-details-protocol.js'
import type { PermissionSnapshot } from './app-permissions-protocol.js'
import type { AppActionTarget } from './app-actions-protocol.js'

interface DeviceCache {
  device: DeviceRecord; adb: string | null; profiles: Map<number, AppsSnapshot>; attempted: Set<number>
  selectedUserId?: number; initialAttempted: boolean
  info: Pick<AppsSnapshot, 'profiles' | 'currentUserId' | 'profilesError' | 'preloadErrors'>
}
interface Job {
  collector: AppsCollector; entry: DeviceCache; background: boolean; userId?: number
  kind?: 'device' | 'profile'; done: Promise<void>
}
// One read at a time, with independent session caches for each live device/profile.
// Only the coordinator publishes the selected device's inventory to the UI.
export class AppsService {
  state = emptyApps()
  private devices = new Map<string, DeviceCache>()
  private selectedDeviceId: string | null = null
  private preloadPaused = false
  private get entry() { return this.state.deviceId ? this.devices.get(this.state.deviceId) : undefined }
  private get cache() { return this.entry?.profiles || new Map<number, AppsSnapshot>() }
  private job?: Job
  private actionCollector?: AppsCollector
  private earlyAttempted: string | null = null
  private revision = 0
  private detailsReader: AppDetailsReader
  private badgeJob?: { reader: AppDetailsReader; serial: string; transportId?: string }
  get readingBadges() { return !!this.badgeJob }
  constructor(private helperDirectory: string, private adbPath: () => string | null, private connection: () => ConnectionSnapshot, private emit: (event: BackendEvent) => void, private runner: Runner = run, private database?: () => SignatureDatabase | undefined) {
    this.detailsReader = new AppDetailsReader(helperDirectory, adbPath, connection, () => this.state, details => { this.state = { ...this.state, details }; if (details?.status === 'ready' && details.data) this.rememberBadges(details.data); this.publish() }, runner, database)
  }
  private rememberBadges(data: AppDetails) {
    this.state = { ...this.state, badgeEvidence: { ...this.state.badgeEvidence, [data.packageName]: appBadgeEvidence(data) } }
    this.cacheBadges()
  }
  applyPermissions(target: AppActionTarget, permissions: PermissionSnapshot | null) {
    if (this.state.deviceId !== target.id || this.state.userId !== target.userId) return
    const details = this.state.details
    if (details?.packageName !== target.packageName || details.userId !== target.userId || !details.data) return
    this.state = { ...this.state, details: { ...details, collectedAt: new Date().toISOString(), data: { ...details.data, requestedPermissions: permissions?.requestedPermissions } } }
    this.publish()
  }
  private cacheBadges() {
    const saved = this.state.userId === null ? undefined : this.cache.get(this.state.userId)
    if (saved) this.cache.set(this.state.userId!, { ...saved, badgeEvidence: this.state.badgeEvidence, badgeRead: this.state.badgeRead })
  }
  cancelBadges() {
    if (!this.badgeJob) return
    const job = this.badgeJob; this.badgeJob = undefined; job.reader.clear()
    if (this.state.badgeRead) this.state = { ...this.state, badgeRead: { ...this.state.badgeRead, status: 'cancelled' } }
    this.cacheBadges(); this.publish()
  }
  async readBadges(id: string, userId: number) {
    this.validate(id, userId)
    if (this.readingBadges || this.state.status !== 'ready' || this.state.userId !== userId || this.state.deviceId !== id) throw new Error('Select a loaded profile before reading badges.')
    this.stopJob()
    const device = this.connection().devices.find(d => d.id === id)!
    let failed = false
    const reader = new AppDetailsReader(this.helperDirectory, this.adbPath, this.connection, () => this.state, details => {
      if (this.badgeJob !== job) return
      if (details?.status === 'ready' && details.data) this.rememberBadges(details.data)
      if (details?.status === 'error') failed = true
    }, this.runner, this.database)
    const job = { reader, serial: device.serial, transportId: device.transportId }; this.badgeJob = job
    const packages = this.state.apps.map(app => app.packageName)
    this.state = { ...this.state, badgeEvidence: {}, badgeRead: { status: 'running', completed: 0, total: packages.length, failed: 0 } }
    this.cacheBadges(); this.publish()
    try {
      for (const packageName of packages) {
        if (this.badgeJob !== job) return
        failed = false
        try { await reader.read(id, userId, packageName, false, false) } catch { failed = true }
        if (this.badgeJob !== job) return
        const progress = this.state.badgeRead!
        this.state = { ...this.state, badgeRead: { ...progress, completed: progress.completed + 1, failed: progress.failed + (failed ? 1 : 0) } }
        this.cacheBadges(); this.publish()
      }
      this.state = { ...this.state, badgeRead: { ...this.state.badgeRead!, status: 'complete' } }
      this.cacheBadges(); this.publish()
      this.emit({ type: 'activity', source: 'apps', device: device.serial, tone: this.state.badgeRead!.failed ? 'warning' : 'success', text: `Badge information: ${packages.length - this.state.badgeRead!.failed}/${packages.length} applications read for user ${userId}. Individual checks may be unavailable.` })
    } finally { if (this.badgeJob === job) { this.badgeJob = undefined; this.schedule() } }
  }
  inspect(id: string, userId: number, packageName: string, scan = false) { return this.detailsReader.read(id, userId, packageName, scan) }
  private publish() {
    const background = this.job?.background ? this.job : undefined
    this.state = { ...this.state, cachedUserIds: [...this.cache.keys()],
      preloadErrors: this.entry?.info.preloadErrors || this.state.preloadErrors,
      backgroundDeviceId: background?.entry.device.id ?? null,
      backgroundUserId: background ? background.collector.state.userId ?? background.userId ?? null : null }
    this.emit({ type: 'apps', apps: this.state })
  }
  private current(entry: DeviceCache, connection = this.connection()) {
    return this.devices.get(entry.device.id) === entry && entry.adb === this.adbPath()
      && sameAppsConnection(entry.device, connection.devices.find(d => d.id === entry.device.id))
  }
  private forDevice(device: DeviceRecord) {
    let entry = this.devices.get(device.id)
    if (!entry || !sameAppsConnection(entry.device, device) || entry.adb !== this.adbPath()) {
      entry = { device: { ...device }, adb: this.adbPath(), profiles: new Map(), attempted: new Set(), initialAttempted: false,
        info: { profiles: [], currentUserId: null, profilesError: null, preloadErrors: {} } }
      this.devices.set(device.id, entry)
    }
    return entry
  }
  private cached(entry: DeviceCache, userId = entry.selectedUserId ?? entry.info.currentUserId) {
    const saved = userId == null ? undefined : entry.profiles.get(userId)
    return saved ? { ...saved, ...entry.info, details: null, options: this.state.options, loadingMode: this.state.loadingMode } : undefined
  }
  private stopCollection() {
    const job = this.job; this.job = undefined
    if (job) {
      if (!this.cached(job.entry)) job.entry.initialAttempted = false
      if (job.userId !== undefined) job.entry.attempted.delete(job.userId)
    }
    job?.collector.cancel()
  }
  private stopJob() {
    this.cancelBadges()
    this.actionCollector?.cancel(); this.actionCollector = undefined
    this.stopCollection()
  }
  private syncConnection(connection: ConnectionSnapshot) {
    const active = connection.devices.find(d => d.id === connection.activeDeviceId && d.status === 'connected')
    let invalidated = false, stopped = false
    for (const [id, entry] of this.devices) if (!this.current(entry, connection)) {
      this.devices.delete(id)
      if (id === this.selectedDeviceId) invalidated = true
      if (this.job?.entry === entry) { this.stopCollection(); stopped = true }
    }
    if (this.badgeJob && (!active || active.serial !== this.badgeJob.serial || active.transportId !== this.badgeJob.transportId)) this.cancelBadges()
    const id = active?.id ?? null
    if (this.selectedDeviceId !== id || invalidated) {
      this.selectedDeviceId = id; this.earlyAttempted = null
      this.detailsReader.clear(); this.cancelBadges()
      this.actionCollector?.cancel(); this.actionCollector = undefined
      const entry = active ? this.forDevice(active) : undefined
      const saved = entry && this.cached(entry)
      if (this.job && this.job.entry !== entry && (!this.job.background || !this.state.options.preloadDevices || !saved)) this.stopCollection()
      // Reuse an in-progress preload when the user selects that device.
      const job = this.job
      if (job && entry && job.entry === entry && !saved && (entry.selectedUserId === undefined || job.userId === undefined || job.userId === entry.selectedUserId)) {
        job.background = false; job.kind = undefined
        this.state = { ...job.collector.state, options: this.state.options, loadingMode: this.state.loadingMode }
      } else this.state = saved || { ...emptyApps(), options: this.state.options, loadingMode: this.state.loadingMode }
      this.publish()
    } else if (stopped) this.publish()
  }
  connectionChanged(connection: ConnectionSnapshot) {
    this.syncConnection(connection)
    this.startEarly(connection)
    this.schedule()
  }
  private resetCaches() {
    for (const entry of this.devices.values()) {
      entry.profiles.clear(); entry.attempted.clear(); entry.initialAttempted = false
      entry.info.preloadErrors = {}
    }
  }
  private startEarly(connection = this.connection()) {
    const id = connection.activeDeviceId
    if (!this.state.options.early || !id || connection.busy || connection.scanning || this.job || this.earlyAttempted === id
      || !connection.devices.some(d => d.id === id && d.status === 'connected')) return
    this.earlyAttempted = id
    if (this.state.deviceId === id && this.state.status !== 'idle') return
    void this.refresh(id).catch(() => { /* Published once; scans must not retry failed collections. */ })
  }
  configureOptions(options: AppsOptions) {
    this.cancelBadges()
    if (!['icons', 'early', 'storage'].every(key => typeof options[key as keyof AppsOptions] === 'boolean')) throw new Error('Invalid Apps options.')
    if (options.root !== undefined && typeof options.root !== 'boolean') throw new Error('Invalid root option.')
    if (options.preloadDevices !== undefined && typeof options.preloadDevices !== 'boolean') throw new Error('Invalid device preload option.')
    const rootChanged = !!options.root !== !!this.state.options.root
    if (rootChanged) { this.detailsReader.clear(); this.detailsReader.resetRootAccess(); this.state = { ...this.state, badgeEvidence: {}, badgeRead: undefined } }
    const changed = options.icons !== this.state.options.icons || options.storage !== this.state.options.storage || rootChanged
    if (changed) { this.detailsReader.clear(); this.revision++; this.resetCaches(); if (this.job?.background) this.stopCollection() }
    if (!!options.preloadDevices !== !!this.state.options.preloadDevices) {
      this.preloadPaused = false
      for (const entry of this.devices.values()) entry.initialAttempted = false
      if (!options.preloadDevices && this.job?.background && this.job.entry.device.id !== this.selectedDeviceId) this.stopCollection()
    }
    this.state = { ...this.state, options: { ...options } }; this.publish()
    this.startEarly(); this.schedule()
  }
  configure(mode: AppsLoadingMode) {
    if (mode !== 'selected' && mode !== 'preload') throw new Error('Invalid Apps loading mode.')
    this.state = { ...this.state, loadingMode: mode }
    this.preloadPaused = false
    if (mode === 'selected' && this.job?.background && this.job.kind === 'profile') this.stopCollection()
    if (mode === 'preload') for (const entry of this.devices.values()) entry.attempted.clear()
    this.publish(); this.schedule()
  }
  cancel() {
    this.preloadPaused = true
    this.detailsReader.clear()
    const foreground = this.job && !this.job.background
    this.stopJob()
    if (foreground || this.state.status !== 'ready') this.state = { ...this.state, progress: null, apps: [], status: 'idle', error: null, collectedAt: null, message: 'Collection cancelled.' }
    this.publish()
  }
  private validate(deviceId: string, userId?: number) {
    if (userId !== undefined && (!Number.isInteger(userId) || userId < 0 || userId > 99999)) throw new Error('Invalid Android profile ID.')
    const c = this.connection()
    if (c.activeDeviceId !== deviceId || !c.devices.some(d => d.id === deviceId && d.status === 'connected')) throw new Error('Select a connected device before reading applications.')
    this.syncConnection(c)
    return this.forDevice(c.devices.find(d => d.id === deviceId)!)
  }
  async selectProfile(deviceId: string, userId: number) {
    this.cancelBadges()
    const entry = this.validate(deviceId, userId)
    this.detailsReader.clear()
    entry.selectedUserId = userId; this.preloadPaused = false
    const saved = this.cached(entry, userId)
    if (saved && entry.info.profiles.some(p => p.id === userId)) {
      if (this.job && !this.job.background) this.stopCollection()
      this.state = saved
      this.publish(); this.schedule(); return
    }
    if (this.job?.background && this.job.entry === entry && this.job.userId === userId) {
      const job = this.job; job.background = false; job.kind = undefined
      this.state = { ...job.collector.state, options: this.state.options, loadingMode: this.state.loadingMode }
      this.publish(); await job.done; return
    }
    if (this.job && !this.job.background) this.stopCollection()
    await this.refresh(deviceId, userId)
  }
  async refresh(deviceId: string, userId?: number) {
    const entry = this.validate(deviceId, userId)
    if (this.job && !this.job.background) throw new Error('Apps collection is already running.')
    this.detailsReader.clear()
    this.earlyAttempted = deviceId
    this.preloadPaused = false
    this.stopJob()
    const target = userId ?? entry.selectedUserId ?? this.state.userId ?? undefined
    if (target !== undefined) { entry.profiles.delete(target); entry.selectedUserId = target }
    await this.collect(entry, target, false)
  }
  async refreshAfterAction(deviceId: string, userId: number, packageName: string) {
    const entry = this.validate(deviceId, userId)
    if (this.state.deviceId !== deviceId || this.state.userId !== userId || this.state.status !== 'ready') throw new Error('Application context changed.')
    this.stopJob()
    // An APK update can affect that package in other Android profiles too.
    // Keep other devices, but invalidate this device's other profile inventories.
    for (const id of entry.profiles.keys()) if (id !== userId) entry.profiles.delete(id)
    entry.attempted.clear(); entry.info.preloadErrors = {}
    const device = this.connection().devices.find(d => d.id === deviceId)!
    const transport = device.transportId, serial = device.serial
    // This collector is private: its loading/progress events must never replace the visible inventory.
    const collector = new AppsCollector(this.helperDirectory, this.adbPath, this.connection, () => {}, this.runner)
    this.actionCollector = collector
    try {
      await collector.refresh(deviceId, userId, this.state.options, packageName)
      const current = this.connection().devices.find(d => d.id === deviceId && d.status === 'connected')
      if (this.actionCollector !== collector || !this.current(entry) || collector.state.status !== 'ready' || this.state.deviceId !== deviceId || this.state.userId !== userId || this.connection().activeDeviceId !== deviceId || !current || current.serial !== serial || current.transportId !== transport) throw new Error('Application context changed.')
      const updated = collector.state.apps[0]
      const removed = collector.state.removedApps?.[0]
      const badgeEvidence = { ...this.state.badgeEvidence }; delete badgeEvidence[packageName]
      this.state = { ...this.state, badgeEvidence, apps: this.state.apps.some(app => app.packageName === packageName) ? this.state.apps.flatMap(app => app.packageName === packageName ? updated ? [updated] : [] : [app]) : updated ? [...this.state.apps, updated] : this.state.apps }
      this.state.removedApps = [...(this.state.removedApps || []).filter(app => app.packageName !== packageName), ...(removed ? [removed] : [])]
      if (this.state.details?.packageName === packageName) this.detailsReader.clear()
      entry.profiles.set(userId, { ...this.state, details: null })
      this.publish()
    } catch (error) {
      // Retain the current table on failure, but do not reuse an outdated profile cache later.
      entry.profiles.delete(userId)
      throw error
    } finally {
      if (this.actionCollector === collector) { this.actionCollector = undefined; this.publish(); this.schedule() }
    }
  }
  private schedule() {
    if (this.preloadPaused || this.job || this.actionCollector || this.badgeJob || this.state.status !== 'ready' || !this.entry || !this.current(this.entry)) return
    const connection = this.connection()
    if (connection.busy || connection.activeDeviceId !== this.state.deviceId) return
    const active = this.entry
    const others = this.state.options.preloadDevices ? connection.devices.filter(d => d.status === 'connected' && d.id !== active.device.id).map(d => this.forDevice(d)) : []
    // Prepare one usable profile on each device before preloading extra profiles.
    const nextDevice = others.find(entry => !this.cached(entry) && !entry.initialAttempted)
    if (nextDevice) {
      nextDevice.initialAttempted = true
      void this.collect(nextDevice, nextDevice.selectedUserId ?? nextDevice.info.currentUserId ?? undefined, true, 'device').catch(() => {})
      return
    }
    if (this.state.loadingMode !== 'preload') return
    for (const entry of [active, ...others]) {
      const next = entry.info.profiles.find(p => p.id !== entry.selectedUserId && !entry.profiles.has(p.id) && !entry.attempted.has(p.id))
      if (!next) continue
      entry.attempted.add(next.id)
      void this.collect(entry, next.id, true, 'profile').catch(() => {})
      return
    }
  }
  private collect(entry: DeviceCache, userId: number | undefined, background: boolean, kind?: Job['kind']) {
    const revision = this.revision, options = { ...this.state.options }
    const deviceId = entry.device.id
    const collector = new AppsCollector(this.helperDirectory, this.adbPath, this.connection, event => {
      if (this.job !== job || !this.current(entry)) return
      if (event.type !== 'apps') { this.emit(event); return }
      // Background progress must not resend the selected inventory and all its
      // icons over IPC for every chunk. Publish only queue/profile transitions.
      if (job.background && this.state.backgroundUserId === (event.apps.userId ?? job.userId ?? null)) return
      if (!job.background) {
        if (event.apps.userId !== null) entry.selectedUserId = event.apps.userId
        this.state = { ...event.apps, options: this.state.options, loadingMode: this.state.loadingMode, preloadErrors: entry.info.preloadErrors }
      }
      this.publish()
    }, this.runner, background)
    // A background device must never inherit another device's selected user/list.
    collector.state = { ...emptyApps(), ...entry.info, deviceId, userId: userId ?? entry.selectedUserId ?? null }
    const job: Job = { collector, entry, background, userId, kind, done: Promise.resolve() }
    this.job = job; this.publish()
    job.done = (async () => {
      try {
        await collector.refresh(deviceId, userId, options)
        if (this.job !== job || !this.current(entry) || collector.state.status !== 'ready' || collector.state.userId === null) return
        const result = collector.state
        for (const id of entry.profiles.keys()) if (!result.profiles.some(p => p.id === id)) entry.profiles.delete(id)
        if (revision === this.revision) entry.profiles.set(result.userId!, { ...result, details: null })
        const errors = { ...entry.info.preloadErrors }; delete errors[result.userId!]
        entry.info = { profiles: result.profiles, currentUserId: result.currentUserId, profilesError: result.profilesError, preloadErrors: errors }
        if (!job.background || entry.selectedUserId === undefined || !result.profiles.some(p => p.id === entry.selectedUserId)) entry.selectedUserId = result.userId!
        entry.initialAttempted = true
        if (this.state.deviceId === deviceId) this.state = { ...this.state, ...entry.info }
      } catch (error) {
        if (this.job !== job || !this.current(entry)) return
        if (job.background) {
          const message = error instanceof Error ? error.message : String(error)
          const failedUser = collector.state.userId ?? userId
          if (failedUser != null) entry.info.preloadErrors = { ...entry.info.preloadErrors, [failedUser]: message }
          this.emit({ type: 'activity', source: 'apps', device: entry.device.serial,
            text: `${entry.device.name || entry.device.serial}: ${failedUser == null ? 'Application' : `Profile ${failedUser}`} preload failed: ${message}`, tone: 'warning' })
        } else {
          if (userId !== undefined) entry.profiles.delete(userId)
          throw error
        }
      } finally {
        if (this.job === job) { this.job = undefined; this.publish(); this.schedule() }
      }
    })()
    return job.done
  }
}
