#!/usr/bin/env node
/**
 * gate-check.mjs —— 关卡勾稽校验
 *
 * 一件事：把「关卡」从自报数字变成可核的条目。
 * 用法：
 *   node gate-check.mjs --init --session <id> --template <名>   生成一份带时间戳的关卡文档（$DSH_HOME/gate/）
 *   node gate-check.mjs --file <模板.md> --template <名>        校验模板（不删文件）
 *   node gate-check.mjs --list                                     列出全部可用模板（JSON）
 *   node gate-check.mjs --latest --session <id>                    输出本会话最新一份关卡文档路径
 *   node gate-check.mjs --prune --session <id>                     轮转清理：留最近 5 份、超过 24 小时删
 *   node gate-check.mjs --clean --session <id>                     清掉本会话全部关卡文件
 *   node gate-check.mjs --dump-template --template <名>            输出解析后的模板 JSON（供工具代写关卡文档）
 *   node gate-check.mjs --flow-prepare --session <id> --template <名> --stage open|close --entries-file <json>
 *                                                                  开场新建本轮关卡文档／收口合并提交，按模板渲染写盘，输出文件路径
 *
 * 文件命名：<会话id>-<时间戳>.md（evolution）／<会话id>-<模板名>-<时间戳>.md（其它模板）。
 * 保留策略：最近 5 份并存；任何一份超过 24 小时直接删。两个条件任一满足即删。
 *
 * 模板来源（后者同名覆盖前者）：
 *   1. 随包自带模板 assets/gate-templates/*.json（内置 evolution）
 *   2. 用户目录 $DSH_HOME/gate/templates/*.json
 * 也可 --template-file 直接指定一份模板 JSON；不用 --template-file 时 --template 必填。
 * 模板 JSON：{ name, title, label: "EVID:"|"依据:", intro: [说明行…], sections: [{ no, title }] }
 * 可配的限制写在模板 JSON 顶层，不写就用缺省；用 0 / -1 / false 关掉对应一项：
 *   minChars       每节正文最低净字数（缺省 10，0 关）
 *   minSkipReason  SKIP 理由最低字数（缺省 10，0 关）
 *   maxSkip        允许 SKIP 的节数上限（缺省 2，-1 不限，0 不许）
 *   minYiju        「依据:」类模板依据最低字数（缺省 10，0 关）
 *   requireEvid    是否要求指针行（缺省 true，false 关）
 *   rejectNoGo     结论写「不过／未过／不合格／不成立」是否判该节不过（缺省 true，false 关）
 *
 * 自定义检查块（模板顶层 checks 数组，每块独立生效；不写就没有）：
 *   { name, target, kind, pattern / value, message }
 *   target：conclusion（结论行内容）/ evidence（指针内容）/ section（整节正文）
 *   kind：minChars（字数下限）/ maxChars（字数上限）/ mustMatch（正则要命中）/ mustNotMatch（正则不许命中）
 *   不通过显示 message；块写坏（正则非法）判该节不过并标出是哪一块。
 *
 * 每节判：① 结论行「结论：」后面的非空白字符 ≥ minChars（其余正文不计数，EVID 指针也不计数）；② 有一行指针（EVID: 或 依据:）；③ 指针合法且文件类真实存在。
 * 只靠 SKIP 凑数的：SKIP 超过 maxSkip 节判整轮没做；全过才退出码 0。
 * 校验不删文件。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const GATE_DIR = join(HOME, 'gate')
const USER_TPL_DIR = join(GATE_DIR, 'templates')
const BUNDLED_TPL_DIR = join(dirname(fileURLToPath(import.meta.url)), 'gate-templates')
const MIN_CHARS = 10
const MIN_SKIP_REASON = 10
const MAX_SKIP = 2
const MIN_YIJU = 10
const KEEP_FILES = 5
const MAX_AGE_HOURS = 24
const PLACEHOLDER = '回帖前补'
const CIRCLED = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩']
const TO_NO = new Map(CIRCLED.map((c, i) => [c, String(i + 1).padStart(2, '0')]))

// 随包自带模板放在脚本同级 gate-templates/ 下；用户可在 $DSH_HOME/gate/templates/ 放同名文件局部覆盖。

/** 时间戳：yyyyMMdd-HHmmss（文件名用）。 */
function stampNow() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
}

/** 判断某个文件名是不是本会话的关卡文档（含旧命名 <id>.md）。 */
function isOwnGateFile(sid, f) {
  if (!/\.md$/i.test(f)) return false
  const prefix = String(sid) + '-'
  return f === String(sid) + '.md' || f.startsWith(prefix)
}

/** 从文件名反查它属于哪套模板：<id>-<模板名>-<时间戳>.md；<id>-<时间戳>.md 与 <id>.md 归 evolution。 */
function gateFileTemplate(sid, f) {
  const s = String(sid)
  if (f === s + '.md') return 'evolution'
  const rest = f.slice(s.length + 1).replace(/\.md$/i, '')
  const m = rest.match(/^(.+?)-(20\d{6}-\d{6})$/)
  return m ? m[1] : 'evolution'
}

/** 本会话的关卡文件，按修改时间倒序（最新在前），带所属模板名。 */
function gateFiles(sid) {
  const out = []
  if (!existsSync(GATE_DIR)) return out
  for (const f of readdirSync(GATE_DIR)) {
    if (!isOwnGateFile(sid, f)) continue
    const p = join(GATE_DIR, f)
    try {
      out.push({ p, f, tpl: gateFileTemplate(sid, f), mtime: statSync(p).mtimeMs })
    } catch {
      /* 读不到就跳过 */
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

/** 轮转清理：全目录里超过缺省保留期的一律删（不分会话），本会话再按各模板的 keep 留最近几份。返回删掉几份。 */
function pruneGates(sid) {
  const now = Date.now()
  const defMax = MAX_AGE_HOURS * 3600 * 1000
  let removed = 0

  // 全局：超过缺省保留期的一律删，谁的文件都一样。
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

  // 本会话：再按模板各自的 keep 留最近的几份。
  const byTpl = new Map()
  for (const it of gateFiles(sid)) {
    const key = it.tpl || 'evolution'
    if (!byTpl.has(key)) byTpl.set(key, [])
    byTpl.get(key).push(it)
  }
  for (const [tplName, items] of byTpl) {
    const t = templates.get(tplName)
    const keep = t && t.keep > 0 ? t.keep : KEEP_FILES
    const maxAgeMs = (t && t.maxAgeHours > 0 ? t.maxAgeHours : MAX_AGE_HOURS) * 3600 * 1000
    items.forEach((it, i) => {
      if (now - it.mtime > maxAgeMs || i >= keep) {
        rmSync(it.p, { force: true })
        removed++
      }
    })
  }
  return removed
}

function arg(name, def) {
  const i = process.argv.indexOf('--' + name)
  if (i < 0) return def
  const v = process.argv[i + 1]
  return v && !v.startsWith('--') ? v : true
}

function stem(path) {
  const base = String(path).replace(/\\/g, '/').split('/').pop() || ''
  return base.replace(/\.json$/i, '')
}

/** 自定义检查块：{ name, target, kind, pattern, value, message }。类型不认识或参数缺的块不收。 */
function normalizeChecks(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const c of raw) {
    if (!c || typeof c !== 'object') continue
    const k = String(c.kind || c.type || '').toLowerCase()
    const kind = k === 'minchars' ? 'minChars' : k === 'maxchars' ? 'maxChars' : k === 'mustmatch' ? 'mustMatch' : k === 'mustnotmatch' ? 'mustNotMatch' : ''
    if (!kind) continue
    const target = String(c.target || 'conclusion').toLowerCase()
    const value = Number(c.value)
    const pattern = typeof c.pattern === 'string' ? c.pattern : ''
    const item = {
      name: String(c.name || '').trim() || '自定义检查',
      target: ['conclusion', 'evidence', 'section'].includes(target) ? target : 'conclusion',
      kind,
      pattern,
      value: Number.isFinite(value) ? value : 0,
      message: String(c.message || '').trim(),
    }
    if ((kind === 'minChars' || kind === 'maxChars') && item.value <= 0) continue
    if ((kind === 'mustMatch' || kind === 'mustNotMatch') && !item.pattern) continue
    out.push(item)
  }
  return out
}

/** 把各种写法的模板规范成 { name, title, label, intro, sections:[{no,title,hint}], source }。 */
function normalize(t, source) {
  const sections = (Array.isArray(t.sections) ? t.sections : []).map((s) => {
    if (Array.isArray(s)) return { no: String(s[0] || '').padStart(2, '0'), title: String(s[1] || ''), hint: String(s[2] || ''), checks: normalizeChecks(s[3]) }
    return { no: String(s.no || '').padStart(2, '0'), title: String(s.title || ''), hint: String(s.hint || ''), checks: normalizeChecks(s.checks) }
  })
  const numOr = (v, def) => {
    const n = Number(v)
    return Number.isFinite(n) ? n : def
  }
  return {
    name: String(t.name || ''),
    title: String(t.title || '关卡'),
    label: t.label === '依据:' ? '依据:' : 'EVID:',
    intro: Array.isArray(t.intro) ? t.intro.map(String) : [],
    sections,
    keep: Number(t.keep) > 0 ? Math.floor(Number(t.keep)) : KEEP_FILES,
    maxAgeHours: Number(t.maxAgeHours) > 0 ? Number(t.maxAgeHours) : MAX_AGE_HOURS,
    // 限制项：写了就按写的（0／-1／false 关闭），没写用缺省。
    minChars: t.minChars === undefined ? MIN_CHARS : Math.max(0, Math.floor(numOr(t.minChars, MIN_CHARS))),
    minSkipReason: t.minSkipReason === undefined ? MIN_SKIP_REASON : Math.max(0, Math.floor(numOr(t.minSkipReason, MIN_SKIP_REASON))),
    maxSkip: t.maxSkip === undefined ? MAX_SKIP : Math.max(-1, Math.floor(numOr(t.maxSkip, MAX_SKIP))),
    minYiju: t.minYiju === undefined ? MIN_YIJU : Math.max(0, Math.floor(numOr(t.minYiju, MIN_YIJU))),
    requireEvid: t.requireEvid !== false,
    rejectNoGo: t.rejectNoGo !== false,
    checks: normalizeChecks(t.checks),
    source: source || t.source || 'builtin',
  }
}

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

/** 收集全部模板：随包自带先加载；用户目录后加载，同名模板只写要改的字段即可局部覆盖。 */
function loadTemplates() {
  const map = new Map()

  const files = []
  try {
    if (existsSync(BUNDLED_TPL_DIR)) {
      for (const f of readdirSync(BUNDLED_TPL_DIR)) {
        if (/\.json$/i.test(f)) files.push({ p: join(BUNDLED_TPL_DIR, f), source: 'package' })
      }
    }
  } catch {
    /* 随包模板目录读不到时跳过，用户目录模板仍可用 */
  }
  try {
    if (existsSync(USER_TPL_DIR)) {
      for (const f of readdirSync(USER_TPL_DIR)) {
        if (/\.json$/i.test(f)) files.push({ p: join(USER_TPL_DIR, f), source: 'user' })
      }
    }
  } catch {
    /* 目录读不到就当没有用户模板 */
  }

  for (const { p, source } of files) {
    const raw = readJson(p)
    if (!raw || typeof raw !== 'object') continue
    const name = String(raw.name || stem(p)).trim()
    if (!name) continue
    const prev = map.get(name)
    const hasSections = Array.isArray(raw.sections) && raw.sections.length > 0
    if (!hasSections && !prev) continue // 没节、也没有同名模板可继承：收不了
    const base = prev
      ? { ...prev, ...raw, name, sections: hasSections ? raw.sections : prev.sections }
      : { ...raw, name, sections: raw.sections }
    map.set(name, normalize(base, source))
  }
  return map
}

/** 渲染一份空白模板（init 用）。 */
function renderTemplate(sessionId, t) {
  const label = t.label
  const head = `# ${t.title} · ${sessionId}\n\n`
    + `<!-- gate: template=${t.name} label=${t.label} sections=${t.sections.map((s) => s.no).join(',')} -->\n\n`
    + (t.intro.length > 0 ? t.intro.map((l) => '> ' + l).join('\n') + '\n\n' : '')
  const body = t.sections.map(({ no, title, hint }) => `## ${no} ${title}\n`
    + (hint ? `> ${hint}\n` : '')
    + `${label}\n结论：\n`).join('\n')
  return head + body
}

/** 提交值压成一行（结论与依据在文档里各占一行）。 */
function oneLine(v) {
  return String(v == null ? '' : v).replace(/\r?\n+/g, ' ').trim()
}

/** 节号归一到两位数字（接受 1／01／①）。 */
function normalizedEntryNo(v) {
  const s = String(v == null ? '' : v).trim()
  if (/^\d+$/.test(s)) return s.padStart(2, '0')
  if (TO_NO.has(s)) return TO_NO.get(s)
  return s
}

/** 从已渲染的关卡文档读回各节目前存了什么（收口合并用）。 */
function readAnswersFromDoc(text) {
  const answers = new Map()
  let cur = null
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^##\s+([0-9]{1,3}|[①②③④⑤⑥⑦⑧⑨⑩])\s*(.*)$/)
    if (m) {
      const no = /^\d+$/.test(m[1]) ? m[1].padStart(2, '0') : TO_NO.get(m[1])
      if (!no) { cur = null; continue }
      cur = { no, conclusion: '', evid: '' }
      answers.set(no, cur)
      continue
    }
    if (!cur) continue
    const e = line.match(/^(EVID|依据)[:：]\s*(.*)$/i)
    if (e) { cur.evid = oneLine(e[2]); continue }
    const c = line.match(/^结论[:：]\s*(.*)$/)
    if (c) cur.conclusion = oneLine(c[1])
  }
  return answers
}

/** 按模板把已提交的结论与依据渲染成完整关卡文档（空着的节保持待填）。 */
function renderFilledTemplate(sessionId, t, answers) {
  const label = t.label
  const head = `# ${t.title} · ${sessionId}\n\n`
    + `<!-- gate: template=${t.name} label=${t.label} sections=${t.sections.map((s) => s.no).join(',')} -->\n\n`
    + (t.intro.length > 0 ? t.intro.map((l) => '> ' + l).join('\n') + '\n\n' : '')
  const body = t.sections.map(({ no, title, hint }) => {
    const a = answers.get(no) || { conclusion: '', evid: '' }
    return `## ${no} ${title}\n`
      + (hint ? `> ${hint}\n` : '')
      + `${label}${a.evid ? ' ' + a.evid : ''}\n`
      + `结论：${a.conclusion}\n`
  }).join('\n')
  return head + body
}

function countChars(s) {
  // 只算实质内容：指针本身不参与字数统计——整行指针行、以及正文里夹带的 EVID:/依据: 之后那段都剔掉；
  // 模板自带的节提示（引用块）与「结论：」这类空标签也不计，避免凑数
  const kept = (s || '')
    .split(/\r?\n/)
    .filter((l) => !/^\s*>/.test(l))
    .map((l) => l.replace(/^\s*结论[:：]\s*$/, '').replace(/(EVID|依据)[:：].*$/i, ''))
    .join('')
  return kept.replace(/\s/g, '').length
}

function checkEvid(evid, opt) {
  const e = (evid || '').trim()
  if (!e) return { ok: false, why: '缺 EVID 指针' }
  // 多个文件指针用空格隔开时，以盘符为界切开逐个校验
  const multi = e.split(/(?=[A-Za-z]:\\)/).map((s) => s.trim()).filter(Boolean)
  if (multi.length > 1) {
    for (const one of multi) {
      const r = checkEvid(one, opt)
      if (!r.ok) return r
    }
    return { ok: true, why: '文件指针×' + multi.length }
  }
  if (/^SKIP/i.test(e)) {
    const minSkip = opt && opt.minSkipReason > 0 ? opt.minSkipReason : 0
    const reason = e.replace(/^SKIP[:：]?\s*/i, '')
    if (minSkip === 0) return { ok: true, skip: true, why: 'SKIP' }
    return reason.length >= minSkip
      ? { ok: true, skip: true, why: 'SKIP' }
      : { ok: false, why: `SKIP 要写具体理由（≥${minSkip} 字）` }
  }
  if (/^tool:/i.test(e)) {
    return /^tool:[\w.-]+\{.*\}$/i.test(e) ? { ok: true, why: '工具指针' } : { ok: false, why: '工具指针格式应为 tool:名字{...}' }
  }
  if (/^cmd:/i.test(e)) {
    return e.length > 6 ? { ok: true, why: '命令指针' } : { ok: false, why: '命令指针太短' }
  }
  const m = e.match(/^([A-Za-z]:\\[^:]+?)(?::(\d+)(?:-(\d+))?)?$/)
  if (m) {
    const p = m[1]
    if (!existsSync(p)) return { ok: false, why: '文件不存在: ' + p }
    return { ok: true, why: '文件指针' }
  }
  return { ok: false, why: '指针要多写成 路径 / tool: / cmd: / SKIP:' }
}

// 「依据:」类模板（如人格层）不用文件指针，要求引到具体那一句。
function checkYiju(evid, opt) {
  const e = (evid || '').trim()
  if (!e) return { ok: false, why: '缺依据' }
  if (/^(符合|到位|可以|没问题|已确认)/.test(e)) return { ok: false, why: '依据要引到具体那一句' }
  const minYiju = opt && opt.minYiju > 0 ? opt.minYiju : 0
  if (minYiju === 0) return { ok: true, why: '依据' }
  return e.replace(/\s/g, '').length >= minYiju
    ? { ok: true, why: '依据' }
    : { ok: false, why: '依据不足 ' + minYiju + ' 字，要指到具体那句' }
}

/** 逐块跑自定义检查；返回不过的说明（空数组＝全过）。 */
function runChecks(sec, concl, tpl) {
  const fails = []
  // 模板级 + 本节自己的检查块：模板里按节给的规则写在节上，只跑模板级会把它们全丢掉。
  const tsec = (tpl.sections || []).find((x) => String(x.no) === String(sec.no))
  const rules = [...(tpl.checks || []), ...((tsec && tsec.checks) || [])]
  for (const c of rules) {
    const src = c.target === 'evidence' ? sec.evid : c.target === 'section' ? sec.body.join('\n') : concl
    const text = String(src || '')
    let ok = true
    try {
      if (c.kind === 'minChars') ok = text.replace(/\s/g, '').length >= c.value
      else if (c.kind === 'maxChars') ok = text.replace(/\s/g, '').length <= c.value
      else if (c.kind === 'mustMatch') ok = new RegExp(c.pattern).test(text)
      else if (c.kind === 'mustNotMatch') ok = !new RegExp(c.pattern).test(text)
    } catch {
      fails.push(c.name + '：规则写坏了，正则不合法')
      continue
    }
    if (!ok) fails.push(c.message || (c.name + '：没通过'))
  }
  return fails
}

const templates = loadTemplates()

if (arg('list')) {
  // 列出全部可用模板（随包自带 + 用户目录覆盖后的结果），清单只给摘要；某一套全文用 --dump-template 取。
  const rows = [...templates.values()].map((t) => ({
    name: t.name,
    title: t.title,
    label: t.label,
    sectionCount: t.sections.length,
    firstSection: t.sections[0] ? t.sections[0].title : '',
    lastSection: t.sections[t.sections.length - 1] ? t.sections[t.sections.length - 1].title : '',
    minChars: t.minChars,
    maxSkip: t.maxSkip,
    requireEvid: t.requireEvid,
    source: t.source,
  }))
  console.log(JSON.stringify(rows, null, 2))
  process.exit(0)
}

if (arg('prune')) {
  const sid = String(arg('session') || '')
  if (!sid) { console.error('--prune 需要 --session <id>'); process.exit(2) }
  const n = pruneGates(sid)
  console.log('轮转清理：删除 ' + n + ' 份（按各模板的 keep / maxAgeHours，缺省 ' + KEEP_FILES + ' 份 / ' + MAX_AGE_HOURS + ' 小时）')
  process.exit(0)
}

if (arg('latest')) {
  const sid = String(arg('session') || '')
  if (!sid) { console.error('--latest 需要 --session <id>'); process.exit(2) }
  const list = gateFiles(sid)
  if (list.length === 0) { console.error('本会话还没有关卡文件'); process.exit(1) }
  console.log(list[0].p)
  process.exit(0)
}

// 清掉本会话的全部临时件（会话结束时用）
if (arg('clean')) {
  const sid = String(arg('session') || '')
  if (!sid) { console.error('--clean 需要 --session <id>'); process.exit(2) }
  const list = gateFiles(sid)
  for (const { p } of list) rmSync(p, { force: true })
  const logPath = join(GATE_DIR, sid + '.log')
  const hasLog = existsSync(logPath)
  if (hasLog) rmSync(logPath, { force: true })
  console.log('已删除 ' + (list.length + (hasLog ? 1 : 0)) + ' 个文件: ' + sid)
  process.exit(0)
}

const tplFileArg = arg('template-file')
let tplName
let tpl
if (typeof tplFileArg === 'string' && tplFileArg) {
  if (!existsSync(tplFileArg)) {
    console.error('模板文件不存在: ' + tplFileArg)
    process.exit(2)
  }
  tplName = stem(tplFileArg)
  tpl = normalize(JSON.parse(readFileSync(tplFileArg, 'utf8')), 'file:' + tplFileArg)
  templates.set(tplName, tpl)
} else {
  tplName = String(arg('template', '') || '')
  if (!tplName) {
    console.error('要指定模板：--template <名>（可用: ' + [...templates.keys()].join(' / ') + '）')
    process.exit(2)
  }
  tpl = templates.get(tplName)
  if (!tpl) {
    console.error('未知模板: ' + tplName + '（可用: ' + [...templates.keys()].join(' / ') + '）')
    process.exit(2)
  }
}

// --sections N：按点数出节——N 个检查点就 N 节，每节自带 ≥10 字的门槛。
// evolution 是固定结构（进化关卡恒为五节），不受这个参数影响。
const sectionCount = Number(arg('sections', '') || 0)
if (tplName !== 'evolution' && Number.isFinite(sectionCount) && sectionCount > 0) {
  const width = Math.max(2, String(Math.floor(sectionCount)).length)
  tpl = {
    ...tpl,
    sections: Array.from({ length: Math.floor(sectionCount) }, (_, i) => ({
      no: String(i + 1).padStart(width, '0'),
      title: '',
      hint: '',
    })),
  }
}

if (arg('dump-template')) {
  console.log(JSON.stringify(tpl))
  process.exit(0)
}

// --flow-prepare：工具代笔的新流程。open 新建本轮关卡文档；close 把新提交的节合并进本轮文档并重写。
// 这一步只写盘、不判过；调用方随后按常规 --file 校验（同一套校验逻辑，不另写一份）。
if (arg('flow-prepare')) {
  const sid = String(arg('session') || '')
  if (!sid) { console.error('--flow-prepare 需要 --session <id>'); process.exit(2) }
  const stage = String(arg('stage') || '')
  if (stage !== 'open' && stage !== 'close') { console.error('--flow-prepare 的 --stage 只能是 open / close'); process.exit(2) }
  const entriesFile = arg('entries-file')
  if (typeof entriesFile !== 'string' || !existsSync(entriesFile)) {
    console.error('--flow-prepare 缺少 --entries-file <json>')
    process.exit(2)
  }
  let payload = null
  try { payload = JSON.parse(readFileSync(entriesFile, 'utf8')) } catch (e) {
    console.error('entries 文件不是合法 JSON: ' + e.message)
    process.exit(2)
  }
  const list = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.entries) ? payload.entries : null)
  if (!list || list.length === 0) { console.error('entries 至少要有一节：{no, conclusion, evid}'); process.exit(2) }
  const known = new Map(tpl.sections.map((s) => [String(s.no), s]))
  let file = ''
  let answers = new Map()
  if (stage === 'open') {
    // 开新一轮：同一会话同一模板以前留下的文档先删，本轮只留这一份。
    for (const it of gateFiles(sid)) {
      if (it.tpl === tplName) rmSync(it.p, { force: true })
    }
    mkdirSync(GATE_DIR, { recursive: true })
    const base = tplName === 'evolution' ? String(sid) : String(sid) + '-' + tplName
    file = join(GATE_DIR, base + '-' + stampNow() + '.md')
  } else {
    const latest = gateFiles(sid).find((it) => it.tpl === tplName)
    if (!latest) {
      console.error('没有进行中的关卡文档：先用 stage=open 开场提交（template ' + tplName + '）')
      process.exit(2)
    }
    file = latest.p
    answers = readAnswersFromDoc(readFileSync(file, 'utf8'))
  }
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') {
      console.error('entries 每一项要是 {no, conclusion, evid} 对象')
      process.exit(2)
    }
    const no = normalizedEntryNo(raw.no)
    if (!known.has(no)) {
      console.error('没有这一节：' + String(raw.no) + '（模板 ' + tplName + ' 有 ' + [...known.keys()].join('/') + '）')
      process.exit(2)
    }
    const conclusion = oneLine(raw.conclusion).replace(/^结论[:：]\s*/, '')
    const evid = oneLine(raw.evid != null ? raw.evid : raw.evidence).replace(/^(EVID|依据)[:：]\s*/i, '')
    answers.set(no, { conclusion, evid })
  }
  writeFileSync(file, renderFilledTemplate(sid, tpl, answers), 'utf8')
  console.log(file)
  process.exit(0)
}

if (arg('init')) {
  const sid = arg('session') || 'session-unknown'
  mkdirSync(GATE_DIR, { recursive: true })
  const base = tplName === 'evolution' ? String(sid) : String(sid) + '-' + tplName
  const p = join(GATE_DIR, base + '-' + stampNow() + '.md')
  writeFileSync(p, renderTemplate(String(sid), tpl), 'utf8')
  console.log('模板: ' + p)
  const removed = pruneGates(String(sid))
  if (removed > 0) console.log('轮转清理：' + removed + ' 份')
  process.exit(0)
}

const file = arg('file')
if (!file || typeof file !== 'string') {
  console.error('用法: --file <模板.md> 或 --init --session <id> [--template <名> | --template-file <模板.json>] 或 --list / --latest / --prune / --clean')
  process.exit(2)
}
if (!existsSync(file)) {
  console.error('模板不存在: ' + file)
  process.exit(2)
}

const text = readFileSync(file, 'utf8')
const lines = text.split(/\r?\n/)
const found = new Map()
let cur = null
for (const line of lines) {
  const m = line.match(/^##\s+([0-9]{1,3}|[①②③④⑤⑥⑦⑧⑨⑩])\s*(.*)$/)
  if (m) {
    const no = /^\d+$/.test(m[1]) ? m[1].padStart(2, '0') : TO_NO.get(m[1])
    if (!no) continue
    cur = { no, title: m[2] || '', body: [], evid: '' }
    found.set(no, cur)
    continue
  }
  if (!cur) continue
  const e = line.match(/^(EVID|依据)[:：]\s*(.*)$/i)
  if (e) cur.evid = e[2]
  cur.body.push(line)
}

// 节清单从文件头读——生成之后这份文档就与模板脱钩；读不到才回落到模板（兼容旧文件）。
const metaMatch = text.match(/<!--\s*gate:\s*([^>]*?)-->/)
let SECS = tpl.sections
let sectionLabel = tpl.label
if (metaMatch && tplName !== 'evolution') {
  const meta = metaMatch[1]
  const sm = meta.match(/sections=([0-9,]+)/)
  const lm = meta.match(/label=(\S+)/)
  if (sm) {
    const nos = sm[1].split(',').map((v) => v.trim()).filter(Boolean)
    if (nos.length > 0) SECS = nos.map((no) => ({ no, title: '' }))
  }
  if (lm) sectionLabel = lm[1]
}
const total = SECS.length
const minChars = tpl.minChars
const maxSkip = tpl.maxSkip
const requireEvid = tpl.requireEvid
const rejectNoGo = tpl.rejectNoGo
let pass = 0
let skip = 0
const failed = []
const rows = []
for (const { no, title } of SECS) {
  const s = found.get(no)
  if (!s) { rows.push(`${no} ${title}\t—\t缺这一节\t✗`); failed.push(no); continue }
  const body = s.body.join('\n')
  if (body.includes(PLACEHOLDER)) { rows.push(`${no} ${title}\t—\t还是前置占位「${PLACEHOLDER}」\t✗`); failed.push(no); continue }
  const concl = (body.match(/结论[:：]\s*(.*)$/m) || [])[1] || ''
  if (rejectNoGo && /^(不过|未过|不合格|不成立)/.test(concl.trim())) { rows.push(`${no} ${title}\t—\t结论写了不过\t✗`); failed.push(no); continue }
  const chars = countChars(concl)
  const ev = requireEvid
    ? (sectionLabel === '依据:' ? checkYiju(s.evid, tpl) : checkEvid(s.evid, tpl))
    : { ok: true, why: '指针未判' }
  if (ev.skip) skip++
  const okChars = minChars <= 0 || chars >= minChars
  const customFails = runChecks(s, concl, tpl)
  const ok = okChars && ev.ok && customFails.length === 0
  if (ok) pass++
  else failed.push(no)
  const charsCol = minChars > 0 ? chars + '字' : '不判'
  let statusCol = !requireEvid ? '指针未判' : (okChars ? ev.why : '结论不足 ' + minChars + ' 字')
  if (customFails.length > 0) statusCol = customFails.join('；')
  rows.push(`${no} ${title}\t${charsCol}\t${statusCol}\t${ok ? '✓' : '✗'}`)
}

const skipHeavy = maxSkip >= 0 && skip > maxSkip
const failedLabel = failed.map((n) => CIRCLED[Number(n) - 1]).join('')
const verdict = skipHeavy
  ? `未做（SKIP 超过 ${maxSkip} 节）`
  : `${pass}/${total}${pass === total ? ' ✅' : `（${failedLabel}未过）`}`

console.log(rows.join('\n'))
console.log('---')
console.log('关卡：' + verdict)
const allPass = pass === total && !skipHeavy
// 校验不删文件：本轮文档保留，按「最近 5 份、24 小时」轮转。
console.log('关卡文件保留：' + file)
process.exit(allPass ? 0 : 1)
