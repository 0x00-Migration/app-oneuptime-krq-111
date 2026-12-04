import { expect, test } from 'acdev/test'

/**
 * The same four flows the unit tests cover, driven through the real window, so
 * the page, the backend and the action handlers are exercised together.
 */

async function signUp(app: NonNullable<any>, email: string): Promise<void> {
  await app.getByRole('tab', { name: '注册' }).click({ timeout: 30000 })
  await app.getByLabel('姓名').fill('Reviewer')
  await app.getByLabel('邮箱').fill(email)
  await app.getByLabel('密码').fill('correct-horse-battery')
  await app.getByRole('button', { name: '创建账号' }).click()
  await expect(app.getByRole('heading', { name: 'HTTP 监控' })).toBeVisible()
}

test('registers, creates a monitor and reports a failing check', async ({ app }) => {
  const window = app!

  await signUp(window, 'reviewer@example.com')

  await window.getByLabel('名称').fill('Closed port')
  await window.getByLabel('URL').fill('http://127.0.0.1:9/')
  await window.getByLabel('连续失败阈值').fill('1')
  await window.getByRole('button', { name: '添加 HTTP 监控' }).click()

  await expect(window.getByRole('cell', { name: 'Closed port' })).toBeVisible()

  await window.getByRole('button', { name: '立即检查' }).click()
  await expect(window.getByText(/检查失败/)).toBeVisible()
  await expect(window.getByRole('cell', { name: '故障' })).toBeVisible()

  await window.getByRole('link', { name: '故障', exact: true }).click()
  await expect(window.getByRole('cell', { name: 'Closed port is down' })).toBeVisible()
})

test('a status page shows the monitors it contains', async ({ app }) => {
  const window = app!

  await signUp(window, 'status@example.com')

  await window.getByLabel('名称').fill('Public API')
  await window.getByLabel('URL').fill('http://127.0.0.1:9/')
  await window.getByRole('button', { name: '添加 HTTP 监控' }).click()
  await expect(window.getByRole('cell', { name: 'Public API' })).toBeVisible()

  await window.getByRole('link', { name: '状态页' }).click()
  await window.getByLabel('状态页名称').fill('Public Status')
  await window.getByRole('button', { name: '创建状态页' }).click()

  await window.getByRole('checkbox', { name: /Public API/ }).check()
  await window.getByRole('button', { name: '保存' }).click()
  await expect(window.getByText('状态页包含的监控已保存。')).toBeVisible()

  await window.getByRole('link', { name: '/status/public-status' }).click()
  await expect(window.getByRole('heading', { name: 'Public Status' })).toBeVisible()
  await expect(window.getByText('Public API')).toBeVisible()
})

test('the settings page saves values the app keeps', async ({ app }) => {
  const window = app!

  await signUp(window, 'settings@example.com')

  await window.getByRole('link', { name: '设置' }).click()
  await window.getByLabel('时区').fill('Asia/Tokyo')
  await window.getByLabel('新监控的默认连续失败阈值').fill('2')
  await window.getByRole('button', { name: '保存设置' }).click()
  await expect(window.getByText(/设置已保存/)).toBeVisible()

  // Leaving the page and coming back shows what was stored, not the defaults.
  await window.getByRole('link', { name: '监控' }).click()
  await window.getByRole('link', { name: '设置' }).click()

  await expect(window.getByLabel('时区')).toHaveValue('Asia/Tokyo')
  await expect(window.getByLabel('新监控的默认连续失败阈值')).toHaveValue('2')

  // A new monitor form is pre-filled from the saved setting.
  await window.getByRole('link', { name: '监控' }).click()
  await expect(window.getByLabel('连续失败阈值')).toHaveValue('2')
})

test('the agent actions read the same data as the window', async ({ acde, app }) => {
  const window = app!

  await signUp(window, 'actions@example.com')

  const empty = await acde.action('oneuptime', 'list_monitors', {})
  expect(empty.ok).toBe(true)
  expect((empty.output as any).monitors).toHaveLength(0)

  const created = await acde.action('oneuptime', 'create_monitor', {
    name: 'From an agent',
    url: 'http://127.0.0.1:9/',
    failureThreshold: 1,
  })

  expect(created.ok).toBe(true)

  const monitorId = (created.output as any).monitor.id as string
  const checked = await acde.action('oneuptime', 'check_monitor', { monitorId })

  expect(checked.ok).toBe(true)
  expect((checked.output as any).ok).toBe(false)

  const incidents = await acde.action('oneuptime', 'list_incidents', {})
  expect((incidents.output as any).incidents.length).toBeGreaterThan(0)
})
