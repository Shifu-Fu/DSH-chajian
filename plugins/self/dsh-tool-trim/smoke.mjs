// Stub-host smoke test: verifies apply() forks a scoped fiber per agent and
// hides the deny list, including names that register late.
import assert from 'node:assert/strict'
import { apply, name, inject } from './index.js'

assert.equal(name, 'dsh-tool-trim')
assert.deepEqual(inject, ['tools'])

const rootListeners = new Map()
const warnings = []

const rootCtx = {
  logger: { warn: (m) => warnings.push(m) },
  on(event, handler) {
    if (!rootListeners.has(event)) rootListeners.set(event, [])
    rootListeners.get(event).push(handler)
    return () => {}
  },
  effect() {},
}

function makeScope(known) {
  const registered = new Set(known)
  const denied = []
  const scopeListeners = new Map()
  const scoped = {
    known: registered,
    denied,
    tools: {
      restrict({ deny }) {
        const unknown = deny.filter((n) => !registered.has(n))
        if (unknown.length > 0) throw new Error(`unknown global tool ${unknown.join(',')}`)
        denied.push(...deny)
      },
    },
    on(event, handler) {
      if (!scopeListeners.has(event)) scopeListeners.set(event, [])
      scopeListeners.get(event).push(handler)
      return () => {}
    },
    effect(fn) {
      return fn()
    },
    emit(event, payload) {
      for (const h of scopeListeners.get(event) ?? []) h(payload)
    },
  }
  return scoped
}

apply(rootCtx, {
  deny: ['acp_status', 'acp_cache', 'acp_read_original_image', 'unlag_refresh'],
})
const created = rootListeners.get('agent/created') ?? []
assert.equal(created.length, 1, 'one agent/created listener')

// Scenario 1: the child fiber receives the injected tools service and hides
// every registered name; unrelated tools stay visible.
const scopeA = makeScope(['acp_status', 'acp_cache', 'acp_read_original_image', 'unlag_refresh', 'pwsh'])
created[0]({
  agent: {
    id: 'a',
    ctx: {
      plugin(spec) {
        assert.deepEqual(spec.inject, ['tools'], 'child fiber injects tools')
        spec.apply(scopeA)
        return { dispose() {} }
      },
    },
  },
})
assert.deepEqual(scopeA.denied.sort(), ['acp_cache', 'acp_read_original_image', 'acp_status', 'unlag_refresh'])
assert.ok(!scopeA.denied.includes('pwsh'), 'unrelated tools untouched')

// Scenario 2: names registered late are hidden when `tools/change` fires.
const scopeB = makeScope([])
created[0]({ agent: { id: 'b', ctx: { plugin(spec) { spec.apply(scopeB); return { dispose() {} } } } } })
assert.deepEqual(scopeB.denied, [], 'nothing hidden before registration')
for (const t of ['acp_status', 'acp_cache', 'acp_read_original_image', 'unlag_refresh']) scopeB.known.add(t)
scopeB.emit('tools/change', {})
assert.deepEqual(scopeB.denied.sort(), ['acp_cache', 'acp_read_original_image', 'acp_status', 'unlag_refresh'])

// Scenario 3: a name that never registers must not throw and must warn once
// the agent goes away.
const scopeC = makeScope(['pwsh'])
created[0]({ agent: { id: 'c', ctx: { plugin(spec) { spec.apply(scopeC); return { dispose() {} } } } } })
assert.deepEqual(scopeC.denied, [])
for (const h of rootListeners.get('agent/disposed') ?? []) h({ agent: { id: 'c' } })
assert.equal(warnings.length, 1, 'unhidden names reported on disposal')
assert.match(warnings[0], /acp_status/)

// Scenario 4: an agent without a context must be ignored, not crash.
assert.doesNotThrow(() => created[0]({ agent: { id: 'd' } }))
assert.doesNotThrow(() => created[0]({ agent: null }))

// Scenario 5: disposal disposes the child fiber.
let disposed = false
created[0]({
  agent: {
    id: 'e',
    ctx: { plugin(spec) { spec.apply(makeScope(['acp_status'])); return { dispose() { disposed = true } } } },
  },
})
for (const h of rootListeners.get('agent/disposed') ?? []) h({ agent: { id: 'e' } })
assert.equal(disposed, true, 'child fiber disposed with the agent')

// Scenario 6: an empty config falls back to the default deny list.
assert.doesNotThrow(() => apply({ logger: { warn() {} }, on() { return () => {} }, effect() {} }, {}))

console.log('tool-trim: all smoke checks passed')
