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

test('the built-in test endpoints drive a failure drill end to end', async ({ app }) => {
  const window = app!

  await signUp(window, 'drill@example.com')

  // The drill page lists the built-in endpoints.
  await window.getByRole('link', { name: '测试接口' }).click()
  await expect(window.getByRole('heading', { name: '内置测试接口' })).toBeVisible()
  await expect(window.getByText('http://localhost:3000/mock/ok')).toBeVisible()

  // A monitor on the controllable endpoint passes while it is healthy.
  await window.getByRole('link', { name: '监控', exact: true }).click()
  await window.getByLabel('名称').fill('Drill monitor')
  await window.getByLabel('URL').fill('http://localhost:3000/mock/unstable')
  await window.getByLabel('连续失败阈值').fill('1')
  await window.getByRole('button', { name: '添加 HTTP 监控' }).click()
  await expect(window.getByRole('cell', { name: 'Drill monitor' })).toBeVisible()

  await window.getByRole('button', { name: '立即检查' }).click()
  await expect(window.getByText(/检查成功/)).toBeVisible()

  // Flip the drill switch: the same monitor fails and an incident appears.
  await window.getByRole('link', { name: '测试接口' }).click()
  await window.getByRole('button', { name: '开始演练（返回 503）' }).click()
  await expect(window.getByText('当前状态：故障（返回 503）')).toBeVisible()

  await window.getByRole('link', { name: '监控', exact: true }).click()
  await window.getByRole('button', { name: '立即检查' }).click()
  await expect(window.getByText(/检查失败/)).toBeVisible()

  await window.getByRole('link', { name: '故障', exact: true }).click()
  await expect(window.getByRole('cell', { name: 'Drill monitor is down' })).toBeVisible()

  // End the drill: the monitor recovers and the incident resolves itself.
  await window.getByRole('link', { name: '测试接口' }).click()
  await window.getByRole('button', { name: '结束演练（恢复 200）' }).click()
  await expect(window.getByText('当前状态：正常（返回 200）')).toBeVisible()

  await window.getByRole('link', { name: '监控', exact: true }).click()
  await window.getByRole('button', { name: '立即检查' }).click()
  await expect(window.getByText(/检查成功/)).toBeVisible()

  await window.getByRole('link', { name: '故障', exact: true }).click()
  await expect(window.getByText('已解决')).toBeVisible()

  // Deletion confirms in the page: the first click arms the button, the
  // second one deletes (the runtime answers window.confirm with false).
  await window.getByRole('link', { name: '监控', exact: true }).click()
  await window.getByRole('button', { name: '删除' }).click()
  await window.getByRole('button', { name: '确认删除「Drill monitor」？' }).click()
  await expect(window.getByRole('cell', { name: 'Drill monitor' })).toBeHidden()
})

test('a response-time ceiling fails a slow answer, and actions can build a status page', async ({ app, acde }) => {
  const window = app!

  await signUp(window, 'latency@example.com')

  await window.getByLabel('名称').fill('Slow endpoint monitor')
  await window.getByLabel('URL').fill('http://localhost:3000/mock/slow?delayMs=3000')
  await window.getByLabel('连续失败阈值').fill('1')
  await window.getByLabel('响应时间上限（毫秒）').fill('1000')
  await window.getByRole('button', { name: '添加 HTTP 监控' }).click()
  await expect(window.getByRole('cell', { name: 'Slow endpoint monitor' })).toBeVisible()

  // The slow endpoint answers 200, but slower than the ceiling: a failure.
  await window.getByRole('button', { name: '立即检查' }).click()
  await expect(window.getByText(/Slower than 1000 ms/)).toBeVisible({ timeout: 20000 })
  await expect(window.getByText(/检查失败/)).toBeVisible({ timeout: 20000 })

  // The agent path covers the fourth core flow: build a status page that
  // shows the monitors, then read it back by slug.
  const listed = await acde.action('oneuptime', 'list_monitors', {})
  const monitorIds = (listed.output as any).monitors.map((monitor: any) => monitor.id)

  const created = await acde.action('oneuptime', 'create_status_page', {
    name: 'Drill Status',
    monitorIds,
  })

  expect(created.ok).toBe(true)
  const statusPage = (created.output as any).statusPage
  expect(statusPage.slug).toBe('drill-status')
  expect(statusPage.url).toBe('/status/drill-status')
  expect(statusPage.monitors).toHaveLength(1)

  const read = await acde.action('oneuptime', 'get_status_page', { slug: statusPage.slug })
  expect(read.ok).toBe(true)
  expect((read.output as any).monitors).toHaveLength(1)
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
