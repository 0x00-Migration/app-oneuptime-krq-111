const state = {
  session: null,
  data: null,
  route: { name: 'monitors' },
  detail: null,
  authMode: 'login',
  authError: null,
  busy: false,
}

/* ------------------------------------------------------------------ utils */

function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag)

  for (const [key, value] of Object.entries(attributes || {})) {
    if (value === null || value === undefined || value === false) continue

    if (key === 'class') node.className = value
    else if (key === 'text') node.textContent = String(value)
    else if (key === 'value') node.value = value
    else if (key === 'dataset') Object.assign(node.dataset, value)
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value)
    } else if (value === true) node.setAttribute(key, '')
    else node.setAttribute(key, String(value))
  }

  for (const child of children.flat(4)) {
    if (child === null || child === undefined || child === false) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }

  return node
}

async function api(path, options = {}) {
  const init = { method: options.method || 'GET', credentials: 'same-origin', headers: {} }

  if (options.body !== undefined) {
    init.headers['content-type'] = 'application/json'
    init.body = JSON.stringify(options.body)
  }

  const response = await fetch(path, init)
  const text = await response.text()
  let payload = null

  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = null
  }

  if (!response.ok) {
    const error = new Error(payload?.error?.message || `请求失败（HTTP ${response.status}）`)
    error.code = payload?.error?.code || 'request_failed'
    error.status = response.status
    throw error
  }

  return payload
}

const dateFormats = new Map()

function formatterFor(timeZone) {
  if (!dateFormats.has(timeZone)) {
    try {
      dateFormats.set(timeZone, new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', timeZone }))
    } catch {
      dateFormats.set(timeZone, new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' }))
    }
  }

  return dateFormats.get(timeZone)
}

function formatDate(value) {
  if (!value) return '从未'
  return formatterFor(state.data?.settings?.timeZone ?? 'Asia/Shanghai').format(new Date(value))
}

function formatLatency(value) {
  return value === null || value === undefined ? '—' : `${value} ms`
}

function statusLabel(status) {
  if (status === 'online') return '正常'
  if (status === 'offline') return '故障'
  if (status === 'paused') return '已暂停'
  return '待检查'
}

function monitorPill(monitor) {
  if (monitor.lastCheckedAt === null && monitor.currentStatus === 'pending') return pill('paused', '待检查')
  if (monitor.currentStatus === 'online') return pill('online', '正常')
  if (monitor.currentStatus === 'offline') return pill('offline', '故障')
  if (monitor.currentStatus === 'paused') return pill('paused', '已暂停')
  return pill('paused', '待检查')
}

function incidentLabel(state_) {
  if (state_ === 'Resolved') return '已解决'
  if (state_ === 'Acknowledged') return '已确认'
  return '进行中'
}

function pill(className, text) {
  return el('span', { class: `pill ${className}` }, el('span', { 'aria-hidden': 'true' }, '●'), text)
}

/**
 * Dopame's runtime answers window.confirm with false, so a native confirm
 * dialog would make the button a dead control. The confirmation happens in
 * the page instead: the first click re-arms the button (and names the item),
 * the second click within a few seconds deletes.
 */
function deleteButton({ base, confirmText, onConfirm }) {
  return el(
    'button',
    {
      type: 'button',
      class: 'danger',
      onclick: async (event) => {
        const button = event.currentTarget

        if (button.dataset.armed !== '1') {
          button.dataset.armed = '1'
          button.textContent = confirmText
          setTimeout(() => {
            if (button.isConnected && button.dataset.armed === '1') {
              button.dataset.armed = ''
              button.textContent = base
            }
          }, 5000)
          return
        }

        await onConfirm()
      },
    },
    base,
  )
}

/* ---------------------------------------------------------------- startup */

async function boot() {
  try {
    const session = await api('/api/auth/me')
    state.session = session
    await refresh()
  } catch (error) {
    if (error.status !== 401) console.error(error)
    state.session = null
  }

  render()
}

async function refresh() {
  const data = await api('/api/bootstrap')
  state.data = data
  state.session = { user: data.user, project: data.project }
}

function flash(message, kind = 'error') {
  const region = document.getElementById('flash')
  if (!region) return

  region.replaceChildren(message ? el('p', { class: `alert ${kind}` }, message) : '')
}

/* ----------------------------------------------------------------- router */

function parseRoute() {
  const parts = location.hash.replace(/^#/, '').split('/').filter(Boolean)

  if (parts[0] === 'monitors' && parts[1]) return { name: 'monitor', id: parts[1] }
  if (parts[0] === 'incidents') return { name: 'incidents' }
  if (parts[0] === 'status-pages') return { name: 'status-pages' }
  if (parts[0] === 'test-endpoints') return { name: 'test-endpoints' }
  if (parts[0] === 'status' && parts[1]) return { name: 'public-status', slug: parts[1] }
  if (parts[0] === 'runtime') return { name: 'runtime' }
  if (parts[0] === 'settings') return { name: 'settings' }

  return { name: 'monitors' }
}

const NAV = [
  { name: 'monitors', href: '#/monitors', label: '监控' },
  { name: 'incidents', href: '#/incidents', label: '故障' },
  { name: 'status-pages', href: '#/status-pages', label: '状态页' },
  { name: 'test-endpoints', href: '#/test-endpoints', label: '测试接口' },
  { name: 'settings', href: '#/settings', label: '设置' },
  { name: 'runtime', href: '#/runtime', label: '运行状态' },
]

/* ------------------------------------------------------------------ views */

function authView() {
  const isRegister = state.authMode === 'register'

  const email = el('input', { id: 'auth-email', type: 'email', name: 'email', autocomplete: 'username', required: true })
  const password = el('input', {
    id: 'auth-password',
    type: 'password',
    name: 'password',
    autocomplete: isRegister ? 'new-password' : 'current-password',
    required: true,
    minlength: 8,
  })
  const name = el('input', { id: 'auth-name', type: 'text', name: 'name', autocomplete: 'name', required: true })

  const form = el(
    'form',
    {
      class: 'stack',
      novalidate: true,
      onsubmit: async (event) => {
        event.preventDefault()
        state.busy = true
        state.authError = null

        try {
          const body = { email: email.value, password: password.value }
          if (isRegister) body.name = name.value

          await api(isRegister ? '/api/auth/register' : '/api/auth/login', { method: 'POST', body })
          await boot()
        } catch (error) {
          state.authError = error.message
          state.busy = false
          render()
        }
      },
    },
    state.authError ? el('p', { class: 'alert error', role: 'alert' }, state.authError) : null,
    el('div', { class: 'field' }, el('label', { for: 'auth-email' }, '邮箱'), email),
    isRegister ? el('div', { class: 'field' }, el('label', { for: 'auth-name' }, '姓名'), name) : null,
    el(
      'div',
      { class: 'field' },
      el('label', { for: 'auth-password' }, '密码'),
      password,
      el('p', { class: 'hint' }, '至少 8 个字符。'),
    ),
    el(
      'div',
      { class: 'form-actions' },
      el('button', { class: 'primary', type: 'submit', disabled: state.busy }, isRegister ? '创建账号' : '登录'),
    ),
  )

  return el(
    'main',
    { class: 'auth', id: 'main' },
    el('h1', {}, 'OneUptime'),
    el('p', { class: 'lede' }, '监控、故障与状态页，运行在 Dopame OS 本地。'),
    el(
      'div',
      { class: 'tabs', role: 'tablist', 'aria-label': '登录或注册' },
      el(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': String(!isRegister),
          onclick: () => {
            state.authMode = 'login'
            state.authError = null
            render()
          },
        },
        '登录',
      ),
      el(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': String(isRegister),
          onclick: () => {
            state.authMode = 'register'
            state.authError = null
            render()
          },
        },
        '注册',
      ),
    ),
    el('div', { class: 'card' }, form),
  )
}

function shell(content) {
  const user = state.session?.user

  return [
    el(
      'header',
      { class: 'topbar' },
      el('p', { class: 'brand' }, 'OneUptime', el('span', {}, state.data?.project?.name || '')),
      el(
        'nav',
        { class: 'nav', 'aria-label': '主导航' },
        NAV.map((item) =>
          el(
            'a',
            {
              href: item.href,
              'aria-current': state.route.name === item.name || (item.name === 'monitors' && state.route.name === 'monitor') ? 'page' : null,
            },
            item.label,
          ),
        ),
      ),
      el(
        'div',
        { class: 'account' },
        el('span', {}, user ? user.email : ''),
        el(
          'button',
          {
            type: 'button',
            class: 'link',
            onclick: async () => {
              await api('/api/auth/logout', { method: 'POST' }).catch(() => {})
              state.session = null
              state.data = null
              location.hash = ''
              render()
            },
          },
          '退出',
        ),
      ),
    ),
    el('main', { id: 'main' }, el('div', { id: 'flash', role: 'status', 'aria-live': 'polite' }), content),
  ]
}

function loadingView() {
  return el('p', { class: 'muted', role: 'status' }, '加载中…')
}

function monitorsView() {
  const monitors = state.data?.monitors ?? []

  const name = el('input', { id: 'monitor-name', type: 'text', required: true, placeholder: 'API 健康检查' })
  const url = el('input', { id: 'monitor-url', type: 'url', required: true, placeholder: 'https://example.com/health' })
  const defaults = state.data?.settings ?? { defaultIntervalSeconds: 60, defaultFailureThreshold: 3 }
  const interval = el('input', {
    id: 'monitor-interval',
    type: 'number',
    value: String(defaults.defaultIntervalSeconds),
    min: '15',
    max: '86400',
    step: '5',
  })
  const threshold = el('input', {
    id: 'monitor-threshold',
    type: 'number',
    value: String(defaults.defaultFailureThreshold),
    min: '1',
    max: '20',
  })
  const expected = el('input', { id: 'monitor-expected', type: 'number', value: '200', min: '0', max: '599' })
  const maxLatency = el('input', { id: 'monitor-maxlatency', type: 'number', min: '1', max: '60000', placeholder: '不限' })

  const form = el(
    'form',
    {
      class: 'grid-form',
      onsubmit: async (event) => {
        event.preventDefault()
        flash('')

        try {
          await api('/api/monitors', {
            method: 'POST',
            body: {
              name: name.value,
              url: url.value,
              intervalSeconds: Number(interval.value),
              failureThreshold: Number(threshold.value),
              expectedStatusCode: Number(expected.value),
              maxResponseTimeMs: maxLatency.value.trim() === '' ? null : Number(maxLatency.value),
            },
          })

          await refresh()
          render()
          flash('监控已创建，正在等待首次探测结果。', 'ok')
        } catch (error) {
          flash(error.message)
        }
      },
    },
    el('div', { class: 'field' }, el('label', { for: 'monitor-name' }, '名称'), name),
    el('div', { class: 'field' }, el('label', { for: 'monitor-url' }, 'URL'), url, el('p', { class: 'hint' }, '需要现成的接口？「测试接口」页里有内置地址，不依赖外网。')),
    el(
      'div',
      { class: 'field' },
      el('label', { for: 'monitor-interval' }, '间隔（秒）'),
      interval,
      el('p', { class: 'hint' }, '最短 15 秒。'),
    ),
    el(
      'div',
      { class: 'field' },
      el('label', { for: 'monitor-threshold' }, '连续失败阈值'),
      threshold,
      el('p', { class: 'hint' }, '达到后自动建故障。'),
    ),
    el(
      'div',
      { class: 'field' },
      el('label', { for: 'monitor-expected' }, '期望状态码'),
      expected,
      el('p', { class: 'hint' }, '0 表示接受 2xx–3xx。'),
    ),
    el(
      'div',
      { class: 'field' },
      el('label', { for: 'monitor-maxlatency' }, '响应时间上限（毫秒）'),
      maxLatency,
      el('p', { class: 'hint' }, '答案慢过这个耗时也算失败；留空表示不限。可用「测试接口」页的慢速接口验证。'),
    ),
    el('div', { class: 'form-actions' }, el('button', { class: 'primary', type: 'submit' }, '添加 HTTP 监控')),
  )

  const rows = monitors.map((monitor) =>
    el(
      'tr',
      {},
      el('td', {}, monitorPill(monitor)),
      el(
        'td',
        {},
        el('a', { href: `#/monitors/${monitor.id}` }, monitor.name),
        el('p', { class: 'hint mono' }, monitor.url),
      ),
      el('td', { class: 'mono' }, formatLatency(monitor.lastResponseTimeMs)),
      el('td', { class: 'small muted' }, formatDate(monitor.lastCheckedAt)),
      el(
        'td',
        {},
        el(
          'div',
          { class: 'row-actions' },
          el(
            'button',
            {
              type: 'button',
              onclick: async (event) => {
                event.currentTarget.disabled = true
                try {
                  const result = await api(`/api/monitors/${monitor.id}/check`, { method: 'POST' })
                  await refresh()
                  render()
                  flash(
                    result.outcome.ok ? `检查成功：HTTP ${result.outcome.responseCode}，${result.outcome.responseTimeMs} ms` : `检查失败：${result.outcome.errorMessage}`,
                    result.outcome.ok ? 'ok' : 'error',
                  )
                } catch (error) {
                  flash(error.message)
                }
              },
            },
            '立即检查',
          ),
          el(
            'button',
            {
              type: 'button',
              onclick: async () => {
                try {
                  await api(`/api/monitors/${monitor.id}`, { method: 'PATCH', body: { isActive: monitor.currentStatus !== 'paused' } })
                  await refresh()
                  render()
                } catch (error) {
                  flash(error.message)
                }
              },
            },
            monitor.currentStatus === 'paused' ? '恢复' : '暂停',
          ),
          deleteButton({
            base: '删除',
            confirmText: `确认删除「${monitor.name}」？`,
            onConfirm: async () => {
              try {
                await api(`/api/monitors/${monitor.id}`, { method: 'DELETE' })
                await refresh()
                render()
              } catch (error) {
                flash(error.message)
              }
            },
          }),
        ),
      ),
    ),
  )

  return [
    el('h1', {}, 'HTTP 监控'),
    el('p', { class: 'lede' }, '探测由本进程内的探针按时执行，结果写入本地 PostgreSQL，不需要外部服务。'),
    el('section', { class: 'card', 'aria-labelledby': 'new-monitor' }, el('h2', { id: 'new-monitor' }, '新增监控'), form),
    el('h2', {}, '监控列表'),
    monitors.length === 0
      ? el('p', { class: 'empty' }, '还没有监控。添加一个 URL 就会开始探测。')
      : el(
          'table',
          {},
          el('caption', {}, `共 ${monitors.length} 个监控`),
          el(
            'thead',
            {},
            el(
              'tr',
              {},
              el('th', { scope: 'col' }, '状态'),
              el('th', { scope: 'col' }, '名称'),
              el('th', { scope: 'col' }, '响应'),
              el('th', { scope: 'col' }, '上次检查'),
              el('th', { scope: 'col' }, el('span', { class: 'visually-hidden' }, '操作')),
            ),
          ),
          el('tbody', {}, rows),
        ),
  ]
}

const hourFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' })

function percent(value) {
  return value === null || value === undefined ? '—' : `${(value * 100).toFixed(1)}%`
}

/**
 * The 24h panel is what makes the columnar store visible: every number here is
 * aggregated from `monitor_events`, the ClickHouse replacement, and not from
 * the PostgreSQL status rows.
 */
function trendSection(trend) {
  if (!trend) return el('p', { class: 'empty' }, '趋势数据暂时不可用，检查记录不受影响。')

  const summary = trend.summary
  if (!summary || summary.count === 0) {
    return el('p', { class: 'empty' }, '过去 24 小时还没有检查事件，等探测跑过一轮后再看。')
  }

  return [
    el(
      'div',
      { class: 'card' },
      el(
        'dl',
        { class: 'facts' },
        el('dt', {}, '检查次数'),
        el('dd', {}, String(summary.count)),
        el('dt', {}, '成功率'),
        el('dd', {}, percent(summary.successRate)),
        el('dt', {}, '平均响应'),
        el('dd', {}, formatLatency(summary.avgResponseTimeMs)),
        el('dt', {}, 'P95 响应'),
        el('dd', {}, formatLatency(summary.p95ResponseTimeMs)),
      ),
    ),
    el(
      'table',
      {},
      el('caption', {}, `按小时汇总，每档 ${trend.bucketHours} 小时，共 ${trend.buckets.length} 档`),
      el(
        'thead',
        {},
        el(
          'tr',
          {},
          el('th', { scope: 'col' }, '时段'),
          el('th', { scope: 'col' }, '检查'),
          el('th', { scope: 'col' }, '成功'),
          el('th', { scope: 'col' }, '成功率'),
          el('th', { scope: 'col' }, '平均响应'),
        ),
      ),
      el(
        'tbody',
        {},
        trend.buckets.map((bucket) => {
          const width = bucket.successRate === null ? 0 : Math.round(bucket.successRate * 1000) / 10

          return el(
            'tr',
            {},
            el('td', { class: 'small muted' }, hourFormat.format(new Date(bucket.start))),
            el('td', { class: 'mono' }, String(bucket.count)),
            el('td', { class: 'mono' }, String(bucket.successCount)),
            el(
              'td',
              {},
              el('span', { class: 'mono small' }, percent(bucket.successRate)),
              el(
                'div',
                { class: 'bar', role: 'img', 'aria-label': `成功率 ${percent(bucket.successRate)}` },
                el('span', { style: `width: ${width}%` }),
              ),
            ),
            el('td', { class: 'mono' }, formatLatency(bucket.avgResponseTimeMs)),
          )
        }),
      ),
    ),
  ]
}

async function monitorView(id) {
  if (!state.detail || state.detail.monitor.id !== id) {
    state.detail = await api(`/api/monitors/${id}`)
  }

  // The trend comes from the columnar event store, not from PostgreSQL, so a
  // fresh read is cheap and a failure here must not blank the whole page.
  const trend = await api(`/api/monitors/${id}/trend?hours=24&bucketHours=1`).catch(() => null)

  const { monitor, statuses } = state.detail

  return [
    el('p', { class: 'small muted' }, el('a', { href: '#/monitors' }, '← 返回监控列表')),
    el('h1', {}, monitor.name),
    el(
      'p',
      { class: 'lede' },
      el('span', { class: 'mono' }, monitor.url),
    ),
    el(
      'div',
      { class: 'card' },
      el(
        'dl',
        { class: 'facts' },
        el('dt', {}, '当前状态'),
        el('dd', {}, monitorPill(monitor)),
        el('dt', {}, '连续失败'),
        el('dd', {}, `${monitor.consecutiveFailures} / ${monitor.failureThreshold}`),
        el('dt', {}, '期望状态码'),
        el('dd', {}, monitor.expectedStatusCode === 0 ? '2xx–3xx' : String(monitor.expectedStatusCode)),
        el('dt', {}, '响应时间上限'),
        el('dd', {}, monitor.maxResponseTimeMs === null || monitor.maxResponseTimeMs === undefined ? '不限' : `${monitor.maxResponseTimeMs} ms`),
        el('dt', {}, '探测间隔'),
        el('dd', {}, `${monitor.intervalSeconds} 秒`),
        el('dt', {}, '超时'),
        el('dd', {}, `${monitor.timeoutMs} ms`),
        el('dt', {}, '上次检查'),
        el('dd', {}, `${formatDate(monitor.lastCheckedAt)}（${formatLatency(monitor.lastResponseTimeMs)}）`),
        el('dt', {}, '下次检查'),
        el('dd', {}, formatDate(monitor.nextCheckAt)),
      ),
    ),
    el('h2', {}, '近 24 小时检查趋势'),
    trendSection(trend),
    el('h2', {}, '最近检查'),
    statuses.length === 0
      ? el('p', { class: 'empty' }, '还没有检查记录。')
      : el(
          'table',
          {},
          el('caption', {}, `最近 ${statuses.length} 次`),
          el(
            'thead',
            {},
            el(
              'tr',
              {},
              el('th', { scope: 'col' }, '结果'),
              el('th', { scope: 'col' }, '状态码'),
              el('th', { scope: 'col' }, '响应'),
              el('th', { scope: 'col' }, '时间'),
              el('th', { scope: 'col' }, '说明'),
            ),
          ),
          el(
            'tbody',
            {},
            statuses.map((status) =>
              el(
                'tr',
                {},
                el('td', {}, status.status === 'online' ? pill('online', '正常') : pill('offline', '失败')),
                el('td', { class: 'mono' }, status.responseCode === null ? '—' : String(status.responseCode)),
                el('td', { class: 'mono' }, formatLatency(status.responseTimeMs)),
                el('td', { class: 'small muted' }, formatDate(status.checkedAt)),
                el('td', { class: 'small' }, status.errorMessage || ''),
              ),
            ),
          ),
        ),
  ]
}

function incidentsView() {
  const incidents = state.data?.incidents ?? []

  return [
    el('h1', {}, '故障'),
    el('p', { class: 'lede' }, '监控连续失败达到阈值时自动创建；恢复后自动解决。也可以手动确认或解决。'),
    incidents.length === 0
      ? el('p', { class: 'empty' }, '目前没有故障记录。')
      : el(
          'table',
          {},
          el('caption', {}, `共 ${incidents.length} 条`),
          el(
            'thead',
            {},
            el(
              'tr',
              {},
              el('th', { scope: 'col' }, '状态'),
              el('th', { scope: 'col' }, '标题'),
              el('th', { scope: 'col' }, '严重度'),
              el('th', { scope: 'col' }, '创建时间'),
              el('th', { scope: 'col' }, el('span', { class: 'visually-hidden' }, '操作')),
            ),
          ),
          el(
            'tbody',
            {},
            incidents.map((incident) =>
              el(
                'tr',
                {},
                el('td', {}, pill(incident.currentState.toLowerCase(), incidentLabel(incident.currentState))),
                el(
                  'td',
                  {},
                  incident.title,
                  incident.monitorId ? el('p', { class: 'hint' }, el('a', { href: `#/monitors/${incident.monitorId}` }, '查看监控')) : null,
                  el('p', { class: 'hint' }, incident.description),
                ),
                el('td', { class: 'small' }, incident.severity),
                el('td', { class: 'small muted' }, formatDate(incident.createdAt)),
                el(
                  'td',
                  {},
                  el(
                    'div',
                    { class: 'row-actions' },
                    incident.currentState === 'Created'
                      ? el(
                          'button',
                          {
                            type: 'button',
                            onclick: async () => {
                              await api(`/api/incidents/${incident.id}/acknowledge`, { method: 'POST' }).catch((error) => flash(error.message))
                              await refresh()
                              render()
                            },
                          },
                          '确认',
                        )
                      : null,
                    incident.currentState !== 'Resolved'
                      ? el(
                          'button',
                          {
                            type: 'button',
                            onclick: async () => {
                              await api(`/api/incidents/${incident.id}/resolve`, { method: 'POST' }).catch((error) => flash(error.message))
                              await refresh()
                              render()
                            },
                          },
                          '解决',
                        )
                      : null,
                  ),
                ),
              ),
            ),
          ),
        ),
  ]
}

function statusPagesView() {
  const pages = state.data?.statusPages ?? []
  const monitors = state.data?.monitors ?? []
  const name = el('input', { id: 'status-page-name', type: 'text', required: true, placeholder: '公开状态页' })

  const form = el(
    'form',
    {
      class: 'inline',
      onsubmit: async (event) => {
        event.preventDefault()
        flash('')

        try {
          await api('/api/status-pages', { method: 'POST', body: { name: name.value } })
          await refresh()
          render()
          flash('状态页已创建。', 'ok')
        } catch (error) {
          flash(error.message)
        }
      },
    },
    el('div', { class: 'field', style: 'flex:1;min-width:220px' }, el('label', { for: 'status-page-name' }, '状态页名称'), name),
    el('button', { class: 'primary', type: 'submit' }, '创建状态页'),
  )

  const cards = pages.map((page) => {
    const selected = new Set(page.monitors.map((monitor) => monitor.id))

    return el(
      'section',
      { class: 'card', 'aria-labelledby': `page-${page.id}` },
      el('h2', { id: `page-${page.id}`, style: 'margin-top:0' }, page.name),
      el(
        'p',
        { class: 'hint' },
        '公开链接：',
        el('a', { href: `#/status/${page.slug}` }, `/status/${page.slug}`),
        page.isPublic ? '' : '（当前非公开）',
      ),
      el(
        'form',
        {
          onsubmit: async (event) => {
            event.preventDefault()
            const monitorIds = [...event.currentTarget.querySelectorAll('input[type="checkbox"]:checked')].map((input) => input.value)

            try {
              await api(`/api/status-pages/${page.id}/monitors`, { method: 'PUT', body: { monitorIds } })
              await refresh()
              render()
              flash('状态页包含的监控已保存。', 'ok')
            } catch (error) {
              flash(error.message)
            }
          },
        },
        el(
          'fieldset',
          { style: 'border:0;padding:0;margin:0 0 12px' },
          el('legend', { class: 'small muted', style: 'padding:0 0 8px' }, '在此状态页展示的监控'),
          monitors.length === 0
            ? el('p', { class: 'hint' }, '先在「监控」里添加监控。')
            : el(
                'ul',
                { class: 'checklist' },
                monitors.map((monitor) =>
                  el(
                    'li',
                    {},
                    el('input', {
                      type: 'checkbox',
                      id: `sp-${page.id}-${monitor.id}`,
                      value: monitor.id,
                      checked: selected.has(monitor.id),
                    }),
                    el('label', { for: `sp-${page.id}-${monitor.id}` }, `${monitor.name}（${statusLabel(monitor.currentStatus)}）`),
                  ),
                ),
              ),
        ),
        el(
          'div',
          { class: 'form-actions' },
          el('button', { type: 'submit', class: 'primary' }, '保存'),
          deleteButton({
            base: '删除状态页',
            confirmText: `确认删除状态页「${page.name}」？`,
            onConfirm: async () => {
              try {
                await api(`/api/status-pages/${page.id}`, { method: 'DELETE' })
                await refresh()
                render()
              } catch (error) {
                flash(error.message)
              }
            },
          }),
        ),
      ),
    )
  })

  return [
    el('h1', {}, '状态页'),
    el('p', { class: 'lede' }, '状态页把选中的监控聚合成一个可以分享的页面，数据同样来自本地 PostgreSQL。'),
    el('section', { class: 'card', 'aria-labelledby': 'new-status-page', style: 'margin-bottom:20px' }, el('h2', { id: 'new-status-page', style: 'margin-top:0' }, '新建状态页'), form),
    pages.length === 0 ? el('p', { class: 'empty' }, '还没有状态页。') : el('h2', {}, '已有状态页'),
    ...cards,
  ]
}

async function publicStatusView(slug) {
  let payload

  try {
    payload = await api(`/api/public/status/${encodeURIComponent(slug)}`)
  } catch (error) {
    return [el('h1', {}, '状态页'), el('p', { class: 'alert error', role: 'alert' }, error.message), el('p', {}, el('a', { href: '#/status-pages' }, '← 返回状态页列表'))]
  }

  const down = payload.monitors.filter((monitor) => monitor.currentStatus === 'offline')

  return [
    el('p', { class: 'small muted' }, el('a', { href: '#/status-pages' }, '← 返回状态页列表')),
    el('h1', {}, payload.name),
    el('p', { class: 'lede' }, payload.description || '服务运行状态。'),
    el(
      'p',
      {
        class: `status-hero ${payload.monitors.length === 0 ? 'neutral' : down.length === 0 ? 'ok' : 'bad'}`,
        role: 'status',
        'aria-live': 'polite',
      },
      payload.monitors.length === 0 ? '还没有监控' : down.length === 0 ? '所有监控正常' : `${down.length} / ${payload.monitors.length} 个监控故障`,
    ),
    payload.monitors.length === 0
      ? el('p', { class: 'empty' }, '这个状态页还没有选中任何监控。')
      : el(
          'ul',
          { class: 'status-list' },
          payload.monitors.map((monitor) =>
            el(
              'li',
              {},
              el(
                'div',
                {},
                el('p', {}, monitor.name),
                el(
                  'p',
                  { class: 'small muted mono' },
                  `${monitor.url} · 上次检查 ${formatDate(monitor.lastCheckedAt)}`,
                ),
              ),
              monitorPill(monitor),
            ),
          ),
        ),
    el('p', { class: 'hint' }, `直接访问 /status/${slug} 可以得到同样的公开页面。`),
  ]
}

async function testEndpointsView() {
  let payload

  try {
    payload = await api('/api/mock/status')
  } catch (error) {
    return [el('h1', {}, '内置测试接口'), el('p', { class: 'alert error', role: 'alert' }, error.message)]
  }

  const { ok, unstable, slow } = payload.endpoints

  const rows = [
    ['稳定接口', ok.url, '永远返回 200，用来验证「监控成功」这条链路。'],
    ['可控故障接口', unstable.url, '由下面的开关控制：平时返回 200，演练时返回 503。'],
    ['慢速接口', slow.url, '默认延迟 6 秒再返回 200；可加 ?delayMs=3000 自定义（0–30000 毫秒），用来验证超时与「响应时间上限」。'],
  ]

  const failing = Boolean(unstable.failing)

  return [
    el('h1', {}, '内置测试接口'),
    el(
      'p',
      { class: 'lede' },
      '一组随应用内置的演练接口，用来把「监控 → 故障 → 恢复」整条链路在本机跑通，不依赖外网。把地址原样复制进「监控」的 URL 即可。',
    ),
    el(
      'table',
      {},
      el('caption', {}, '内置的监控演练接口'),
      el(
        'thead',
        {},
        el('tr', {}, el('th', { scope: 'col' }, '名称'), el('th', { scope: 'col' }, '地址'), el('th', { scope: 'col' }, '说明')),
      ),
      el(
        'tbody',
        {},
        rows.map(([name, url, note]) =>
          el('tr', {}, el('td', {}, name), el('td', { class: 'mono' }, url), el('td', { class: 'small muted' }, note)),
        ),
      ),
    ),
    el('h2', {}, '故障演练开关'),
    el(
      'p',
      { class: 'small muted' },
      '把「可控故障接口」切到故障后，它的检查就会失败；连续失败达到阈值会自动建故障，切回正常后故障自动解决。开关状态保存在内存里，重启应用后恢复为正常。',
    ),
    el('p', { class: 'hint', role: 'status' }, failing ? '当前状态：故障（返回 503）' : '当前状态：正常（返回 200）'),
    el(
      'button',
      {
        type: 'button',
        class: 'primary',
        onclick: async () => {
          try {
            await api('/api/mock/unstable', { method: 'POST', body: { failing: !failing } })
            render()
            flash(failing ? '演练结束：可控故障接口已恢复 200。' : '演练开始：可控故障接口现在返回 503。', 'ok')
          } catch (error) {
            flash(error.message)
          }
        },
      },
      failing ? '结束演练（恢复 200）' : '开始演练（返回 503）',
    ),
  ]
}

function settingsView() {
  const settings = state.data?.settings ?? {
    timeZone: 'Asia/Shanghai',
    defaultIntervalSeconds: 60,
    defaultFailureThreshold: 3,
    statusPageShowTrend: true,
  }

  const timeZone = el('input', {
    id: 'settings-timezone',
    type: 'text',
    value: settings.timeZone,
    list: 'settings-timezone-options',
    required: true,
    autocomplete: 'off',
  })
  const interval = el('input', {
    id: 'settings-interval',
    type: 'number',
    value: String(settings.defaultIntervalSeconds),
    min: '15',
    max: '86400',
    step: '5',
    required: true,
  })
  const threshold = el('input', {
    id: 'settings-threshold',
    type: 'number',
    value: String(settings.defaultFailureThreshold),
    min: '1',
    max: '20',
    required: true,
  })
  const showTrend = el('input', { id: 'settings-trend', type: 'checkbox', checked: settings.statusPageShowTrend })

  const zones = [
    'Asia/Shanghai',
    'Asia/Tokyo',
    'Asia/Singapore',
    'Europe/London',
    'Europe/Berlin',
    'America/New_York',
    'America/Los_Angeles',
    'UTC',
  ]

  const form = el(
    'form',
    {
      class: 'stack',
      onsubmit: async (event) => {
        event.preventDefault()
        flash('')

        try {
          const result = await api('/api/settings', {
            method: 'PATCH',
            body: {
              timeZone: timeZone.value.trim(),
              defaultIntervalSeconds: Number(interval.value),
              defaultFailureThreshold: Number(threshold.value),
              statusPageShowTrend: showTrend.checked,
            },
          })

          state.data = { ...state.data, settings: result.settings }
          render()
          flash('设置已保存。退出应用再打开，这些值仍然在。', 'ok')
        } catch (error) {
          flash(error.message)
        }
      },
    },
    el(
      'div',
      { class: 'field' },
      el('label', { for: 'settings-timezone' }, '时区'),
      timeZone,
      el('datalist', { id: 'settings-timezone-options' }, zones.map((zone) => el('option', { value: zone }))),
      el('p', { class: 'hint' }, '监控检查时间、状态页上的时间都按这个时区显示。'),
    ),
    el(
      'div',
      { class: 'field' },
      el('label', { for: 'settings-interval' }, '新监控的默认间隔（秒）'),
      interval,
      el('p', { class: 'hint' }, '新建监控时表单预填这个值，最短 15 秒。'),
    ),
    el(
      'div',
      { class: 'field' },
      el('label', { for: 'settings-threshold' }, '新监控的默认连续失败阈值'),
      threshold,
      el('p', { class: 'hint' }, '达到这个次数才自动建故障，已有监控不受影响。'),
    ),
    el(
      'div',
      { class: 'field' },
      el('label', { for: 'settings-trend' }, el('span', {}, '状态页显示近 24 小时可用率')),
      showTrend,
      el('p', { class: 'hint' }, '关掉后公开状态页只显示当前状态，不显示 24 小时统计。'),
    ),
    el('div', { class: 'form-actions' }, el('button', { class: 'primary', type: 'submit' }, '保存设置')),
  )

  return [
    el('h1', {}, '设置'),
    el('p', { class: 'lede' }, '这些设置保存在数据目录里，和监控数据一起持久化。'),
    el('div', { class: 'card' }, form),
  ]
}

async function runtimeView() {
  let status

  try {
    status = await api('/api/migration/status')
  } catch (error) {
    return [el('h1', {}, '运行状态'), el('p', { class: 'alert error', role: 'alert' }, error.message)]
  }

  const serviceRows = Object.entries(status.services).map(([name, info]) =>
    el(
      'tr',
      {},
      el('td', { class: 'mono' }, name),
      el('td', {}, info.implementation),
      el('td', {}, info.status === 'ready' ? pill('online', '就绪') : pill('acknowledged', '未迁移')),
      el('td', { class: 'small muted' }, info.reason || ''),
    ),
  )

  return [
    el('h1', {}, '运行状态'),
    el('p', { class: 'lede' }, '迁移后的组件实现与数据落地位置，用于核对“随包运行”的范围。'),
    el(
      'div',
      { class: 'card' },
      el(
        'dl',
        { class: 'facts' },
        el('dt', {}, '上游版本'),
        el('dd', {}, `${status.upstream.version}（${status.upstream.license}）`),
        el('dt', {}, '上游提交'),
        el('dd', { class: 'mono' }, status.upstream.commit),
        el('dt', {}, '数据目录'),
        el('dd', { class: 'mono' }, status.persistence.dataRoot),
        el('dt', {}, '引擎'),
        el('dd', { class: 'mono' }, status.engine || '—'),
      ),
    ),
    el('h2', {}, '组件'),
    el(
      'table',
      {},
      el('caption', {}, '所有数据都在本机，不依赖外部服务'),
      el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, '组件'), el('th', { scope: 'col' }, '实现'), el('th', { scope: 'col' }, '状态'), el('th', { scope: 'col' }, '说明'))),
      el('tbody', {}, serviceRows),
    ),
    el('h2', {}, '数据库迁移'),
    el('ul', {}, status.persistence.migrations.map((name) => el('li', { class: 'mono small' }, name))),
    el('h2', {}, '数据量'),
    el(
      'table',
      {},
      el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, '表'), el('th', { scope: 'col' }, '行数'))),
      el(
        'tbody',
        {},
        Object.entries(status.persistence.rows).map(([table, count]) => el('tr', {}, el('td', { class: 'mono' }, table), el('td', {}, String(count)))),
      ),
    ),
  ]
}

/* ----------------------------------------------------------------- render */

async function render() {
  const app = document.getElementById('app')
  state.route = parseRoute()

  if (!state.session) {
    app.replaceChildren(authView())
    document.title = 'OneUptime · 登录'
    return
  }

  let content
  try {
    if (state.route.name === 'monitor') content = await monitorView(state.route.id)
    else if (state.route.name === 'incidents') content = incidentsView()
    else if (state.route.name === 'status-pages') content = statusPagesView()
    else if (state.route.name === 'public-status') content = await publicStatusView(state.route.slug)
    else if (state.route.name === 'test-endpoints') content = await testEndpointsView()
    else if (state.route.name === 'settings') content = settingsView()
    else if (state.route.name === 'runtime') content = await runtimeView()
    else content = monitorsView()
  } catch (error) {
    content = [el('h1', {}, '出错了'), el('p', { class: 'alert error', role: 'alert' }, error.message)]
  }

  app.replaceChildren(...shell(content))
  document.title = `OneUptime · ${state.route.name}`
}

window.addEventListener('hashchange', () => {
  state.detail = null
  void render()
})

void boot()

// The agent-facing actions live in their own module: it imports `acde:actions`,
// which only exists inside the Dopame runtime.
void import('./actions.js')
  .then((module) => module.register())
  .catch(() => {})
