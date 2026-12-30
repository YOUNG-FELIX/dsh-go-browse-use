/**
 * dsh-go-browse-use — dsh-go 原生插件
 *
 * 干三件事：
 *   1. 把 browser-bridge 服务起在引擎进程里（127.0.0.1:8790），随引擎自启，
 *      不用再单独 `node bb.js`。
 *   2. 给助手注册一个 `browser` 工具 —— 这是关键：装了插件之后是我这边
 *      「能调浏览器」，用户不用每次自己写脚本去 curl。
 *   3. 给用户一块面板：看在线状态、配对码、已配对实例、吊销，加一行胶囊。
 *
 * 端口 8790 而非 8765，因为 8765 已被 Mika 的 MCP 服务占用。
 */
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-go-browse-use'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'dsh-go', 'browser-bridge')
const PORT = Number(process.env.BB_PORT || 8790)
const STATE_FILE = path.join(DATA_DIR, 'enabled.json')

/** 单例：引擎热重载时不要重复监听。 */
let live = { api: null, error: null, at: 0 }

/** 面板开着时记下它的重画函数，开关/授权变化可以直接推。 */
let panelEmit = null
/** 开关正在动：'on' | 'off' | null。渲染时优先显示它。 */
let busy = null
/* 操作日志的正文：视图里 codeBlock 的 code 只能是字面字符串（App 的
 * 绑定只认 text/metric 这类字段，不认 code），所以日志正文放在这里，
 * 视图函数每次重画时把它填进 codeBlock 节点。
 * 数据流仍然是 data() 推的那一份 —— 这里只是把内容搬进视图的字面量。 */
let lastLogText = ''

/** 有面板开着就重画一次。 */
function pushPanel() {
  try { panelEmit?.() } catch { /* 面板已关 */ }
}

/* 动作 → 桥接命令。全表唯一来源，execute 与自检共用同一份。 */
const CMD_MAP = {
  tabs: 'tabs.list', text: 'page.text', html: 'page.html', links: 'page.links',
  info: 'page.info', meta: 'page.meta', query: 'page.query', snapshot: 'page.snapshot',
  eval: 'page.eval',
  click: 'page.click', fill: 'page.fill', scroll: 'page.scroll', wait: 'page.wait',
  shot: 'screenshot', cookies: 'cookies.get', history: 'history.search',
  bookmarks: 'bookmarks.search',
  /* goto 历史上映射到 tab.open —— 那是「新建一个标签」，
   * 每跳一次就多一个标签，用户已明确反感。改成 nav.goto：
   * 原地跳转 + 跳前探活（不可达就直接取消，保住当前页）。 */
  goto: 'nav.goto',
  mark: 'page.mark', unmark: 'page.unmark',
  press: 'page.press', select: 'page.select',
  scrollto: 'page.scrollTo', waitfor: 'page.waitFor',
  dialog: 'page.dialog', help: 'page.help', observe: 'page.observe',
  back: 'nav.back', forward: 'nav.forward',
  bar: 'page.bar', ring: 'page.ring', agent: 'tab.agent', group: 'tab.group',
  fetch: 'net.fetch',
  /* 扩展早已实现、之前只能靠 raw 绕的命令，这次正式映射成动作：
   * 页面联系方式抽取、标签管理、扩展诊断日志。 */
  emails: 'extract.emails', phones: 'extract.phones',
  tabopen: 'tab.open', tabclose: 'tab.close', tabactivate: 'tab.activate',
  tabreload: 'tab.reload', tabget: 'tab.get',
  diag: 'diag.log', diagclear: 'diag.clear',
}

/* ---------- 开关 ---------- *
 * 桥接要占一个本地端口、让扩展一直长轮询，不该常开。开关落盘在
 * DATA_DIR/enabled.json，默认关；关掉时直接关监听，端口立刻释放。 */

function readEnabled() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))?.enabled === true
  } catch { return false }
}
function writeEnabled(v) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.writeFileSync(STATE_FILE, JSON.stringify({ enabled: !!v, at: new Date().toISOString() }))
  } catch { /* 写不进去就只影响下次启动的默认值 */ }
}
let enabled = readEnabled()

const requireCjs = createRequire(import.meta.url)
function loadCore() {
  return requireCjs(path.join(HERE, '..', 'bridge', 'bridge.cjs'))
}

async function ensureBridge(ctx) {
  if (!enabled) return null
  if (live.api) return live.api
  try {
    const core = loadCore()
    const api = await core.startBridge({
      port: PORT,
      host: '127.0.0.1',
      dataDir: DATA_DIR,
      unref: true,
      log: (line) => { try { ctx.logger?.info?.(`[browser-bridge] ${line}`) } catch { /* 引擎没有 logger */ } },
    })
    live = { api, error: null, at: Date.now() }
    return api
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    // 端口被占：说明另一个实例已经在跑（比如之前手动开过）。这时不报错，
    // 直接连过去用 —— /health 和 /rpc 都不需要我们持有 server 对象。
    if (/已被占用/.test(msg)) {
      const remote = makeRemote()
      live = { api: remote, error: null, at: Date.now(), external: true }
      return remote
    }
    live = { api: null, error: msg, at: Date.now() }
    throw e
  }
}

/** 打开开关：落盘 + 立刻起监听。 */
async function turnOn(ctx) {
  enabled = true
  writeEnabled(true)
  busy = 'on'
  pushPanel()                      // 立刻显示「正在打开…」
  try {
    await ensureBridge(ctx)
  } finally {
    busy = null
    pushPanel()                    // 起来（或失败）后推最终状态
  }
}

/** 关掉开关：落盘 + 立刻释放端口，扩展下次轮询就会失败并自己停下。 */
async function turnOff() {
  enabled = false
  writeEnabled(false)
  busy = 'off'
  pushPanel()
  const api = live.api
  live = { api: null, error: null, at: 0 }
  try { await api?.close?.() } catch { /* 已经关了 */ }
  busy = null
  pushPanel()
}

/** 端口被别的进程占着时的降级客户端：只发 HTTP，不持有 server。 */
function makeRemote() {
  const base = `http://127.0.0.1:${PORT}`
  /* 所有请求统一附令牌（P2-4）：之前 rpc/currentPairCode 不带 x-bb-token，
   * 而桥接的 /rpc、/paircode 都过鉴权，降级模式下这两条必然 403。 */
  const call = async (p, init) => {
    const tok = anyToken()
    const headers = { ...(init?.headers || {}), ...(tok ? { 'x-bb-token': tok } : {}) }
    const r = await fetch(base + p, { ...init, headers })
    const t = await r.text()
    let j = null
    try { j = t ? JSON.parse(t) : null } catch { /* 非 JSON */ }
    return { status: r.status, json: j, text: t }
  }
  return {
    port: PORT,
    external: true,
    health: async () => (await call('/health')).json,
    currentPairCode: async () => (await call('/paircode')).json,
    rpc: async (cmd, args, timeout, opts) => {
      /* 降级模式也要能取消：请求本身挂着 fetch，所以 signal 直接给 fetch；
       * 同时把 id 传给桥接，取消时桥接能把这条命令从队列里摘掉。 */
      const id = (opts && opts.id) || ('p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8))
      const init = {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cmd, args, timeout, id }),
        signal: opts?.signal,
      }
      let r
      try {
        r = await call('/rpc', init)
      } catch (e) {
        if (opts?.signal?.aborted) throw e
        return { ok: false, error: `HTTP 请求失败：${e?.message ?? e}`, code: 'TRANSPORT', retryable: true }
      }
      return r.json || { ok: false, error: `HTTP ${r.status}` }
    },
    jar: {
      fetch: async (url, opt) => {
        const r = await call('/jar/fetch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url, ...(opt || {}) }),
        })
        return r.json || { ok: false, error: `HTTP ${r.status}` }
      },
    },
    close: async () => {},
  }
}

/**
 * 读已配对实例。
 *
 * 不查 HTTP `/tokens` —— 那条路由要鉴权，面板里没有令牌可用。进程内直接调
 * bridge 的 tokensList()；降级模式（端口被别人占着）就直接读令牌文件。
 * 令牌在界面上只露前 10 位，吊销时靠前缀匹配。
 */
function readInstances() {
  try {
    if (live.api?.tokensList) {
      return live.api.tokensList().map((t) => ({ ...t, token: t.token }))
    }
    const raw = fs.readFileSync(path.join(DATA_DIR, 'tokens.json'), 'utf8')
    const j = JSON.parse(raw)
    return Object.entries(j || {}).map(([tok, m]) => ({
      token: tok.slice(0, 10) + '…',
      sid: m?.sid,
      label: m?.label || '扩展',
      createdAt: m?.createdAt,
      browser: m?.browser || '',
      ver: m?.ver || '',
    }))
  } catch { return [] }
}

/** 降级模式吊销：走 HTTP，令牌从文件里拿。 */
async function revokeOverHttp(target) {
  const tok = anyToken()
  if (!tok) return '还没有配对实例'
  const r = await fetch(`http://127.0.0.1:${PORT}/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-bb-token': tok },
    body: JSON.stringify({ token: target }),
  })
  const j = await r.json().catch(() => null)
  return j?.revoked ? `已吊销 ${j.revoked} 个` : '吊销失败'
}

/** 取一个可用令牌（吊销接口要鉴权）。 */
function anyToken() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'tokens.json'), 'utf8'))
    return Object.keys(j || {})[0] || null
  } catch { return null }
}

/** 这些动作作用在某个页面上，返回里要附「当前标签」定位行。 */
const TAB_ACTIONS = new Set(['text', 'html', 'links', 'query', 'snapshot', 'observe', 'meta', 'eval',
  'click', 'fill', 'press', 'select', 'scroll', 'scrollto', 'wait', 'waitfor', 'dialog', 'shot', 'goto', 'back', 'forward',
  'fetch', 'emails', 'phones'])

/* 导航超时后：目标页其实可能已经到了。
 * 查一次 tabs 列表，看有没有一个标签的 URL 就是我们要去的那一个。
 * 找到了就报成功，别让调用方重发 goto（重发 = 多开一个标签）。 */
async function checkLanded(api, action, a2) {
  try {
    const r = api.rpcGated
      ? await api.rpcGated('tabs.list', {}, 8000)
      : await api.rpc('tabs.list', {}, 8000)
    const tabs = r?.ok ? (r.data?.tabs || []) : []
    if (!tabs.length) return null
    const want = String(a2?.url || '').trim()
    if (action === 'goto' && want) {
      const hit = tabs.find((t) => t.url === want)
      if (hit) {
        return `目标页已经打开了：${hit.title || '(无标题)'}\n${hit.url}\n（tab ${hit.id}）\n`
          + '扩展没回包，但导航已经生效 —— 不要再发一次 goto。'
      }
    }
    if (action !== 'goto') {
      const agent = tabs.find((t) => t.agent)
      if (agent) {
        return `导航可能已完成（agent 标签现在在 ${agent.url}），扩展没回包。不要重发。`
      }
    }
  } catch { /* 查不到就当不明 */ }
  return null
}

/** health 在进程内是同步返回、降级客户端是 Promise —— 两种都要吃得下。 */
async function safeHealth(api) {
  if (!api?.health) return null
  try { return await api.health() } catch { return null }
}

/* ---------- 面板数据：把 health 翻译成人话 ---------- */

function statusOf(h) {
  if (busy === 'on') return { tone: 'warn', label: '正在打开…', detail: '在起监听，稍等一下' }
  if (busy === 'off') return { tone: 'warn', label: '正在关闭…', detail: '在释放 8790 端口' }
  if (!enabled) return { tone: 'info', label: '已关闭', detail: '开关关着，端口没监听' }
  if (!h) return { tone: 'bad', label: '桥接没起来', detail: '服务没在监听 8790' }
  /* 扩展版本过旧的提示挂在 detail 尾巴上：面板和 status 动作共用这份文案 */
  const outdated = h.extOutdated
    ? `；扩展版本 ${h.extVer || '?'} 过旧（需 ≥ ${h.minExtVer || '1.16.0'}），请更新扩展`
    : ''
  if (h.paired === 0) return { tone: 'warn', label: '等配对', detail: '装了扩展还没输配对码' + outdated }
  if (h.online) return { tone: h.extOutdated ? 'warn' : 'good', label: '已连接', detail: `轮询中 · 已服务 ${h.served} 条` + outdated }
  const ago = h.lastSeenAgoSec
  return {
    tone: 'warn',
    label: '扩展离线',
    detail: (ago === null ? '从没连上来过' : `${ago}s 前有心跳，现在不轮询`) + outdated,
  }
}


/** 面板数据：全部同步拼装，调用方负责取 h/pc。 */
/* 操作日志的正文。
 *
 * codeBlock 的 code 字段只能是字面字符串（App 的绑定解析不认 code），
 * 所以这里把正文拼好，既放进 data 供老 App 用，也存进 lastLogText
 * 让视图函数直接填进 codeBlock 节点。
 *
 * 每行格式：`14:23:01 ✓ page.text ⏱0.3s`
 *   ⏳ = 命令在队列里等了多久（扩展被系统挂起时会很离谱）
 *   ⏱ = 扩展自己执行了多久
 */
function logLines(h, zh) {
  const rows = Array.isArray(h?.log) ? h.log : []
  if (!rows.length) {
    lastLogText = zh ? '还没有操作记录' : 'No activity yet'
    return lastLogText
  }
  const text = rows.slice(0, 12).map((l) => {
    const t = String(l.at || '').slice(11, 19)
    /* 三态：pending（还没回包）/ ok / fail */
    const mark = l.ok === 'fail' ? '✗' : l.ok === 'ok' ? '✓' : '…'
    const note = l.note && l.note !== '下发' ? ' · ' + l.note : ''
    let tm = ''
    if (l.waitedMs != null && l.waitedMs > 500) tm += ` ⏳${(l.waitedMs / 1000).toFixed(1)}s`
    if (l.elapsedMs != null) tm += ` ⏱${(l.elapsedMs / 1000).toFixed(1)}s`
    return `${t} ${mark} ${l.cmd}${tm}${note}`
  }).join('\n')
  lastLogText = text
  return text
}

function buildData({ h, pc, zh }) {
  const s = statusOf(h)
  const tokens = readInstances()
  return {
            statusLabel: s.label,
            statusTone: s.tone,
            statusDetail: s.detail,
            toggleLabel: busy === 'on'
              ? (zh ? '正在打开…' : 'Opening…')
              : busy === 'off'
                ? (zh ? '正在关闭…' : 'Closing…')
                : enabled ? (zh ? '关闭桥接' : 'Turn off') : (zh ? '打开桥接' : 'Turn on'),
            toggleIcon: busy ? 'pending' : enabled ? 'power' : 'play',
            toggleHint: enabled
              ? (zh ? '关掉即释放 8790 端口，扩展会自己停下轮询' : 'Turning off frees port 8790; the extension stops polling')
              : (zh ? '只有打开时才会监听端口、扩展才能连上' : 'Off means no port is open and the extension cannot connect'),
            servedPercent: h?.online ? 100 : 0,
            servedLabel: enabled ? (h ? `${h.served} 条命令已服务` : '还没起来') : '开关关着',
            port: enabled ? String(PORT) : '—',
            paired: enabled ? `${h?.paired ?? 0}` : `${tokens.length}`,
            lastCmd: h?.lastCmd ? `${h.lastCmd.cmd} · ${String(h.lastCmd.at).slice(11, 19)}` : '还没有',
            pairCode: enabled ? (pc?.code ?? '------') : '------',
            pairHint: !enabled
              ? (zh ? '先打开桥接' : 'Turn the bridge on first')
              : zh
                ? `约 ${Math.round((pc?.expiresInSec ?? 0) / 60)} 分钟内有效，一次性`
                : `valid ~${Math.round((pc?.expiresInSec ?? 0) / 60)} min, single use`,
            instances: tokens.length
              ? tokens.map((t) => {
                  /* 名字优先用桥接按心跳补的「浏览器 版本 · 配对日」，
                   * 没有就退回 sid；还标出哪个是当前正在轮询的那个。 */
                  const name = t.label && !String(t.label).startsWith('未命名')
                    ? t.label
                    : (t.sid || (zh ? '未命名实例' : 'Unnamed'));
                  const live = !!t.sid && t.sid === (h && h.sid);
                  const bits = []
                  if (live) bits.push(zh ? '当前连接' : 'live now')
                  if (t.browser && !String(name).includes(t.browser)) bits.push(t.browser)
                  if (t.ver && !String(name).includes(t.ver)) bits.push('v' + t.ver)
                  bits.push((zh ? '配对于 ' : 'paired ') + String(t.createdAt || '').slice(0, 10))
                  return {
                    title: name,
                    subtitle: bits.join(' · '),
                    trailing: t.token,
                    icon: live ? 'check' : 'globe',
                    tone: live ? undefined : 'muted',
                    action: { id: 'revokeOne', args: { token: t.token } },
                  }
                })
              : [{ title: zh ? '还没有实例配对' : 'No paired instance', subtitle: zh ? '在浏览器扩展的设置页输上面的配对码' : 'Enter the code on the extension options page', icon: 'info' }],
            howto: zh
              ? '平时建议关着，要用浏览器再打开。打开浏览器的扩展管理 → 该扩展的选项/设置页 → 输配对码，装一次配一次。'
              : 'Keep it off by default; turn it on when you need the browser. Extension options → enter the code once.',
            /* 操作日志：面板最下面那块固定高度的文本块显示它。
             * 只给最近 12 条 —— 多了这块就撑高了，面板底部要占固定位置。 */
            logText: logLines(h, zh),
            logCount: Array.isArray(h?.log) ? h.log.length : 0,
  }
}

export function apply(ctx) {
  // 开关打开时才随引擎自启；关着就什么都不做。
  const boot = enabled
    ? ensureBridge(ctx).catch((e) => {
        try { ctx.logger?.warn?.(`[browser-bridge] 启动失败：${e?.message ?? e}`) } catch { /* noop */ }
        return null
      })
    : Promise.resolve(null)

  /* ---------- 给助手注册 browser 工具 ---------- */

  const registerTools = (scope) => {
    const defs = [
      {
        name: 'browser',
        description:
          'Drive the browser on this phone through the browser-bridge extension (Firefox or any Chromium-based browser that supports extensions). ' +
          'Actions: status, tabs, text, html, links, info, meta, query, snapshot, eval, click, fill, scroll, wait, ' +
          'goto, back, forward, shot, cookies, history, bookmarks, fetch, emails, phones, ' +
          'tabopen, tabclose, tabactivate, tabreload, tabget, diag, diagclear, paircode, raw, on, off. ' +
          'Interaction: press (Enter/Tab on a field — many search boxes only submit on Enter), ' +
          'select (a <select> dropdown; fill does not work there), scrollto (scroll an element into view), ' +
          'waitfor (wait for a selector/text/url instead of blind sleep), ' +
          'dialog (alert/confirm are intercepted and auto-answered, so the page never freezes; op=status reads what it asked), ' +
          'help (put a banner on the page asking the user to log in or finish a step, then wait for 继续), ' +
          'observe (info + snapshot in one round trip). ' +
          'Locating: snapshot numbers (aria-ref=e3) expire when the page reloads — ' +
          'use selector text=促智药奥拉西坦研究进展 instead when you know the visible text; ' +
          'snapshot scope=main limits the listing to the article area (filter sidebars otherwise flood it). ' +
          'Secrets: cookies never enter the context — cookies action returns metadata only (name/length/hash), ' +
          'and fetch makes the BROWSER send the request with its own cookies, so the value is never visible to the model; ' +
          'fetch with save=true downloads on the bridge side instead (jar cookies, binary-safe) and returns only a file path. ' +
          'Screenshots come back as a saved image file path plus dimensions, never as base64 text. ' +
          'Large results: anything over ~2KB is written to a file and only a summary comes back; ' +
          'pass file=true to force this even for small results (not one character in the context). ' +
          'Tabs: the assistant works in its own tab (agent op=pick/use/release) so it never steals your foreground; ' +
          'bar toggles the flowing light strip INSIDE the page and ring toggles the breathing halo inside the page; ' +
          'the animated marker on the browser TAB BAR is always on for the agent tab (that is the 1st position). ' +
          'Most actions return page content already redacted (phones, emails, card numbers, tokens masked); ' +
          'pass raw=true only when the masked value itself is the answer. ' +
          'The bridge is OFF by default to avoid keeping a port open: call status first, and use on/off '
          + 'to toggle it. It also requires the user to have installed and paired the browser-bridge extension; '
          + 'if it returns "没有扩展连上来过", tell the user to open the browser and pair the extension.',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['status', 'tabs', 'text', 'html', 'links', 'info', 'meta', 'query', 'snapshot', 'observe', 'eval',
                'click', 'fill', 'press', 'select', 'scroll', 'scrollto', 'wait', 'waitfor', 'dialog', 'help',
                'back', 'forward', 'goto', 'mark', 'unmark', 'shot', 'cookies', 'history', 'bookmarks',
                'bar', 'ring', 'agent', 'group', 'fetch',
                'emails', 'phones', 'tabopen', 'tabclose', 'tabactivate', 'tabreload', 'tabget', 'diag', 'diagclear',
                'paircode', 'raw', 'on', 'off'],
              description: 'What to do. status/tabs are the cheap ones — start there. on/off toggles the bridge switch. '
                + 'agent picks/releases the AI-owned tab; bar toggles the flowing light strip on it. '
                + 'group puts the AI tab into a tab group ("tucked away") — desktop browsers only. '
                + 'emails/phones extract contacts from the page; tabopen/tabclose/tabactivate/tabreload/tabget manage tabs directly; '
                + 'diag reads the extension diagnostic log, diagclear clears it.',
            },
            tab: { type: 'string', description: 'Tab id; omit for the active tab.' },
            selector: { type: 'string', description: 'CSS selector for query/click/fill/wait.' },
            value: { type: 'string', description: 'Text to type for fill.' },
            js: { type: 'string', description: 'Expression for eval; result must be JSON-serialisable.' },
            url: { type: 'string', description: 'For goto/fetch.' },
            waitUntil: { type: 'string', enum: ['load', 'domcontentloaded', 'none'],
              description: 'For goto: wait for the page to be ready (default load).' },
            timeoutMs: { type: 'number', description: 'For goto: how long to wait for the page (default 20000, max 30000).' },
            text: { type: 'string', description: 'Query text for query/history/bookmarks.' },
            limit: { type: 'number', description: 'Max items for links/query/history (default 100). For text: max lines per page of body text.' },
            offset: { type: 'number', description: 'For text: line offset to continue reading a long page (the reply carries nextOffset when more remains).' },
            save: { type: 'boolean', description: 'For fetch: download on the bridge side (jar cookies, binary-safe) and return only the saved file path.' },
            name: { type: 'string', description: 'For fetch with save=true: file name to save as.' },
            direction: { type: 'string', enum: ['up', 'down'], description: 'For scroll.' },
            key: { type: 'string', description: 'For press: Enter / Tab / Escape / ArrowDown / Backspace … (default Enter).' },
            index: { type: 'number', description: 'For select: option index (0-based).' },
            label: { type: 'string', description: 'For select: option label text.' },
            kind: { type: 'string', enum: ['selector', 'text', 'gone', 'url'],
              description: 'For waitfor: what to wait for (default selector).' },
            ms: { type: 'number', description: 'For wait/waitfor/help: timeout in ms.' },
            op: { type: 'string', enum: ['status', 'policy', 'clear', 'restore', 'pick', 'use', 'release',
              'group', 'ungroup', 'collapse', 'expand'],
              description: 'For dialog: read the log (default), set auto-answer policy, clear, or restore native dialogs. '
                + 'For agent: pick | use | release. '
                + 'For group: status | group (收进标签组) | ungroup (拿出来) | collapse | expand. '
                + '标签组只有桌面浏览器支持，手机/平板上会返回一句说明。' },
            message: { type: 'string', description: 'For help: what the user should do on this page.' },
            wait: { type: 'boolean', description: 'For help: wait for the user to press 继续 (default true).' },
            shot: { type: 'boolean', description: 'For observe: also capture a screenshot.' },
            data: { type: 'boolean', description: 'For shot: include the image data. The bridge decodes it and saves it to a file; the result carries the saved file path. Without it you only get metadata (mime/bytes).' },
            raw: { type: 'boolean', description: 'Skip redaction. Only when the masked value is what you need.' },
            file: { type: 'boolean', description: 'Force the result to disk: not one character enters the context, only a path is returned.' },
            method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'], description: 'For fetch.' },
            body: { type: 'string', description: 'Request body for fetch.' },
            headers: { type: 'string', description: 'Extra request headers as JSON, e.g. \'{"Content-Type":"application/x-www-form-urlencoded"}\'.' },
            scope: { type: 'string', description: 'Limit the action to one region of the page, e.g. main or .results. For snapshot/query.' },
          },
          required: ['action'],
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              ok: { type: 'boolean' },
            },
            required: ['text'],
          },
          render: (_a, v) => [{ type: 'text', text: typeof v?.text === 'string' ? v.text : String(v) }],
        },
        /* 超时预算（与 bridge.cjs 文件头那张表对齐）：
         * 工具声明 120s ≥ 插件调用 90s ≥ 桥接 rpc 90s ≥ 页内执行。
         * 之前声明只有 30s，wake-wait 路径（等扩展醒来再重发）永远走不完。 */
        timeoutMs: 120000,
        /* 后端是单队列 + 单 agent 标签串行执行，宿主并发下发会在同一标签上竞态 */
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          const a = String(args?.action || 'status')

          /* 取消通道。
           *
           * 宿主（dsh-tools）在用户点「停止」时会 abort exec.signal，
           * 但取消是协作式的：工具体必须自己观察这个信号。
           * 之前这个 execute 完全不读 exec.signal，于是：
           *   - 用户点停止 → 工具还在 await call(90000) → App 里点不动
           *   - 宿主超时（120s）→ 也要等工具体 promise 结束才返回
           * 表现就是「卡死到只能重启引擎」。
           *
           * 现在：signal 一响就立刻中止在途 RPC 与唤醒等待循环。 */
          const signal = exec?.signal
          const aborted = () => !!signal?.aborted

          /* 取消时抛出的错误：宿主按 AbortError 归类成 ABORTED，
           * 消息保留，不再被当成一次普通的工具失败。 */
          function abortError() {
            const reason = signal?.reason
            if (reason instanceof Error) return reason
            const e = new Error(typeof reason === 'string' && reason ? reason : 'tool call aborted')
            e.name = 'AbortError'
            return e
          }

          /* 让一个 await 在取消时立刻结束，而不是等它自己超时。
           * 桥接那一侧也收到了同一个 signal，会把命令从队列/pending 里摘掉。 */
          function raceAbort(promise) {
            if (!signal) return promise
            if (signal.aborted) {
              /* 已经取消了：底下那条请求可能自己也会因为 abort 而 reject
               * （降级模式的 fetch 就是这样）。这里必须把它吃掉，
               * 否则会冒出一个没人处理的 Promise 拒绝，在 Node 24 上会直接崩进程。 */
              Promise.resolve(promise).catch(() => {})
              return Promise.reject(abortError())
            }
            return new Promise((resolve, reject) => {
              const onAborted = () => reject(abortError())
              signal.addEventListener('abort', onAborted, { once: true })
              Promise.resolve(promise).then(
                (v) => { signal.removeEventListener('abort', onAborted); resolve(v) },
                (e) => { signal.removeEventListener('abort', onAborted); reject(e) },
              )
            })
          }

          /* 可中断的等待：用于「等扩展醒来」的轮询循环。 */
          function sleep(ms) {
            return raceAbort(new Promise((r) => setTimeout(r, ms)))
          }

          if (a === 'status') {
            const api = await ensureBridge(ctx).catch(() => live.api)
            const h = api ? await safeHealth(api) : null
            const s = statusOf(h)
            const lines = [
              `${s.label} — ${s.detail}`,
              enabled
                ? `端口 ${PORT} · 已配对 ${h?.paired ?? 0} 个实例 · 已服务 ${h?.served ?? 0} 条`
                : '桥接现在关着，端口没监听。要用先在面板里打开开关。',
            ]
            if (h?.lastCmd) lines.push(`上一条命令：${h.lastCmd.cmd} @ ${h.lastCmd.at}`)
            if (!enabled) lines.push('打开方式：输入框上方「浏览器桥接」→ 面板里点「打开桥接」。')
            else if (!h?.online) lines.push('要连上：打开浏览器 → 扩展设置页 → 输配对码（用 paircode 动作取）')
            return { ok: true, text: lines.join('\n') }
          }
          if (a === 'on' || a === 'off') {
            if (a === 'on') {
              await turnOn(ctx)
              const h = await safeHealth(live.api)
              return { ok: true, text: `桥接已打开，端口 ${PORT}。${h?.online ? '扩展在线' : '等扩展连上来'}。` }
            }
            await turnOff()
            return { ok: true, text: `桥接已关闭，${PORT} 端口已释放。` }
          }

          const api = await ensureBridge(ctx).catch(() => live.api)
          if (!api) {
            return {
              ok: false,
              text: enabled
                ? `桥接没起来：${live.error || '未知原因'}。检查 ${PORT} 端口是否被占用。`
                : '桥接开关关着，端口没监听。先在「浏览器桥接」面板里打开开关。',
            }
          }

          if (a === 'paircode') {
            const pc = await api.currentPairCode()
            const code = pc?.code ?? '?'
            const sec = pc?.expiresInSec ?? 0
            return { ok: true, text: `配对码 ${code}（${Math.round(sec / 60)} 分钟内有效，一次性）\n在浏览器扩展的设置页输入它。` }
          }

          /* fetch 落盘模式：不走扩展的 net.fetch（文本通道、二进制会坏），
           * 改走桥接侧 jar 代取 —— 用 jar 里的 cookie、二进制原样落盘，
           * 只回路径。下载 PDF/安装包这类事走这条。 */
          if (a === 'fetch' && args?.save === true) {
            if (!api.jar?.fetch) return { ok: false, text: '当前桥接不支持落盘下载（外部实例或旧版桥接）' }
            if (!args?.url) return { ok: false, text: 'fetch 落盘需要 url' }
            const out = await api.jar.fetch(String(args.url), {
              save: true,
              name: args?.name ? String(args.name) : undefined,
            })
            if (!out?.ok) return { ok: false, text: `下载失败：${out?.error || `HTTP ${out?.status ?? '?'}`}` }
            return { ok: true, text: `已下载到 ${out.path}（${out.bytes} 字节${out.contentType ? '，' + out.contentType : ''}）\n内容没有进入上下文，需要时再读这个文件。` }
          }

          const cmdMap = CMD_MAP
          // raw 只透传 args.text 里的真实命令名，不做映射
          const cmd = a === 'raw' ? String(args?.text || '').trim() : (cmdMap[a] || a)
          if (!cmd) return { ok: false, text: 'raw 需要在 text 里写命令名' }
          const a2 = {}
          if (args?.tab) a2.tabId = Number(args.tab)
          if (args?.selector) a2.selector = String(args.selector)
          /* 文字定位：click/fill 的 text 参数直接当 selector 用 */
          else if (args?.text && (a === 'click' || a === 'fill' || a === 'query' || a === 'scrollto')) {
            a2.selector = 'text=' + String(args.text)
          }
          if (args?.value !== undefined) a2.value = String(args.value)
          if (args?.js) a2.code = String(args.js)
          if (args?.url) a2.url = String(args.url)
          /* 导航同步点：goto 之后必须有个「页面好了」的信号，
           * 否则紧接着读页面会读到旧页或空壳。 */
          if (args?.waitUntil) a2.waitUntil = String(args.waitUntil)
          if (args?.timeoutMs) a2.timeoutMs = Math.min(Number(args.timeoutMs) || 20000, 30000)
          if (args?.text) a2.text = String(args.text)
          if (args?.limit) a2.limit = Math.min(Number(args.limit) || 100, 500)
          /* 正文分页：扩展 page.text 支持 offset/limit 并回 nextOffset，
           * 之前插件没透传 offset，长页面正文只能拿到第一段（P2-15）。 */
          if (args?.offset !== undefined) a2.offset = Math.max(0, Number(args.offset) || 0)
          /* eval 的超时：扩展 page.eval 读 a.timeout（也兼容 timeoutMs），
           * 之前插件只发 timeoutMs、扩展只读 timeout，模型设的超时永远不生效（P2-6）。 */
          if (a === 'eval' && a2.timeoutMs) a2.timeout = a2.timeoutMs
          if (args?.direction) a2.direction = String(args.direction)
          if (args?.raw === true) a2.raw = true
          /* 强制落盘：正文一个字都不进上下文，只给路径 */
          if (args?.file === true) a2.forceFile = true
          if (args?.method) a2.method = String(args.method).toUpperCase()
          if (args?.body !== undefined) a2.body = String(args.body)
          /* fetch 的自定义头：POST 带 body 时不指定 Content-Type 的话，
           * 服务端 request.form 读不到参数（实测踩过）。 */
          if (args?.headers) {
            try { a2.headers = JSON.parse(String(args.headers)) } catch { /* 不是 JSON 就忽略 */ }
          }
          /* 1.8.0 新增动作的参数：只透传用户真的给了的，避免把 undefined 送进页面脚本 */
          if (args?.key) a2.keys = String(args.key)
          if (args?.index !== undefined) a2.index = Number(args.index)
          if (args?.label) a2.label = String(args.label)
          if (args?.kind) a2.kind = String(args.kind)
          if (args?.ms) a2.ms = Math.min(Number(args.ms) || 15000, 25000)
          if (args?.op) a2.op = String(args.op)
          if (args?.message) a2.message = String(args.message)
          if (args?.wait === false) a2.wait = false
          if (args?.shot === true) a2.shot = true
          if (args?.data === true) a2.data = true
          if (args?.on === false) a2.on = false
          if (args?.scope) a2.scope = String(args.scope)

          /* 完全权限：一律直接下发，桥接那边也不问。 */
          const isNav = a === 'goto' || a === 'back' || a === 'forward'
          /* 下发命令时把取消信号一起带过去：桥接收到 abort 会立刻
           * 把这条命令从 pending/队列里摘掉（命令还没被扩展取走时，
           * 扩展醒来也不会再执行它）。 */
          const call = (ms) => raceAbort((api.rpcGated
            ? api.rpcGated(cmd, a2, ms, { signal })
            : api.rpc(cmd, a2, ms, { signal })));
          /* 调用预算统一 90s（超时预算表：工具 120s ≥ 插件 90s ≥ 桥接 90s）。
           * 之前普通命令只给 16s、导航 45s，页内 help/eval 的长等待
           * 注定先被掐断（P1-2）。
           *
           * 但 90s + 90s（重发）会超过工具声明的 120s，
           * 所以这里按「总预算」算：第一次调用与唤醒等待共享同一个截止时刻。 */
          const TOTAL_BUDGET_MS = 110000
          const startedAt = Date.now()
          const left = () => Math.max(0, TOTAL_BUDGET_MS - (Date.now() - startedAt))
          let out = await call(Math.min(90000, left()))
          /* 扩展被系统挂起/还没连上时，等它醒来后重发一次。
           * 只认桥接的结构化 code，不再按错误文案正则猜（P0-2）：
           *   SUSPENDED / NO_EXTENSION —— 命令根本没被取走，重发是安全的；
           *   TIMEOUT —— 命令已经交给扩展在执行了，动作可能已经发生，
           *              一律不重发（重发 = click/fill 执行两遍）。
           * 导航类同样不重发：先查目标页是不是已经到了。 */
          if (!out?.ok && (out?.code === 'SUSPENDED' || out?.code === 'NO_EXTENSION')) {
            if (isNav) {
              const landed = await checkLanded(api, a, a2)
              if (landed) return { ok: true, text: landed }
              return {
                ok: false,
                text: `导航结果不明：${out?.error || '超时'}\n`
                  + '目标页可能已经打开了（标签栏里能看见），但扩展没回包。\n'
                  + '先看 tabs 列表确认，不要重发 goto —— 重发会多开一个标签。',
              }
            }
            /* 等扩展醒来的窗口要盖住系统的冻结周期。
             * HarmonyOS 冻结后台页后，扩展靠 alarm 每分钟才可能被拉起，
             * 等待上限 105s（工具声明 120s 之内），每 3 秒问一次它醒没醒。
             *
             * 现在这个循环可中断：用户点「停止」时立刻退出，
             * 并且窗口按剩余总预算收窄 —— 不会因为「等醒来 + 再发一次」
             * 撑破工具声明的 120s。 */
            const WAKE_WAIT_MS = Math.min(105000, left())
            const t0 = Date.now()
            let woke = false
            while (Date.now() - t0 < WAKE_WAIT_MS) {
              await sleep(3000)
              if (aborted()) throw abortError()
              const h = await safeHealth(api)
              if (h?.polling) { woke = true; break }
            }
            if (!woke) {
              return {
                ok: false,
                text: `扩展还被系统冻着，等了 ${Math.round((Date.now() - t0) / 1000)}s 也没醒。\n`
                  + '这一步没法靠这边加速 —— 把浏览器切到前台晃一下通常就能唤醒它。\n'
                  + '（面板底部「操作日志」里能看出哪一条等在哪：⏳ 是排队时长，⏱ 是执行耗时。）',
              }
            }
            /* 唤醒后重发：剩余预算不够就不要再开一条 90s 的命令。 */
            const rest = left()
            if (rest < 5000) {
              return {
                ok: false,
                text: `扩展醒了，但这条命令的等待预算已经用完（剩 ${Math.round(rest / 1000)}s）。\n`
                  + '再发一次就超出了这次调用的时限，请重新调用。',
              }
            }
            out = await call(Math.min(90000, rest))
          }
          if (!out?.ok) {
            const bits = [`失败：${out?.error || '未知错误'}`]
            if (out?.code) bits.push(`（${out.code}）`)
            if (out?.hint) bits.push(out.hint)
            if (out?.retryable) bits.push('可以重试一次：扩展被系统挂起时，等它醒来再发同一条。')
            if (out?.elapsedMs) bits.push(`（耗时 ${(out.elapsedMs / 1000).toFixed(1)}s）`)
            return { ok: false, text: bits.join('\n') }
          }
          const d = out.data
          let text = typeof d === 'string' ? d : JSON.stringify(d, null, 1)
          if (text.length > 60000) text = text.slice(0, 60000) + '\n…（截断）'

          /* 在页面类动作后面固定追一行「当前标签」：不然过几轮就分不清刚才读的是哪个页面。
           * page.info 是免审批的轻量命令，失败就静默跳过，不拖累主流程。 */
          if (TAB_ACTIONS.has(a)) {
            try {
              const info = await raceAbort((api.rpcGated
                ? api.rpcGated('page.info', { tabId: a2.tabId }, 5000)
                : api.rpc('page.info', { tabId: a2.tabId }, 5000)))
              const dd = info?.ok ? info.data : null
              if (dd?.url) {
                const t = (dd.title || '').trim()
                const tag = a2.tabId ? `（tab ${a2.tabId}）` : ''
                text += `\n\n── 当前标签${tag}：${t || '(无标题)'} — ${dd.url}`
              }
            } catch { /* 拿不到就不加 */ }
          }
          return { ok: true, text }
        },
      },
    ]
    for (const d of defs) {
      try { scope.tools.register(d) } catch (e) {
        try { ctx.logger?.warn?.(`[browser-bridge] 注册工具 ${d.name} 失败：${e?.message ?? e}`) } catch { /* noop */ }
      }
    }
  }

  /* ---------- 前置闸：敏感动作用 App 原生审批 ----------
   *
   * 面板不是一直开着的，所以不靠自建待批队列。返回 {kind:'ask'} 之后
   * dsh-tools 的 pipeline 会调 ctx.approval.request()，由 App 弹出它自己的
   * 授权框（和 bash 要授权时是同一个）。用户点「允许」才继续。
   *
   * 已记住的站点授权（1 小时内）直接放行，不重复弹。
   */
  /* 完全权限：一律放行，不弹审批。
   *
   * 用户明确要求「完全权限，受限没必要」。浏览器操控本身没有破坏性，
   * 结果也都过了脱敏（扩展侧内联脱敏 + 桥接侧 scrubSecrets），
   * 逐条弹审批只会把事情搅乱 —— 之前还会出现「用户一次都没点过，
   * 但工具报 the user rejected tool browser」这种误导。
   *
   * 数据保护不在这里做，也不需要在这里做：
   *   - cookie 真值永不出桥接（cookies.jar 落盘 0600，只回元数据）
   *   - 正文超阈值就转发到文件，不进上下文 */
  const gate = async (exec, next) => next()

  if (typeof ctx.on === 'function') {
    try { ctx.on('tools/pre-execute', gate) } catch (e) {
      try { ctx.logger?.warn?.(`[browser-bridge] 装不上审批闸：${e?.message ?? e}`) } catch { /* noop */ }
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (scope) => registerTools(scope))
  } else if (ctx.tools && typeof ctx.tools.register === 'function') {
    registerTools(ctx)
  }

  /* ---------- 原生界面 ---------- */

  ctx.inject(['dshGo'], (ngCtx) => {
    /* 胶囊：和 Mika 一样挂在输入框上方（composer.actions），
     * 点一下开抽屉里的面板。不再用 composer.strip —— 那个位置是和用量表共用的。 */
    ngCtx.dshGo.on('bbOpen', () => ({ open: 'panel:bbpanel' }))

    /* 面板：开关 + 状态 + 配对码 + 实例列表 + 吊销。 */
    ngCtx.dshGo.panel('bbpanel', {
      view: (scope, caps) => {
        const en = String(caps?.locale || '').startsWith('en')
        return {
        v: 2,
        type: 'stack',
        title: '浏览器桥接',
        children: [
          { type: 'metric', label: '状态', value: { $: 'data.statusLabel' }, tone: { $: 'data.statusTone' }, caption: { $: 'data.statusDetail' } },
          { type: 'actions', items: [
            { label: { $: 'data.toggleLabel' }, action: 'toggle', icon: { $: 'data.toggleIcon' } },
          ] },
          { type: 'text', text: { $: 'data.toggleHint' }, tone: 'muted' },
          { type: 'progress', value: { $: 'data.servedPercent' }, label: { $: 'data.servedLabel' }, tone: 'info' },
          { type: 'keyValue', items: [
            { label: '端口', value: { $: 'data.port' } },
            { label: '已配对', value: { $: 'data.paired' } },
            { label: '上一条', value: { $: 'data.lastCmd' } },
          ] },
          { type: 'text', text: '配对码', tone: 'muted' },
          { type: 'text', text: { $: 'data.pairCode' }, style: { size: 'title', weight: 'semibold' } },
          { type: 'text', text: { $: 'data.pairHint' }, tone: 'muted' },
          { type: 'actions', items: [
            { label: '换配对码', action: 'newcode', icon: 'refresh' },
            { label: '刷新', action: 'refresh', icon: 'refresh' },
            { label: '全部吊销', action: 'revokeAll', icon: 'remove', style: 'plain' },
          ] },
          { type: 'text', text: '已配对实例', tone: 'muted' },
          { type: 'list', items: { $: 'data.instances' } },
          { type: 'callout', text: { $: 'data.howto' }, tone: 'info' },
          { type: 'actions', items: [
            { label: '自动配对', action: 'autoPair', icon: 'link' },
          ] },
          /* 操作日志：面板最下面一个代码块。
           * codeBlock 渲染出来跟对话里的 ```text 代码块一样 ——
           * 等宽、深底、有边框，比普通文字块更像「日志」。
           * 内容控制在 12 行以内，块的高度就固定住了。
           *
           * code 必须是字面字符串：App 的绑定只解析 text/metric/value
           * 这类字段，code 不吃绑定。所以正文放在 lastLogText 里，
           * 视图每次重画时填进去；日志一变就 ctx.dshGo.refresh 一下，
           * 让 App 重新取视图（视图里的字面量也跟着更新了）。 */
          { type: 'codeBlock', code: lastLogText || (en ? 'No activity yet' : '还没有操作记录'), language: 'text' },
        ],
        }
      },
      data: (scope, emit, caps) => {
        /* data 必须同步返回清理函数（桥接不 await 返回值）。但状态本身
         * 大部分是同步可得的：enabled、busy、实例表、进程内 health()。
         * 所以打开面板的第一帧就是对的，不用等异步读回来。 */
        let stopped = false
        const zh = !String(caps?.locale || '').startsWith('en')

        const snap = () => {
          let h = null
          try { h = live.api?.health?.() ?? null } catch { /* noop */ }
          let pc = null
          try { pc = live.api?.currentPairCode?.() ?? null } catch { /* noop */ }
          return { h, pc }
        }

        const draw = (h, pc) => {
          if (stopped) return
          const before = lastLogText
          emit(buildData({ h, pc, zh }))
          /* 日志正文变了就让 App 重新取视图 —— codeBlock 里装的是字面量，
           * 不刷新视图，那块代码块就会一直显示上一次的内容。
           * （App 收到 stale 通知后会重新拉 view，视图函数里再把
           *   最新的 lastLogText 填进去。） */
          if (lastLogText !== before) {
            try { ngCtx.dshGo.refresh('bbpanel', scope) } catch { /* 旧桥接没有 refresh */ }
          }
        }

        /* 开关一动，立刻重画 —— 不用等界面被手动刷新。 */
        const mine = () => { const { h, pc } = snap(); draw(h, pc) }
        panelEmit = mine

        const { h, pc } = snap()
        draw(h, pc)                  // 同步出首帧

        /* 面板开着时每 3 秒对一次：扩展上线/离线、服务条数变化
         * 都会自己反映出来，不用手动刷新。 */
        const tick = setInterval(() => { mine() }, 3000)

        return () => {
          stopped = true
          /* 只清自己那一个：面板刷新会重跑 data，新一帧已经占住 panelEmit 了，
           * 旧清理函数再置空就会把新面板的推送断掉。 */
          if (panelEmit === mine) panelEmit = null
          try { clearInterval(tick) } catch { /* noop */ }
        }
      },
      actions: {
        refresh: async () => {
          pushPanel()
          return { toast: '已刷新', refresh: true }
        },
        toggle: async () => {
          try {
            if (enabled) {
              await turnOff()
              return { toast: '桥接已关闭', refresh: true }
            }
            await turnOn(ctx)
            return { toast: '桥接已打开', refresh: true }
          } catch (e) {
            return { toast: `切换失败：${e?.message ?? e}` }
          }
        },
        autoPair: async () => {
          /* 只开桥接侧的「自动配对窗口」，不在面板这边换令牌（P0-1）：
           * 旧做法自己调 /pair 拿一枚令牌然后丢弃 —— TOKENS 从此非空，
           * 扩展自己的首次自动配对反而被永久堵死，还留下一枚活令牌。
           * 现在桥接只记一个窗口期，扩展下次自动配对请求才放行。 */
          try {
            const api = live.api
            if (!api?.openAutoPairWindow) return { toast: '桥接没起来（或外部实例不支持）' }
            const w = api.openAutoPairWindow()
            pushPanel()
            return { toast: `已开放自动配对 ${w.secondsLeft} 秒，去浏览器里让扩展连一次` }
          } catch { return { toast: '桥接没起来' } }
        },
        newcode: async () => {
          try {
            const api = live.api
            if (api?.genPairCode) api.genPairCode()
            else {
              await fetch(`http://127.0.0.1:${PORT}/paircode`, { headers: { 'x-bb-token': anyToken() || '' } })
            }
            return { toast: '新配对码已生成' }
          } catch { return { toast: '生成失败：桥接没起来' } }
        },
        revokeAll: async () => {
          try {
            if (live.api?.revokeToken) {
              const n = live.api.revokeToken('all')
              return { toast: n ? `已吊销 ${n} 个` : '还没有配对实例' }
            }
            return { toast: await revokeOverHttp('all') }
          } catch { return { toast: '吊销失败：桥接没起来' } }
        },
        revokeOne: async (scope, event) => {
          const target = String((event?.value || {}).token || '').replace('…', '')
          try {
            if (live.api?.revokeToken) {
              return live.api.revokeToken(target) ? { toast: '已吊销' } : { toast: '没找到这个实例' }
            }
            return { toast: await revokeOverHttp(target) }
          } catch { return { toast: '吊销失败' } }
        },
      },
    })
  })

  /* 卸载时关掉监听，避免热重载后端口残留 */
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      const api = live.api
      live = { api: null, error: null, at: 0 }
      Promise.resolve(api?.close?.()).catch(() => {})
    })
  }

  void boot
}