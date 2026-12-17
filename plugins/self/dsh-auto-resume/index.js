/**
 * dsh-auto-resume — send 继续 automatically when a turn dies of a network or
 * provider failure, so a dropped connection no longer abandons half-finished
 * work.
 *
 * How it works: DSH already retries one failed model request a bounded number of
 * times (`@deepseek-ai/dsh-llm-retry` plus each adapter's own `retryPolicy`).
 * When those budgets are spent the turn ends with `reason.kind === 'error'` and
 * a provider-neutral failure code such as `TRANSPORT` — what the user sees as
 * 本轮运行失败 / 渠道网络请求失败 (UND_ERR_CONNECT_TIMEOUT). This plugin watches
 * the durable `turn/end` event, decides whether that particular ending is an
 * interruption worth resuming, and if so enqueues one ordinary user-role
 * message (`继续`) through `agent.followup()`, which wakes the agent exactly as a
 * typed prompt would.
 *
 * Why the durable event instead of a polling watchdog: the session log is the
 * only source of truth, so a turn that ended is visible whether it ended while
 * the user was watching or away, and after a restart the log replays the same
 * fold. There is no `setInterval` scan and no "did I already resume this?"
 * bookkeeping that a crash could lose. Timing still behaves like a watchdog:
 * the first resume waits `baseDelayMs`, later ones back off exponentially to
 * `maxDelayMs`, and once the per-window budget is spent the plugin wakes up at
 * the moment the window frees a slot rather than giving up.
 *
 * Safety:
 *  - Only transient codes resume by default; auth, quota, context-window and
 *    content refusals abort, because another attempt cannot succeed there.
 *  - A bounded budget per time window, a lifetime cap, a monotonic backoff and a
 *    global breaker stop a flapping connection from becoming an infinite loop.
 *  - `aborted` endings (the user pressed stop) never resume, and a resume is
 *    skipped while the user has already queued input of their own.
 *  - Subagent sessions are skipped by default; their parent loop owns them.
 *
 * @module dsh-auto-resume
 */

import { randomUUID } from 'node:crypto'

export const name = 'dsh-auto-resume'

/** `agents` supplies liveness and `followup`; `sessions` is not needed to enqueue. */
export const inject = ['agents']

/**
 * Provider-neutral failure codes the harness itself treats as transient. A code
 * outside this set is a settled verdict (bad key, exhausted quota, oversized
 * context) where another attempt cannot succeed.
 */
const DEFAULT_RESUMABLE_CODES = [
  'TRANSPORT',
  'TIMEOUT',
  'SERVER',
  'RATE_LIMIT',
  'EMPTY_RESPONSE',
  'STREAM_CLOSED',
  'STREAM_CUT',
  'MALFORMED_RESPONSE',
  'UNKNOWN',
]

const DEFAULTS = {
  enabled: true,
  prompt: '继续',
  resumableCodes: DEFAULT_RESUMABLE_CODES,
  maxAttemptsPerWindow: 20,
  windowMs: 30 * 60 * 1000,
  maxTotalAttempts: 100,
  baseDelayMs: 2000,
  maxDelayMs: 60000,
  breakerFailures: 12,
  breakerCooldownMs: 5 * 60 * 1000,
  includeSubagents: false,
}

const NUMBER_KEYS = [
  'maxAttemptsPerWindow',
  'windowMs',
  'maxTotalAttempts',
  'baseDelayMs',
  'maxDelayMs',
  'breakerFailures',
  'breakerCooldownMs',
]

/**
 * Merge the row's `config` over the defaults. This bundle declares no
 * dependencies, so it validates by hand instead of importing a schema library.
 *
 * @param {unknown} raw - the loader row's `config` object.
 * @returns the effective configuration.
 */
function resolveConfig(raw) {
  const given = raw !== null && typeof raw === 'object' ? raw : {}
  const config = { ...DEFAULTS, resumableCodes: [...DEFAULT_RESUMABLE_CODES] }
  if (typeof given.enabled === 'boolean') config.enabled = given.enabled
  if (typeof given.prompt === 'string' && given.prompt.trim() !== '') config.prompt = given.prompt
  if (Array.isArray(given.resumableCodes)) {
    const codes = given.resumableCodes.filter((code) => typeof code === 'string' && code !== '')
    if (codes.length > 0) config.resumableCodes = codes
  }
  for (const key of NUMBER_KEYS) {
    const value = given[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) config[key] = value
  }
  if (typeof given.includeSubagents === 'boolean') config.includeSubagents = given.includeSubagents
  return config
}

/**
 * One short line for a log; never throws on an unusual failure value.
 *
 * @param {unknown} error - whatever the reason carried.
 * @returns a single-line description.
 */
function describe(error) {
  if (error === null || error === undefined) return 'unknown failure'
  if (typeof error === 'string') return error
  if (typeof error === 'object') {
    const code = typeof error.code === 'string' ? error.code : undefined
    const message = typeof error.message === 'string' ? error.message : undefined
    if (code !== undefined && message !== undefined) return `${code}: ${message}`
    if (message !== undefined) return message
    if (code !== undefined) return code
  }
  return String(error)
}

/** Whether the Session was created as a subagent child. */
function isSubagentSession(session) {
  try {
    return session?.header?.origin === 'subagent'
  } catch (_error) {
    return false
  }
}

/**
 * Install automatic resumption for failed turns.
 *
 * @param {object} ctx - plugin context that owns the listeners and timers.
 * @param {unknown} rawConfig - the loader row's `config`.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) {
    ctx.logger?.info?.('auto-resume: disabled by config')
    return
  }

  /** Per-Agent chain state, keyed weakly so a disposed Agent leaves nothing behind. */
  const chains = new WeakMap()
  /** Every live timer, so teardown can clear them without walking the Agent roster. */
  const timers = new Set()
  /** Set once this plugin's context is unloading; no timer may touch services after that. */
  let disposed = false
  /** Consecutive resume cycles that failed again, across Agents, for the breaker. */
  let failures = 0
  /** Epoch milliseconds until which the breaker refuses to resume. */
  let openUntil = 0
  /** Deterministic jitter source; avoids `Math.random` in a long-lived plugin. */
  let seed = 0x2f6e2b1

  const nextRandom = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 0x100000000
  }

  /** Read or create the chain record for one live Agent. */
  function chainOf(agent) {
    let chain = chains.get(agent)
    if (chain === undefined) {
      chain = { attempts: [], timer: undefined, sentAt: undefined, total: 0 }
      chains.set(agent, chain)
    }
    return chain
  }

  /** Drop attempt timestamps that left the trailing window. */
  function prune(chain, now) {
    const floor = now - config.windowMs
    if (chain.attempts.some((at) => at < floor)) {
      chain.attempts = chain.attempts.filter((at) => at >= floor)
    }
  }

  /** Exponential, jittered, capped backoff for the Nth attempt in the window. */
  function delayFor(attempts) {
    const base = Math.min(config.baseDelayMs * 2 ** Math.min(attempts, 8), config.maxDelayMs)
    const jittered = base * (0.75 + 0.5 * nextRandom())
    return Math.max(0, Math.min(Math.round(jittered), config.maxDelayMs))
  }

  /** Clear a pending timer for one chain. */
  function clearTimer(chain) {
    if (chain?.timer !== undefined) {
      clearTimeout(chain.timer)
      timers.delete(chain.timer)
      chain.timer = undefined
    }
  }

  /** Arm one timer; the callback re-checks every precondition. */
  function arm(agent, chain, delay) {
    clearTimer(chain)
    if (disposed) return
    const timer = setTimeout(() => {
      timers.delete(timer)
      chain.timer = undefined
      resume(agent)
    }, Math.max(0, delay))
    timer.unref?.()
    timers.add(timer)
    chain.timer = timer
  }

  /**
   * Decide when the next resume may run, then arm it.
   *
   * A spent window is not a verdict: the plugin wakes at the instant the window
   * frees a slot, so a long outage still recovers without a polling loop.
   */
  function schedule(agent, code) {
    const chain = chainOf(agent)
    if (chain.timer !== undefined) return
    const now = Date.now()
    prune(chain, now)

    if (chain.total >= config.maxTotalAttempts) {
      ctx.logger?.warn?.(`auto-resume: ${agent.id} reached maxTotalAttempts (${config.maxTotalAttempts}); leaving the turn failed (${code})`)
      return
    }
    if (now < openUntil) {
      arm(agent, chain, openUntil - now)
      ctx.logger?.warn?.(`auto-resume: breaker open; ${agent.id} retries in ${Math.ceil((openUntil - now) / 1000)}s (${code})`)
      return
    }
    if (chain.attempts.length >= config.maxAttemptsPerWindow) {
      const oldest = chain.attempts[0]
      arm(agent, chain, oldest + config.windowMs - now)
      ctx.logger?.info?.(`auto-resume: ${agent.id} used its window budget (${chain.attempts.length}); next attempt when the window frees (${code})`)
      return
    }
    const delay = delayFor(chain.attempts.length)
    arm(agent, chain, delay)
    ctx.logger?.info?.(`auto-resume: ${agent.id} resumes in ${delay}ms after ${code}`)
  }

  /**
   * Enqueue the continuation prompt for one still-live Agent.
   *
   * Every service read is inside the guard: a timer can fire after this plugin's
   * context began unloading (a one-shot run ends while a backoff is armed), and
   * reading an unavailable service there throws instead of degrading.
   */
  function resume(agent) {
    if (disposed) return
    try {
      if (ctx.agents.get(agent.id) !== agent) return
      const chain = chainOf(agent)
      const inbox = agent.inbox
      // The user already continued on their own: their prompt owns the next turn.
      if (inbox !== undefined && (inbox.nextTurn.length > 0 || inbox.nextStep.some((message) => message.source?.kind === 'user'))) {
        ctx.logger?.info?.(`auto-resume: ${agent.id} already has queued input; skipping`)
        return
      }
      // An ordinary human-shaped prompt: the agent claims it on its next turn.
      // `createUserMessage` from @deepseek-ai/dsh-llm does exactly this (tag a
      // fresh id, freeze, deep-clone); building it here keeps the bundle free of
      // dependencies that only resolve from inside a DSH installation.
      agent.followup({
        id: `auto-resume-${randomUUID()}`,
        role: 'user',
        content: [{ type: 'text', text: config.prompt }],
        source: { kind: 'user' },
      })
      const now = Date.now()
      chain.attempts.push(now)
      chain.total += 1
      chain.sentAt = now
      ctx.logger?.info?.(`auto-resume: sent "${config.prompt}" to ${agent.id} (${chain.total}/${config.maxTotalAttempts})`)
    } catch (error) {
      ctx.logger?.warn?.(`auto-resume: could not resume ${agent.id}: ${describe(error)}`)
    }
  }

  /** Record the outcome of a turn for the breaker and the chain budget. */
  function settle(agent, reason) {
    const chain = chains.get(agent)
    if (chain === undefined) return
    if (reason.kind === 'completed') {
      failures = 0
      chain.attempts = []
      clearTimer(chain)
      return
    }
    if (chain.sentAt === undefined) return
    if (reason.kind !== 'error') return
    chain.sentAt = undefined
    failures += 1
    if (failures >= config.breakerFailures) {
      failures = 0
      openUntil = Date.now() + config.breakerCooldownMs
      ctx.logger?.warn?.(`auto-resume: breaker opened for ${Math.round(config.breakerCooldownMs / 1000)}s after ${config.breakerFailures} consecutive failed resumes`)
    }
  }

  ctx.effect(function* () {
    yield ctx.on('session/event', (session, event) => {
      if (disposed || event.type !== 'turn/end') return
      let agent
      try {
        agent = ctx.agents.get(session.id)
      } catch (_error) {
        return
      }
      if (agent === undefined || agent.session !== session) return
      const reason = event.data?.reason
      if (reason === undefined || reason === null) return

      settle(agent, reason)
      if (reason.kind !== 'error') return
      if (isSubagentSession(session) && !config.includeSubagents) return

      const failure = reason.error
      const code = typeof failure?.code === 'string' ? failure.code : 'UNKNOWN'
      if (failure?.message !== undefined) {
        ctx.logger?.info?.(`auto-resume: turn failed for ${agent.id}: ${describe(failure)}`)
      }
      if (!config.resumableCodes.includes(code)) {
        // A settled verdict: clear the budget so a later outage starts fresh.
        const chain = chains.get(agent)
        if (chain !== undefined) {
          clearTimer(chain)
          chain.attempts = []
          chain.sentAt = undefined
        }
        ctx.logger?.info?.(`auto-resume: ${code} is not resumable; not continuing ${agent.id}`)
        return
      }
      schedule(agent, code)
    })

    yield () => {
      // Teardown must not read `ctx.agents`: a disposing context may already have
      // withdrawn the service, and the timer set is the authoritative roster.
      disposed = true
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
    }
  }, 'auto-resume lifecycle')
}
