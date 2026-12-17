// 自包含的 WorkBuddy 扫码登录：直接跟上游 /v2/plugin/auth/* 对话，拿到的凭据
// 交给 vendor 的 WorkBuddyCredentialStore 落库。不依赖宿主插件、不依赖 dsh web 的
// cookie/token —— 把本目录整个拷走也能登录。
import { randomUUID } from 'node:crypto'

const API_PREFIX = '/v2/plugin'
const BASE = { cn: 'https://www.codebuddy.cn', global: 'https://www.workbuddy.ai' }

const sessions = new Map()

function firstString(source, keys) {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}
function optionalString(source, keys) {
  const value = firstString(source, keys)
  return value === '' ? undefined : value
}
function envelopeData(doc) {
  const data = doc?.data
  return typeof data === 'object' && data !== null && !Array.isArray(data) ? data : {}
}
async function readJson(response) {
  try {
    const parsed = JSON.parse(await response.text())
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}
function expiryMs(source, absoluteKeys, ttlKeys) {
  for (const key of absoluteKeys) {
    const value = source[key]
    if (typeof value === 'number' && value > 0) return value > 0xe8d4a51000 ? value : value * 1000
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      const n = Number(value)
      return n > 0xe8d4a51000 ? n : n * 1000
    }
  }
  for (const key of ttlKeys) {
    const value = source[key]
    if (typeof value === 'number' && value > 0) return Date.now() + value * 1000
  }
  return undefined
}
function jwtIdentityOf(token) {
  const empty = { sub: '', nickname: '', uin: '', preferredUsername: '' }
  if (typeof token !== 'string') return empty
  const parts = token.split('.')
  if (parts.length < 2) return empty
  try {
    const payload = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8'))
    if (typeof payload !== 'object' || payload === null) return empty
    return {
      sub: firstString(payload, ['sub', 'Sub']),
      nickname: firstString(payload, ['nickname', 'NickName']),
      uin: firstString(payload, ['uin', 'Uin']),
      preferredUsername: firstString(payload, ['preferred_username', 'preferredUsername', 'PreferredUsername']),
    }
  } catch {
    return empty
  }
}
function hasIdentity(profile) {
  return firstString(profile, ['uid', 'Uid', 'userId', 'UserID']) !== ''
}
async function collectAccount(base, accessToken, tokenData) {
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }
  const domain = firstString(tokenData, ['domain', 'Domain'])
  if (domain !== '') headers['X-Domain'] = domain
  let profile = {}
  for (const path of [`${API_PREFIX}/account`, `${API_PREFIX}/login/account`]) {
    try {
      const doc = await readJson(await fetch(`${base}${path}`, { method: 'GET', headers, signal: AbortSignal.timeout(30_000) }))
      if (doc === undefined) continue
      const candidate = envelopeData(doc)
      if (!hasIdentity(candidate)) continue
      profile = candidate
      break
    } catch {}
  }
  const jwt = jwtIdentityOf(accessToken)
  const uid = firstString(profile, ['uid', 'Uid', 'userId', 'UserID']) || jwt.sub
  if (uid === '') throw new Error('无法识别这个账号：上游没有返回账号资料，登录令牌里也没有可用的身份信息。')
  const nickname = optionalString(profile, ['nickname', 'NickName', 'ScreenName']) ?? optionalString(jwt, ['nickname']) ?? optionalString(jwt, ['preferredUsername'])
  const uin = optionalString(profile, ['uin', 'Uin']) ?? optionalString(jwt, ['uin'])
  const enterpriseId = optionalString(profile, ['enterpriseId', 'EnterpriseId'])
  const refreshExpiresAtMs = expiryMs(tokenData, ['refreshExpiresAt', 'refresh_expires_at'], ['refreshExpiresIn', 'refresh_expires_in'])
  return {
    accessToken,
    refreshToken: firstString(tokenData, ['refreshToken', 'refresh_token', 'RefreshToken']),
    expiresAtMs: expiryMs(tokenData, ['expiresAt', 'expires_at'], ['expiresIn', 'expires_in']) ?? 0,
    ...(refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs }),
    domain: domain !== '' ? domain : firstString(profile, ['domain', 'Domain']),
    uid,
    ...(nickname === undefined ? {} : { nickname }),
    ...(uin === undefined ? {} : { uin }),
    ...(enterpriseId === undefined ? {} : { enterpriseId }),
  }
}

/** 第一步：向要登录的区要一个 state，返回要打开的扫码地址。 */
export async function start(region) {
  const base = BASE[region] ?? BASE.cn
  let response
  try {
    response = await fetch(`${base}${API_PREFIX}/auth/state?platform=workbuddy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    return { error: `连不上 ${base}：${String(error?.message ?? error)}` }
  }
  const doc = await readJson(response)
  if (doc === undefined) return { error: `登录服务返回的不是 JSON（http ${response.status}）` }
  const data = envelopeData(doc)
  const state = firstString(data, ['state', 'State'])
  if (state === '') return { error: `登录服务没给 state（http ${response.status}）` }
  const authUrl = firstString(data, ['authUrl', 'auth_url', 'url', 'Url']) || `${base}/login?state=${encodeURIComponent(state)}`
  const loginId = `wbo_${randomUUID().replaceAll('-', '')}`
  sessions.set(loginId, { region, base, state, expiresAtMs: Date.now() + 600_000, done: false })
  return { loginId, verificationUri: authUrl, expiresIn: 600 }
}

/** 第二步：用户扫完码后轮询；成功后用 store.addOAuthAccount 落库。 */
export async function poll(region, loginId, store) {
  const session = sessions.get(loginId)
  if (session === undefined) return { done: true, error: '登录会话不存在，请重新发起' }
  if (session.region !== region) return { done: true, error: '登录会话属于另一个区' }
  if (session.done) return { done: true, accountId: session.result }
  if (Date.now() > session.expiresAtMs) {
    sessions.delete(loginId)
    return { done: true, error: '登录超时，请重新发起' }
  }
  let response
  try {
    response = await fetch(`${session.base}${API_PREFIX}/auth/token?state=${encodeURIComponent(session.state)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(30_000),
    })
  } catch {
    return { done: false }
  }
  const doc = await readJson(response)
  if (doc === undefined) return { done: false }
  const code = typeof doc.code === 'number' ? doc.code : -1
  if (code !== 0 && code !== 200) return { done: false }
  const data = envelopeData(doc)
  const accessToken = firstString(data, ['accessToken', 'access_token', 'AccessToken'])
  if (accessToken === '') return { done: false }
  session.done = true
  try {
    const account = await collectAccount(session.base, accessToken, data)
    const accountId = await store.addOAuthAccount(account)
    sessions.delete(loginId)
    session.result = accountId
    return { done: true, accountId }
  } catch (error) {
    sessions.delete(loginId)
    return { done: true, error: String(error?.message ?? error) }
  }
}
