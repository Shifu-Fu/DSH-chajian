import { randomUUID } from 'node:crypto'

export const name = 'local-dsh-tool-limit'
export const inject = ['tools']

const warning = '普通排查已使用至少 3 次工具。没有具体异常就直接回答，不重复推演。若有新线索可继续，累计最多 5 次，提问和并行调用也计数。'
const finish = '本轮已达工具上限。停止调用工具，直接用中文说明已确认的事实、未确定的原因和建议检查的一项内容。等待用户决定是否深入。'

// 只匹配简短、明确的日常技术问题。项目操作和混合意图默认放行。
const exempt = /科研|研究|论文|学术|文献|数据|样本|变量|统计|回归|实证|模型估计|面板|匹配|清洗|裁判|法院|税调|采购|公安|指标|合同|文件夹|工作表|报表|计算|批量|批处理|审计|复核|验证|测试|脚本|程序|写入|修改|调整|开发|编程|代码|修复|重构|部署|安装|卸载|删除|创建|实现|导出|优化|生成|迁移|重跑|转换|补充|整理|爬取|采集|训练|分析|源码|全面|完整|彻底|详细|深入|深度|不限|不限制|取消限制|逐一|逐项|继续|接着|自动化|多步|任务|计划|stata|python|jupyter|excel|csv|sql|\.dta|\.py|\.do\b|\.xlsx|git\b|npm\b|[\\/]|[{}]|[;；\n]/i
const project = /项目|工程|表格|数据库|财务|企业|专利|文书|年度|估计|识别策略|文档|图表|样表|检验|经济|计量|导入|合并|清理|复现|绘制|下载|抓取|整理|跑一下|运行一下|文稿|答辩|思路|方案|建议|比较|对比|保留哪些|现成|做一个|搭建|调研|评估|设计|编写|编译|构建|如何|怎么设置|应该|配置成|改为|改成|帮我设置|帮我配置|帮我开启|帮我关闭|禁用|切换|重启|取消限次|不设上限|不限次|parquet|pandas|jupyter|latex|\.r\b|\.md\b|\.json\b|\.log\b/i
const subject = /(?:dsh|codex|qq|workbuddy|opencode|deepseek|mcp|powershell|pwsh|网络连接|机器人|浏览器|插件|微信|客户端|代理服务|登录|电脑|系统设置|默认模型|推理强度|上下文窗口|压缩参数)/i
const fault = /不回复|不回消息|不回答|没(?:有)?(?:回[应复]|反应|响应)|收不到|发不出|失灵|无响应|连不上|连接失败|断开连接|掉线|离线|闪退|打不开|卡住|卡顿|超时|报错|无法(?:连接|启动|登录|打开|收发|回复)|启动失败|登录失败|不可用|故障|不工作|无法使用|不能用|不生效|响应慢|回复慢|加载失败|崩溃/
const setting = /配置|设置|模型|提供商|供应商|推理强度|上下文|压缩参数|版本|插件列表|开关|默认值|端口|启用|开启|运行状态/
const lookup = /看下|看看|查看|查下|查一下|检查|查询|核对|确认|显示|告诉我|多少|哪个|哪些|什么|是否|有没有|了吗|吗[?？。]?$|在哪里|在哪|用的[是啥]|当前|现在|列出/

export function classify(text) {
  const s = text.trim()
  if (!s || s.length > 120 || exempt.test(s) || !subject.test(s)) return null
  // 只放开明确的全局配置名和 DSH 自身日志，保留项目文件、多文件和路径豁免。
  const simple = s.replace(/全局\s*AGENTS\.md\b|(?:DSH|QQ)\s*\.log\b/gi, '')
  if (project.test(simple) || /附件|多次|分别|逐行|分[一二三四五六七八九十\d]+次|每次一行|多轮|多份|核算|实证|复查|撰写|\.ya?ml\b|\.txt\b|\.pdf\b/i.test(s)) return null
  if (fault.test(s) || /预热失败|请求失败|不响应|没反应|异常退出/.test(s)) return '故障'
  return setting.test(s) && lookup.test(s) ? '配置' : null
}

// 只检查已进入普通初查的工具参数，不收集正文，也不把匹配内容写进提示。
export function guard(name, args = {}) {
  const target = [args.file_path, args.path, args.command, args.include, args.pattern, args.workdir].filter(x=>typeof x==='string').join(' ')
  if (/\.credentials\.ya?ml|qq-credentials|workbuddy-vault|cordis(?:\.patch)?\.ya?ml|appSecret|clientSecret|api[_-]?key|access[_-]?token|authorization|\.env\b/i.test(target))
    return '普通初查不直接读取敏感配置。优先使用当前会话的非敏感信息，不能确认就说明缺口。'
  if (name === 'read' && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100))
    return '普通初查需要指定读取范围，每次最多 100 行。'
  if ((name === 'pwsh' && (/-rec(?:urse)?\b|--recursive\b|\b(?:rg|findstr|git\s+grep)\b|\b(?:gci|dir|ls)\b.*\s-r\b|Get-ChildItem.*\s-r\b|\.rglob\(|os\.walk\(|\bzstd\b.*[*?]|-enc(?:odedcommand)?\b/i.test(target) || args.run_in_background)) ||
      (name === 'glob' && /\*\*/.test(target)) ||
      (name === 'grep' && (!args.path || !/\.[a-z0-9]{1,10}$/i.test(args.path) || /[*?]/.test(args.path))) ||
      ['subagent','subagent_fork'].includes(name))
    return '普通初查仅核对一个已定位的文件或事件，不递归搜索、不委派。证据不足时由 DSH 直接说明。'
}

function notice(text) {
  return Object.freeze({
    id: randomUUID(), role: 'user',
    source: Object.freeze({kind: name, form: 'notice', summary: '普通排查工具次数提醒'}),
    content: Object.freeze([Object.freeze({type: 'text', text})])
  })
}

export function apply(ctx) {
  // 不保存用户正文、工具参数或返回内容，不跨智能体共用计数。
  const states = new WeakMap()
  ctx.on('agent/pre-step', async ({agent,turn,messages}, next) => {
    let state = states.get(agent)
    const users = messages.filter(m => m.source?.kind === 'user')
    if (state?.turn !== turn || users.length) {
      states.delete(agent)
      const blocks = users.length === 1 ? users[0].content : null
      if (!Array.isArray(blocks) || !blocks.every(b => b.type === 'text' && typeof b.text === 'string')
          || !classify(blocks.map(b => b.text).join('\n'))) return next()
      // 同轮补充普通故障信息不重置额度。
      if (state?.turn !== turn) state = {turn, used: 0, warned: false, final: false, repeated: false}
      states.set(agent, state)
    }
    if (!state) return next()
    if (state.repeated && !users.length) return {kind:'reject'}
    const decision = await next()
    if (decision.kind !== 'enter' || state.used < 3) return decision
    const last = state.used >= 5
    if (last ? state.final : state.warned) return decision
    if (last) state.final = true
    else state.warned = true
    return {...decision, messages: [...decision.messages, notice(last ? finish : warning)]}
  })

  ctx.on('tools/pre-execute', (exec, next) => {
    const state = exec.agent && states.get(exec.agent)
    if (!state) return next()
    // 同步预留，避免同一批并发调用共用最后一个名额。失败和取消也占名额。
    if (state.used >= 5) {
      if (state.final) state.repeated = true
      return {kind: 'deny', reason: finish}
    }
    state.used++
    const reason = guard(exec.name, exec.arguments)
    if (reason) return {kind:'deny', reason}
    return next()
  }, {prepend: true})

  ctx.on('agent/turn-stopping', ({agent,turn}) => {
    if (states.get(agent)?.turn === turn) states.delete(agent)
  })
}
