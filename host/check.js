/**
 * 类型：工具；解决：交付物与画像的合规体检每次靠手敲 node 脚本（路径靠记、输出要人读、忘了跑就没跑）；
 * 作用：三条工具跑完净版校验、画像体检与关卡勾稽校验，命中与退出码直接给结论。
 *   - net-clean-check：净版交付物扫「项目推进过程」痕迹词，命中列出文件:行号。
 *   - profile-lint：$DSH_HOME/evolve 下画像文件体检（每条超过 40 字判不可用并逐条列出；加粗/引用块/行首缩进/跨层重复）。
 *   - gate-check：关卡勾稽校验与模板管理，支持 entries 工具代笔（stage=open/close）与手动 init／校验。
 * 脚本本体在包内 assets/，evolution 模板在包内 assets/gate-templates/（随包发布，不引用外部目录）；
 * 用户模板与局部覆盖放 $DSH_HOME/gate/templates/。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineTool } from '@deepseek-ai/dsh-tools'

/** Cordis 插件名。 */
export const name = 'dsh-check'
/** 需要的服务。 */
export const inject = ['tools', 'shell', 'sandboxPolicy']

/** 包内脚本目录。 */
const ASSETS = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets')
const NET_CLEAN = join(ASSETS, 'net-clean-check.mjs')
const PROFILE_LINT = join(ASSETS, 'profile-lint.mjs')
const GATE_CHECK = join(ASSETS, 'gate-check.mjs')
/** 关卡文档目录（与 gate-check.mjs 的 GATE_DIR 同一口径）。 */
const GATE_DIR = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'gate')
const TIMEOUT_MS = 60000
/** 关卡文档保留策略的缺省值：5 份 / 24 小时；模板可用 keep / maxAgeHours 覆盖。 */
const KEEP_FILES = 5
const MAX_AGE_HOURS = 24
/** 用户模板目录：自定义模板与同名局部覆盖从这里读。 */
const USER_TPL_DIR = join(GATE_DIR, 'templates')
/** 随包模板目录：内置 evolution 模板在这里。 */
const BUNDLED_TPL_DIR = join(ASSETS, 'gate-templates')

/** 模板名只允许普通文件名片段，防目录穿越。 */
function safeTemplateName(raw) {
  const name = String(raw || '').trim()
  if (!name || !/^[^\\/:*?"<>|]+$/.test(name) || name === '.' || name === '..' || name.endsWith('.')) {
    throw new Error('模板名不合法：' + String(raw || ''))
  }
  return name
}

/** 从文件名反查它属于哪套模板（与 gate-check.mjs 同一规则）。 */
function gateFileTemplate(sid, f) {
  const s = String(sid)
  if (f === s + '.md') return 'evolution'
  const rest = f.slice(s.length + 1).replace(/\.md$/i, '')
  const m = rest.match(/^(.+?)-(20\d{6}-\d{6})$/)
  return m ? m[1] : 'evolution'
}

/** 本会话的关卡文件（含旧命名 <id>.md），按修改时间倒序，带所属模板名。 */
function gateFiles(sid) {
  const out = []
  try {
    for (const f of readdirSync(GATE_DIR)) {
      if (!/\.md$/i.test(f)) continue
      if (f !== String(sid) + '.md' && !f.startsWith(String(sid) + '-')) continue
      const p = join(GATE_DIR, f)
      try {
        out.push({ p, f, tpl: gateFileTemplate(sid, f), mtime: statSync(p).mtimeMs })
      } catch {
        /* 读不到就跳过 */
      }
    }
  } catch {
    /* 目录还不存在＝没有关卡文件 */
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

/** 各模板保留策略：随包模板先读，用户模板同名字段覆盖。 */
function templatePolicies() {
  const map = new Map()
  for (const dir of [BUNDLED_TPL_DIR, USER_TPL_DIR]) {
    try {
      for (const f of readdirSync(dir)) {
        if (!/\.json$/i.test(f)) continue
        try {
          const raw = JSON.parse(readFileSync(join(dir, f), 'utf8'))
          const name = String(raw.name || f.replace(/\.json$/i, ''))
          const prev = map.get(name) || {}
          map.set(name, {
            keep: raw.keep !== undefined
              ? (Number(raw.keep) > 0 ? Math.floor(Number(raw.keep)) : KEEP_FILES)
              : (prev.keep || KEEP_FILES),
            maxAgeMs: raw.maxAgeHours !== undefined
              ? (Number(raw.maxAgeHours) > 0 ? Number(raw.maxAgeHours) : MAX_AGE_HOURS) * 3600 * 1000
              : (prev.maxAgeMs || MAX_AGE_HOURS * 3600 * 1000),
          })
        } catch {
          /* 坏模板跳过，不影响别的 */
        }
      }
    } catch {
      /* 目录不存在＝这层没有模板 */
    }
  }
  return map
}

/** 轮转清理：全目录里超期的都删，本会话再按各模板的 keep 留最近几份。 */
function pruneGates(sid) {
  const pol = templatePolicies()
  const now = Date.now()
  const defMax = MAX_AGE_HOURS * 3600 * 1000
  let removed = 0

  let entries = []
  try {
    entries = readdirSync(GATE_DIR)
  } catch {
    entries = []
  }
  for (const f of entries) {
    if (!/\.md$/i.test(f)) continue
    const p = join(GATE_DIR, f)
    try {
      if (now - statSync(p).mtimeMs > defMax) {
        rmSync(p, { force: true })
        removed++
      }
    } catch {
      /* 读不到或删不掉就跳过 */
    }
  }

  const byTpl = new Map()
  for (const it of gateFiles(sid)) {
    const key = it.tpl || 'evolution'
    if (!byTpl.has(key)) byTpl.set(key, [])
    byTpl.get(key).push(it)
  }
  for (const [tplName, items] of byTpl) {
    const p = pol.get(tplName) || { keep: KEEP_FILES, maxAgeMs: defMax }
    items.forEach((it, i) => {
      if (now - it.mtime > p.maxAgeMs || i >= p.keep) {
        rmSync(it.p, { force: true })
        removed++
      }
    })
  }
  return removed
}

/** 本会话最新一份关卡文档（缺省校验用）；给了模板名就只在该模板的文件里找。 */
function latestGateFile(sid, tplName) {
  const list = gateFiles(sid)
  if (tplName) {
    const hit = list.find((it) => it.tpl === tplName)
    if (hit) return hit.p
  }
  return list.length > 0 ? list[0].p : null
}

/** 关卡模板管理：list／get／put／remove。 */
async function templateAction(ctx, args, action, exec) {
  if (action === 'list') {
    return await runScript(ctx, GATE_CHECK, ['--list'], exec)
  }
  const realName = safeTemplateName(args.templateName)
  if (action === 'get') {
    return await runScript(ctx, GATE_CHECK, ['--template', realName, '--dump-template'], exec)
  }
  if (action === 'put') {
    let raw = null
    if (typeof args.templateJson === 'string' && args.templateJson.trim()) {
      raw = args.templateJson.trim()
    } else if (typeof args.templateFile === 'string' && args.templateFile.trim()) {
      if (!existsSync(args.templateFile.trim())) throw new Error('模板文件不存在：' + args.templateFile.trim())
      raw = readFileSync(args.templateFile.trim(), 'utf8')
    }
    if (!raw) throw new Error('templateAction=put 需要 templateJson（JSON 文本）或 templateFile（JSON 文件路径）')
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (e) {
      throw new Error('模板不是合法 JSON：' + e.message)
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.sections) || parsed.sections.length === 0) {
      throw new Error('模板要有非空 sections 数组')
    }
    mkdirSync(USER_TPL_DIR, { recursive: true })
    const target = join(USER_TPL_DIR, realName + '.json')
    if (existsSync(target) && args.force !== true) {
      throw new Error('同名模板已存在：' + target + '（要覆盖传 force=true）')
    }
    writeFileSync(target, JSON.stringify({ ...parsed, name: realName }, null, 2) + '\n', 'utf8')
    return { ok: true, exitCode: 0, text: '已写入：' + target }
  }
  if (action === 'remove') {
    const target = join(USER_TPL_DIR, realName + '.json')
    if (!existsSync(target)) {
      let have = []
      try {
        have = readdirSync(USER_TPL_DIR).filter((f) => /\.json$/i.test(f)).map((f) => f.replace(/\.json$/i, ''))
      } catch {
        have = []
      }
      throw new Error('用户模板目录里没有：' + realName + '（随包模板不能在这里删；现有用户模板：' + (have.join(' / ') || '无') + '）')
    }
    rmSync(target, { force: true })
    return { ok: true, exitCode: 0, text: '已删除用户模板：' + target }
  }
  throw new Error('templateAction 只能是 list / get / put / remove')
}

/** pwsh 单引号安全引用（命令按 `& <exe> <args>` 语法拼）。 */
function psq(value) {
  return "'" + String(value).replace(/'/g, "''") + "'"
}

/** shell 是「先 execute 拿进程句柄、再 result() 取结果」两步，这里收成一步。 */
async function shellResult(ctx, spec) {
  const handle = await ctx.shell.execute(spec)
  return await handle.result()
}

/** 前台跑一个 node 脚本，统一给 {ok, exitCode, text}。 */
async function runScript(ctx, script, args, exec) {
  if (!existsSync(script)) {
    return { ok: false, exitCode: -1, text: '脚本不存在：' + script + '（包不完整？）' }
  }
  // Windows PowerShell 以 & 调 GUI 子系统的 Electron（桌面端的 process.execPath）时不等待、也不更新
  // $LASTEXITCODE，脚本明明以 1 退出，shell 仍报 exitCode 0（未全过的关卡被误判成通过）。
  // 输出接入管道会强制等待进程结束，随后 $LASTEXITCODE 才是脚本的真实退出码。
  const cmd = '& ' + psq(process.execPath) + ' ' + psq(script) + (args.length > 0 ? ' ' + args.map(psq).join(' ') : '') + ' | Out-String -Stream; exit $LASTEXITCODE'
  const policy = ctx.sandboxPolicy && exec && exec.agent
    ? ctx.sandboxPolicy.resolve({ session: exec.agent.session })
    : undefined
  const spec = ctx.shell.resolve({
    command: cmd,
    workdir: process.cwd(),
    timeoutMs: TIMEOUT_MS,
    ...(policy ? { sandboxPolicy: policy } : {}),
    ...(exec && exec.signal ? { signal: exec.signal } : {}),
  })
  const res = await shellResult(ctx, spec)
  const out = String((res && res.stdout && res.stdout.text) || '').trim()
  const err = String((res && res.stderr && res.stderr.text) || '').trim()
  const flag = res && res.timedOut ? '（超时）' : res && res.aborted ? '（已中止）' : ''
  return { ok: res.exitCode === 0, exitCode: res.exitCode, text: (out || err || '(无输出)') + flag }
}

/** 取同包任务树模块的内部函数（文件级读写，不依赖运行中的实例；取不到返回 null）。 */
async function loadTaskTreeInternals() {
  try {
    const mod = await import(new URL('./task-tree.js', import.meta.url).href)
    return (mod && mod._internals) || null
  } catch {
    return null
  }
}

/**
 * 工具代笔的 entries 提交流程（进化模式默认走这一条）：
 *   stage=open  开场：按模板新建本轮关卡文档，写入 ①—③ 的结论与依据（未全过是正常的）；
 *   stage=close 收口：把 ④—⑤ 或被打回改后的节合并进同一份文档，重写并走同一套 --file 校验。
 * 校验全过后：删本轮文档；template=evolution 时把关卡结论写回任务树当前节点并返回带关卡行的最终对齐栏整块。
 * 文件仍是关卡真值；模型只交各节结论与依据，排版、落盘、校验、回写、清理由工具完成。
 */
async function runEntriesFlow(ctx, args, base, tplName, sid, exec) {
  const stage = String(args.stage || '').trim()
  if (stage !== 'open' && stage !== 'close') {
    throw new Error('entries 提交要同时给 stage=open（开场交 ①—③）或 stage=close（收口交 ④—⑤ 或重交被打回的节）')
  }
  const entries = Array.isArray(args.entries) ? args.entries : []
  if (entries.length === 0) throw new Error('entries 至少给一节：{no, conclusion, evid}')
  mkdirSync(GATE_DIR, { recursive: true })
  const tmp = join(GATE_DIR, `.entries-${process.pid}-${Date.now()}.json`)
  let prepared = ''
  try {
    writeFileSync(tmp, JSON.stringify({ entries }), 'utf8')
    const r = await runScript(ctx, GATE_CHECK, [...base, '--flow-prepare', '--session', sid, '--stage', stage, '--entries-file', tmp], exec)
    if (!r.ok) throw new Error(r.text)
    prepared = r.text.trim().split(/\r?\n/).pop().trim()
  } finally {
    try { rmSync(tmp, { force: true }) } catch { /* 临时件删不掉不挡主流程 */ }
  }
  if (!prepared || !existsSync(prepared)) throw new Error('关卡文档没有写出来：' + (prepared || '(无路径)'))
  if (stage === 'open') {
    const tree = await loadTaskTreeInternals()
    try {
      if (tree && typeof tree.clearGate === 'function') tree.clearGate(sid)
    } catch { /* 清不掉上一轮的关卡行不挡本轮提交 */ }
  }
  const verdictRun = await runScript(ctx, GATE_CHECK, [...base, '--file', prepared, '--session', sid], exec)
  const raw = verdictRun.text || ''
  const verdictLines = raw.split(/\r?\n/).filter((l) => !/^关卡文件保留[:：]/.test(l))
  const verdictText = verdictLines.join('\n').trim()
  const verdict = (raw.match(/^关卡：(.+)$/m) || [])[1] || ''
  if (!verdictRun.ok) {
    return {
      ok: false,
      exitCode: verdictRun.exitCode,
      phase: 'pending',
      text: verdictText + '\n——\n已存入本轮关卡文档：' + prepared
        + '\n未全过时：开场只交 ①—③ 的未过是正常的；其余按上面的打回改。改完继续用 entries + stage=close 提交（可只带被改动的节）。',
    }
  }
  if (tplName !== 'evolution') {
    try { rmSync(prepared, { force: true }) } catch { /* 清理失败不挡交付 */ }
    return {
      ok: true,
      exitCode: 0,
      phase: 'passed',
      text: verdictText + '\n——\n关卡全过；本轮文档已自动清理。本模板不自动写任务树对齐栏。',
    }
  }
  let attached = null
  try {
    const tree = await loadTaskTreeInternals()
    const attach = tree && tree.attachGate
    if (typeof attach !== 'function') throw new Error('任务树模块没有提供 attachGate')
    attached = attach(sid, verdict, 'evolution')
  } catch (e) {
    attached = { ok: false, reason: String((e && e.message) || e) }
  }
  if (!attached || !attached.ok) {
    return {
      ok: false,
      exitCode: 1,
      phase: 'fallback',
      text: verdictText + '\n——\n⚠ 关卡已全过，但没能自动写回任务树：' + ((attached && attached.reason) || '未知原因')
        + '\n本轮关卡文档还在：' + prepared
        + '\n退回旧收口：用 task-tree align 把四样原样重发并带 gate="' + verdict + '"，再 gate-check clean=true。',
    }
  }
  let cleaned = true
  try { rmSync(prepared, { force: true }) } catch { cleaned = false }
  return {
    ok: true,
    exitCode: 0,
    phase: 'passed',
    text: verdictText + '\n——\n关卡结论已写回任务树节点 [' + attached.nodeId + ']'
      + (cleaned ? '；本轮关卡文档已自动清理。' : '；⚠ 本轮关卡文档没删掉：' + prepared + '（可手工 clean=true）')
      + '\n【回帖第一块原样用这段，别重排——这是带关卡行的最终对齐栏，整块照抄】\n' + attached.block,
  }
}

/** 工具共用的输出契约（ok/exitCode/text 都要声明；schema DSL 不支持顶层 required 数组）。 */
const OUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', required: true },
    exitCode: { type: 'number', required: true },
    text: { type: 'string', required: true },
    phase: { type: 'string' },
  },
  additionalProperties: false,
}

/** 注册工具。 */
export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'net-clean-check',
    description: '净版交付物的机器校验（净版门禁的判据）：扫「项目推进过程」痕迹词——A 组实测/对照/逐年/口径/已删/试过/扫描/配对/改善占比/不是漏了…（必删），B 组因为/由于/所以/原因是（连词，通常也该删）；命中按「文件: 行号 ＋ 词」列出，干净时退出码 0。落净版后跑一次，别靠眼看。',
    parameters: {
      files: {
        type: 'array',
        items: { type: 'string' },
        required: true,
        description: '要校验的交付物文件路径（1 个或多个）',
      },
    },
    output: {
      schema: OUT_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: (value.ok ? '✅ 净版干净' : '❌ 有命中（退出码 ' + value.exitCode + '）') + '：\n' + value.text,
      }],
    },
    async execute(args, exec) {
      const files = Array.isArray(args.files) ? args.files.map((f) => String(f).trim()).filter(Boolean) : []
      if (files.length === 0) throw new Error('files 至少给一个文件路径')
      const missing = files.filter((f) => !existsSync(f))
      if (missing.length > 0) throw new Error('文件不存在：' + missing.join(' / '))
      return await runScript(ctx, NET_CLEAN, files, exec)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'profile-lint',
    description: '画像文件体检（只读）：扫 $DSH_HOME/evolve/user-profile.md 与 evolve/user-profile.d/*.md 的排版、字数与错层——每个条目超过 40 字（去掉列表序号后连标点计）判为不可用，超长逐条列出，让 AI 当场改短；加粗/引用块/行首缩进（设置栏是纯文本框、不渲染 markdown）、规则口吻混入、跨层重复条目也拦。改完画像跑一次。',
    parameters: {},
    output: {
      schema: OUT_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: (value.ok ? '✅ 画像体检通过' : '❌ 有 FAIL（不可用；退出码 ' + value.exitCode + '），按下列条目改短后重跑') + '：\n' + value.text,
      }],
    },
    async execute(_args, exec) {
      return await runScript(ctx, PROFILE_LINT, [], exec)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'gate-check',
    description: '关卡勾稽校验与模板管理：把关卡从自报数字变成可核条目。随包自带 evolution（进化关卡，5 节）模板，用户模板放 $DSH_HOME/gate/templates/<模板名>.json（同名只写要改的字段即局部覆盖），或用 templateFile 直接给一份模板 JSON。【工具代笔流程，进化模式默认走这条】给 stage=open|close 加 template=evolution 与 entries=[{no,conclusion,evid}]，模型只交每节结论与依据、不手写文件：stage=open 开场，工具新建本轮关卡文档并排版提交 ①—③（未全过正常）；stage=close 收口，把 ④⑤ 或被打回改后的节合并进同一份再全量校验。全过后自动清理本轮文档；template=evolution 时还把「关卡」结论写回任务树当前节点，并返回带关卡行的最终对齐栏整块（回帖第一块照抄这段）。未全过时文档保留、列出未过项，改好继续 entries+stage=close 重交。【旧路与模板管理】init=true 生成带时间戳的关卡文档（$DSH_HOME/gate/），手写后不带 entries/stage 校验（不删文件，不给 file 取本会话该模板最新一份）；clean=true 删本会话关卡文件（可不给 template）。输出「关卡：N/N ✅」或「关卡：M/N（未过编号）」。限制项写在模板 JSON 顶层（minChars 10／minSkipReason 10／maxSkip 2／minYiju 10／requireEvid true／rejectNoGo true，0／-1／false 关对应项），自定义检查块写 checks 数组（{name,target,kind,pattern 或 value,message}：target 选 conclusion/evidence/section，kind 选 minChars/maxChars/mustMatch/mustNotMatch）。templateAction=list/get/put/remove 管理模板：list 列全部可用模板与来源，get 取合并后的模板全文（templateName），put 写进用户模板目录（templateName 加 templateJson 或 templateFile，同名要 force=true），remove 删用户模板（templateName）。',
    parameters: {
      file: { type: 'string', description: '关卡文档路径；缺省取本会话该模板最新一份' },
      init: { type: 'boolean', description: 'true = 按指定模板生成一份带时间戳的空白关卡文档（需给 template 或 templateFile）' },
      clean: { type: 'boolean', description: 'true = 删掉本会话的全部关卡文档与日志（可不给 template）' },
      session: { type: 'string', description: '会话 id（init／clean／entries 用；不传自动取本会话）' },
      template: { type: 'string', description: '模板名：随包自带 evolution（5 节），其它可用模板用 templateAction=list 查；与 templateFile 二选一' },
      templateFile: { type: 'string', description: '模板 JSON 的文件路径：直接用指定文件，优先于 template' },
      sections: { type: 'number', description: '按点数出节（非 evolution 模板用）：给 N 就生成 N 节，每节结论最低字数随模板 minChars' },
      templateAction: { type: 'string', enum: ['list', 'get', 'put', 'remove'], description: '关卡模板管理：list 列全部可用模板（含来源）／get 取合并后的模板全文／put 写进用户模板目录／remove 删用户模板' },
      templateName: { type: 'string', description: '模板名（templateAction=get/put/remove 必填）' },
      templateJson: { type: 'string', description: 'templateAction=put 用：模板 JSON 文本（与 templateFile 二选一）' },
      force: { type: 'boolean', description: 'templateAction=put 用：覆盖已存在的同名用户模板（默认不覆盖）' },
      stage: { type: 'string', enum: ['open', 'close'], description: 'entries 提交流程用：open＝开场新建本轮关卡文档并交 ①—③；close＝收口合并提交 ④—⑤ 或被打回改后的节' },
      entries: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            no: { type: 'string', required: true, description: '节号，如 "01"（也吃 "1"、①）' },
            conclusion: { type: 'string', required: true, description: '这一节的结论（一句，工具写成「结论：…」）' },
            evid: { type: 'string', required: true, description: '这一节的一行依据（EVID 后面的内容）：路径:行／tool:名字{参数}／cmd:命令／SKIP:理由' },
          },
          additionalProperties: false,
        },
        description: '工具代笔提交的节：可一次给多节；open 通常交 01—03，close 通常交 04—05（也可重交被打回的节）',
      },
    },
    output: {
      schema: OUT_SCHEMA,
      render: (args, value) => {
        const tplAct = typeof args.templateAction === 'string' ? args.templateAction.trim() : ''
        const isEntries = Array.isArray(args.entries)
        let head
        if (tplAct) head = value.ok ? '✅ 关卡模板' : '❌ 关卡模板（退出码 ' + value.exitCode + '）'
        else if (isEntries) {
          head = value.phase === 'passed'
            ? '✅ 关卡全过'
            : value.phase === 'fallback'
              ? '⚠ 关卡已全过，但没写回任务树：请按下面退回旧收口'
              : '⏳ 已存入关卡文档，尚未全过'
        } else if (args.init === true) head = value.ok ? '✅ 模板已生成' : '❌ 模板生成失败（退出码 ' + value.exitCode + '）'
        else if (args.clean === true) head = value.ok ? '✅ 已清理' : '❌ 清理失败（退出码 ' + value.exitCode + '）'
        else head = value.ok ? '✅ 关卡全过' : '❌ 关卡未过（退出码 ' + value.exitCode + '）'
        return [{ type: 'text', text: head + '：\n' + value.text }]
      },
    },
    async execute(args, exec) {
      const sid = String(args.session || exec?.agent?.session?.id || exec?.agent?.session?.header?.id || 'session-unknown')
      const tplAct = typeof args.templateAction === 'string' ? args.templateAction.trim() : ''
      if (tplAct) return await templateAction(ctx, args, tplAct, exec)
      if (args.clean === true) return await runScript(ctx, GATE_CHECK, ['--clean', '--session', sid], exec)
      const tplFile = typeof args.templateFile === 'string' && args.templateFile.trim() ? args.templateFile.trim() : ''
      const tplName = typeof args.template === 'string' && args.template.trim() ? safeTemplateName(args.template) : ''
      if (!tplFile && !tplName) {
        throw new Error('要指定模板：template=<名>（随包自带 evolution；用 templateAction=list 查全部）或用 templateFile 指定模板 JSON。进化模式传 template=evolution。')
      }
      const base = tplFile ? ['--template-file', tplFile] : ['--template', tplName]
      const secN = Number(args.sections)
      if (Number.isFinite(secN) && secN > 0) base.push('--sections', String(Math.floor(secN)))
      if (args.entries !== undefined || args.stage !== undefined) {
        let effectiveTplName = tplName
        if (!effectiveTplName && tplFile) {
          try { effectiveTplName = String(JSON.parse(readFileSync(tplFile, 'utf8')).name || '') } catch { effectiveTplName = '' }
        }
        return await runEntriesFlow(ctx, args, base, effectiveTplName, sid, exec)
      }
      if (args.init === true) return await runScript(ctx, GATE_CHECK, [...base, '--init', '--session', sid], exec)
      const file = typeof args.file === 'string' && args.file.trim()
        ? args.file.trim()
        : latestGateFile(sid, tplFile ? '' : tplName)
      if (!file) throw new Error('本会话还没有关卡文档（先 init=true 或用 stage=open 生成一份）')
      if (!existsSync(file)) throw new Error('关卡文档不存在：' + file + '（先 init=true 或用 stage=open 生成）')
      return await runScript(ctx, GATE_CHECK, [...base, '--file', file, '--session', sid], exec)
    },
  }))

  // 关卡文档保留策略：新回合第一步做一次轮转清理（各模板留最近 keep 份、超 maxAgeHours 的删），
  // 不在回合中途清，避免删掉正在填写或待重交的本轮文档。
  try {
    const lastTurn = new Map()
    ctx.on('agent/pre-step', ({ agent, turn }, next) => {
      try {
        const sid = agent && agent.session && agent.session.id
        if (sid && Number.isSafeInteger(turn) && lastTurn.get(sid) !== turn) {
          lastTurn.set(sid, turn)
          pruneGates(String(sid))
        }
      } catch {
        /* 清不掉不挡这一轮 */
      }
      return next()
    })
  } catch {
    /* 没有 pre-step 事件就不清 */
  }
}
