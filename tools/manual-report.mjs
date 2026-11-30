// 手动补一份日报（正常情况下桥每晚自己写，这个只是补漏/重做用）
// 用法：node tools\manual-report.mjs [2026-11-01]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'))
const owner = String(cfg.policy.owner)

const d = new Date()
const pad = n => String(n).padStart(2, '0')
const day = process.argv[2] || `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

// ---- 聊天统计（和 bridge 里 readDayStats 一致）
const chatFile = path.join(ROOT, 'logs', `chat-${day}.log`)
let lines = []
try {
  lines = fs.readFileSync(chatFile, 'utf8').split('\n').filter(l => l.trim() !== '')
} catch {
  console.log('没有当天的聊天日志', chatFile)
  process.exit(1)
}
let incoming = 0
let outgoing = 0
for (const line of lines) {
  if (line.includes(' ← ')) incoming++
  else if (line.includes(' → ')) outgoing++
}
const relevant = lines.filter(line =>
  line.includes(' → ') || line.includes(`← ${owner}:`) || line.includes(`/${owner}:`))
const transcript = relevant.slice(-80).join('\n').slice(-4000)

// ---- 空间动态
let feeds = []
try {
  const res = await fetch(`${cfg.onebot.apiBase}/get_qzone_feeds`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ page_num: 1, count: 20 }),
  })
  const body = await res.json()
  const cutoff = Date.now() - 24 * 3600_000
  const self = new Set(cfg.onebot.selfIds.map(String))
  for (const f of body?.data?.feeds ?? []) {
    const text = String(f?.content ?? '').trim()
    if (text === '') continue
    if (self.has(String(f.uin))) continue
    const at = Number(f.time) * 1000
    if (!Number.isFinite(at) || at < cutoff) continue
    const t = new Date(at)
    feeds.push({
      name: f.nickname || String(f.uin),
      at: `${t.getMonth() + 1}/${t.getDate()} ${pad(t.getHours())}:${pad(t.getMinutes())}`,
      text: text.slice(0, 120),
    })
    if (feeds.length >= 10) break
  }
} catch (error) {
  console.log('空间动态拉取失败', error.message)
}
console.log(`动态 ${feeds.length} 条`, feeds.map(f => `${f.name}:${f.text.slice(0, 20)}`).join(' | '))

const prompt = [
  '【内部任务。不要回复任何人。给爸写一份今天的日报，只输出正文。】',
  `今天是 ${day}，你们一共聊了 ${lines.length} 条（他 ${incoming}，你 ${outgoing}）。`,
  '',
  '按下面四个小节写，每个小节标题单独一行，用【】包起来：',
  '',
  '【今天】',
  '他今天说了什么、干了什么、情绪怎么样。三四段，按时间顺序。只写事实和他说过的话，不写你的心理活动。',
  '',
  '【我的判断】',
  '你怎么看他今天的状态：他在瞒什么、哪句话不对劲、接下来可能怎样。写判断，别复述。',
  '',
  '【空间里】',
  '今天空间里别人发的动态，你怎么看。没有就写「今天空间没什么动静」。',
  '',
  '【想对他说的】',
  '一句，不带修饰。',
  '',
  '空间动态：',
  feeds.length === 0 ? '（今天没有）' : feeds.map(f => `- ${f.name}（${f.at}）：${f.text}`).join('\n'),
  '',
  '聊天记录：',
  transcript,
].join('\n')

// ---- 跑 dsh（stdout 用文件 fd，管道会被沙箱掐）
const env = {}
for (const [k, v] of Object.entries(process.env)) {
  if (k === 'DSH_HOME' || k.startsWith('DSH_')) continue
  env[k] = v
}
env.DSH_HOME = cfg.dsh.home
env.PATHEXT = '.COM;.EXE;.BAT;.CMD;.PS1'
env.NO_COLOR = '1'
env.FORCE_COLOR = '0'
try {
  const text = fs.readFileSync(path.join(cfg.dsh.home, '.credentials.yaml'), 'utf8')
  let inRefs = false
  for (const raw of text.split('\n')) {
    if (/^refs:\s*$/.test(raw)) { inRefs = true; continue }
    if (!inRefs) continue
    if (raw.trim() === '') continue
    if (/^\S/.test(raw)) break
    const m = /^\s+([A-Za-z0-9_]+):\s*(.+)$/.exec(raw)
    if (m && !env[m[1]]) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
  }
} catch { /* 没凭据就交给 dsh 自己 */ }

const runDir = path.join(ROOT, 'state', 'runs', `manual-${Date.now()}`)
fs.mkdirSync(runDir, { recursive: true })
const outPath = path.join(runDir, 'stdout.jsonl')
const errPath = path.join(runDir, 'stderr.log')
const outFd = fs.openSync(outPath, 'w')
const errFd = fs.openSync(errPath, 'w')
const child = spawn(cfg.dsh.node, [cfg.dsh.bin, '--profile', cfg.dsh.profile, '--json', prompt], {
  cwd: cfg.dsh.cwd, env, windowsHide: true, stdio: ['ignore', outFd, errFd],
})
fs.closeSync(outFd)
fs.closeSync(errFd)
const code = await new Promise(resolve => {
  child.on('error', error => { console.log('spawn err', error.message); resolve(-1) })
  child.on('close', resolve)
})
console.log('dsh exit', code)

const events = fs.readFileSync(outPath, 'utf8').split('\n').filter(Boolean)
  .map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
const final = events.filter(e => e.type === 'final').map(e => e.text).join('').trim()
  || events.filter(e => e.type === 'text').map(e => e.text).join('').trim()
if (final === '') {
  console.log('没有拿到正文，stderr：', fs.readFileSync(errPath, 'utf8').slice(-1500))
  process.exit(1)
}

// ---- 拆小节
const sections = []
let current = null
for (const raw of final.split('\n')) {
  const line = raw.trim()
  const mark = /^[\[【]\s*(.+?)\s*[\]】]$/.exec(line)
  if (mark) { current = { heading: mark[1], lines: [] }; sections.push(current); continue }
  if (current) current.lines.push(raw)
  else if (line !== '') { current = { heading: '今天', lines: [raw] }; sections.push(current) }
}
const cleaned = sections.map(s => ({ heading: s.heading, body: s.lines.join('\n').trim() })).filter(s => s.body !== '')

const payload = {
  date: day,
  title: `${day} 日报`,
  sections: cleaned,
  feeds,
  stats: { total: lines.length, in: incoming, out: outgoing },
  affection: (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'state', 'affection.json'), 'utf8')).value } catch { return '?' } })(),
  generatedAt: new Date().toISOString(),
}
const jsonPath = path.join(ROOT, 'state', `report-${day}.json`)
fs.writeFileSync(jsonPath, JSON.stringify(payload, null, 2), 'utf8')

const docxPath = path.join(cfg.report.dir, `${day}.docx`)
fs.mkdirSync(cfg.report.dir, { recursive: true })
const py = spawn(cfg.report.python, [cfg.report.script, '--in', jsonPath, '--out', docxPath], {
  stdio: 'ignore', windowsHide: true,
})
await new Promise(resolve => py.on('close', resolve))
console.log('DOCX', docxPath, fs.existsSync(docxPath))
console.log('--- sections ---')
for (const s of cleaned) console.log(`【${s.heading}】\n${s.body}\n`)

