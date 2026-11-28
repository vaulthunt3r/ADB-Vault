import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { AppsService } from '../dist-electron/apps.js'
import { defaultAppsOptions } from '../dist-electron/apps-protocol.js'

const manifest = JSON.parse(await readFile('android-helper/dist/helper-manifest.json', 'utf8'))
const ok = stdout => ({ stdout, stderr: '', code: 0 })
const phone = (id, transportId, currentUserId = 0) => ({ id, name: id, serial: `serial-${id}`, transportId, hardwareId: id,
  status: 'connected', method: 'USB', lastSeen: '2026-11-28T12:00:00Z', currentUserId })
const inventory = (device, userId, version = 1) => [
  { type: 'header', protocolVersion: 1, helperVersion: '0.1.0', userId, sdk: 36, locale: 'en-US', iconSize: 96, total: 1 },
  { type: 'app', packageName: 'org.example.app', label: `${device.id}/${userId}/v${version}`, versionName: String(version), versionCode: version,
    uid: userId * 100000 + 10123, userId, enabled: true, system: false, updatedSystemApp: false, sourceDir: '/data/app/example/base.apk',
    firstInstallTime: 123, lastUpdateTime: version, targetSdk: 35, minSdk: 26, debuggable: false, suspended: false, stopped: false, enabledState: 0, installer: null, iconPng: null },
  { type: 'complete', count: 1, elapsedMs: 5, warnings: 0 },
].map(v => JSON.stringify(v)).join('\n')
async function waitFor(predicate) {
  for (let i = 0; i < 300; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)) }
  assert.fail('Timed out waiting for the device preload queue')
}
function gate() {
  let release
  return { promise: new Promise(resolve => { release = resolve }), release: () => release() }
}
function fixture({ devices = [phone('A', '1'), phone('B', '2')], helper } = {}) {
  let connection = { activeDeviceId: devices[0].id, devices, busy: false, scanning: false }
  const targets = new Map(devices.map(d => [d.transportId, d])), calls = [], reads = [], events = [], versions = new Map()
  let activeHelpers = 0, maxHelpers = 0
  const runner = async (_file, args, _timeout, _input, _env, options) => {
    calls.push(args)
    assert.equal(args[0], '-t', 'every read must address its captured transport explicitly')
    const device = targets.get(args[1]); assert.ok(device, 'unknown transport')
    const command = args.slice(2).join(' ')
    if (command.includes('ro.build.version.sdk')) return ok('36')
    if (command.includes('get-current-user')) return ok(String(device.currentUserId))
    if (command === 'shell pm list users') return ok('Users:\n UserInfo{0:Owner:c13} running\n UserInfo{10:Work:30} running')
    if (command.includes('if [ -f')) return ok(`${manifest.sha256}  manager-server.jar`)
    if (command.includes('app_process')) {
      const userId = Number(command.split(' ').at(-1)); reads.push({ id: device.id, userId, command })
      activeHelpers++; maxHelpers = Math.max(maxHelpers, activeHelpers)
      try {
        const value = await helper?.({ device, userId, options, reads, command })
        return value || ok(inventory(device, userId, versions.get(`${device.id}/${userId}`) || 1))
      } finally { activeHelpers-- }
    }
    assert.fail(`Unexpected command: ${command}`)
  }
  const service = new AppsService(path.resolve('android-helper/dist'), () => 'adb.exe', () => connection, event => events.push(event), runner)
  function update(patch) {
    connection = { ...connection, ...patch }
    for (const device of connection.devices) targets.set(device.transportId, device)
    service.connectionChanged(connection)
  }
  return { service, calls, reads, events, versions, update, select: id => update({ activeDeviceId: id }),
    connection: () => connection, maxHelpers: () => maxHelpers,
    preload: enabled => service.configureOptions({ ...service.state.options, preloadDevices: enabled }) }
}

test('device and profile caches restore the last selected profile without any ADB requests', async () => {
  const f = fixture()
  await f.service.refresh('A', 0); await f.service.selectProfile('A', 10)
  f.select('B'); await f.service.refresh('B', 0); await f.service.selectProfile('B', 10)
  const count = f.calls.length
  f.select('A')
  assert.equal(f.service.state.deviceId, 'A'); assert.equal(f.service.state.userId, 10)
  assert.equal(f.service.state.apps[0].label, 'A/10/v1')
  await f.service.selectProfile('A', 0)
  assert.equal(f.service.state.apps[0].label, 'A/0/v1')
  f.select('B'); assert.equal(f.service.state.apps[0].label, 'B/10/v1')
  f.select('A'); assert.equal(f.service.state.apps[0].label, 'A/0/v1')
  assert.equal(f.calls.length, count)
  assert.deepEqual(f.service.state.cachedUserIds, [0, 10])
})

test('disconnecting an inactive device clears only its caches; reconnect requires a new read', async () => {
  const f = fixture()
  await f.service.refresh('A'); f.select('B'); await f.service.refresh('B'); f.select('A')
  f.update({ devices: f.connection().devices.map(d => d.id === 'B' ? { ...d, status: 'disconnected' } : d) })
  const count = f.calls.length
  f.select('A'); assert.equal(f.service.state.apps[0].label, 'A/0/v1'); assert.equal(f.calls.length, count)
  f.versions.set('B/0', 2)
  f.update({ devices: f.connection().devices.map(d => d.id === 'B' ? { ...d, status: 'connected', transportId: '22' } : d) })
  f.select('B'); assert.equal(f.service.state.status, 'idle')
  await f.service.refresh('B'); assert.equal(f.service.state.apps[0].label, 'B/0/v2')
  assert.equal(f.calls.length, count + 5)
  f.select('A'); assert.equal(f.calls.length, count + 5)
})

test('a transport or identity replacement invalidates the cached device even without an offline event', async () => {
  for (const change of [{ transportId: '33' }, { serial: 'replacement' }, { hardwareId: 'replacement' }]) {
    const f = fixture(); await f.service.refresh('A')
    f.versions.set('A/0', 2)
    f.update({ devices: f.connection().devices.map(d => d.id === 'A' ? { ...d, ...change } : d) })
    assert.equal(f.service.state.status, 'idle')
    await f.service.refresh('A'); assert.equal(f.service.state.apps[0].label, 'A/0/v2')
  }
})

test('other devices remain untouched by default and enabling preload waits for the selected inventory', async () => {
  const f = fixture()
  assert.equal(defaultAppsOptions().preloadDevices, false)
  f.preload(true); assert.equal(f.calls.length, 0)
  f.preload(false); await f.service.refresh('A')
  for (let i = 0; i < 4; i++) f.update({ scanning: !!(i % 2) })
  assert.deepEqual(f.reads.map(r => r.id), ['A'])
  f.preload(true)
  await waitFor(() => f.reads.length === 2 && f.service.state.backgroundDeviceId === null)
  assert.equal(f.service.state.deviceId, 'A'); assert.equal(f.connection().activeDeviceId, 'A')
  const count = f.calls.length
  f.select('B'); assert.equal(f.service.state.apps[0].label, 'B/0/v1'); assert.equal(f.calls.length, count)
})

test('background device progress never replaces the foreground inventory or its profile cache', async () => {
  const pending = gate()
  const f = fixture({ devices: [phone('A', '1'), phone('B', '2', 10)], helper: async ({ device, userId, options }) => {
    if (device.id !== 'B') return
    const lines = inventory(device, userId).split('\n')
    options.onStdout(lines.slice(0, 2).join('\n') + '\n')
    await pending.promise
  } })
  f.preload(true); await f.service.refresh('A')
  await waitFor(() => f.reads.length === 2 && f.service.state.backgroundUserId === 10)
  assert.equal(f.connection().activeDeviceId, 'A')
  assert.equal(f.service.state.deviceId, 'A'); assert.equal(f.service.state.status, 'ready')
  assert.equal(f.service.state.apps[0].label, 'A/0/v1')
  assert.deepEqual(f.service.state.cachedUserIds, [0])
  assert.equal(f.service.state.backgroundDeviceId, 'B'); assert.equal(f.service.state.backgroundUserId, 10)
  pending.release(); await waitFor(() => f.service.state.backgroundDeviceId === null)
  assert.equal(f.events.filter(e => e.type === 'apps').every(e => e.apps.deviceId !== 'B'), true)
  const count = f.calls.length
  f.select('B'); assert.equal(f.service.state.userId, 10); assert.equal(f.service.state.apps[0].label, 'B/10/v1')
  assert.equal(f.calls.length, count)
})

test('preload prepares each device before extra profiles and runs only one collection at a time', async () => {
  const f = fixture()
  f.preload(true); f.service.configure('preload'); await f.service.refresh('A', 0)
  await waitFor(() => f.reads.length === 4 && f.service.state.backgroundDeviceId === null)
  assert.deepEqual(f.reads.map(r => `${r.id}/${r.userId}`), ['A/0', 'B/0', 'A/10', 'B/10'])
  assert.equal(f.maxHelpers(), 1)
  const count = f.calls.length
  for (const id of ['B', 'A']) { f.select(id); await f.service.selectProfile(id, 10); assert.equal(f.service.state.apps[0].label, `${id}/10/v1`) }
  assert.equal(f.calls.length, count)
})

test('selecting the device being preloaded promotes that same read instead of restarting it', async () => {
  const pending = gate()
  const f = fixture({ helper: async ({ device }) => { if (device.id === 'B') await pending.promise } })
  f.preload(true); await f.service.refresh('A'); await waitFor(() => f.reads.length === 2)
  const count = f.calls.length
  f.select('B')
  assert.equal(f.service.state.status, 'loading'); assert.equal(f.service.state.deviceId, 'B')
  assert.equal(f.service.state.backgroundDeviceId, null); assert.equal(f.calls.length, count)
  f.preload(false) // Turning background work off must not cancel the promoted foreground read.
  pending.release(); await waitFor(() => f.service.state.status === 'ready')
  assert.equal(f.service.state.apps[0].label, 'B/0/v1')
  assert.equal(f.reads.filter(r => r.id === 'B').length, 1)
  f.select('A'); assert.equal(f.service.state.apps[0].label, 'A/0/v1')
})

test('choosing a third device preempts background work and resumes the interrupted device later', async () => {
  let firstB = true, aborted = false
  const f = fixture({ devices: [phone('A', '1'), phone('B', '2'), phone('C', '3')], helper: ({ device, options }) => {
    if (device.id !== 'B' || !firstB) return
    firstB = false
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => { aborted = true; reject(new Error('cancelled')) }, { once: true }))
  } })
  f.preload(true); await f.service.refresh('A'); await waitFor(() => !firstB)
  f.select('C'); await f.service.refresh('C')
  assert.equal(aborted, true); assert.equal(f.service.state.apps[0].label, 'C/0/v1')
  await waitFor(() => f.reads.length === 4 && f.service.state.backgroundDeviceId === null)
  assert.deepEqual(f.reads.map(r => r.id), ['A', 'B', 'C', 'B'])
  assert.equal(f.maxHelpers(), 1)
  const count = f.calls.length
  f.select('B'); assert.equal(f.service.state.apps[0].label, 'B/0/v1'); assert.equal(f.calls.length, count)
})

test('returning to a cached device resumes a previously promoted but unfinished preload', async () => {
  let firstB = true, aborted = false
  const f = fixture({ helper: ({ device, options }) => {
    if (device.id !== 'B' || !firstB) return
    firstB = false
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => { aborted = true; reject(new Error('cancelled')) }, { once: true }))
  } })
  f.preload(true); await f.service.refresh('A'); await waitFor(() => !firstB)
  f.select('B'); assert.equal(f.service.state.status, 'loading')
  f.select('A'); assert.equal(f.service.state.status, 'ready'); assert.equal(aborted, true)
  await waitFor(() => f.reads.length === 3 && f.service.state.backgroundDeviceId === null)
  const count = f.calls.length
  f.select('B'); assert.equal(f.service.state.apps[0].label, 'B/0/v1'); assert.equal(f.calls.length, count)
})

test('a newly connected device is preloaded without rereading the active device', async () => {
  const f = fixture({ devices: [phone('A', '1')] })
  f.preload(true); await f.service.refresh('A')
  f.update({ devices: [...f.connection().devices, phone('B', '2')] })
  await waitFor(() => f.reads.length === 2 && f.service.state.backgroundDeviceId === null)
  assert.deepEqual(f.reads.map(r => r.id), ['A', 'B'])
  assert.equal(f.service.state.deviceId, 'A')
  f.select('B'); assert.equal(f.service.state.status, 'ready')
})

test('disabling device preload and cancelling the queue preserve completed lists without poll retries', async () => {
  for (const stop of ['setting', 'cancel']) {
    let aborted = false
    const f = fixture({ helper: ({ device, options }) => device.id === 'B'
      ? new Promise((_, reject) => options.signal.addEventListener('abort', () => { aborted = true; reject(new Error('cancelled')) }, { once: true })) : undefined })
    f.preload(true); await f.service.refresh('A'); await waitFor(() => f.reads.length === 2)
    if (stop === 'setting') f.preload(false); else f.service.cancel()
    await waitFor(() => aborted)
    const count = f.calls.length
    for (let i = 0; i < 5; i++) f.update({ scanning: !!(i % 2) })
    assert.equal(f.calls.length, count)
    assert.equal(f.service.state.status, 'ready'); assert.equal(f.service.state.apps[0].label, 'A/0/v1')
    assert.equal(f.service.state.backgroundDeviceId, null)
  }
})

test('a background device failure is attempted once and selecting it permits a foreground retry', async () => {
  let fail = true
  const f = fixture({ helper: ({ device }) => { if (device.id === 'B' && fail) throw new Error('Device access denied') } })
  f.preload(true); await f.service.refresh('A')
  await waitFor(() => f.reads.length === 2 && f.service.state.backgroundDeviceId === null)
  assert.equal(f.service.state.status, 'ready'); assert.equal(f.service.state.error, null)
  const failure = f.events.find(e => e.type === 'activity' && /preload failed/.test(e.text))
  assert.equal(failure.device, 'serial-B'); assert.equal(failure.source, 'apps')
  for (let i = 0; i < 5; i++) f.update({ scanning: false })
  assert.equal(f.reads.length, 2)
  fail = false; f.select('B'); await f.service.refresh('B')
  assert.equal(f.service.state.apps[0].label, 'B/0/v1'); assert.equal(f.reads.length, 3)
})

test('a late background response cannot populate the cache after disconnection or transport replacement', async () => {
  const pending = gate(); let first = true
  const f = fixture({ helper: async ({ device, userId }) => {
    if (device.id !== 'B' || !first) return
    first = false; await pending.promise // deliberately ignore abort to model a late response
    return ok(inventory(device, userId, 99))
  } })
  f.preload(true); await f.service.refresh('A'); await waitFor(() => !first)
  f.update({ devices: f.connection().devices.map(d => d.id === 'B' ? { ...d, status: 'disconnected' } : d) })
  f.preload(false)
  pending.release(); await new Promise(resolve => setTimeout(resolve, 20))
  f.update({ devices: f.connection().devices.map(d => d.id === 'B' ? { ...d, status: 'connected', transportId: '23' } : d) })
  f.select('B'); assert.equal(f.service.state.status, 'idle')
  await f.service.refresh('B'); assert.equal(f.service.state.apps[0].label, 'B/0/v1')
  assert.ok(!f.events.some(e => e.type === 'apps' && e.apps.apps.some(a => a.versionCode === 99)))
})

test('collection option changes invalidate all device caches without rereading the visible list', async () => {
  const f = fixture(); await f.service.refresh('A'); f.select('B'); await f.service.refresh('B'); f.select('A')
  const count = f.calls.length
  f.service.configureOptions({ ...f.service.state.options, icons: false, storage: true })
  assert.equal(f.calls.length, count); assert.equal(f.service.state.status, 'ready')
  f.select('B'); assert.equal(f.service.state.status, 'idle'); await f.service.refresh('B')
  assert.match(f.reads.at(-1).command, /--no-icons --storage 0$/)
  f.select('A'); assert.equal(f.service.state.status, 'idle')
})

test('package updates refresh their cache and invalidate other profiles on only that device', async () => {
  const f = fixture(); await f.service.refresh('A'); await f.service.selectProfile('A', 10)
  f.select('B'); await f.service.refresh('B'); f.select('A'); await f.service.selectProfile('A', 0)
  f.versions.set('A/0', 2); f.versions.set('A/10', 2)
  await f.service.refreshAfterAction('A', 0, 'org.example.app')
  assert.match(f.reads.at(-1).command, /--package org\.example\.app 0$/)
  assert.deepEqual(f.service.state.cachedUserIds, [0])
  const count = f.calls.length
  f.select('B'); assert.equal(f.service.state.apps[0].label, 'B/0/v1'); assert.equal(f.calls.length, count)
  f.select('A'); assert.equal(f.service.state.apps[0].label, 'A/0/v2'); assert.equal(f.calls.length, count)
  await f.service.selectProfile('A', 10)
  assert.equal(f.service.state.apps[0].label, 'A/10/v2'); assert.equal(f.calls.length, count + 5)
})
