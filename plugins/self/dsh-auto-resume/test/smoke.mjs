/**
 * Offline check for dsh-auto-resume: exercise the plugin's decision logic with a
 * fake context, no DSH runtime needed. Run with the bundled Electron/Node:
 *
 *   ELECTRON_RUN_AS_NODE=1 <DSH_NODE_EXECUTABLE> test\smoke.mjs
 */

import assert from 'node:assert/strict'

function makeCtx(agents) {
  const listeners = []
  const cleanups = []
  return {
    agents: {
      get: (id) => agents.find((agent) => agent.id === id),
      list: () => agents.slice(),
    },
    logger: { info: () => {}, warn: () => {} },
    on(event, handler) {
      const entry = { event, handler }
      listeners.push(entry)
      return () => {
        const at = listeners.indexOf(entry)
        if (at >= 0) listeners.splice(at, 1)
      }
    },
    // Cordis runs a generator effect: each yielded value is a disposer, and a
    // generator that yields many collects them all.
    effect(factory, _label) {
      if (typeof factory !== 'function') return
      const result = factory()
      if (result !== null && typeof result === 'object' && typeof result.next === 'function') {
        let step = result.next()
        while (step.done !== true) {
          if (typeof step.value === 'function') cleanups.push(step.value)
          step = result.next()
        }
        if (typeof step.value === 'function') cleanups.push(step.value)
        return
      }
      if (typeof result === 'function') cleanups.push(result)
    },
    emit(event, ...args) {
      for (const entry of listeners.slice()) {
        if (entry.event === event) entry.handler(...args)
      }
    },
    disposeAll() {
      for (const cleanup of cleanups.splice(0)) cleanup()
    },
  }
}

function makeAgent(id, origin) {
  const agent = {
    id,
    session: { id, header: { origin } },
    inbox: { nextTurn: [], nextStep: [] },
    followups: [],
    followup(message) {
      agent.followups.push(message)
    },
  }
  return agent
}

function turnEnd(sessionId, reason) {
  return { type: 'turn/end', data: { turn: 1, reason }, session: { id: sessionId } }
}

const session = (id) => ({ id, header: {} })

async function main() {
  const { apply } = await import('../index.js')

  // 1. A transient failure schedules one resume, and the follow-up reuses the
  //    human message shape.
  {
    const agent = makeAgent('session-a')
    const ctx = makeCtx([agent])
    apply(ctx, { baseDelayMs: 1, maxDelayMs: 1 })
    ctx.emit('session/event', agent.session, turnEnd('session-a', {
      kind: 'error',
      error: { code: 'TRANSPORT', message: 'UND_ERR_CONNECT_TIMEOUT' },
    }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(agent.followups.length, 1, 'one resume expected')
    assert.deepEqual(agent.followups[0].content, [{ type: 'text', text: '继续' }])
    assert.equal(agent.followups[0].role, 'user')
    ctx.disposeAll()
  }

  // 2. A settled verdict (auth) never resumes.
  {
    const agent = makeAgent('session-b')
    const ctx = makeCtx([agent])
    apply(ctx, { baseDelayMs: 1 })
    ctx.emit('session/event', agent.session, turnEnd('session-b', {
      kind: 'error',
      error: { code: 'AUTH', message: 'invalid key' },
    }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(agent.followups.length, 0, 'auth must not resume')
    ctx.disposeAll()
  }

  // 3. A user cancellation never resumes.
  {
    const agent = makeAgent('session-c')
    const ctx = makeCtx([agent])
    apply(ctx, { baseDelayMs: 1 })
    ctx.emit('session/event', agent.session, turnEnd('session-c', { kind: 'aborted', reason: { kind: 'user' } }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(agent.followups.length, 0, 'aborted must not resume')
    ctx.disposeAll()
  }

  // 4. A subagent session is skipped unless opted in.
  {
    const agent = makeAgent('session-d', 'subagent')
    const ctx = makeCtx([agent])
    apply(ctx, { baseDelayMs: 1 })
    ctx.emit('session/event', agent.session, turnEnd('session-d', {
      kind: 'error',
      error: { code: 'TRANSPORT' },
    }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(agent.followups.length, 0, 'subagent must not resume by default')
    ctx.disposeAll()
  }

  // 5. Queued user input suppresses the resume.
  {
    const agent = makeAgent('session-e')
    agent.inbox.nextTurn.push({ id: 'm1', source: { kind: 'user' } })
    const ctx = makeCtx([agent])
    apply(ctx, { baseDelayMs: 1 })
    ctx.emit('session/event', agent.session, turnEnd('session-e', {
      kind: 'error',
      error: { code: 'TIMEOUT' },
    }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(agent.followups.length, 0, 'queued input must suppress the resume')
    ctx.disposeAll()
  }

  // 6. A completed turn resets the budget.
  {
    const agent = makeAgent('session-f')
    const ctx = makeCtx([agent])
    apply(ctx, { baseDelayMs: 1 })
    ctx.emit('session/event', agent.session, turnEnd('session-f', {
      kind: 'error',
      error: { code: 'TRANSPORT' },
    }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(agent.followups.length, 1)
    ctx.emit('session/event', agent.session, turnEnd('session-f', { kind: 'completed' }))
    ctx.emit('session/event', agent.session, turnEnd('session-f', {
      kind: 'error',
      error: { code: 'TRANSPORT' },
    }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(agent.followups.length, 2, 'a recovery must not exhaust the budget')
    ctx.disposeAll()
  }

  // 7. The lifetime cap stops a dead link.
  {
    const agent = makeAgent('session-g')
    const ctx = makeCtx([agent])
    apply(ctx, { baseDelayMs: 1, maxTotalAttempts: 1 })
    for (let i = 0; i < 3; i += 1) {
      ctx.emit('session/event', agent.session, turnEnd('session-g', {
        kind: 'error',
        error: { code: 'TRANSPORT' },
      }))
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(agent.followups.length, 1, 'maxTotalAttempts must be honoured')
    ctx.disposeAll()
  }

  console.log('dsh-auto-resume: all offline checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
