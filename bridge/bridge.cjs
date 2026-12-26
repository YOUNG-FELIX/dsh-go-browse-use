#!/usr/bin/env node
'use strict';
/*
 * 许可：MIT License（Copyright (c) 2026 dsh-go-browse-use contributors），全文见同目录 LICENSE.txt。
 *
 * browser-bridge / bridge.js
 *
 * 既能独立跑（node bridge.js），也能被 dsh-go 插件 import 后在同一进程里起。
 *
 * 协议（全部 JSON，鉴权见 authOk）：
 *   GET  /health              -> 状态；无令牌只给公开版（online/served 等），
 *                                带令牌才给完整版（含操作日志 lastCmd/log）
 *   POST /pair   {code,sid}   -> 配对码换令牌（唯一免鉴权的写接口，有失败限速）
 *   GET  /poll?sid=X&v=版本   -> 长轮询取命令，25s 空转 204
 *   POST /result {id,ok,data|error}  <- 扩展回报
 *   POST /rpc    {cmd,args,timeout}  -> 我发起命令，同步等结果
 *   GET  /paircode            -> 当前配对码
 *   GET  /tokens              -> 已配对实例
 *   POST /rotate              -> 拿有效旧令牌换新令牌（旧的当场作废）
 *   POST /revoke {token|all}  -> 吊销
 *   GET  /jar                 -> cookie jar 摘要（只有元数据）
 *   POST /jar/clear {host}    -> 清 jar
 *   POST /jar/fetch {url,…}   -> 桥接侧代取（可用 jar 里的 cookie，可落盘）
 *
 * 安全：令牌每装一次唯一；Origin 非扩展 scheme（moz-extension:// /
 * chrome-extension://）一律 403（防网页 CSRF）。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VERSION = '1.2.0';
const POLL_WAIT_MS = 25000;
const DEFAULT_RPC_TIMEOUT = 30000;
const PAIR_TTL_MS = 10 * 60 * 1000;

/* ---------- 超时预算（一张表，自上而下逐层递减） ----------
 *
 * 之前四层各写各的（工具 30s / 插件 16s / 桥接 60s / 页内 help 120s），
 * 互相矛盾：help 注定先被桥接掐断、wake 路径总长超过工具声明。
 * 现在统一从这里取值，插件侧 lib/index.js 有一张对应的表，两边一起改。
 *
 *   工具声明 120s ≥ 插件调用 90s ≥ 桥接 rpc 上限 90s ≥ 页内执行
 *   （eval ≤30s、help ≤90s、普通页内动作各自更短）
 *   扩展 handle 看门狗 100s：比桥接上限略大，保证桥接先超时、
 *   扩展随后自己复位，不会两边同时卡死。
 */
const RPC_MAX_MS = 90000;        /* 桥接 rpc 超时钳制上限 */
const EXT_WATCHDOG_MS = 100000;  /* 仅作文档对照：扩展 handle() 的看门狗在 background.js */
const MIN_EXT_VER = '1.16.0';    /* 低于这个版本的扩展连上时，health 里标 extOutdated */

/** 版本号比较：'1.16.0' vs '1.9.0'。解析不了返回 0（不误报过旧）。 */
function cmpVer(a, b) {
  const pa = String(a || '').split('.').map((x) => parseInt(x, 10));
  const pb = String(b || '').split('.').map((x) => parseInt(x, 10));
  if (pa.some(Number.isNaN) || pb.some(Number.isNaN)) return 0;
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}
/* 令牌寿命：到期后扩展必须重新换一枚，避免一枚令牌永久有效。
 * 扩展侧会在收到 token-expired 后自动重新配对。 */
const TOKEN_TTL_MS = Number(process.env.BB_TOKEN_TTL_MS || 24 * 60 * 60 * 1000);

/* 值永远不出桥接进程的命令。结果在这里被剥掉字段，工具层也拿不到原值。
 * 这是最后一道闸：即使扩展被改坏、或者有人绕过工具直接调 /rpc，也拿不到。 */
const SECRET_FIELDS = new Set(['value', 'pairs', 'cookie', 'set-cookie']);

/* 超过这个字节数就不进上下文，改写成「转发到文件 + 摘要」 */
const FORWARD_THRESHOLD = Number(process.env.BB_FORWARD_THRESHOLD || 2000);

/* ---------- 状态文件 ---------- */

function makeStore(dir) {
  const ensureDir = () => { try { fs.mkdirSync(dir, { recursive: true }) } catch (_) {} };
  ensureDir();
  const TOKENS_FILE = path.join(dir, 'tokens.json');
  const PAIR_FILE = path.join(dir, 'paircode.json');

  function loadTokens() {
    try {
      const j = JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8'));
      if (j && typeof j === 'object' && !Array.isArray(j)) return j;
    } catch (_) {}
    return {};
  }
  function saveTokens(t) {
    // 目录可能被外部删掉（检查器用临时 HOME、用户清缓存），写之前再确保一次。
    try {
      ensureDir();
      fs.writeFileSync(TOKENS_FILE, JSON.stringify(t, null, 2) + '\n', { mode: 0o600 });
    } catch (_) { /* 落盘失败不该让桥接崩：内存态仍然可用 */ }
  }
  function loadPair() {
    try {
      const j = JSON.parse(fs.readFileSync(PAIR_FILE, 'utf8'));
      if (j && j.code) return j;
    } catch (_) {}
    return null;
  }
  function savePair(p) {
    try {
      ensureDir();
      fs.writeFileSync(PAIR_FILE, JSON.stringify(p, null, 2) + '\n', { mode: 0o600 });
    } catch (_) { /* 同上 */ }
  }
  return { dir, loadTokens, saveTokens, loadPair, savePair };
}

/* ---------- cookie jar：值只在这里，永不回传 ---------- */

function makeJar(dir) {
  const FILE = path.join(dir, 'jar.json');
  let J = {};
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) J = raw;
  } catch (_) {}

  const persist = () => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(FILE, JSON.stringify(J, null, 2) + '\n', { mode: 0o600 });
    } catch (_) {}
  };

  /** 收下扩展报来的全值，只留在本进程 + 0600 文件里 */
  function absorb(url, pairs) {
    let host = '';
    try { host = new URL(url).host; } catch (_) { host = String(url || ''); }
    const list = (pairs || []).map((c) => ({
      name: String(c.name || ''),
      value: String(c.value == null ? '' : c.value),
      domain: String(c.domain || host),
      path: String(c.path || '/'),
    })).filter((c) => c.name);
    J[host] = { host, at: new Date().toISOString(), cookies: list };
    persist();
    return {
      host,
      count: list.length,
      // 回给模型的是这个：足够判断 jar 里有什么，但推不回值
      names: list.map((c) => c.name),
      bytes: list.reduce((n, c) => n + c.name.length + c.value.length, 0),
    };
  }

  function headerFor(u) {
    let host = '';
    try { const p = new URL(u); host = p.host; } catch (_) { return ''; }
    const e = J[host];
    if (!e) return '';
    return e.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  }

  function summary() {
    return Object.keys(J).map((h) => ({
      host: h, count: J[h].cookies.length, at: J[h].at,
      names: J[h].cookies.map((c) => c.name),
    }));
  }

  function clear(h) {
    if (h === 'all' || !h) { J = {}; persist(); return true; }
    if (J[h]) { delete J[h]; persist(); return true; }
    return false;
  }

  return { absorb, headerFor, summary, clear, file: FILE };
}

/* ---------- 转发：大块内容不进口袋，落盘 + 摘要 ---------- */

function makeSink(dir) {
  const D = path.join(dir, 'forward');
  function put(name, body) {
    try {
      fs.mkdirSync(D, { recursive: true });
      const safe = String(name || 'blob').replace(/[^\w.\-]+/g, '_').slice(0, 60);
      const fp = path.join(D, `${Date.now()}-${safe}`);
      fs.writeFileSync(fp, String(body ?? ''), { mode: 0o600 });
      return fp;
    } catch (_) { return null; }
  }
  /* 二进制版（截图落盘用）：内容是 Buffer，不走文本编码。 */
  function putBinary(name, buf) {
    try {
      fs.mkdirSync(D, { recursive: true });
      const safe = String(name || 'blob.bin').replace(/[^\w.\-]+/g, '_').slice(0, 60);
      const fp = path.join(D, `${Date.now()}-${safe}`);
      fs.writeFileSync(fp, buf, { mode: 0o600 });
      return fp;
    } catch (_) { return null; }
  }
  /* 预览的第一行常常是导航栏、登录入口、站点口号 —— 那是全文里最没用的部分，
   * 却占掉了预览的全部空间。这里跳过明显的导航/页眉行，
   * 尽量让预览落在正文的第一句上。 */
  const NAV_HINT = /^(首页|登录|注册|导航|搜索|更多|English|中文|简体|繁體|站内|返回|上一篇|下一篇|目录|主页|商城|客服|关于我们|隐私|版权|广告|当前位置|您所在位置|\s*$)/;
  function pickHead(lines) {
    const clean = lines.map((l) => l.trim()).filter(Boolean);
    const good = clean.find((l) => !NAV_HINT.test(l) && l.length > 12);
    return (good || clean[0] || '').slice(0, 160);
  }
  function summaryOf(s) {
    const str = String(s ?? '');
    const lines = str.split('\n');
    const clean = lines.map((l) => l.trim()).filter(Boolean);
    const good = clean.filter((l) => !NAV_HINT.test(l));
    const preview = (good.length ? good : clean).slice(0, 6).join(' \u00b7 ').slice(0, 400);
    return {
      bytes: Buffer.byteLength(str),
      lines: lines.length,
      preview,
      head: pickHead(lines),
    };
  }
  return { put, putBinary, summaryOf, dir: D };
}

/* ---------- 出站结果消毒：兜底，不依赖扩展自律 ---------- */

function scrubSecrets(data, depth) {
  depth = depth || 0;
  if (depth > 12) return '[too deep]';
  if (data === null || typeof data !== 'object') return data;
  if (Array.isArray(data)) return data.map((x) => scrubSecrets(x, depth + 1));
  const out = {};
  for (const k of Object.keys(data)) {
    if (SECRET_FIELDS.has(String(k).toLowerCase())) continue; // 直接删字段，不给占位
    out[k] = scrubSecrets(data[k], depth + 1);
  }
  return out;
}

/* ---------- 主入口 ---------- */

/**
 * @param {object} opts
 * @param {number} [opts.port=8765]
 * @param {string} [opts.host='127.0.0.1']
 * @param {string} [opts.dataDir]  令牌/配对码存放目录
 * @param {(line:string)=>void} [opts.log]
 * @returns {Promise<{port:number, close:()=>Promise<void>, state:object, api:object}>}
 */
function startBridge(opts) {
  const o = opts || {};
  const PORT = Number(o.port || process.env.BB_PORT || 8790);
  const HOST = o.host || '127.0.0.1';
  const store = makeStore(o.dataDir || path.join(process.cwd(), 'bb-data'));
  const log = o.log || ((...a) => console.log('[bb]', ...a));

  const jar = makeJar(store.dir);
  const sink = makeSink(store.dir);

  let TOKENS = store.loadTokens();

  /* 老版本发的令牌没有 exp 字段，那样永远不会过期。加载时补一个：
   * 从「现在」起算一个 TTL —— 不追溯惩罚，也不让它无限期有效。 */
  {
    let patched = 0;
    for (const tok of Object.keys(TOKENS)) {
      const m = TOKENS[tok];
      if (m && typeof m === 'object' && !m.exp) { m.exp = Date.now() + TOKEN_TTL_MS; patched++; }
    }
    if (patched) store.saveTokens(TOKENS);
  }

  /* 配对码：终端/面板可见，10 分钟一次性 */
  let PAIR = store.loadPair() || { code: null, exp: 0, used: true };

  function genPairCode() {
    const code = String(Math.floor(100000 + Math.random() * 900000));
    PAIR = { code, exp: Date.now() + PAIR_TTL_MS, used: false };
    store.savePair(PAIR);
    return code;
  }
  function pairCodeValid(code) {
    if (!PAIR.code || PAIR.used) return false;
    if (Date.now() > PAIR.exp) return false;
    return String(code).trim() === PAIR.code;
  }
  function currentPairCode() {
    if (!PAIR.code || PAIR.used || Date.now() > PAIR.exp) genPairCode();
    return { code: PAIR.code, expiresInSec: Math.max(0, Math.round((PAIR.exp - Date.now()) / 1000)) };
  }

  function mintToken(sid) {
    const tok = crypto.randomBytes(24).toString('hex');
    const now = Date.now();
    TOKENS[tok] = {
      sid: String(sid || 'unknown').slice(0, 64),
      createdAt: new Date(now).toISOString(),
      exp: now + TOKEN_TTL_MS,
      label: '未命名实例 ' + String(sid || '?').slice(0, 6),
    };
    store.saveTokens(TOKENS);
    return tok;
  }
  /* 过期令牌就地清理，顺手把文件写回，免得 tokens.json 越积越大。 */
  function pruneExpired() {
    let n = 0;
    const now = Date.now();
    for (const tok of Object.keys(TOKENS)) {
      if (TOKENS[tok].exp && now > TOKENS[tok].exp) { delete TOKENS[tok]; n++; }
    }
    if (n) store.saveTokens(TOKENS);
    return n;
  }
  function tokenExpired(tok) {
    const m = TOKENS[tok];
    return !!(m && m.exp && Date.now() > m.exp);
  }
  function revokeToken(pref) {
    if (pref === 'all') {
      const n = Object.keys(TOKENS).length;
      TOKENS = {};
      store.saveTokens(TOKENS);
      return n;
    }
    const p = String(pref || '').replace('…', '').trim();
    // 空前缀会把「第一个令牌」当成命中（startsWith('') 恒真），必须挡住：
    // 面板里拿不到 token 时就会传空串，不清空列表反而误删一个。
    if (!p) return 0;
    for (const tok of Object.keys(TOKENS)) {
      if (tok === p || tok.startsWith(p)) {
        delete TOKENS[tok];
        store.saveTokens(TOKENS);
        return 1;
      }
    }
    return 0;
  }

  const state = {
    started: Date.now(),
    queue: [],
    waiter: null,
    pending: new Map(),
    lastSeen: 0,
    lastPollAt: 0,
    lastAuthFailAt: 0,
    sid: null,
    served: 0,
    polling: false,
    /* 已下发给扩展、还没回结果的命令数。与 polling 分开记：
     * polling 只表示「长轮询正挂着」，命令执行期间 polling=false 是正常的，
     * 之前用 polling 一个标志兼判两件事，执行超时被误报成「扩展被挂起」，
     * 插件据此重发、页面动作被执行两遍（P0-2）。 */
    inflight: 0,
    /* 自动配对窗口截止时刻：面板点「自动配对」后的一小段时间里，
     * 带扩展 Origin 的自动配对请求才放行（见 /pair 路由）。 */
    autoPairUntil: 0,
    lastCmd: null,
    lastSite: null,
    lastBadOrigin: null,
    extVer: null,
    extName: null,
    lastPollToken: null,
    /* 操作日志：最近 N 条命令的「时间 · 命令 · 结果」。
     * 面板底部那块固定高度的文本块直接显示它 —— 既有记录，
     * 又不用另开一个折叠区把面板撑长。 */
    log: [],
  };
  const LOG_MAX = 200;

  /* 配对码失败限速：连续猜错 5 次锁 1 分钟（P1-5）。
   * 只统计「带了非空配对码但不对」的尝试；扩展的空码自动配对被拒不计数，
   * 免得另一台已配对设备把正常输码的用户锁在外面。 */
  const pairGuard = { fails: 0, lockedUntil: 0 };

  /* 面板开自动配对窗口：窗口内扩展的自动配对请求放行。
   * 取代旧做法——面板自己去调 /pair 换一枚令牌然后丢弃：
   * 那会让 TOKENS 从此非空、把扩展自己的首次自动配对永久堵死，
   * 还留下一枚无人持有的活令牌（P0-1）。 */
  function openAutoPairWindow(ms) {
    state.autoPairUntil = Date.now() + (Number(ms) || 120000);
    return { until: state.autoPairUntil, secondsLeft: Math.max(0, Math.round((state.autoPairUntil - Date.now()) / 1000)) };
  }

  /* 测试钩子：让测试能伪造「扩展刚才还在轮询」这种状态，
   * 好验证快速失败那条路。生产代码不会调它。 */
  function setState(patch) {
    if (!patch) return;
    if (patch.lastPollAt !== undefined) state.lastPollAt = patch.lastPollAt;
    if (patch.polling !== undefined) state.polling = !!patch.polling;
    if (patch.lastSeen !== undefined) state.lastSeen = patch.lastSeen;
  }
  /* ok 是三态：'pending'（已下发，结果还没回来）/ 'ok' / 'fail'。
   * 用字符串而不是布尔，是为了能区分「还没回包」和「成功了」——
   * 超时的命令结果永远不回来，那条会一直停在 pending。 */
  function pushLog(cmd, ok, note, id) {
    state.log.push({
      id: id || null,
      at: new Date().toISOString(),
      cmd: String(cmd || ''),
      ok: ok || 'pending',
      note: note ? String(note).slice(0, 80) : '',
      t0: Date.now(),
      /* 队列里等了几毫秒扩展才来取 —— 慢在哪儿一眼就看出来 */
      waitedMs: null,
      elapsedMs: null,
    });
    if (state.log.length > LOG_MAX) state.log.splice(0, state.log.length - LOG_MAX);
  }
  /* 找到那条 pending 的日志并改写它（结果回来 / 超时 都走这里）。
   * 按命令 id 匹配，不按命令名：同名命令连发时按名回扫会记到错行（P2-9）。 */
  function settleLog(id, ok, note) {
    for (let i = state.log.length - 1; i >= 0; i--) {
      const l = state.log[i];
      if (l.ok === 'pending' && l.id && l.id === id) {
        l.ok = ok ? 'ok' : 'fail';
        l.note = note ? String(note).slice(0, 80) : '';
        l.at = new Date().toISOString();
        l.elapsedMs = Date.now() - (l.t0 || l.at);
        return true;
      }
    }
    return false;
  }

  /* 命令被扩展取走的那一刻调用：记 deliveredAt（超时判 TIMEOUT 的依据）、
   * inflight +1、把排队时长同步进日志行。 */
  function markDelivered(cmd) {
    const waited = cmd.ts ? Date.now() - cmd.ts : null;
    cmd.waitedMs = waited;
    const rec = state.pending.get(cmd.id);
    if (rec) { rec.deliveredAt = Date.now(); rec.waitedMs = waited; }
    state.inflight++;
    if (waited != null) {
      for (let i = state.log.length - 1; i >= 0; i--) {
        const l = state.log[i];
        if (l.ok === 'pending' && l.id === cmd.id) { l.waitedMs = waited; break; }
      }
    }
  }

  function send(res, code, obj) {
    const body = obj === undefined ? '' : JSON.stringify(obj);
    const h = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    };
    /* Chromium 扩展（MV3）的 fetch 会带 chrome-extension:// 的 Origin，
     * 走到本地地址时可能先发预检、并按 Private Network Access 要求应答。
     * Firefox 的 moz-extension:// 不走预检，这里多发的头对它无副作用。 */
    const org = res.__bbOrigin;
    if (org && isExtOrigin(org)) {
      h['Access-Control-Allow-Origin'] = org;
      h['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
      h['Access-Control-Allow-Headers'] = 'content-type, x-bb-token';
      h['Access-Control-Max-Age'] = '600';
      if (res.__bbPna) h['Access-Control-Allow-Private-Network'] = 'true';
    }
    res.writeHead(code, h);
    res.end(body);
  }

  function readBody(req, limit = 32 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw) return resolve({});
        try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('bad json: ' + e.message)); }
      });
      req.on('error', reject);
    });
  }

  /* Firefox 是 moz-extension://，Chromium/Edge/Vivaldi 是 chrome-extension://。
   * 网页带不出这两种 scheme，所以它仍然是有效的「非网页来源」判据。 */
  function isExtOrigin(o) {
    const s2 = String(o || '');
    return s2.startsWith('moz-extension://') || s2.startsWith('chrome-extension://');
  }

  function authOk(req) {
    const origin = req.headers.origin;
    if (origin && !isExtOrigin(origin)) {
      state.lastBadOrigin = { origin: String(origin).slice(0, 80), at: new Date().toISOString(), via: 'auth' };
      return 'bad-origin';
    }
    const tok = req.headers['x-bb-token'];
    if (!tok || !TOKENS[tok]) return 'bad-token';
    if (tokenExpired(tok)) { delete TOKENS[tok]; store.saveTokens(TOKENS); return 'token-expired'; }
    return null;
  }

  function isOnline() {
    pruneExpired();
    const ref = Math.max(state.lastSeen || 0, state.lastPollAt || 0);
    if (!ref) return false;
    if (Date.now() - ref > 90000) return false;
    if (state.lastAuthFailAt > ref) return false;
    return Object.keys(TOKENS).length > 0;
  }

  function flushWaiter() {
    if (!state.waiter || !state.queue.length) return false;
    const w = state.waiter;
    state.waiter = null;
    clearTimeout(w.timer);
    state.polling = false;
    const cmd = state.queue.shift();
    markDelivered(cmd);
    send(w.res, 200, cmd);
    return true;
  }

  function health() {
    return {
      version: VERSION,
      online: isOnline(),
      polling: !!state.polling,
      paired: Object.keys(TOKENS).length,
      served: state.served,
      queued: state.queue.length,
      pending: state.pending.size,
      inflight: state.inflight,
      sid: state.sid,
      lastSeenAgoSec: state.lastPollAt ? Math.round((Date.now() - state.lastPollAt) / 1000) : null,
      lastCmd: state.lastCmd,
      /* 操作日志：面板底部那块固定高度文本块显示它 */
      log: state.log.slice(-40).reverse(),
      /* 最近一次被来源校验拒掉的请求 —— 排查「扩展连不上」时先看这里：
       * 出现 chrome-extension:// 说明桥接还在跑旧代码（不认 Chromium 来源）。 */
      lastBadOrigin: state.lastBadOrigin,
      extVer: state.extVer,
      extName: state.extName,
      /* 版本协商（P2-1）：扩展低于 MIN_EXT_VER 时标出来，
       * 免得旧扩展连上新插件、新命令逐条报 unknown cmd 还没人知道为什么。 */
      minExtVer: MIN_EXT_VER,
      extOutdated: state.extVer ? cmpVer(state.extVer, MIN_EXT_VER) < 0 : false,
      autoPairOpen: state.autoPairUntil > Date.now(),
      autoPairSecLeft: Math.max(0, Math.round((state.autoPairUntil - Date.now()) / 1000)),
      tokenTtlSec: Math.round(TOKEN_TTL_MS / 1000),
      uptimeSec: Math.round((Date.now() - state.started) / 1000),
    };
  }

  /* /health 的公开版（P2-14）：没令牌的本地进程只给这些，
   * 操作日志/上一条命令这类细节要带令牌才给（完整版 health()）。 */
  function publicHealth() {
    const h = health();
    return {
      version: h.version,
      online: h.online,
      polling: h.polling,
      paired: h.paired,
      served: h.served,
      sid: h.sid,
      extVer: h.extVer,
      extName: h.extName,
      uptimeSec: h.uptimeSec,
    };
  }

  /* ---------- RPC ---------- */

  /* 命令下发：直通 rpc()。
   *
   * 审批 machinery（分级授权表/待批队列/站点授权）已整套删除：
   * 那是「完全权限」产品决定之后留下的死代码——rpcGated 两条分支都直通、
   * grants.ask/enqueue 从未被调用、面板上的待批列表永远为空，
   * 注释却装作 mode.json 开关还活着，误导后来人。
   *
   * 数据保护不在这里做，靠的是别处的三道闸：
   *   - cookie 真值永不出桥接（cookies.jar 落盘 0600，只回元数据）
   *   - 正文超阈值转发到文件，不进上下文（sanitizeResult）
   *   - 扩展侧内联脱敏 + 桥接侧 scrubSecrets 字段级剥离
   * 保留 rpcGated 这个名字是给插件侧的旧调用点留的兼容壳。 */
  async function rpcGated(cmd, args, timeout, opts) {
    return rpc(cmd, args, timeout, opts);
  }

  /** 从待发队列里摘掉一条（超时/取消时用）。 */
  function dropQueued(id) {
    for (let i = state.queue.length - 1; i >= 0; i--) {
      if (state.queue[i] && state.queue[i].id === id) state.queue.splice(i, 1);
    }
  }

  /* 取消一条在途命令。
   *
   * 之前只有超时一条路：命令挂在 pending 里等满 90s 才自己落掉。
   * 宿主取消工具（用户点「停止」）时，工具体必须能立刻收手，
   * 否则 App 里的「停止」按钮要等一个多钟头才有反应。
   *
   * 取消要摘三处：
   *   - pending 里的等待记录（否则超时定时器还在跑）
   *   - 队列里还没被扩展取走的条目（否则扩展醒来会执行这条已作废的命令）
   *   - 已经交给扩展的命令没法真取消（底层 handler 停不下来），
   *     但要把它标记成「已取消」，回包到达时直接丢弃、不再算成功。
   */
  function cancelRpc(id, reason) {
    const rec = state.pending.get(id);
    if (!rec) return false;
    state.pending.delete(id);
    clearTimeout(rec.timer);
    if (rec.deliveredAt) state.inflight = Math.max(0, state.inflight - 1);
    dropQueued(id);
    rec.cancelled = true;
    const msg = reason ? String(reason) : '调用方已取消这条命令';
    settleLog(id, false, '已取消');
    rec.res({ ok: false, error: msg, code: 'CANCELLED', retryable: false, cancelled: true });
    return true;
  }

  /* 取消信号 → 立刻中止在途命令。
   *
   * signal 是宿主给的取消通道（exec.signal）。桥接这一层拿到它，
   * 就能在用户点「停止」的瞬间把 pending 里的命令摘掉，而不是等满超时。
   */
  function onAbort(signal, id, reason) {
    if (!signal) return () => {};
    if (signal.aborted) {
      cancelRpc(id, reason || '调用方已取消这条命令');
      return () => {};
    }
    const onAborted = () => cancelRpc(id, reason || '调用方已取消这条命令');
    signal.addEventListener('abort', onAborted, { once: true });
    return () => signal.removeEventListener('abort', onAborted);
  }

  function rpc(cmd, args, timeout, opts) {
    if (!cmd) return Promise.resolve({ ok: false, error: 'cmd required' });
    /* id 可由调用方指定：跨进程（降级客户端）时调用方需要拿着它去 /cancel 撤掉这条命令。 */
    const id = (opts && opts.id) ? String(opts.id) : crypto.randomBytes(8).toString('hex');
    /* 上限 90s（RPC_MAX_MS，见文件头超时预算表）：nav.goto 之类要等页面
     * 加载的，45s 太紧 —— 实测里导航本身成功了，只是回包没在窗口内回来，
     * 调用方一判失败就重试，标签越开越多。 */
    const t = Math.min(Number(timeout) || DEFAULT_RPC_TIMEOUT, RPC_MAX_MS);
    const started = Date.now();
    state.lastCmd = { cmd, at: new Date().toISOString() };
    pushLog(cmd, 'pending', '下发', id);

    /* 扩展明显不在轮询时就别干等了。
     *
     * 之前所有命令一律等满 16 秒（导航 45 秒），而扩展被系统挂起后
     * 轮询退避到 60 秒一次 —— 命令在队列里白等，调用方看着像卡死。
     * 实测里一串命令的耗时全是 40~60 秒的整数倍，就是这么来的。
     *
     * 判据：心跳（lastPollAt）超过 40 秒没动，且当前没有在轮询。
     * 扩展活着的时候心跳最多隔 25 秒（POLL_WAIT_MS），
     * 40 秒这个线足够宽松，不会误杀。 */
    if (state.lastPollAt && !state.polling && state.inflight === 0) {
      const idle = Math.round((Date.now() - state.lastPollAt) / 1000);
      if (idle >= 40) {
        const msg = `扩展 ${idle}s 前有心跳，但现在不在轮询（后台页被系统挂起，或令牌已吊销）`;
        settleLog(id, false, msg);
        return Promise.resolve({
          ok: false, error: msg, code: 'SUSPENDED', retryable: true,
          online: isOnline(), polling: false, elapsedMs: 0, idleSec: idle,
        });
      }
    }

    /* 从来没连上过扩展：只等 5 秒。
     * 扩展活着的时候是连续长轮询的（每轮最长挂 25 秒就返回再连），
     * 所以真连着的话几百毫秒内就会把命令取走。等满 16 秒纯属白等。 */
    const neverConnected = !state.lastPollAt;
    const waitMs = neverConnected ? Math.min(t, 5000) : t;

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (state.pending.has(id)) {
          const rec = state.pending.get(id);
          state.pending.delete(id);
          /* 超时也要把队列里的条目摘掉，否则它会一直挂着，
           * 等扩展哪天回来时把这条早已超时的命令再发一遍（/health 里 queued 永远 >0）。 */
          dropQueued(id);
          if (rec && rec.deliveredAt) state.inflight = Math.max(0, state.inflight - 1);
          const ago = state.lastPollAt ? Math.round((Date.now() - state.lastPollAt) / 1000) : null;
          const polling = !!state.polling;
          let msg;
          let code;
          if (ago === null) {
            msg = '没有扩展连上来过：浏览器没开，或扩展没配对';
            code = 'NO_EXTENSION';
          } else if (rec && rec.deliveredAt) {
            /* 命令已经交给扩展了、是执行没回来 —— 这是 TIMEOUT，不是挂起。
             * 之前按 polling 判：执行期间 polling 恒 false，一律误报 SUSPENDED，
             * 插件据此重发，页面动作被执行两遍（P0-2）。 */
            msg = '命令已交给扩展，但没在超时内返回结果（页面卡住或执行太慢）；动作可能已经发生，不要盲目重发';
            code = 'TIMEOUT';
          } else if (!polling) {
            msg = `扩展 ${ago}s 前有心跳，但现在不在轮询（后台页被系统挂起，或令牌已吊销）`;
            code = 'SUSPENDED';
          } else {
            msg = '扩展正在轮询，但这条命令没在超时内返回（页面可能被挂起）';
            code = 'TIMEOUT';
          }
          settleLog(id, false, msg);
          unbind();
          resolve({
            ok: false, error: msg, code, retryable: true,
            online: isOnline(), polling, elapsedMs: Date.now() - started,
          });
        }
      }, waitMs);

      /* 取消通道：宿主 signal 一响，立刻把这条命令从 pending/队列里摘掉。
       * 解绑要在 settle 时做，否则 signal 会被长期持有。
       * 注意顺序：必须先建 pending 再挂信号监听 —— 信号可能「进来时就已经 abort」
       * （宿主在工具还没开始时就取消），那时 onAbort 会同步调 cancelRpc，
       * 若 pending 还没建立，这条命令就不会被摘掉，只能干等超时。 */
      let unbind = () => {};
      state.pending.set(id, {
        id,
        cmd: String(cmd),
        args: args || {},
        startedAt: started,
        deliveredAt: null,
        waitedMs: null,
        cancelled: false,
        res: (r) => {
          const rec = state.pending.get(id);
          unbind();
          /* 已取消的命令回包直接丢弃：动作可能已经发生，
           * 但不能再把它当成一次成功来结算。 */
          if (rec && rec.cancelled) {
            resolve({ ok: false, error: '命令已被取消', code: 'CANCELLED', retryable: false, cancelled: true });
            return;
          }
          return resolve(Object.assign(r, {
            elapsedMs: Date.now() - started,
            /* waitedMs：命令在队列里等了多久（扩展被系统挂起时会很离谱） */
            waitedMs: rec ? rec.waitedMs : null,
          }));
        },
        timer,
      });
      state.queue.push({ id, cmd, args: args || {}, ts: Date.now() });
      flushWaiter();
      /* 预中止的 signal：onAbort 会同步触发 cancelRpc —— 可能在 flushWaiter
       * 已经把命令交给扩展之后，此时取消只影响结算（回包被丢弃）。 */
      unbind = onAbort(opts && opts.signal, id, opts && opts.reason);
    });
  }

  /* ---------- 结果消毒：命令相关的定点处理 + 通用兜底 ---------- */

  function sanitizeResult(cmd, data, args) {
    if (!data || typeof data !== 'object') return data;
    let out = data;
    const a = args || {};

    /* cookies.jar：把值收进 jar，回传内容里不再有值 */
    if (cmd === 'cookies.jar' && Array.isArray(out.pairs)) {
      const info = jar.absorb(out.url, out.pairs);
      const rest = Object.assign({}, out);
      delete rest.pairs;
      delete rest.cookies;
      return Object.assign(rest, { jar: info });
    }

    out = scrubSecrets(out);

    /* 截图落盘（P1-3）：base64 原样穿过桥接、到插件层被文本截断切成
     * 不可解码的残片，图像根本到不了模型。这里在桥接侧就把 base64
     * 解成图片文件落盘，结果里只留 file 路径 + 尺寸/字节数；
     * observe 的嵌套 screenshot 同理。 */
    const sinkShot = (obj) => {
      if (!obj || typeof obj !== 'object' || typeof obj.base64 !== 'string' || !obj.base64) return;
      const buf = Buffer.from(obj.base64, 'base64');
      const ext = /jpe?g/i.test(String(obj.mime || '')) ? 'jpg' : 'png';
      const fp = sink.putBinary(`${String(cmd).replace(/\W+/g, '-')}-shot.${ext}`, buf);
      delete obj.base64;
      if (fp) { obj.file = fp; obj.bytes = buf.length; }
    };
    sinkShot(out);
    if (out.screenshot && typeof out.screenshot === 'object') sinkShot(out.screenshot);

    /* 大块正文不进口袋：落盘 + 只回摘要。
     * text/html/源码动辄几十万字符，全塞进上下文等于把整页交出去，
     * 且很快撑爆窗口。这里换成「文件路径 + 行数 + 前几行」。 */
    for (const field of ['text', 'html', 'content', 'body']) {
      const v = out[field];
      if (typeof v !== 'string') continue;
      /* 强制落盘：用户要的是「AI 能把东西给你，但内容不进上下文」。
       * 这时连预览都不给 —— 一个字都不回，只给路径。 */
      const forced = a.forceFile === true;
      if (!forced && Buffer.byteLength(v) <= FORWARD_THRESHOLD) continue;
      const fp = sink.put(`${cmd.replace(/\W+/g, '-')}-${field}.txt`, v);
      const sm = sink.summaryOf(v);
      out[field] = forced
        ? `[已落盘，内容未进入上下文] ${fp || '(落盘失败)'}\n${sm.lines} 行 / ${sm.bytes} 字节`
        : `[已转发到文件，未进入上下文] ${fp || '(落盘失败)'}\n${sm.lines} 行 / ${sm.bytes} 字节\n首行：${sm.head}`;
      out.forwarded = { field, path: fp, bytes: sm.bytes, lines: sm.lines, preview: forced ? '' : sm.preview, forced };
    }
    return out;
  }

  /* ---------- 桥接侧代取：cookie 值不外泄的那条路 ---------- */

  async function jarFetch(target, opt) {
    const o = opt || {};
    let url;
    try { url = new URL(String(target)); } catch (_) { return { ok: false, error: 'bad url' }; }
    if (!/^https?:$/.test(url.protocol)) return { ok: false, error: 'only http(s)' };
    const cookie = jar.headerFor(url.href);
    const headers = Object.assign({ 'User-Agent': 'Mozilla/5.0 (Android 14; Mobile; rv:153.0) Gecko/153.0 Firefox/153.0' }, o.headers || {});
    if (cookie) headers.Cookie = cookie;
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), Math.min(Number(o.timeout) || 30000, 60000));
    try {
      const r = await fetch(url.href, { headers, signal: ctl.signal, redirect: 'follow' });
      const ct = r.headers.get('content-type') || '';
      const buf = Buffer.from(await r.arrayBuffer());
      const ok = r.ok;
      const base = { ok, status: r.status, url: r.url, contentType: ct, bytes: buf.length, usedCookie: !!cookie };
      if (o.save) {
        /* 落盘模式：二进制（PDF/图片）不进上下文，只给路径 */
        const dir = o.saveDir || path.join(store.dir, 'downloads');
        fs.mkdirSync(dir, { recursive: true });
        const name = (o.name || path.basename(url.pathname) || 'download').replace(/[^\w.\-]+/g, '_').slice(0, 80);
        const fp = path.join(dir, name);
        fs.writeFileSync(fp, buf, { mode: 0o600 });
        return Object.assign(base, { path: fp });
      }
      const isText = /text|json|xml|javascript|html/i.test(ct);
      const body = isText ? buf.toString('utf8') : '';
      return Object.assign(base, isText ? { text: body.slice(0, Number(o.maxChars) || 200000) } : { note: '二进制，未回传；加 save:true 落盘拿路径' });
    } catch (e) {
      return { ok: false, error: e && e.message || String(e) };
    } finally { clearTimeout(t); }
  }

  /* ---------- 路由 ---------- */

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${HOST}:${PORT}`);
    const p = url.pathname;

    res.__bbOrigin = req.headers.origin;
    res.__bbPna = !!req.headers['access-control-request-private-network'];

    /* Chromium 会为带自定义头的跨源请求发预检；只有扩展来源才放行。 */
    if (req.method === 'OPTIONS') {
      if (!isExtOrigin(req.headers.origin)) {
        state.lastBadOrigin = { origin: String(req.headers.origin || '(空)').slice(0, 80), at: new Date().toISOString(), via: 'preflight' };
        return send(res, 403, { error: 'bad-origin' });
      }
      return send(res, 204, undefined);
    }

    /* /health 分级（P2-14）：带有效令牌给完整版，否则只给公开版 */
    if (p === '/health') return send(res, 200, authOk(req) ? publicHealth() : health());

    // 配对：不需要令牌，但自动配对只认扩展 Origin，配对码有失败限速
    if (p === '/pair' && req.method === 'POST') {
      const origin = req.headers.origin;
      if (origin && !isExtOrigin(origin)) return send(res, 403, { error: 'bad-origin' });
      let body;
      try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
      const sid = String(body.sid || 'unknown').slice(0, 64);
      const now = Date.now();
      if (pairGuard.lockedUntil > now) {
        return send(res, 429, { error: 'pair locked', retryAfterSec: Math.ceil((pairGuard.lockedUntil - now) / 1000) });
      }
      /* 自动配对（P0-1/P1-5）：必须带扩展 Origin —— 无 Origin 的请求
       * （curl 等同机进程）不再算「非网页上下文」，一律走配对码。
       * 放行条件：还没有任何实例，或面板开了自动配对窗口。
       * 旧做法是面板自己调 /pair 换令牌再丢弃，反而把扩展堵死，已废弃。 */
      const wantsAuto = body.code === '' || body.code == null || body.auto === true;
      if (wantsAuto && isExtOrigin(origin)
        && (Object.keys(TOKENS).length === 0 || state.autoPairUntil > now)) {
        const token = mintToken(sid);
        log('自动配对 sid=' + sid);
        return send(res, 200, { ok: true, token, sid, auto: true, exp: TOKENS[token].exp });
      }
      if (!pairCodeValid(body.code)) {
        /* 只统计带了非空码还猜错的：6 位码 10 分钟有效，没限速时可被本地进程枚举 */
        if (String(body.code || '').trim()) {
          pairGuard.fails++;
          if (pairGuard.fails >= 5) { pairGuard.lockedUntil = now + 60000; pairGuard.fails = 0; }
        }
        return send(res, 403, { error: 'paircode 无效或已过期', hint: '重新取一个新的 6 位码，或先吊销全部实例后再自动配对' });
      }
      pairGuard.fails = 0;
      PAIR.used = true;
      store.savePair(PAIR);
      const token = mintToken(sid);
      log('配对成功 sid=' + sid);
      return send(res, 200, { ok: true, token, sid, exp: TOKENS[token].exp });
    }

    const bad = authOk(req);
    if (bad) {
      if (p === '/poll') { state.polling = false; state.lastAuthFailAt = Date.now(); }
      return send(res, 403, { error: bad });
    }

    if (p === '/paircode' && req.method === 'GET') return send(res, 200, currentPairCode());

    if (p === '/tokens' && req.method === 'GET') {
      const list = Object.entries(TOKENS).map(([tok, m]) => ({
        token: tok.slice(0, 10) + '…', sid: m.sid, label: m.label, createdAt: m.createdAt,
        browser: m.browser || '', ver: m.ver || '',
        online: isOnline() && state.lastPollToken === tok,
      }));
      return send(res, 200, { count: list.length, tokens: list });
    }

    if (p === '/rotate' && req.method === 'POST') {
      /* 轮换：拿有效旧令牌换一枚新的，旧令牌当场作废。
       * 扩展在令牌快到期或收到 401 时调用，不用重新输入配对码。 */
      const oldTok = req.headers['x-bb-token'];
      const meta = TOKENS[oldTok] || {};
      delete TOKENS[oldTok];
      store.saveTokens(TOKENS);
      const token = mintToken(meta.sid || state.sid || 'rotate');
      log('令牌轮换 ' + String(oldTok).slice(0, 10) + '… → ' + token.slice(0, 10) + '…');
      return send(res, 200, { ok: true, token, sid: TOKENS[token].sid, exp: TOKENS[token].exp });
    }

    if (p === '/revoke' && req.method === 'POST') {
      let body;
      try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
      const n = revokeToken(body.token);
      if (!n) return send(res, 404, { error: 'token not found' });
      state.lastAuthFailAt = Date.now();
      return send(res, 200, { revoked: n });
    }

    if (p === '/poll' && req.method === 'GET') {
      const sid = url.searchParams.get('sid') || 'default';
      state.sid = sid;
      /* 扩展自报版本：面板上直接显示，装到旧包一眼就能看出来 */
      const ev = url.searchParams.get('v');
      if (ev) state.extVer = String(ev).slice(0, 16);
      const en = url.searchParams.get('n');
      if (en) state.extName = String(en).slice(0, 40);
      /* 给实例起个人能看懂的名字：浏览器 + 版本 + 配对日期。
       * 只改「未命名/旧 ff- 前缀」的，手工重命名过的不覆盖。 */
      const bare = String(req.headers['x-bb-token'] || '');
      if (bare) state.lastPollToken = bare;
      if (bare && TOKENS[bare] && (state.extName || state.extVer)) {
        const cur = String(TOKENS[bare].label || '');
        if (cur.startsWith('未命名实例') || cur.startsWith('ff-')) {
          const name = state.extName || '扩展';
          const ver = state.extVer ? ' ' + state.extVer : '';
          const day = String(TOKENS[bare].createdAt || '').slice(5, 10).replace('-', '/');
          const next = name + ver + (day ? ' · ' + day : '');
          if (next !== cur) {
            TOKENS[bare].label = next;
            TOKENS[bare].browser = state.extName || '';
            TOKENS[bare].ver = state.extVer || '';
            store.saveTokens(TOKENS);
          }
        }
      }
      state.lastSeen = Date.now();
      state.lastPollAt = Date.now();
      state.polling = true;

      if (state.queue.length) {
        const cmd = state.queue.shift();
        state.polling = false;
        /* 记 deliveredAt / inflight / 排队时长（markDelivered 里一并做）：
         * 排队多久才被取走是「体感慢」的关键指标 —— 队列里等 = 扩展被
         * 系统挂起/轮询断了；取走就慢 = 扩展自己执行慢。 */
        markDelivered(cmd);
        return send(res, 200, cmd);
      }
      if (state.waiter) {
        clearTimeout(state.waiter.timer);
        const old = state.waiter;
        state.waiter = null;
        send(old.res, 204);
      }
      state.waiter = {
        res,
        sid,
        timer: setTimeout(() => {
          if (state.waiter && state.waiter.res === res) { state.waiter = null; state.polling = false; }
          send(res, 204);
        }, POLL_WAIT_MS),
      };
      req.on('close', () => {
        if (state.waiter && state.waiter.res === res) {
          clearTimeout(state.waiter.timer);
          state.waiter = null;
          state.polling = false;
        }
      });
      return;
    }

    if (p === '/result' && req.method === 'POST') {
      let body;
      try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
      state.lastSeen = Date.now();
      const rec = state.pending.get(body.id);
      if (!rec) return send(res, 200, { ok: true, ignored: true });
      state.pending.delete(body.id);
      clearTimeout(rec.timer);
      if (rec.deliveredAt) state.inflight = Math.max(0, state.inflight - 1);
      state.served++;
      send(res, 200, { ok: true });
      if (body.ok && body.data && body.data.url) {
        try { state.lastSite = new URL(body.data.url).host; } catch (_) {}
      }
      const safe = body.ok ? sanitizeResult(String(rec.cmd || ''), body.data, rec.args) : undefined;
      /* 结果回来：把刚才那条 pending 补成最终状态（同一位置改写，不追加两条） */
      settleLog(rec.id, body.ok, body.ok ? '完成' : String(body.error || '失败'));
      rec.res(body.ok ? { ok: true, data: safe } : { ok: false, error: body.error || 'unknown' });
      return;
    }

    if (p === '/jar' && req.method === 'GET') return send(res, 200, { hosts: jar.summary(), file: jar.file });
    if (p === '/jar/clear' && req.method === 'POST') {
      let body;
      try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
      return send(res, 200, { cleared: jar.clear(body.host) });
    }
    if (p === '/jar/fetch' && req.method === 'POST') {
      let body;
      try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
      const out = await jarFetch(body.url, body);
      /* 代取回来的正文同样过一遍脱敏规则，避免把页面里的手机号/银行卡带进上下文 */
      if (out.text) out.text = sanitizeResult('page.text', { t: out.text }).t;
      return send(res, 200, out);
    }

    if (p === '/rpc' && req.method === 'POST') {
      let body;
      try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
      /* id 可由调用方带：降级模式下调用方要靠它发 /cancel 撤掉这条命令。 */
      const out = await rpcGated(String(body.cmd || ''), body.args || {}, body.timeout, body.id ? { id: String(body.id) } : undefined);
      if (out.ok) { out.data = sanitizeResult(String(body.cmd || ''), out.data, body.args || {}); return send(res, 200, out); }
      const code = out.error === 'cmd required' ? 400 : 504;
      return send(res, code, out);
    }

    /* 取消一条在途命令（降级模式下用：同进程时直接调 cancelRpc）。
     * 命令还没被扩展取走时会被从队列里摘掉；已交出去的回包会被丢弃。 */
    if (p === '/cancel' && req.method === 'POST') {
      let body;
      try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
      const id = String(body.id || '');
      if (!id) return send(res, 400, { error: 'id required' });
      return send(res, 200, { ok: true, cancelled: cancelRpc(id, body.reason) });
    }

    return send(res, 404, { error: 'not found' });
  });

  return new Promise((resolve, reject) => {
    server.once('error', (e) => {
      if (e.code === 'EADDRINUSE') {
        reject(new Error(`端口 ${PORT} 已被占用（可能已有另一个 bridge 在跑）`));
      } else reject(e);
    });
    // 嵌进别人进程时 unref：这个 server 不该成为「进程还不退出」的理由。
    // 独立跑（node bridge.cjs）时不能 unref，否则监听一起来就 exit。
    if (o.unref === true) server.unref();

    server.listen(PORT, HOST, () => {
      log(`browser-bridge v${VERSION} → http://${HOST}:${PORT}`);
      const pc = currentPairCode();
      log(`配对码 ${pc.code}（10 分钟内有效，一次性）`);
      resolve({
        port: PORT,
        state,
        health,
        rpc,
        rpcGated,
        /* 取消一条在途命令：返回 true 表示确实摘掉了一条。 */
        cancelRpc,
        /* 测试钩子：伪造心跳/轮询状态，好验证快速失败那条路。
         * 生产代码不会调它。 */
        __setState: setState,
        currentPairCode,
        genPairCode,
        revokeToken,
        tokens: () => Object.keys(TOKENS),
        tokensList: () => Object.entries(TOKENS).map(([tok, m]) => ({
          token: tok.slice(0, 10) + '…',
          sid: m.sid, label: m.label, createdAt: m.createdAt,
        })),
        jar: { summary: jar.summary, clear: jar.clear, fetch: jarFetch },
        openAutoPairWindow,
        sink,
        setPair: (code) => { PAIR = { code: String(code), exp: Date.now() + PAIR_TTL_MS, used: false }; store.savePair(PAIR); return PAIR; },
        close: () => new Promise((r) => {
          if (state.waiter) { clearTimeout(state.waiter.timer); try { send(state.waiter.res, 204); } catch (_) {} state.waiter = null; }
          server.close(() => r(null));
          setTimeout(() => r(null), 1500);
        }),
      });
    });
  });
}

module.exports = { startBridge, VERSION };

/* ---------- 独立运行 ---------- */

if (require.main === module) {
  startBridge({
    port: process.env.BB_PORT || 8790,
    dataDir: process.env.BB_DATA_DIR || path.join(__dirname, 'data'),
    log: (...a) => console.log(`[${new Date().toISOString()}]`, ...a),
  }).catch((e) => { console.error('启动失败:', e.message); process.exit(1); });

  const shutdown = () => { console.log('bye'); process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}