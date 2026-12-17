/**
 * dsh-tool-trim — hide unused tools from the model-facing tool schema.
 *
 * Why: every registered tool's name, description and complete JSON Schema is
 * serialized into every model request. A profile that mounts several
 * third-party bundles pays that price on every turn, including turns that never
 * touch those tools. Removing a tool from the schema is the only saving that
 * applies to *every* request rather than to some piece of history.
 *
 * How: `tools.restrict({ deny })` needs a *scoped* context, and a plain read of
 * an undeclared service (such as `agent.ctx.tools`) throws in Cordis. So — the
 * same way `dsh-ops` publishes its per-session tools — this plugin forks a
 * child fiber on each Agent's context that injects `tools`, and calls
 * `restrict` from inside it. Restrictions intersect down the scope chain and
 * mask only *inherited global* registrations, so a preset's own scoped tools
 * are never touched.
 *
 * A name that is not registered yet stays pending and is retried on a bounded
 * schedule and whenever the global tool set changes; a name that never
 * registers is simply dropped. This plugin never fails a session.
 *
 * @module dsh-tool-trim
 */

export const name = 'dsh-tool-trim'

export const inject = ['tools']

/** Tools hidden when the row supplies no `deny` list. */
const DEFAULT_DENY = ['acp_status', 'acp_cache', 'acp_read_original_image', 'unlag_refresh']

/** Bounded retry schedule for names registered after the Agent was announced. */
const RETRY_DELAYS_MS = [500, 1500, 4000, 9000, 20000]

/**
 * Hide every still-pending name in one scoped context.
 *
 * @param {object} scoped - a context whose fiber has `tools` injected.
 * @param {Set<string>} pending - tool names not yet hidden.
 * @param {(message: string) => void} log - diagnostic sink.
 * @returns {void}
 */
function restrictPending(scoped, pending, log) {
  if (pending.size === 0) return
  const tools = scoped?.tools
  if (!tools || typeof tools.restrict !== 'function') {
    log('scoped context has no tools.restrict()')
    return
  }
  for (const toolName of [...pending]) {
    try {
      tools.restrict({ deny: [toolName] })
      pending.delete(toolName)
      log(`hid ${toolName}`)
    } catch (error) {
      log(`pending ${toolName}: ${error?.message ?? error}`)
    }
  }
}

/**
 * @param {object} ctx - the plugin context (declares the `tools` injection).
 * @param {{ deny?: string[], debug?: boolean }} [config] - the row's config.
 * @returns {void}
 */
export function apply(ctx, config) {
  const configured = Array.isArray(config?.deny) ? config.deny : []
  const deny = (configured.length > 0 ? configured : DEFAULT_DENY)
    .filter((entry) => typeof entry === 'string' && entry.length > 0)
  if (deny.length === 0) return

  // Diagnostics go to the logger only when asked, so a quiet profile stays
  // quiet; failures are always reported because they mean the trim did nothing.
  const debug = config?.debug === true
  const say = (message) => {
    try {
      ctx.logger?.info?.(`dsh-tool-trim: ${message}`)
    } catch {}
  }
  const log = (message) => {
    if (debug) say(message)
  }
  const warn = (message) => {
    try {
      ctx.logger?.warn?.(`dsh-tool-trim: ${message}`)
    } catch {}
  }

  say(`armed with deny=[${deny.join(', ')}]`)

  ctx.on('agent/created', ({ agent }) => {
    if (!agent?.ctx) return
    const pending = new Set(deny)
    const timers = []
    const clearTimers = () => {
      for (const timer of timers.splice(0)) clearTimeout(timer)
    }

    // Fork a child fiber that owns the `tools` injection: `restrict` is legal
    // only on a scoped context, and this is exactly how a plugin gets one.
    const fiber = agent.ctx.plugin({
      inject: ['tools'],
      apply(scoped) {
        const run = () => restrictPending(scoped, pending, log)
        run()
        if (pending.size === 0) return

        // A late registration announces itself through `tools/change`; the
        // timers cover bundles whose registration predates this fiber.
        scoped.effect?.(
          () => scoped.on('tools/change', run),
          'dsh-tool-trim: late tool registrations',
        )
        for (const delay of RETRY_DELAYS_MS) {
          const timer = setTimeout(run, delay)
          timer?.unref?.()
          timers.push(timer)
        }
      },
    })

    ctx.on('agent/disposed', ({ agent: disposed }) => {
      if (disposed?.id !== agent.id) return
      clearTimers()
      try {
        void fiber?.dispose?.()
      } catch {}
      const left = [...pending]
      if (left.length > 0) warn(`agent ${agent.id}: could not hide ${left.join(', ')}`)
    })
  })
}
