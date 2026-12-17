// 通用宿主 node_modules 探测 + 宿主依赖链接。
//
// 插件不自带 @deepseek-ai/* 与 @earendil-works/pi-ai，这些由 DSH 宿主提供。
// 装到任意布局（/opt、/usr/lib、~/.npm-global、nvm、snap、Windows 盘符）都要能找到。
//
// 注意：这里只给「单个包」建软链，绝不把整个宿主 node_modules 链进来。
// 早期版本做过 `pkg/node_modules -> 宿主/node_modules`，结果是只要有人在插件目录里
// 跑一次 npm install，npm 就会顺着软链把宿主依赖当成自己的树清理掉，直接把宿主搞坏。
import { existsSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'

// 两个包同时在，才算一个“完整宿主”，避免链到半残目录。
const MARKERS = ['@deepseek-ai/dsh-llm', '@earendil-works/pi-ai']

function complete(nm) {
  if (typeof nm !== 'string' || nm === '') return false
  return MARKERS.every((m) => existsSync(join(nm, m)))
}

// 从任意路径逐层向上找名为 node_modules 且含宿主包的目录。
function upToNodeModules(start) {
  if (typeof start !== 'string' || start === '') return ''
  let d = start
  for (let i = 0; i < 32; i += 1) {
    if (basename(d) === 'node_modules' && complete(d)) return d
    const parent = dirname(d)
    if (parent === d) break
    d = parent
  }
  return ''
}

function isAbsolutePath(p) {
  return /^\//.test(p) || /^[A-Za-z]:[\\/]/.test(p)
}

function stripImportPrefix(raw) {
  const m = /^--import=(.*)$/.exec(raw)
  return m === null ? raw : m[1]
}

function collect() {
  const out = []
  // 1) 显式覆盖优先
  out.push(process.env.DSH_HOST_NODE_MODULES)
  // 2) 从进程 argv 反推（宿主主模块路径就在 argv 里）
  for (const raw of process.argv) {
    if (typeof raw !== 'string') continue
    const p = stripImportPrefix(raw)
    if (!isAbsolutePath(p)) continue
    out.push(upToNodeModules(p))
    try {
      const req = createRequire(realpathSync(p))
      out.push(upToNodeModules(req.resolve('@deepseek-ai/dsh-llm')))
    } catch {}
  }
  // 3) 常见安装位置兜底（不再作为唯一依据）
  out.push('/opt/dsh/node_modules', '/opt/dsh-go/node_modules')
  return out
}

export function resolveHostModules() {
  for (const c of collect()) if (complete(c)) return c
  return ''
}

export function hostModulesOrThrow(pluginName) {
  const found = resolveHostModules()
  if (found !== '') return found
  const where = collect()
    .filter((c) => typeof c === 'string' && c !== '')
    .slice(0, 6)
    .join('、')
  throw new Error(
    `[${pluginName}] 找不到 DSH 宿主的 node_modules（需要 @deepseek-ai/dsh-llm 与 @earendil-works/pi-ai）。` +
      `已尝试：${where || '（无可用候选）'}。` +
      `如果你把 DSH 装在非标准位置，请设置环境变量 DSH_HOST_NODE_MODULES=<DSH 的 node_modules 绝对路径> 后重启。`,
  )
}

// 逐个包建软链：names 形如 '@deepseek-ai/dsh-llm'、'partial-json'。
// 只链需要的包，链到具体包目录，不链整个 node_modules，避免被 npm 顺着链清空宿主。
export function linkHostDeps(pkgDir, names, targetsSuffix = ['node_modules', 'bridge/node_modules']) {
  const host = resolveHostModules()
  if (host === '') return ''
  for (const suffix of targetsSuffix) {
    const base = join(pkgDir, ...suffix.split('/'))
    if (!existsSync(base)) {
      try { mkdirSync(base, { recursive: true }) } catch { continue }
    }
    for (const name of names) {
      const src = join(host, name)
      if (!existsSync(src)) continue
      const dst = join(base, name)
      if (existsSync(dst)) continue
      try {
        mkdirSync(dirname(dst), { recursive: true })
        symlinkSync(src, dst, 'dir')
      } catch {}
    }
  }
  return host
}
