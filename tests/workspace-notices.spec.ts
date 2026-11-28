import { test, expect } from '@playwright/test'
import { connectionEvent, installBackendFixture } from './backend-fixture'

const phone = { id: 'usb-phone', serial: 'USB1', name: 'Redmi', method: 'USB' as const, status: 'connected' as const, android: '16', endpoint: 'USB1', lastSeen: '', known: true, canDetach: false }
test.beforeEach(async ({ page }) => {
  await installBackendFixture(page); await page.goto('/')
  await connectionEvent(page, { devices: [phone], activeDeviceId: phone.id })
})

test('component failures use the global row while other work remains accessible', async ({ page }) => {
  await page.evaluate(() => {
    window.backendTest.emit({ type: 'apps', apps: { ...window.backendTest.snapshot.apps, deviceId: 'usb-phone', status: 'loading', message: 'Reading applications', progress: { completed: 2, total: 10 } } })
    window.backendTest.emit({ type: 'components', components: window.backendTest.snapshot.components.map(c => c.id === 'adb' ? { ...c, status: 'Download failed', message: 'Test download connection failed.' } : c) })
  })
  const area = page.getByLabel('Workspace operations')
  await expect(area.getByRole('alert')).toContainText('Test download connection failed.')
  await expect(page.locator('.toast')).toHaveCount(0)
  await area.getByRole('button', { name: 'More (1)', exact: true }).click()
  const operations = page.getByRole('dialog', { name: 'Current operations', exact: true })
  await expect(operations.getByRole('button', { name: 'Reading applications', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('navigation').getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(area.getByRole('alert')).toContainText('Test download connection failed.')
  await area.screenshot({ path: 'test-results/workspace-error-global-row.png' })
  await area.getByRole('button', { name: 'Dismiss workspace message', exact: true }).click()
  await page.evaluate(() => window.backendTest.emit({ type: 'components', components: window.backendTest.snapshot.components }))
  await expect(area.getByRole('alert')).toHaveCount(0)
  await expect(area.getByRole('button', { name: 'Reading applications', exact: true })).toBeVisible()
})

test('component errors returned only in a request snapshot also reach the global row', async ({ page }) => {
  await page.evaluate(() => {
    const request = window.desktop!.request
    window.desktop!.request = async value => {
      const reply = await request(value)
      if (value.type === 'components.detect') return { ...reply, snapshot: { ...reply.snapshot, components: reply.snapshot.components.map(c => c.id === 'adb' ? { ...c, status: 'Blocked' as const, message: 'Test component access blocked.' } : c) } }
      return reply
    }
  })
  await page.getByLabel('Workspace toolbar').getByRole('button', { name: 'Check components', exact: true }).click()
  await expect(page.getByLabel('Workspace operations').getByRole('alert')).toContainText('Test component access blocked.')
  await expect(page.locator('.toast')).toHaveCount(0)
})

test('connection request errors and lost devices appear in the toolbar across workspaces', async ({ page }) => {
  await page.getByRole('navigation').getByRole('button', { name: 'Connection', exact: true }).click()
  await page.evaluate(() => {
    const request = window.desktop!.request
    window.desktop!.request = async value => {
      const reply = await request(value)
      return value.type === 'connection.reconnect' ? { ok: false, snapshot: reply.snapshot, error: 'Test reconnect rejected.' } : reply
    }
  })
  await page.locator('.known-device').getByRole('button', { name: 'Reconnect', exact: true }).click()
  const area = page.getByLabel('Workspace operations')
  await expect(area.getByRole('alert')).toContainText('Test reconnect rejected.')
  await expect(page.locator('.toast')).toHaveCount(0)
  await area.getByRole('button', { name: 'Dismiss workspace message', exact: true }).click()
  await page.getByRole('navigation').getByRole('button', { name: 'Settings', exact: true }).click()
  await connectionEvent(page, { devices: [{ ...phone, status: 'disconnected' }], activeDeviceId: null })
  await expect(area.getByRole('alert')).toContainText('Redmi: connection lost.')
  await expect(page.locator('main').getByRole('alert')).toHaveCount(0)
})

test('Fastboot errors expire once and background updates do not revive them', async ({ page }) => {
  await page.clock.install()
  await page.getByRole('navigation').getByRole('button', { name: 'Connection', exact: true }).click()
  await page.evaluate(() => {
    const state = { busy: false, devices: [], error: 'Test Fastboot timeout.', message: '', checkedAt: new Date().toISOString() }
    window.backendTest.snapshot.fastboot = state
    window.backendTest.emit({ type: 'fastboot', state })
  })
  const area = page.getByLabel('Workspace operations')
  await expect(area.getByRole('alert')).toContainText('Test Fastboot timeout.')
  await expect(page.locator('main').getByRole('alert')).toHaveCount(0)
  await page.clock.fastForward(8100)
  await page.evaluate(() => window.backendTest.emit({ type: 'fastboot', state: window.backendTest.snapshot.fastboot! }))
  await expect(area.getByRole('alert')).toHaveCount(0)
})

test('retrying the same connection failure displays it again after dismissal', async ({ page }) => {
  await page.getByRole('navigation').getByRole('button', { name: 'Connection', exact: true }).click()
  await page.evaluate(() => {
    const request = window.desktop!.request
    window.desktop!.request = async value => {
      const reply = await request(value)
      if (value.type === 'connection.reconnect') {
        reply.snapshot.connection.error = 'Same reconnect failure.'
        return { ok: false, snapshot: reply.snapshot, error: 'Same reconnect failure.' }
      }
      return reply
    }
  })
  const area = page.getByLabel('Workspace operations')
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.locator('.known-device').getByRole('button', { name: 'Reconnect', exact: true }).click()
    await expect(area.getByRole('alert')).toContainText('Same reconnect failure.')
    await area.getByRole('button', { name: 'Dismiss connection error', exact: true }).click()
    await connectionEvent(page, { scanning: false })
    await expect(area.getByRole('alert')).toHaveCount(0)
  }
})

test('device information progress and failure stay global without changing the active device', async ({ page }) => {
  const tablet = { ...phone, id: 'usb-tablet', serial: 'USB2', name: 'Pad M1', info: { status: 'loading' as const, collectedAt: null, fields: {} } }
  await connectionEvent(page, { devices: [phone, tablet], activeDeviceId: phone.id })
  const area = page.getByLabel('Workspace operations')
  await area.getByRole('button', { name: 'Reading device information', exact: true }).click()
  expect(await page.evaluate(() => window.backendTest.snapshot.connection.activeDeviceId)).toBe(phone.id)
  expect(await page.evaluate(() => window.backendTest.requests.some(r => r.type === 'connection.select'))).toBe(false)
  await connectionEvent(page, { devices: [phone, { ...tablet, info: { status: 'error', collectedAt: new Date().toISOString(), fields: {}, error: 'Test property read failed.' } }] })
  await expect(area.getByRole('alert')).toContainText('Pad M1: Test property read failed.')
})
