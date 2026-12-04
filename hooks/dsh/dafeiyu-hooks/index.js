// 大肥鱼事件转发：把 DSH 的 Agent 事件转发给桌宠，让她按 events.txt 演一小下。
// 会话简报（本机 2026-12-04 加）：一轮结束、够长（≥3 分钟）或有 ≥2 步清单时，让模型写一两句「这轮干了什么」+
// 对应的日语口播，直接打桌宠的 /say（实时语音）。失败或不够格就退回原来那句「完成 / 长任务完成」。
// 不经过模型、不花 token；发不出去静默。事件是 scope-filtered 的（@deepseek-ai/dsh-scope）：
// agent/* 事件要挂在每个 agent 的 ctx 上（agent.ctx），tools/result、subagent/end 挂在 root ctx。
// 压缩（/compact、上下文满了自动压）没有自己的 ctx 事件，compaction/* 只写会话日志，
// 所以挂在 agent.ctx 的 session/event 上，看 compaction/start 与 compaction/end（用户 2026-11-16 加）。
import { readFile, appendFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

export const name = 'dafeiyu-hooks'

// 编译、测试、失败正则：照搬 Claude 的 fish_hook.py。
const BUILD = /\b(dotnet\s+(build|publish|msbuild)|msbuild|npm\s+run\s+build|yarn\s+build|pnpm\s+build|cargo\s+build|go\s+build|make\b|cmake\s+--build|gradle|mvn|tsc\b|vite\s+build|setup\.ps1)/i
const TEST = /(\bdotnet\s+test\b|\.Tests\b|\bpytest\b|python\S*\s+-m\s+(pytest|unittest)|\bnpm\s+(run\s+)?test\b|\byarn\s+test\b|\bpnpm\s+test\b|\bjest\b|\bvitest\b|\bcargo\s+test\b|\bgo\s+test\b|\bmvn\s+test\b|\bgradle\w*\s+test\b)/i
const FAILED = /(\b[1-9]\d*\s+(failed|failing|errors?)\b|\bFAILED\b|\bFailed!|失败\s*[:：]?\s*[1-9]|Build FAILED|\berror\s+[A-Z]{2,}\d+)/
const LONG_TASK = 180 * 1000 // 这一轮从用户发消息算起超过 3 分钟算「长任务」
const THINK_LOAD = 60 * 1000 // 收到消息 1 分钟后这一轮还没做完，演「思考一分钟」（半睁/闭眼/斜眼 + 加载，不带台词；用户 2026-11-14 加）
const PUSH = /\bgit\s+push\b/i
const BRIEF_GAP = 18 * 1000 // 进度简报：两次步骤简报至少隔这么久，没到点的攒着只说最新的（和 Claude 的 fish_hook.py 一样）
const BEAT_AFTER = 60 * 1000 // 一条命令跑这么久还没完，报一次“仍在进行”
// ── 会话简报（本机 2026-12-04 加）：一轮结束、够长/有清单时，让模型用一两句话概括这轮干了什么，
//    再带一句日语口播走桌宠 /say 说出来（实时语音由 GPT-SoVITS 合成）。不成功就退回原来那句「完成」。
const SUMMARY_MIN_TURN = 180 * 1000 // 一轮不到 3 分钟、又没有任务清单，就不总结
const SUMMARY_MIN_CHARS = 60 // 助手这轮说的话太少（寒暄、一问一答）不总结
const SUMMARY_MAX_INPUT = 3500 // 喂给模型的助手原文上限（取最后这么多字）

// ── A：日语口播的粗检与清洗（2026-12-04）──
// 去掉〔动作〕、列表/引号等 Markdown 残留，压空白；没有假名就当模型没给日语
// （日语声线念中文/纯英文会崩）；太长截断。
function cleanSpeech(raw) {
  const text = String(raw || '')
    .split(/\r?\n/u)
    .map((line) =>
      line
        .replace(/〔[^〕]*〕/gu, '')
        .replace(/^[-*•>#>\s]+/u, '')
        .replace(/^["'「『]+|["'」』]+$/gu, '')
        .trim(),
    )
    .filter((line) => line && !/^[-—]{2,}$/u.test(line))
    .join(' ')
    .replace(/\s+/gu, ' ')
    .trim()
  if (!text) return ''
  if (!/[\u3040-\u30ff]/u.test(text)) return ''
  return text.slice(0, 160)
}

// 本地片假名兜底：模型没把英文改成片假名时至少把常见词换掉（读法按日语习惯）。
const KATAKANA = [
  [/DeepSeek/giu, 'ディープシーク'],
  [/GitHub/giu, 'ギットハブ'],
  [/Live2D/giu, 'ライブツーディー'],
  [/(?<![A-Za-z])MCP(?![A-Za-z])/gu, 'エムシーピー'],
  [/(?<![A-Za-z])API(?![A-Za-z])/gu, 'エーピーアイ'],
  [/(?<![A-Za-z])PC(?![A-Za-z])/gu, 'ピーシー'],
  [/(?<![A-Za-z])AI(?![A-Za-z])/gu, 'エーアイ'],
  [/(?<![A-Za-z])GPU(?![A-Za-z])/gu, 'ジーピーユー'],
  [/(?<![A-Za-z])OK(?![A-Za-z])/gu, 'オーケー'],
  [/Windows/giu, 'ウィンドウズ'],
  [/(?<![A-Za-z])JSON(?![A-Za-z])/gu, 'ジェイソン'],
]
function latinToKatakana(text) {
  let out = String(text || '')
  for (const [pattern, kana] of KATAKANA) out = out.replace(pattern, kana)
  return out
}
const THINK_TIMEOUT = 3 * 60 * 1000 // 收到消息 3 分钟后这一轮还没做完、用户也没再发新消息，算「思考超时」（用户 2026-11-14：30 秒改成 5 分钟又改成 3 分钟，并去掉“没有工具调用”这个条件）

export function apply(ctx, config) {
  // 配置里没填 / 还留着 <插件完整路径> 占位符时，用插件自己旁边的 api.json（hooks/dsh/dafeiyu-hooks → ../../../api.json）
  const configured = typeof config?.apiPath === 'string' ? config.apiPath.trim() : ''
  const apiPath = configured && !configured.includes('<插件完整路径>') ? configured : fileURLToPath(new URL('../../../api.json', import.meta.url))
  const logPath = new URL('./hook.log', import.meta.url) // 调试用：最近转发了什么、桌宠怎么回的

  async function log(msg) {
    try { await appendFile(logPath, `${new Date().toISOString()} ${msg}\n`, 'utf-8') } catch {}
  }

  // vars：进度简报的占位符（{step} 这类），桌宠按 events.txt 的模板填进去（用户 2026-11-16）
  // attempt：开工/收到 撞上她在说话时重试用（本机加，2026-11-15）
  async function sendEvent(eventName, vars, attempt = 0) {
    try {
      const api = JSON.parse(await readFile(apiPath, 'utf-8'))
      const res = await fetch(`${api.url}/call/event`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${api.token}`,
          'Content-Type': 'application/json',
          'X-FishTray': '1',
        },
        body: JSON.stringify(vars ? { name: eventName, vars } : { name: eventName }),
      })
      const text = await res.text()
      await log(`sent ${eventName}${vars ? ' ' + JSON.stringify(vars) : ''}${attempt ? ` retry ${attempt}` : ''}: ${text.slice(0, 160)}`)
      // 开工/收到 撞上她在说话时会被丢；等一两秒再试，别把开场白吞掉（本机加，2026-11-15）
      if (attempt < 4 && (eventName === '收到' || eventName === '开工')) {
        let reason = ''
        try {
          const outer = JSON.parse(text)
          const inner = JSON.parse(outer?.content?.[0]?.text || '{}')
          reason = String(inner?.reason || '')
        } catch {}
        if (reason.includes('她在说话') || reason.includes('她在忙别的')) {
          await new Promise((resolve) => setTimeout(resolve, 1800))
          return sendEvent(eventName, vars, attempt + 1)
        }
      }
    } catch (e) {
      await log(`FAIL ${eventName}: ${e?.message || e}`)
    }
  }

  // pwsh / bash 工具的命令在 exec.arguments.command 里。
  function commandOf(exec) {
    const a = exec?.arguments
    return a && typeof a === 'object' && typeof a.command === 'string' ? a.command : ''
  }

  // 从工具结果里拼出完整文本、退出码和是否抛错。DSH 的 pwsh/bash 命令即使退出码非 0，
  // 工具本身也不抛异常（isError 只表示基础设施失败），退出码在渲染结果末尾的 `[exit code: N]` 里。
  function outcomeOf(result) {
    const parts = []
    let exitCode = null
    for (const block of result?.content || []) {
      if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text)
    }
    const v = result?.value
    if (typeof v === 'string') parts.push(v)
    else if (v && typeof v === 'object') {
      for (const key of ['stdout', 'stderr', 'output', 'text', 'result']) {
        if (typeof v[key] === 'string') parts.push(v[key])
      }
      if (typeof v.exitCode === 'number') exitCode = v.exitCode
      else if (typeof v.exit_code === 'number') exitCode = v.exit_code
    }
    if (result?.isError) parts.push(String(result?.error?.message ?? ''))
    const text = parts.join('\n')
    if (exitCode === null) {
      const m = /\[exit code:\s*(\d+)\]/i.exec(text)
      if (m) exitCode = Number(m[1])
    }
    return { text, exitCode, isError: result?.isError === true }
  }

  const disposers = new Map()
  const turnStart = new Map() // agentId -> 用户发消息的时间（毫秒）
  const thinkTimers = new Map() // agentId -> 思考超时计时器（一分钟的和三分钟的两个）
  const announced = new Set() // 已经喊过开工/继续会话的 agent（同一个 agent 不喊第二次；冷却交给桌宠那边的 events.txt，和 Claude 一样）
  const toolStarts = new Map() // 进度简报（用户 2026-11-16）：callId -> 命令开始的毫秒时间，算耗时用
  const briefs = new Map() // agentId -> { plan, spoken, last, timer, turnPlan }：任务清单和“上次说过的清单”
  const turnAsk = new Map() // 会话简报：agentId -> 这一轮用户最后说的那句
  const turnWords = new Map() // 会话简报：agentId -> 这一轮助手的文字（从 assistant-stream 累积，只留尾巴）
  const beats = new Map() // callId -> { timer }：命令的心跳计时器

  // ---- 进度简报：接上台词（用户 2026-11-16）。规则、节奏和 Claude 的 fish_hook.py 完全一样 ----
  // 步骤：todo/write 每次是整份清单，和“上次说过的”比：新清单 -> 步骤开始；有步骤做完 -> 步骤完成；只换了正在做的 -> 步骤接续；全做完 -> 步骤全完。
  //       两次至少隔 BRIEF_GAP，没到点的攒着，到点只说最新的状态。只有清单两步以上才报；子代理不报。
  // 阶段：命令开始前认得出编译、测试、推送就报（桌宠那边冷却 45 秒）。心跳：命令跑 BEAT_AFTER 还没完，报一次“仍在进行”。
  // 收尾：这一轮的清单全做完了，turn-stopping 就不再发“完成”。每报一次步骤或心跳，思考超时重新数 3 分钟（思考一分钟不动）。
  function cleanName(text, limit = 16) {
    const raw = String(text ?? '').replace(/\s+/g, ' ').trim()
    let t = raw.replace(/[（(][^（）()]*[）)]/g, '').replace(/[（(][^）)]*$/, '')
    t = t.replace(/\s+/g, ' ').replace(/^[\s：:，,。、]+|[\s：:，,。、]+$/g, '') || raw
    return t.length <= limit ? t : t.slice(0, limit - 1).trimEnd() + '…'
  }
  function briefOfAgent(id) {
    if (!briefs.has(id)) briefs.set(id, { plan: [], spoken: null, last: 0, timer: null, turnPlan: false })
    return briefs.get(id)
  }
  function planNews(spoken, plan) {
    if (plan.length < 2) return null
    const total = plan.length
    const left = plan.filter((p) => p.status !== 'completed').length
    const current = plan.find((p) => p.status === 'in_progress')
    const same = !!spoken && spoken.length === plan.length && spoken.every((s, i) => s.content === plan[i].content)
    if (left === 0) return same && spoken.every((s) => s.status === 'completed') ? null : ['步骤全完', { total: String(total) }]
    if (!same) {
      const first = current || plan.find((p) => p.status !== 'completed')
      const done = total - left // 清单一出现就已经做完几步（先干活后补清单）：台词说“已经做完几步”，不说“第一步”
      return ['步骤开始', { total: String(total), left: String(left), step: cleanName(first.content), ...(done ? { done: String(done) } : { fresh: '' }) }]
    }
    const newly = plan.filter((p, i) => p.status === 'completed' && spoken[i].status !== 'completed')
    if (newly.length) {
      const vars = { step: cleanName(newly[newly.length - 1].content), left: String(left), total: String(total) }
      if (current) vars.next = cleanName(current.content)
      return ['步骤完成', vars]
    }
    const was = spoken.find((s) => s.status === 'in_progress')
    if (current && current.content !== was?.content) return ['步骤接续', { step: cleanName(current.content) }]
    return null
  }
  function briefDue(id) {
    const st = briefOfAgent(id)
    const news = planNews(st.spoken, st.plan)
    if (!news) return
    const wait = BRIEF_GAP - (Date.now() - st.last)
    if (wait > 0) {
      if (!st.timer) st.timer = setTimeout(() => { st.timer = null; briefDue(id) }, wait)
      return
    }
    st.spoken = st.plan.map((p) => ({ ...p }))
    st.last = Date.now()
    void sendEvent(news[0], news[1])
    pushThink(id)
  }
  // 简报时顺延：这一轮还没结束，就只把“思考超时”那个计时器从现在起重新数（思考一分钟不动）
  function pushThink(id) {
    if (!turnStart.has(id)) return
    const timers = thinkTimers.get(id) || []
    if (timers[1]) clearTimeout(timers[1])
    timers[1] = setTimeout(() => { const t = thinkTimers.get(id); if (t) t[1] = null; void sendEvent('思考超时') }, THINK_TIMEOUT)
    thinkTimers.set(id, timers)
  }
  function beat(callId, agentId, desc) {
    beats.delete(callId)
    const st = agentId ? briefOfAgent(agentId) : null
    const current = st?.turnPlan ? st.plan.find((p) => p.status === 'in_progress') : null
    const step = current ? cleanName(current.content) : desc
    if (!step || (st && Date.now() - st.last < BRIEF_GAP)) return
    if (st) st.last = Date.now()
    void sendEvent('仍在进行', { step })
    if (agentId) pushThink(agentId)
  }

  // ---- 进度简报第一步：只记日志（用户 2026-11-16 开工；不发事件、不碰桌宠、不写模型上下文）----
  // 记三样：任务清单（session/event 的 todo/write）、命令开始（tools/pre-execute）、命令结束（tools/result）。
  // pre-execute 是 waterfall，挡在命令前面，所以整段 try/catch、日志一律 void 不等，最后无条件 return next()。
  function briefOf(exec) {
    const a = exec?.arguments
    const desc = a && typeof a === 'object' && typeof a.description === 'string' ? a.description : ''
    const cmd = commandOf(exec).replace(/\s+/g, ' ').slice(0, 80)
    return { desc, cmd }
  }

  function briefStart(exec, where) {
    try {
      const { desc, cmd } = briefOf(exec)
      if (!cmd && !desc) return
      const id = String(exec?.callId ?? '')
      if (id) toolStarts.set(id, Date.now())
      void log(`tool-start where=${where} name=${exec?.name} call=${id} root=${exec?.rootCallId ?? '-'} desc=${desc} cmd=${cmd}`)
    } catch (e) { void log('tool-start 日志出错：' + (e?.message || e)) }
  }

  function clearThink(id) {
    for (const t of thinkTimers.get(id) || []) clearTimeout(t)
    thinkTimers.delete(id)
  }
  function clearAllThink() { for (const id of [...thinkTimers.keys()]) clearThink(id) }

  // 根 agent：没有任何「父」字段。字段名在不同版本可能不一样，多认几个；认不出就当根（再靠间隔去重）。
  function isRoot(agent) {
    for (const key of ['parent', 'parentId', 'parentID', 'parentAgent', 'parentAgentId', 'parentAgentID', 'owner']) {
      if (agent?.[key]) return false
    }
    return true
  }

  // 会话简报用：把一条消息压成纯文字（UserMessage 可能是字符串、{text}、或 content 块数组）
  function messageText(message) {
    if (!message) return ''
    if (typeof message === 'string') return message.trim()
    if (typeof message.text === 'string') return message.text.trim()
    const content = message.content
    if (typeof content === 'string') return content.trim()
    if (Array.isArray(content)) {
      return content
        .map((part) => (typeof part === 'string' ? part : part?.type === 'text' ? String(part.text ?? '') : ''))
        .join('')
        .trim()
    }
    return ''
  }

  // 跟 dafeiyu-context 一样：配置里没写 provider/model 就跟 DSH 默认模型走
  function pickRoute() {
    try {
      const sel = ctx.get?.('agentDefaultModel')?.currentSelection?.()
      if (sel?.provider && sel?.model) return { provider: sel.provider, model: sel.model }
    } catch {}
    return { provider: 'deepseek-account', model: 'deepseek-flash' }
  }

  // 直接让桌宠说话（带 speech 就走实时语音）
  async function petSay(text, speech) {
    const api = JSON.parse(await readFile(apiPath, 'utf-8'))
    const res = await fetch(`${api.url}/say`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${api.token}`,
        'Content-Type': 'application/json',
        'X-FishTray': '1',
      },
      body: JSON.stringify(speech ? { text, speech } : { text }),
      signal: AbortSignal.timeout(120000),
    })
    const body = await res.text()
    if (!res.ok) throw new Error(`/say ${res.status} ${body.slice(0, 120)}`)
    return body
  }

  // 会话简报：让模型写一两句「这轮干了什么」+ 对应日语口播，然后让桌宠说出来。
  // 返回 true = 已经说了（就不再发「完成」）；false = 没成，调用方退回原来的收尾台词。
  // ── B：日语自检（2026-12-04）──
  // 把 A 之后的句子交给模型校对：助词、时态、敬语一致；英文/产品名要片假名读法、不许留拉丁字母；
  // 数字按口语念。改不出来就用原句；仍留拉丁字母就本地兜一层片假名，兜完还不行就只打字。
  async function polishSpeech(jp, route) {
    const started = Date.now()
    try {
      const llm = ctx.get?.('llm')
      if (!llm) return jp
      const call = await llm.prepareCall({
        provider: route.provider,
        model: route.model,
        maxTokens: 160,
        temperature: 0.3,
      })
      let out = ''
      const stream = call.stream({
        ...call.config,
        system: [
          '你是日语口语校对。用户给你一句要念出来的日语口播。',
          '检查：助词、时态、省略是否自然；敬语别混用（整句要么口语常体、要么统一敬体）；',
          '英文和产品名必须写成片假名读法（DeepSeek→ディープシーク、GitHub→ギットハブ、MCP→エムシーピー、Windows→ウィンドウズ、API→エーピーアイ、PC→ピーシー、OK→オーケー、Live2D→ライブツーディー），不许留拉丁字母；数字按口语念（3→さん）。',
          '有错就改写，本来就通顺就原样返回。只输出这一句日语，不要解释、不要引号、不要 Markdown。',
        ].join(''),
        messages: [{ role: 'user', content: [{ type: 'text', text: jp }] }],
        signal: AbortSignal.timeout(15000),
      })
      for await (const chunk of stream) if (chunk.type === 'text-delta') out += chunk.text
      const fixed = cleanSpeech(out)
      if (!fixed) {
        void log('简报：日语自检没有可用输出，用原句')
        return jp
      }
      if (/[A-Za-z]{2,}/u.test(fixed)) {
        const fallback = cleanSpeech(latinToKatakana(fixed))
        void log(`简报：日语自检仍留拉丁字母，本地兜底「${fixed}」→「${fallback || '(丢弃，只打字)'}」`)
        return fallback
      }
      if (fixed !== jp) void log(`简报：日语自检改写「${jp}」→「${fixed}」（${Date.now() - started}ms）`)
      else void log(`简报：日语自检通过（${Date.now() - started}ms）`)
      return fixed
    } catch (e) {
      void log(`简报：日语自检失败（${e?.message || e}），用原句`)
      return jp
    }
  }

  let summarizing = false
  async function speakSummary(agent, elapsed, planDone) {
    try {
    if (summarizing) return false
    summarizing = true
      if (!agent?.id) return false
      if (typeof isRoot === 'function' && !isRoot(agent)) return false // 子代理不总结
      const words = (turnWords.get(agent.id) || '').trim()
      const ask = (turnAsk.get(agent.id) || '').trim()
      const st = briefs.get(agent.id)
      const steps = st?.turnPlan && st.plan.length >= 2 ? st.plan.map((p) => p.content).filter(Boolean) : []
      const worth = elapsed >= SUMMARY_MIN_TURN || steps.length >= 2
      if (!worth || words.length < SUMMARY_MIN_CHARS) return false
      const llm = ctx.get?.('llm')
      if (!llm) return void log('简报：没有 llm 服务，跳过'), false
      const route = pickRoute()
      const tail = words.slice(-SUMMARY_MAX_INPUT)
      const system = [
        '你是「大肥鱼」，住在用户桌面上的桌宠，说话像朋友收尾时随口一总结。',
        '看下面这一轮：用户要什么、助手做了什么。用中文一两句把这轮干了什么说清楚，像收尾，不要复述细节、不要罗列文件。',
        '再给一句意思一样的日语口播：自然口语、别堆敬语；里面的英文和产品名一律写成片假名读法',
        '（DeepSeek→ディープシーク、GitHub→ギットハブ、MCP→エムシーピー、Windows→ウィンドウズ、API→エーピーアイ、PC→ピーシー、Live2D→ライブツーディー、OK→オーケー），不要留拉丁字母；数字按口语读（3→さん）。',
        '只输出一行 JSON：{"text":"中文","speech":"日语"}。中文不超过 70 字，日语不超过 90 字。不要 Markdown、不要额外解释。',
      ].join('')
      const user = [
        ask ? `用户这轮说：${ask}` : '',
        steps.length ? `这一轮的任务清单：${steps.map((s, i) => `${i + 1}.${s}`).join('；')}` : '',
        `助手这轮做的/说的（节选）：${tail}`,
      ].filter(Boolean).join('\n')
      const started = Date.now()
      const call = await llm.prepareCall({
        provider: route.provider,
        model: route.model,
        maxTokens: 300,
        temperature: 0.6,
      })
      let text = ''
      let failure = ''
      const stream = call.stream({
        ...call.config,
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
        signal: AbortSignal.timeout(25000),
      })
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta') text += chunk.text
        else if (chunk.type === 'finish' && chunk.reason) {
          const kind = chunk.reason.kind
          if (kind === 'error' || kind === 'aborted') failure = chunk.reason.failure?.message || kind
        }
      }
      if (failure) return void log(`简报：模型失败（${failure}）`), false
      let parsed = null
      try {
        const cleaned = text.replace(/^```(json)?/i, '').replace(/```$/, '').trim()
        parsed = JSON.parse(cleaned)
      } catch {
        const m = text.match(/\{[sS]*\}/)
        if (m) { try { parsed = JSON.parse(m[0]) } catch {} }
      }
      const cn = String(parsed?.text ?? '').trim()
      const rawJp = String(parsed?.speech ?? '').trim()
      if (!cn) return void log(`简报：模型没给出中文（${text.slice(0, 80)}）`), false
      // A：粗检清洗（去〔动作〕/符号；没有假名就当没给日语）
      const jpA = cleanSpeech(rawJp)
      if (rawJp && !jpA) void log('简报：日语不合格（没有假名），这次只打字')
      // B：日语自检改写（语法 + 片假名读法），失败就用 A 的原句
      const jp = jpA ? await polishSpeech(jpA, route) : ''
      await petSay(cn, jp)
      await log(`简报（${route.provider}/${route.model}，${Date.now() - started}ms${jp ? '，带日语口播' : '，只打字'}）：${cn}`)
      return true
    } catch (e) {
      await log(`简报失败：${e?.message || e}`)
      return false
    } finally {
      summarizing = false
      turnWords.delete(agent?.id)
      turnAsk.delete(agent?.id)
    }
  }

  // turn-stopping 的载荷里看得出是用户中止的话 → true。看不出就当正常完成。
  function wasInterrupted(payload) {
    if (!payload || typeof payload !== 'object') return false
    if (payload.aborted === true || payload.interrupted === true || payload.cancelled === true || payload.canceled === true) return true
    const why = [payload.reason, payload.cause, payload.stopReason, payload.status, payload.error?.name, payload.error?.message]
      .filter((x) => typeof x === 'string').join(' ')
    return /abort|interrupt|cancel|user[-_ ]?stop|中断|取消/i.test(why)
  }

  function registerAgent(agent) {
    if (!agent?.ctx || typeof agent.ctx.on !== 'function' || disposers.has(agent.id)) return
    const actx = agent.ctx
    const dispose = actx.effect(() => {
      actx.on('agent/error', () => { clearThink(agent.id); void sendEvent('出错') })
      actx.on('agent/inbox/inserted', () => {
        turnStart.set(agent.id, Date.now())
        turnWords.set(agent.id, '') // 会话简报：新一轮，上一轮的助手文字不要了
        briefOfAgent(agent.id).turnPlan = false
        // 新工作区恢复旧会话时不一定有 agent/created；第一次说话补一次开场白（接着旧会话就说「继续会话」）
        if (isRoot(agent) && !announced.has(agent.id)) {
          announced.add(agent.id)
          const opening = wasResumed(null, agent) ? '继续会话' : '开工'
          void log(`first message -> ${opening} ${agent.id}`)
          void sendEvent(opening)
        } else {
          void sendEvent('收到')
        }
        // 思考超时：3 分钟后这一轮还没结束就喊一声（只喊一次）；中途调用工具不再取消计时。又来一条新消息会重新计时，这一轮结束（turn-stopping）或出错才取消
        clearThink(agent.id)
        thinkTimers.set(agent.id, [
          setTimeout(() => void sendEvent('思考一分钟'), THINK_LOAD),
          setTimeout(() => {
            const t = thinkTimers.get(agent.id)
            if (t) t[1] = null
            void sendEvent('思考超时')
          }, THINK_TIMEOUT),
        ])
      })
      // 会话简报：用户这一轮说了什么（claimed 是消息离开收件箱、真正进入这一轮的时刻）
      actx.on('agent/inbox/claimed', (payload) => {
        const text = messageText(payload?.message ?? payload)
        if (text) turnAsk.set(agent.id, text.slice(0, 800))
      })
      // 会话简报：助手这一轮的文字（流式增量，只留最后一段，够写总结就行）
      actx.on('agent/assistant-stream', (payload) => {
        const frame = payload?.frame
        if (frame?.type !== 'text-delta' || typeof frame.text !== 'string') return
        const next = (turnWords.get(agent.id) || '') + frame.text
        turnWords.set(agent.id, next.length > SUMMARY_MAX_INPUT * 2 ? next.slice(-SUMMARY_MAX_INPUT * 2) : next)
      })
      actx.on('agent/turn-stopping', (payload) => {
        clearThink(agent.id)
        const started = turnStart.get(agent.id)
        turnStart.delete(agent.id)
        void log(`turn-stopping keys=${payload && typeof payload === 'object' ? Object.keys(payload).join(',') : typeof payload}`)
        if (wasInterrupted(payload)) return void sendEvent('中断')
        const st = briefs.get(agent.id)
        const planDone = !!(st?.turnPlan && st.plan.length >= 2 && st.plan.every((p) => p.status === 'completed'))
        const elapsed = started ? Date.now() - started : 0
        // 会话简报：够长或有清单时，让模型写一两句概括 + 日语口播；失败就退回原来那句收尾
        void (async () => {
          if (await speakSummary(agent, elapsed, planDone)) return
          if (planDone) return void log('这一轮的清单全做完了，不再发「完成」')
          void sendEvent(elapsed > LONG_TASK ? '长任务完成' : '完成')
        })()
      })
      // 压缩（用户 2026-11-16：和 Claude Code 的 /compact 对齐，台词在 events.txt 里共用）。
      // compaction/start 在整理前同步追加，compaction/summary 是摘要写完，compaction/end 收尾（失败也追加，带 error）。
      // 手动 /compact 带 sourceCommandId、turn 为 null；上下文满了自动压发生在轮次里。两个都算，和 Claude 的 PreCompact 一样分不出来。
      actx.on('session/event', (session, event) => {
        if (!event) return
        // agent 级订阅本来就只收这个 agent 的会话；id 对得上更稳，形状不对时不拦（万一是别的 id 空间）
        const sid = session?.id
        if (sid && agent?.id && String(sid) !== String(agent.id)) return
        const data = event.data || {}
        // 进度简报第一步：任务清单（整份快照，content 是模型写的步骤名）
        if (event.type === 'todo/write') {
          const todos = Array.isArray(data.todos) ? data.todos : []
          const brief = todos.map((t) => `${t?.status}:${String(t?.content ?? '').slice(0, 40)}`).join(' | ')
          void log(`todo agent=${agent?.id} n=${todos.length} ${brief}`)
          if (!isRoot(agent)) return // 子代理的清单不报
          const st = briefOfAgent(agent.id)
          st.plan = todos.map((t) => ({ content: String(t?.content ?? ''), status: String(t?.status ?? 'pending') }))
          st.turnPlan = true
          briefDue(agent.id)
          return
        }
        if (event.type === 'compaction/start') {
          void log(`compaction/start turn=${data.turn} manual=${data.sourceCommandId ? 'yes' : 'no'}`)
          void sendEvent('压缩开始')
        } else if (event.type === 'compaction/end') {
          void log(`compaction/end turn=${data.turn} error=${data.error || 'none'}`)
          // 压缩失败（error 有值）不演「整理完啦」，不然是骗人
          if (!data.error) void sendEvent('压缩完成')
        }
      })
    })
    disposers.set(agent.id, () => { turnStart.delete(agent.id); clearThink(agent.id); announced.delete(agent.id); dispose() })
    void log(`registered ${agent.id}`)
  }

  // 1. 枚举现有 agent：插件加载前就已经创建的（比如当前会话）也挂上，不用重启。
  try {
    const agents = ctx.get?.('agents')
    const list = agents?.list?.() || agents?.roots?.() || []
    const initiator = agents?.currentInitiator?.()
    void log(`initiator ${initiator?.id || 'none'}`)
    for (const agent of list) {
      registerAgent(agent)
      // 只把发起这次加载的当前 agent 当成“已经打过招呼”；别的开着的工作区等第一次说话再补
      if (agent.id === initiator?.id || (!initiator && agent === list[0])) announced.add(agent.id)
    }
  } catch {}

  // 这个 agent 是不是“接着以前的会话”（用户 2026-11-16：DSH 也要分开工 / 继续会话，和 Claude 一样）。
  // DSH 没有明说的 source 字段，所以多认几种：载荷或 agent 上有“恢复/重开”的标记，或者 agent 是早就创建好的（创建时间远早于现在）。
  // 认不出就当新会话。每个 agent 创建时都会把能看到的字段写进 hook.log（created ... resumed=...），方便对着真实情况再调。
  function wasResumed(payload, agent) {
    for (const holder of [payload, agent]) {
      if (!holder || typeof holder !== 'object') continue
      for (const key of ['resumed', 'restored', 'isRestored', 'isResumed', 'loaded', 'hydrated', 'fromHistory', 'reopened']) {
        if (holder[key] === true) return true
      }
      for (const key of ['source', 'reason', 'kind', 'origin', 'mode', 'trigger']) {
        if (typeof holder[key] === 'string' && /resum|restor|load|hydrat|histor|reopen|continue|recover/i.test(holder[key])) return true
      }
    }
    for (const key of ['createdAt', 'created', 'startedAt', 'startTime', 'createTime']) {
      const raw = agent?.[key] ?? payload?.[key]
      const at = typeof raw === 'number' ? (raw < 1e12 ? raw * 1000 : raw) : typeof raw === 'string' ? Date.parse(raw) : NaN
      if (Number.isFinite(at) && Date.now() - at > 60 * 1000) return true
    }
    return false
  }

  function describe(payload, agent) {
    const brief = (obj) => {
      if (!obj || typeof obj !== 'object') return String(obj)
      return Object.keys(obj).slice(0, 40).map((key) => {
        const v = obj[key]
        return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? `${key}=${String(v).slice(0, 40)}` : key
      }).join(',')
    }
    return `payload[${brief(payload)}] agent[${brief(agent)}]`
  }

  // 2. 未来新创建的 agent。
  const offCreated = ctx.on('agent/created', (payload) => {
    const agent = payload?.agent
    registerAgent(agent)
    // 只有根 agent 才喊，子代理不喊；新会话演“开工”，接着以前的会话演“继续会话”（台词和冷却都在 events.txt，和 Claude 一样）
    if (!agent || !isRoot(agent) || announced.has(agent.id)) return
    announced.add(agent.id)
    const resumed = wasResumed(payload, agent)
    void log(`created ${agent.id} resumed=${resumed} ${describe(payload, agent)}`)
    void sendEvent(resumed ? '继续会话' : '开工')
  })

  // 3. subagent/end 挂在 root 上（已验证能收到）。
  const offSubagent = ctx.on('subagent/end', () => void sendEvent('子任务完成'))

  // 4. 授权和用户提问是 root 级 waterfall，不是 agent 级；之前挂在 agent 上收不到（本机修，2026-11-15）。
  const offApproval = ctx.on('approval/request', (_req, next) => { void sendEvent('授权'); return next() })
  const offQuestion = ctx.on('user-questions/request', (_req, next) => { void sendEvent('等你'); return next() })

  // 3.5 进度简报第一步：命令开始，根 ctx 上也挂一份（日志里 where=root，和 agent 那份对照看收几遍）。
  // 实测根 ctx 和 agent ctx 都收得到同一条命令，只留根这一份（和 tools/result 挂在一处，好用 callId 配对）。
  // 挡在命令前面：整段 try/catch，发事件一律 void 不等，最后无条件 return next()。
  const offPreRoot = ctx.on('tools/pre-execute', (exec, next) => {
    try {
      briefStart(exec, 'root')
      const command = commandOf(exec)
      const agent = exec?.agent
      if (command && (!agent || isRoot(agent))) {
        const stage = BUILD.test(command) ? '编译中' : TEST.test(command) ? '测试中' : PUSH.test(command) ? '推送中' : null
        if (stage) void sendEvent(stage)
        const callId = String(exec?.callId ?? '')
        const desc = cleanName(briefOf(exec).desc)
        if (callId) beats.set(callId, { timer: setTimeout(() => beat(callId, agent?.id, desc), BEAT_AFTER) })
      }
    } catch (e) { void log('pre-execute 出错：' + (e?.message || e)) }
    return next()
  })

  // 4. tools/result 挂在 root 上（Scoped<ToolsService>，和 subagent/end 一样不是 agent 级）：命令执行完。
  const offTools = ctx.on('tools/result', (exec, result) => {
    try {
      const id = String(exec?.callId ?? '')
      const b = beats.get(id)
      if (b) { clearTimeout(b.timer); beats.delete(id) }
    } catch {}
    const command = commandOf(exec)
    if (!command) {
      try { toolStarts.delete(String(exec?.callId ?? '')) } catch {}
      return
    }
    const { text, exitCode, isError } = outcomeOf(result)
    // 进度简报第一步：命令结束（callId、退出码、从开始到现在的毫秒数）
    try {
      const id = String(exec?.callId ?? '')
      const started = toolStarts.get(id)
      toolStarts.delete(id)
      void log(`tool-end call=${id} name=${exec?.name} exit=${exitCode === null ? '-' : exitCode} ms=${started === undefined ? '-' : Date.now() - started}`)
    } catch (e) { void log('tool-end 日志出错：' + (e?.message || e)) }
    const failed = isError || (exitCode !== null && exitCode !== 0)
    const isBuild = BUILD.test(command)
    const isTest = TEST.test(command)
    if (failed) {
      // 命令失败（退出码非 0 或工具抛错）：编译/测试命令 → 编译失败，其余照旧 → 出错。
      const name = isBuild || isTest ? '编译失败' : '出错'
      void log(`tool fail -> ${name} cmd=${command.slice(0, 100)}`)
      void sendEvent(name)
    } else if (isTest) {
      // 测试命令成功：输出里看得出有失败 → 编译失败，否则 → 测试通过。
      const name = FAILED.test(text) ? '编译失败' : '测试通过'
      void log(`tool ok(test) -> ${name} cmd=${command.slice(0, 100)}`)
      void sendEvent(name)
    }
    // 编译命令成功（退出码 0）什么都不发，和 fish_hook 一致。
  })

  return () => {
    offCreated?.()
    offSubagent?.()
    offApproval?.()
    offQuestion?.()
    offPreRoot?.()
    offTools?.()
    clearAllThink()
    for (const b of beats.values()) clearTimeout(b.timer)
    for (const st of briefs.values()) if (st.timer) clearTimeout(st.timer)
    for (const d of disposers.values()) d?.()
  }
}
