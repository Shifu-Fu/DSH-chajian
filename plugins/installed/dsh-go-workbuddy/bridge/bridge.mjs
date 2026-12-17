#!/usr/bin/env node
// WorkBuddy 本地桥：把上游（已并入 lib/core.js）的登录态 + 上游客户端包成
// 一个 OpenAI 兼容的 HTTP 服务，任何软件都能直接调用 WorkBuddy 的模型与积分。
//
// 用法：
//   node tools/farm.mjs          # 一次性：建依赖链接
//   node bridge.mjs              # 启动，默认 127.0.0.1:8791
//
// 接口：
//   GET  /health
//   GET  /api/accounts?region=cn|global
//   GET  /api/credits?region=cn&account=ID
//   GET  /api/checkin?region=cn      POST /api/checkin?region=cn
//   GET  /v1/models?region=cn
//   POST /v1/chat/completions        （OpenAI 兼容，支持 stream:true）
import { createServer } from 'node:http'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import * as oauth from './oauth.mjs'

const here = dirname(fileURLToPath(import.meta.url))

let wb
try {
  // 上游整份代码已并入本包的 lib/core.js（没有第二个包）。
  wb = await import('../lib/core.js')
} catch (error) {
  console.error('[bridge] 载入 lib/core.js 失败：', error.message)
  console.error('[bridge] 先跑 `node bridge/tools/farm.mjs`，或设置 DSH_HOST_NODE_MODULES 指向宿主 node_modules。')
  process.exit(1)
}

const {
  WorkBuddyCredentialStore,
  WorkBuddyUpstreamClient,
  workbuddyOwnAuthPath,
  WORKBUDDY_CONNECT_VERSION,
} = wb

const PORT = Number(process.env.WB_BRIDGE_PORT || 8792)
const HOST = process.env.WB_BRIDGE_HOST || '127.0.0.1'

// ——— 桥自己的 Bearer ——
function loadToken() {
  if (process.env.WB_BRIDGE_TOKEN) return process.env.WB_BRIDGE_TOKEN
  const file = join(homedir(), '.workbuddy-bridge-token')
  if (existsSync(file)) return readFileSync(file, 'utf8').trim()
  const token = 'wb-' + randomBytes(24).toString('hex')
  writeFileSync(file, token + '\n', { mode: 0o600 })
  return token
}
const TOKEN = loadToken()


const client = new WorkBuddyUpstreamClient()
const creditCache = new Map()
const checkinCache = new Map()

// ——— 本机用量账本（对齐码道 .codearts-usage.json 的格式）———
// 上游只给「每次请求的 usage」，不按「本机」维度统计；这里把经本桥发出的请求
// 累计成按天 / 小时 / 账号 / 模型的 token 用量，落盘在 $DSH_HOME/.workbuddy-usage.json。
const USAGE_FILE = join(process.env.DSH_HOME || join(homedir(), '.dsh'), '.workbuddy-usage.json')
const USAGE_RETENTION_DAYS = 30
function localDay(at = Date.now()) {
  const d = new Date(at), p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
function localHour(at = Date.now()) { return String(new Date(at).getHours()).padStart(2, '0') }
function posInt(v) { return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0 }
function nested(details, key) { return details && typeof details === 'object' ? details[key] : undefined }
function usageFromRaw(raw) {
  const prompt = posInt(raw?.prompt_tokens)
  const completion = posInt(raw?.completion_tokens)
  const cached = Math.min(posInt(nested(raw?.prompt_tokens_details, 'cached_tokens') ?? raw?.cached_tokens ?? raw?.prompt_cache_hit_tokens), prompt)
  const reasoning = Math.min(posInt(nested(raw?.completion_tokens_details, 'reasoning_tokens') ?? raw?.reasoning_tokens), completion)
  const total = posInt(raw?.total_tokens) || (prompt + completion)
  return { requests: 1, promptTokens: prompt, completionTokens: completion, totalTokens: total, cachedTokens: cached, reasoningTokens: reasoning }
}
function emptyTotals() { return { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, reasoningTokens: 0 } }
function addTotals(into, add) {
  into.requests += add.requests || 0
  into.promptTokens += add.promptTokens || 0
  into.completionTokens += add.completionTokens || 0
  into.totalTokens += add.totalTokens || 0
  into.cachedTokens += add.cachedTokens || 0
  into.reasoningTokens += add.reasoningTokens || 0
}
function readUsageBook() {
  try { const d = JSON.parse(readFileSync(USAGE_FILE, 'utf8')); return d && typeof d === 'object' && d.days ? d : { version: 1, days: {} } }
  catch { return { version: 1, days: {} } }
}
let usageWriteQueue = Promise.resolve()
function recordUsage(raw, account, model) {
  if (!raw) return
  const t = usageFromRaw(raw)
  if (t.totalTokens <= 0 && t.promptTokens <= 0) return
  usageWriteQueue = usageWriteQueue.then(() => {
    try {
      const book = readUsageBook()
      const day = localDay(), hour = localHour()
      const d = book.days[day] || (book.days[day] = { models: {}, accounts: {}, hours: {} })
      d.models ||= {}; d.accounts ||= {}; d.hours ||= {}
      for (const [bucket, key] of [[d.models, model || 'unknown'], [d.accounts, account || 'unknown'], [d.hours, hour]]) {
        bucket[key] ||= emptyTotals()
        addTotals(bucket[key], t)
      }
      // 只留最近 N 天
      const keys = Object.keys(book.days).sort()
      while (keys.length > USAGE_RETENTION_DAYS) delete book.days[keys.shift()]
      writeFileSync(USAGE_FILE, JSON.stringify(book), 'utf8')
    } catch {}
  })
}

// 一个区一个 store；refresh 直接借上游客户端的刷新接口
const stores = new Map()
function storeOf(region) {
  if (region !== 'cn' && region !== 'global') throw new Error(`unknown region: ${region}`)
  let s = stores.get(region)
  if (s === undefined) {
    s = new WorkBuddyCredentialStore({
      region,
      refresh: (credential) => client.refreshToken(credential),
    })
    stores.set(region, s)
  }
  return s
}

async function credentialOf(region, accountId) {
  const store = storeOf(region)
  if (accountId) {
    const c = await store.credentialFor(accountId)
    if (c === undefined) throw Object.assign(new Error('account not found'), { status: 404 })
    return c
  }
  return await store.resolve()
}

function send(res, status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers })
  res.end(text)
}

function fail(res, status, code, message) {
  send(res, status, { error: { code, message, type: 'workbuddy_bridge' } })
}

function authorized(req) {
  const raw = req.headers.authorization || ''
  return raw.startsWith('Bearer ') && raw.slice(7).trim() === TOKEN
}

// 区的三种指定方式：?region= / X-WB-Region 头 / 模型名前缀 global:xxx
function regionOf(req, url, modelId) {
  const direct = url.searchParams.get('region') || req.headers['x-wb-region']
  if (direct === 'cn' || direct === 'global') return direct
  if (typeof modelId === 'string' && modelId.startsWith('global:')) return 'global'
  return 'cn'
}

function modelIdOf(modelId) {
  if (typeof modelId === 'string' && modelId.includes(':')) return modelId.slice(modelId.indexOf(':') + 1)
  return modelId
}

async function readBody(req, limit = 8 << 20) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw Object.assign(new Error('body too large'), { status: 413 })
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`)
  const path = url.pathname
  try {
    if (path === '/health') {
      const out = { ok: true, plugin: WORKBUDDY_CONNECT_VERSION, features: ['accounts', 'credits', 'checkin', 'models', 'chat', 'login'], regions: {} }
      for (const region of ['cn', 'global']) {
        try {
          const accounts = await storeOf(region).accounts()
          out.regions[region] = { accounts: accounts.length, authPath: workbuddyOwnAuthPath(region) }
        } catch (error) {
          out.regions[region] = { error: String(error && error.message) }
        }
      }
      return send(res, 200, out)
    }

    if (!authorized(req)) return fail(res, 401, 'unauthorized', 'Bearer token required')

    if (path === '/api/login/start' && (req.method === 'POST' || req.method === 'GET')) {
      const region = regionOf(req, url)
      const answer = await oauth.start(region)
      return send(res, 200, { region, ...answer })
    }

    if (path === '/api/login/poll' && req.method === 'POST') {
      const region = regionOf(req, url)
      const raw = await readBody(req)
      const payload = JSON.parse(raw || '{}')
      if (typeof payload.loginId !== 'string' || payload.loginId === '') return fail(res, 400, 'bad_login_id', 'loginId required')
      const answer = await oauth.poll(region, payload.loginId, storeOf(region))
      return send(res, 200, { region, ...answer })
    }

    if (path === '/api/account/remove' && req.method === 'POST') {
      const region = regionOf(req, url)
      const target = url.searchParams.get('account')
      if (target === null || target === '') return fail(res, 400, 'bad_account', 'account required')
      await storeOf(region).removeAccount(target)
      creditCache.clear()
      checkinCache.clear()
      return send(res, 200, { ok: true, account: target })
    }

    if (path === '/api/cache/clear') {
      creditCache.clear()
      checkinCache.clear()
      return send(res, 200, { ok: true })
    }

    if (path === '/api/usage') {
      const book = readUsageBook()
      const day = localDay()
      const d = book.days[day] || {}
      // credit/turns 由 provider 自己写（它才看得见 DSH 直连的每次请求）。
      // account 参数存在时只返回该账号的数，否则返回该区域当天合计。
      // 指定了账号但这个号当天没有记录时，必须返回空，不能回落到当天合计：
      // 否则切到没数据的号会显示另一个号的轮次/积分，看起来像两个号数据重叠。
      //
      // 账本不记 region，但同一天里国内版和国际版的账号互不相交，
      // 所以「不指定账号」时按本区域现有的账号 id 求和，避免两区数据混在一起。
      const wantAcct = url.searchParams.get('account') || ''
      // 本区域现有的账号 id：既用于「不指定账号」时求和，也用于校验指定的账号确实在本区，
      // 避免带着另一区的账号 id 查过来时把那一区的数据显示在本区面板上。
      let regionIds
      try {
        const list = await storeOf(regionOf(req, url)).accounts()
        regionIds = Array.isArray(list) ? list.map((a) => String(a?.id ?? '')).filter((x) => x !== '') : undefined
      } catch {}
      let row
      if (wantAcct !== '') {
        // regionIds 为 undefined 表示取不到区域账号列表（桥异常），此时不多加限制；
        // 拿到了就以它为唯一依据——该区没有这个号就返回空。
        const inRegion = regionIds === undefined ? true : regionIds.includes(wantAcct)
        row = inRegion
          ? (d.accounts && typeof d.accounts === 'object' && d.accounts[wantAcct]) || {}
          : {}
      } else {
        const byAcct = d.accounts && typeof d.accounts === 'object' ? d.accounts : {}
        // 拿不到区域账号列表（未登录/桥异常）时退回顶层合计，保持旧行为
        const ids = regionIds
        if (ids === undefined || ids.length === 0) {
          row = d
        } else {
          row = { credit: 0, turns: 0, hours: {} }
          for (const id of ids) {
            const one = byAcct[id]
            if (!one || typeof one !== 'object') continue
            row.credit += Number(one.credit ?? 0)
            row.turns += Number(one.turns ?? 0)
            for (const [h, v] of Object.entries(one.hours ?? {})) {
              const cell = (row.hours[h] ??= { requests: 0, totalTokens: 0, credit: 0, turns: 0 })
              cell.requests += Number(v?.requests ?? 0)
              cell.totalTokens += Number(v?.totalTokens ?? 0)
              cell.credit += Number(v?.credit ?? 0)
              cell.turns += Number(v?.turns ?? 0)
            }
          }
        }
      }
      const hours = row.hours || {}
      return send(res, 200, {
        account: wantAcct || null,
        accounts: d.accounts && typeof d.accounts === 'object' ? Object.keys(d.accounts) : [],
        credit: Number(row.credit || 0),
        turns: Number(row.turns || 0),
        requests: Object.values(hours).reduce((n, h) => n + (h.requests || 0), 0),
        totalTokens: Object.values(hours).reduce((n, h) => n + (h.totalTokens || 0), 0),
        hours,
      })
    }

    if (path === '/api/accounts') {
      const accounts = await storeOf(regionOf(req, url)).accounts()
      return send(res, 200, { accounts })
    }

    if (path === '/api/credits') {
      const region = regionOf(req, url)
      const acct = url.searchParams.get('account')
      const key = `${region}:${acct ?? ''}`
      const nowT = Date.now()
      const hit = creditCache.get(key)
      const force = url.searchParams.get('force') === '1'
      if (hit !== undefined && !force && nowT - hit.at < 300_000) {
        return send(res, 200, hit.value)
      }
      const credential = await credentialOf(region, acct)
      const credits = await client.fetchCredits(credential)
      creditCache.set(key, { at: nowT, value: credits })
      return send(res, 200, credits)
    }

    // 批量取本区域每个账号的积分：面板用它给账号列表显示「剩多少 / 哪天到期」，
    // 并在账号池启用时算池内合计。走 creditCache（不带 force）复用 5 分钟缓存，
    // 避免面板慢周期刷新时把上游打爆。
    if (path === '/api/pool-credits') {
      const region = regionOf(req, url)
      const ids = String(url.searchParams.get('accounts') ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter((x) => x !== '')
      const force = url.searchParams.get('force') === '1'
      const nowT = Date.now()
      let names = new Map()
      try {
        const accounts = await storeOf(region).accounts()
        names = new Map(accounts.map((a) => [a.id, a.accountName || a.id]))
      } catch {}
      const rows = await Promise.all(
        ids.map(async (id) => {
          const key = `${region}:${id}`
          const hit = creditCache.get(key)
          if (hit !== undefined && !force && nowT - hit.at < 300_000) {
            return { id, accountName: names.get(id) ?? id, credits: hit.value }
          }
          try {
            const credential = await credentialOf(region, id)
            const credits = await client.fetchCredits(credential)
            creditCache.set(key, { at: nowT, value: credits })
            return { id, accountName: names.get(id) ?? id, credits }
          } catch (error) {
            return {
              id,
              accountName: names.get(id) ?? id,
              error: String((error && error.message) || 'read failed'),
            }
          }
        }),
      )
      return send(res, 200, {
        region,
        accounts: rows.map((row) => ({
          id: row.id,
          accountName: row.accountName,
          ...(row.credits === undefined
            ? {}
            : {
                credits: Number(row.credits.total ?? 0),
                expiringSoon: Number(row.credits.expiringSoon ?? 0),
                nearestExpiryMs: row.credits.nearestExpiryMs,
              }),
          ...(row.error === undefined ? {} : { error: row.error }),
        })),
      })
    }

    if (path === '/api/checkin') {
      const region = regionOf(req, url)
      const acct = url.searchParams.get('account')
      const key = `${region}:${acct ?? ''}`
      const credential = await credentialOf(region, acct)
      if (req.method === 'POST') {
        const claim = await client.claimDailyCheckin(credential)
        checkinCache.delete(key)
        creditCache.delete(key)
        return send(res, 200, { claim })
      }
      const nowT = Date.now()
      const force = url.searchParams.get('force') === '1'
      const hit = checkinCache.get(key)
      if (hit !== undefined && !force && nowT - hit.at < 300_000) return send(res, 200, hit.value)
      const status = await client.fetchCheckinStatus(credential)
      checkinCache.set(key, { at: nowT, value: status })
      return send(res, 200, status)
    }

    if (path === '/v1/models') {
      const region = regionOf(req, url)
      const credential = await credentialOf(region, url.searchParams.get('account'))
      const read = await client.fetchModels(credential)
      const prefix = region === 'global' ? 'global:' : ''
      return send(res, 200, {
        object: 'list',
        region,
        data: read.models.map((m) => ({
          id: prefix + m.id,
          object: 'model',
          created: 0,
          owned_by: 'workbuddy',
          // 顶层 name 用完整名：App 的模型选择器若优先读 name，就不会只剩品牌后缀
          ...(typeof m.name === 'string' && m.name !== '' ? { name: m.name } : {}),
          raw: m,
        })),
      })
    }

    if (path === '/v1/chat/completions' && req.method === 'POST') {
      const raw = await readBody(req)
      const body = JSON.parse(raw)
      const region = regionOf(req, url, body.model)
      const credential = await credentialOf(region, url.searchParams.get('account'))
      body.model = modelIdOf(body.model)
      // 上游只支持流式：无论客户端要 stream 与否，都按流式请求。
      const wantStream = body.stream !== false
      body.stream = true
      const result = await client.chatStream(credential, JSON.stringify(body))
      if (!result.ok) {
        return send(res, result.status || 502, {
          error: { code: result.kind, message: result.message, detail: result.detail },
        })
      }
      if (wantStream) {
        res.writeHead(200, {
          'Content-Type': result.response.headers.get('content-type') || 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
        })
        // 上游回的 model 是真实 id（如 hy4-flash），和请求的别名（hy4flash）不同。
        // 有些客户端校验两者一致，这里把每个 chunk 的 model 改回请求值。
        const reader = result.response.body.getReader()
        const requestedModel = body.model
        const aid = url.searchParams.get('account') || ''
        let carry = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          let text = carry + Buffer.from(value).toString('utf8')
          const lines = text.split('\n')
          carry = lines.pop() ?? ''
          const fixed = lines.map((line) => {
            if (!line.startsWith('data:') || line.includes('[DONE]')) return line
            try {
              const j = JSON.parse(line.slice(5).trim())
              if (j.model !== undefined) j.model = requestedModel
              if (j.usage) recordUsage(j.usage, aid, requestedModel)
              return 'data: ' + JSON.stringify(j)
            } catch { return line }
          })
          if (fixed.length) res.write(fixed.join('\n') + '\n')
        }
        if (carry.trim()) res.write(carry + '\n')
        res.end()
        return
      }
      // 非流式：把 SSE 聚合成一条标准 OpenAI 响应
      const text = await result.response.text()
      const out = { id: 'chatcmpl-' + randomBytes(8).toString('hex'), object: 'chat.completion', created: Math.floor(Date.now()/1000), model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }], usage: undefined }
      let content = ''
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (data === '[DONE]') continue
        try {
          const j = JSON.parse(data)
          const delta = j.choices?.[0]?.delta?.content
          if (typeof delta === 'string') content += delta
          if (j.usage) { out.usage = j.usage; recordUsage(j.usage, url.searchParams.get('account') || '', body.model) }
        } catch {}
      }
      out.choices[0].message.content = content
      return send(res, 200, out)
    }

    return fail(res, 404, 'not_found', `no such route: ${req.method} ${path}`)
  } catch (error) {
    const message = String((error && error.message) || error)
    if (/no signed-in WorkBuddy account/i.test(message)) {
      return fail(res, 409, 'not_logged_in', message)
    }
    if (/encrypted/i.test(message)) return fail(res, 409, 'credential_encrypted', message)
    const status = error && error.status ? error.status : 500
    return fail(res, status, 'bridge_error', message)
  }
})

server.listen(PORT, HOST, () => {
  console.log(`[bridge] workbuddy ${WORKBUDDY_CONNECT_VERSION} 监听 http://${HOST}:${PORT}`)
  console.log(`[bridge] token: ${TOKEN}`)
})