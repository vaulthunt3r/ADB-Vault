import test from 'node:test'
import assert from 'node:assert/strict'
import { ConnectionService } from '../dist-electron/connections.js'

const ok = stdout => ({ stdout, stderr: '', code: 0 })
const storage = () => ({ data: { known: [] }, save: async () => {} })
const tick = () => new Promise(resolve => setImmediate(resolve))
const properties = model => `[ro.product.model]: [${model}]\n[ro.build.version.release]: [16]`

test('stable verified Wi-Fi aliases do not add property reads to subsequent polls', async () => {
  const calls = [], service = new ConnectionService(storage(), () => 'adb.exe', () => {}, async (_file, args) => {
    calls.push(args)
    if (args[0] === 'devices') return ok('192.168.1.2:4000 device model:Phone transport_id:2\nadb-phone._adb-tls-connect._tcp device model:Phone transport_id:3')
    return ok(args.includes('ro.serialno') ? 'PHONE1' : args.includes('ro.build.version.release') ? '16' : '')
  })
  await service.scan(); const first = calls.filter(a => a.includes('getprop')).length
  await service.scan(); await service.scan()
  assert.equal(calls.filter(a => a.includes('getprop')).length, first)
  assert.equal(service.state.devices.length, 1)
})

for (const failed of [false, true]) test(`firmware ${failed ? 'failure' : 'result'} from an old connected transport cannot populate its replacement`, async () => {
  let transport = '2', release
  const calls = [], service = new ConnectionService(storage(), () => 'adb.exe', () => {}, async (_file, args) => {
    calls.push(args)
    if (args[0] === 'devices') return ok(`USB1 device model:Phone transport_id:${transport}`)
    if (args.at(-1) === 'getprop') return new Promise(resolve => { release = () => resolve(failed ? { stdout: '', stderr: 'Old transport failed', code: 1 } : ok(properties('Old phone'))) })
    return ok(args.includes('ro.build.version.release') ? '16' : '')
  })
  await service.scan()
  const reading = service.inspect('USB1'); await tick()
  try {
    await service.scan()
    assert.equal(service.state.devices[0].info.status, 'loading', 'ordinary polls retain the in-flight read')
    transport = '3'; await service.scan()
    assert.equal(service.state.devices[0].info, undefined, 'new transport needs fresh firmware data')
    assert.deepEqual(calls.find(a => a.at(-1) === 'getprop').slice(0, 2), ['-t', '2'])
  } finally { release(); await reading }
  assert.equal(service.state.devices[0].info, undefined)
})

test('firmware reads requested during reconnection wait for the old read and inspect the new transport once', async () => {
  let transport = '2', release
  const reads = [], service = new ConnectionService(storage(), () => 'adb.exe', () => {}, async (_file, args) => {
    if (args[0] === 'devices') return ok(`USB1 device model:Phone transport_id:${transport}`)
    if (args.at(-1) === 'getprop') {
      reads.push(args)
      if (reads.length === 1) return new Promise(resolve => { release = () => resolve(ok(properties('Old phone'))) })
      return ok(properties('Current phone'))
    }
    return ok('16')
  })
  await service.scan()
  const old = service.inspect('USB1'); await tick()
  transport = '3'; await service.scan()
  const next = service.inspect('USB1'), duplicate = service.inspect('USB1')
  release(); await Promise.all([old, next, duplicate])
  assert.equal(reads.length, 2)
  assert.deepEqual(reads[1].slice(0, 2), ['-t', '3'])
  assert.equal(service.state.devices[0].info.fields.model, 'Current phone')
})

for (const action of ['cancel', 'stop']) test(`QR ${action} invalidates a pending creation and clears the published payload`, async () => {
  let release, hold = false
  const service = new ConnectionService(storage(), () => 'adb.exe', () => {}, async () => hold ? new Promise(resolve => { release = () => resolve(ok('')) }) : ok(''))
  await service.newQr()
  hold = true
  const creating = service.newQr()
  if (action === 'cancel') service.cancelQr(); else service.stop()
  release(); await creating
  assert.equal(service.state.qr, null)
  assert.equal(service.qrSecret, null)
})

test('a slower QR creation cannot replace a newer QR session', async () => {
  let release, calls = 0
  const service = new ConnectionService(storage(), () => 'adb.exe', () => {}, async () => ++calls === 1 ? new Promise(resolve => { release = () => resolve(ok('')) }) : ok(''))
  const old = service.newQr()
  await service.newQr()
  const payload = service.state.qr.payload
  release(); await old
  assert.equal(service.state.qr.payload, payload)
})

test('QR expiry during discovery never submits a pairing secret', async () => {
  let release, pairCalls = 0, discoveries = 0
  const service = new ConnectionService(storage(), () => 'adb.exe', () => {}, async (_file, args) => {
    if (args[0] === 'pair') { pairCalls++; return ok('Successfully paired') }
    if (args[0] === 'mdns' && args[1] === 'services' && ++discoveries === 1) return new Promise(resolve => { release = () => resolve(ok(`${service.qrSecret.service} _adb-tls-pairing._tcp 192.168.1.2:36000`)) })
    return ok('')
  })
  await service.newQr()
  const checking = service.checkQr()
  service.qrSecret.expires = Date.now() - 1
  release(); await checking
  assert.equal(pairCalls, 0)
  assert.equal(service.state.qr.status, 'expired')
  assert.equal(service.state.qr.payload, '')
})

// Exercise the service against changing ADB output, including targeted reads.
function multiDeviceFixture(transports, transportIds = true) {
  const calls = []
  const service = new ConnectionService(storage(), () => 'adb.exe', () => {}, async (_file, args) => {
    calls.push(args)
    if (args[0] === 'host-features') return ok('')
    if (args[0] === 'devices') return ok(transports.filter(d => d.present !== false).map(d =>
      `${d.serial} ${d.status || 'device'} model:${d.model}${transportIds ? ` transport_id:${d.transport}` : ''}`
    ).join('\n'))
    if (args[0] === 'mdns') return ok('')
    assert.ok(['-t', '-s'].includes(args[0]), `Device command must have an explicit target: ${args}`)
    const device = transports.find(d => d.present !== false && (args[0] === '-t' ? d.transport : d.serial) === args[1])
    assert.ok(device, `Command must target an existing transport: ${args}`)
    assert.deepEqual(args.slice(2, 4), ['shell', 'getprop'])
    if (args[4] === 'ro.serialno') return ok(device.hardware)
    if (args[4] === 'ro.build.version.release') return ok(device.android)
    assert.equal(args.length, 4)
    return ok(`[ro.product.model]: [${device.model}]\n[ro.build.version.release]: [${device.android}]`)
  })
  const current = device => service.state.devices.find(d => d.serial === device.serial || d.aliases?.includes(device.serial))
  const connected = () => service.state.devices.filter(d => d.status === 'connected')
  return { service, calls, current, connected }
}

const transportPairs = [['USB', 'USB'], ['USB', 'Wi-Fi'], ['Wi-Fi', 'USB'], ['Wi-Fi', 'Wi-Fi']]
for (const methods of transportPairs) for (const transportIds of [true, false]) {
  test(`two devices: ${methods.join(' + ')} using ${transportIds ? 'transport IDs' : 'serial fallback'}`, async () => {
    const devices = methods.map((method, index) => ({
      serial: method === 'USB' ? `USB${index + 1}` : `192.168.1.${index + 2}:4000`,
      transport: String(index + 11), hardware: `HARDWARE${index + 1}`,
      model: index ? 'Pad_M1' : 'Redmi', android: index ? '16' : '15', present: true,
    }))
    const f = multiDeviceFixture(devices, transportIds)
    await f.service.scan()
    assert.equal(f.connected().length, 2)
    assert.equal(f.service.state.activeDeviceId, null, 'Do not choose an arbitrary device when starting with two')
    for (const device of [devices[0], devices[1], devices[0]]) {
      const id = f.current(device).id
      f.service.select(id)
      devices.reverse(); await f.service.scan(); devices.reverse()
      assert.equal(f.service.state.activeDeviceId, id, 'Polling order must not override explicit selection')
      await f.service.inspect(id)
      assert.equal(f.current(device).info.fields.model, device.model, 'Firmware data must belong to the selected device')
      assert.equal(f.current(device).info.fields.android, device.android)
      assert.equal(f.connected().length, 2, 'Selection must not disconnect the other device')
    }
    devices[1].present = false; await f.service.scan()
    assert.equal(f.service.state.activeDeviceId, f.current(devices[0]).id, 'Losing the other device preserves selection')
    devices[1].present = true; devices[1].transport = '21'; await f.service.scan()
    assert.equal(f.connected().length, 2)
    assert.equal(f.service.state.activeDeviceId, f.current(devices[0]).id, 'Replugging another device must not steal selection')
    devices[0].present = false; await f.service.scan()
    assert.equal(f.service.state.activeDeviceId, f.current(devices[1]).id, 'The sole remaining device becomes active')
    devices[0].present = true; devices[0].transport = '22'; await f.service.scan()
    assert.equal(f.connected().length, 2)
    assert.equal(f.service.state.activeDeviceId, f.current(devices[1]).id)
    f.service.select(f.current(devices[0]).id)
    await f.service.inspect(f.current(devices[0]).id)
    assert.equal(f.current(devices[0]).info.fields.model, devices[0].model)
    const reads = f.calls.filter(a => a.length === 4 && a[2] === 'shell')
    assert.deepEqual(reads.at(-1).slice(0, 2), transportIds ? ['-t', '22'] : ['-s', devices[0].serial])
  })
}

for (const status of ['unauthorized', 'offline']) test(`a second USB device that is ${status} cannot replace the active device`, async () => {
  const devices = [
    { serial: 'USB1', transport: '11', hardware: 'PHONE1', model: 'Same_model', android: '15' },
    { serial: 'USB2', transport: '12', hardware: 'PHONE2', model: 'Same_model', android: '16', status },
  ]
  const f = multiDeviceFixture(devices)
  await f.service.scan()
  f.service.select('USB2')
  assert.equal(f.service.state.activeDeviceId, 'USB1')
  assert.equal(f.service.state.devices.length, 2, 'Identical model names must not merge physical USB devices')
  devices[1].status = 'device'; await f.service.scan()
  assert.equal(f.connected().length, 2)
  assert.equal(f.service.state.activeDeviceId, 'USB1')
  f.service.select('USB2'); await f.service.inspect('USB2')
  assert.equal(f.service.state.activeDeviceId, 'USB2')
  assert.equal(f.current(devices[1]).info.fields.android, '16')
})

test('two physical devices remain separate when the tablet has USB and two Wi-Fi aliases', async () => {
  const devices = [
    { serial: 'REDMI_USB', transport: '11', hardware: 'REDMI1', model: 'Redmi', android: '15' },
    { serial: 'PAD_USB', transport: '12', hardware: 'PAD001', model: 'Pad_M1', android: '16' },
    { serial: '192.168.1.3:4000', transport: '13', hardware: 'PAD001', model: 'Pad_M1', android: '16' },
    { serial: 'adb-pad._adb-tls-connect._tcp', transport: '14', hardware: 'PAD001', model: 'Pad_M1', android: '16' },
  ]
  const f = multiDeviceFixture(devices)
  await f.service.scan()
  assert.equal(f.connected().length, 3, 'USB is a separate choice; only verified Wi-Fi aliases merge')
  assert.deepEqual(f.current(devices[2]).aliases, [devices[2].serial, devices[3].serial])
  f.service.select('wifi:PAD001')
  devices[2].serial = '192.168.1.3:5000'; devices[2].transport = '15'
  await f.service.scan()
  assert.equal(f.service.state.activeDeviceId, 'wifi:PAD001', 'Wi-Fi port changes retain verified device selection')
  assert.equal(f.connected().length, 3)
  devices[2].present = false; devices[3].present = false
  await f.service.scan()
  assert.equal(f.connected().length, 2)
  assert.equal(f.service.state.activeDeviceId, null, 'When Wi-Fi is lost with two USB devices left, require a choice')
  f.service.select('PAD_USB'); await f.service.inspect('PAD_USB')
  assert.equal(f.current(devices[1]).info.fields.model, 'Pad_M1')
})
