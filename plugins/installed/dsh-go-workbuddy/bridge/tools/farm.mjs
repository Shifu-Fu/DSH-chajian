// 给插件补齐宿主依赖的软链，供 ESM 以裸包名解析。
//
// 只按包名逐个链接，不把整个宿主 node_modules 链进来：那样只要有人在插件目录里跑一次
// npm install，npm 就会顺着软链把宿主依赖当成自己的树清理掉，直接把宿主搞坏。
//
// 宿主位置由 lib/host.mjs 自动探测（env → argv → require.resolve → /opt 兜底）。
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { linkHostDeps, resolveHostModules } from '../../lib/host.mjs'

// 本插件直接依赖的宿主包（core.js 里的 import 全集）。
const HOST_DEPS = [
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-llm-pi-ai',
  '@deepseek-ai/schemastery',
  '@earendil-works/pi-ai',
]

const here = dirname(fileURLToPath(import.meta.url))
const pkgDir = dirname(dirname(here))

const host = resolveHostModules()
if (host === '') {
  console.error('farm: 找不到宿主 node_modules（设 DSH_HOST_NODE_MODULES 后重试）')
  process.exitCode = 1
} else {
  linkHostDeps(pkgDir, HOST_DEPS, ['node_modules', 'bridge/node_modules'])
  console.log('farm ok: ' + host + ' → ' + join(pkgDir, 'node_modules'))
}
