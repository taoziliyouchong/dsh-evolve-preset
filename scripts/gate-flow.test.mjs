#!/usr/bin/env node
// dsh-evolve-preset 关卡 entries 工具代笔流程端到端测试（不起 DSH、不访问外网）。
// 在临时 DSH_HOME 下验证：随包 evolution 模板发现与合并、stage=open/close、PowerShell 退出码、
// 全过后回写任务树 gate 并清理本轮文档、四样变更清掉旧 gate、clean 免模板。
// 用法：node scripts/gate-flow.test.mjs

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = process.env.GATE_FLOW_ROOT || dirname(dirname(fileURLToPath(import.meta.url)))
const tmpHome = mkdtempSync(join(tmpdir(), 'evolve-gate-flow-'))
const tmpOverride = mkdtempSync(join(tmpdir(), 'evolve-gate-override-'))
process.env.DSH_HOME = tmpHome

let passed = 0
const ok = (msg) => { passed++; console.log(`ok ${passed}  ${msg}`) }

try {
  const { apply } = await import(pathToFileURL(join(root, 'host/check.js')).href)
  const treeMod = await import(pathToFileURL(join(root, 'host/task-tree.js')).href)
  const internals = treeMod._internals

  const tools = new Map()
  const ctx = {
    tools: { register: (def) => tools.set(def.name, def) },
    shell: {
      resolve: (spec) => spec,
      execute: async (spec) => ({
        result: async () => {
          const shellExe = process.platform === 'win32' ? 'powershell.exe' : 'pwsh'
          const shellCmd = process.platform === 'win32'
            ? '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' + spec.command
            : spec.command
          const r = spawnSync(shellExe, ['-NoProfile', '-Command', shellCmd], {
            encoding: 'utf8',
            env: { ...process.env, DSH_HOME: tmpHome },
            maxBuffer: 16 * 1024 * 1024,
          })
          return {
            exitCode: r.status === null ? -1 : r.status,
            stdout: { text: r.stdout || '' },
            stderr: { text: (r.stderr || '') + (r.error ? String(r.error.message || r.error) : '') },
            timedOut: false,
            aborted: false,
          }
        },
      }),
    },
    sandboxPolicy: { resolve: () => undefined },
    on: () => {},
  }
  apply(ctx)
  const gateTool = tools.get('gate-check')
  assert.ok(gateTool && typeof gateTool.execute === 'function', 'gate-check 工具已注册且可执行')

  // 1) 模板 list / get：无用户模板时随包 evolution 也在清单里
  const listRes = await gateTool.execute({ templateAction: 'list' }, { agent: { session: { id: 's-list' } } })
  assert.equal(listRes.ok, true, `list 失败：${listRes.text}`)
  const listJson = JSON.parse(listRes.text)
  const evoRow = listJson.find((t) => t.name === 'evolution')
  assert.ok(evoRow && evoRow.sectionCount === 5, '随包 evolution 未出现在 --list')
  const getRes = await gateTool.execute({ templateAction: 'get', templateName: 'evolution' }, { agent: { session: { id: 's-list' } } })
  assert.equal(getRes.ok, true, `get 失败：${getRes.text}`)
  assert.equal(JSON.parse(getRes.text).sections.length, 5)
  ok('随包 evolution 模板在干净环境下可 list 与 get')

  // 2) 立任务树与对齐栏（供全过后回写关卡行）
  const sid = 'session-gate-flow-test'
  internals.autoCreateRoot(sid, tmpHome)
  internals.applyAlign(sid, {
    goal: '验证关卡工具代笔收口写回目标',
    points: '原则一',
    hard: '硬需求一',
    soft: '软需求一',
  }, 'agent', tmpHome)

  const evid = 'tool:task-tree{"action":"read"}'
  const openEntries = [
    { no: '①', conclusion: '第一句已经看懂，没有歧义与未解读法', evid },
    { no: '2', conclusion: '五问均已核对落点，判断成立可执行', evid },
    { no: '03', conclusion: '目标四样写齐并落在当前进行中节点', evid },
  ]
  const openRes = await gateTool.execute(
    { template: 'evolution', stage: 'open', entries: openEntries },
    { agent: { session: { id: sid } } },
  )
  assert.equal(openRes.phase, 'pending', `open 未返回 pending：${openRes.text}`)
  assert.equal(openRes.ok, false, 'open 只交 3 节时 ok 不应为 true（退出码必须非 0）')
  assert.ok(openRes.text.includes('关卡：3/5'), `open 校验结论不对：${openRes.text}`)
  ok('stage=open 工具代笔建文档，未全过节按真实非零退出码返回 pending')

  const closeEntries = [
    { no: '04', conclusion: '画像与词条均无新增，归纳无需固化新件', evid: 'SKIP:本轮只跑测试无画像词条改动' },
    { no: '⑤', conclusion: '输出已按精炼三看检查，首段直接给结论', evid },
  ]
  // 先交一节不过：验证收口可部分重交、且未全过不删文档
  const partialRes = await gateTool.execute(
    { template: 'evolution', stage: 'close', entries: [closeEntries[0]] },
    { agent: { session: { id: sid } } },
  )
  assert.equal(partialRes.phase, 'pending', `部分收口应 pending：${partialRes.text}`)
  assert.ok(partialRes.text.includes('关卡：4/5'), `部分收口应 4/5：${partialRes.text}`)
  ok('stage=close 部分提交合并进同一文档并按同一套规则校验')

  const fullRes = await gateTool.execute(
    { template: 'evolution', stage: 'close', entries: [closeEntries[1]] },
    { agent: { session: { id: sid } } },
  )
  assert.equal(fullRes.phase, 'passed', `全过收口未 passed：${fullRes.text}`)
  assert.equal(fullRes.ok, true)
  assert.ok(fullRes.text.includes('关卡：5/5 ✅'), `全过结论不对：${fullRes.text}`)
  assert.ok(fullRes.text.includes('> **关卡**：5/5 ✅'), '返回的最终对齐栏缺 5/5 关卡行')
  assert.ok(fullRes.text.includes('本层目标**：验证关卡工具代笔收口写回目标') || fullRes.text.includes('验证关卡工具代笔收口写回目标'), '返回块不含本层目标')
  const afterTree = internals.loadTree(sid)
  assert.ok(afterTree && afterTree.gate && afterTree.gate.text === '5/5 ✅', '任务树记录未写入 gate')
  const rootNode = afterTree.root
  assert.equal(rootNode.gate && rootNode.gate.text, '5/5 ✅')
  const leftDocs = readdirSync(join(tmpHome, 'gate')).filter((f) => f.endsWith('.md') && f.startsWith(sid))
  assert.equal(leftDocs.length, 0, `全过后本轮关卡文档未清理：${leftDocs.join(',')}`)
  ok('stage=close 全过后回写任务树 gate、返回最终对齐栏整块并自动删文档')

  // 3) 四样实质变更自动清掉旧 gate
  internals.applyAlign(sid, {
    goal: '验证关卡工具代笔收口写回目标（修订）',
    points: '原则一',
    hard: '硬需求一',
    soft: '软需求一',
    force: true,
    why: '测试四样变更清关卡',
  }, 'agent', tmpHome)
  const changedTree = internals.loadTree(sid)
  assert.equal(changedTree.gate, undefined, '四样变更后旧 rec.gate 未清')
  assert.equal(changedTree.root.gate, undefined, '四样变更后节点 gate 未清')
  ok('四样有实质变更时旧关卡结论自动失效清除')

  // 4) clean 免模板
  const cleanRes = await gateTool.execute({ clean: true }, { agent: { session: { id: sid } } })
  assert.equal(cleanRes.ok, true, `clean 失败：${cleanRes.text}`)
  ok('clean=true 不传 template 也能清理本会话关卡文件')

  // 5) 用户目录同名模板局部覆盖（只写要改的字段，节表继承随包）
  mkdirSync(join(tmpOverride, 'gate', 'templates'), { recursive: true })
  writeFileSync(join(tmpOverride, 'gate', 'templates', 'evolution.json'), JSON.stringify({ minChars: 40 }), 'utf8')
  const env2 = { ...process.env, DSH_HOME: tmpOverride }
  const dump = spawnSync(process.execPath, [join(root, 'assets', 'gate-check.mjs'), '--template', 'evolution', '--dump-template'], { encoding: 'utf8', env: env2 })
  assert.equal(dump.status, 0, `dump-template 失败：${dump.stderr}`)
  const merged = JSON.parse(dump.stdout)
  assert.equal(merged.minChars, 40)
  assert.equal(merged.sections.length, 5)
  ok('用户模板同名局部覆盖生效且保留随包节表')

  console.log('\ngate flow tests ok')
} finally {
  for (const dir of [tmpHome, tmpOverride]) {
    if (dir.startsWith(tmpdir()) && /evolve-gate-(flow|override)-/.test(dir)) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}
