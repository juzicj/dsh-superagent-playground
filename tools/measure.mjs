// tools/measure.mjs —— 效果测量：她到底有没有变
//
// 2026-11-06 加。动机：往 task 里塞了十几条"你必须…"，但没人知道她听不听。
// 这个脚本只做一件事：**把日志里的行为量化，跟昨天比**。
//
// 用法：
//   node tools/measure.mjs                 # 今天 vs 昨天
//   node tools/measure.mjs 2026-11-05      # 指定某天
//   node tools/measure.mjs 2026-11-05 2026-11-06   # 指定两天对比
//
// 输出：控制台表格 + 写一份 _测量_<日期>.md
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const LOG_DIR = path.join(ROOT, 'logs')

const dayKey = (d = new Date()) => {
  const t = new Date(d.getTime() + 8 * 3600_000)
  return t.toISOString().slice(0, 10)
}

function readIfExists(file) {
  try { return fs.readFileSync(file, 'utf8') } catch { return '' }
}

/** 从聊天日志里拿"她说的话"和"他说的话"。 */
function parseChat(date) {
  const raw = readIfExists(path.join(LOG_DIR, `chat-${date}.log`))
  const lines = raw.split('\n').filter(Boolean)
  const hers = []
  const his = []
  const media = { sticker: 0, voice: 0, image: 0, song: 0 }
  for (const line of lines) {
    const m = line.match(/^\[(\d{2}:\d{2}:\d{2})\]\s*(←|→)\s*([^:]+):\s*([\s\S]*)$/)
    if (!m) continue
    const [, time, dir, who, body] = m
    const said = body.trim()
    if (dir === '←') { his.push({ time, who: who.trim(), said }); continue }
    if (/^\[图\]\s*表情/.test(said)) { media.sticker++; continue }
    if (/^\[语音\]/.test(said)) { media.voice++; continue }
    if (/^\[图\]/.test(said)) { media.image++; continue }
    if (/^\[唱\]/.test(said)) { media.song++; continue }
    hers.push({ time, who: who.trim(), said })
  }
  return { hers, his, media }
}

/** 从桥日志里拿行为埋点。 */
function parseBridge(date) {
  const raw = readIfExists(path.join(LOG_DIR, `bridge-${date}.log`))
  const stats = []
  const intents = []
  const ignores = []
  const selfs = []
  const shapes = []
  for (const line of raw.split('\n')) {
    if (line.includes('STATS tier=')) {
      const tier = (line.match(/tier=(\S+)/) ?? [])[1] ?? ''
      const len = Number((line.match(/正文字数=(\d+)/) ?? [])[1] ?? 0)
      const voice = Number((line.match(/语音=(\d+)/) ?? [])[1] ?? 0)
      const sticker = Number((line.match(/表情=(\d+)/) ?? [])[1] ?? 0)
      const mood = Number((line.match(/mood=([\d.]+)/) ?? [])[1] ?? 0)
      const energy = Number((line.match(/精力=(\d+)/) ?? [])[1] ?? 0)
      const heart = Number((line.match(/心事=(\d+)/) ?? [])[1] ?? 0)
      const shape = (line.match(/shape=(\S+)/) ?? [])[1] ?? '-'
      stats.push({ tier, len, voice, sticker, mood, energy, heart, shape })
      if (shape !== '-') shapes.push(shape)
    } else if (line.includes('INTENT ')) {
      intents.push((line.match(/INTENT (\S+)/) ?? [])[1] ?? '')
    } else if (line.includes('IGNORE reason=')) {
      ignores.push((line.match(/reason=(\S+)/) ?? [])[1] ?? '')
    } else if (line.includes('SELF 自省')) {
      selfs.push(line)
    }
  }
  return { stats, intents, ignores, selfs, shapes }
}

/** 空话检测：她的关心必须具体，这几句是禁的。 */
const EMPTY_TALK = ['注意身体', '要开心', '多喝热水', '早点休息', '加油', '照顾好自己', '注意安全', '保持好心情']

/** 怼人。 */
const VENOM = /废物|蠢|笨|傻|关我|活该|谁让你|管得着|不然呢|少来/

/** 具体关心：带具体物的。 */
const CARE = /吃|饭|面|蛋|睡|水|冷|热|带伞|穿|歇|药|别熬夜|饿/

function analyze(date) {
  const chat = parseChat(date)
  const bridge = parseBridge(date)
  const hers = chat.hers
  const lens = hers.map(h => h.said.length)
  const avgLen = lens.length ? lens.reduce((a, b) => a + b, 0) / lens.length : 0
  const sorted = [...lens].sort((a, b) => a - b)
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0
  const questionRate = hers.length ? hers.filter(h => /[？?]/.test(h.said)).length / hers.length : 0
  const emptyTalk = hers.filter(h => EMPTY_TALK.some(w => h.said.includes(w))).length
  const venom = hers.filter(h => VENOM.test(h.said)).length
  const care = hers.filter(h => CARE.test(h.said)).length
  const longReply = hers.filter(h => h.said.length > 60).length
  const mediaTotal = chat.media.sticker + chat.media.voice + chat.media.image
  const replyRate = chat.his.length + chat.media.sticker + chat.media.voice + chat.media.image + chat.media.song
  // 连发：同一句话在 5 分钟内说了两遍
  let repeats = 0
  for (let i = 1; i < hers.length; i++) {
    if (hers[i].said === hers[i - 1].said && hers[i].who === hers[i - 1].who) repeats++
  }
  return {
    date,
    turns: bridge.stats.length || hers.length,
    textLines: hers.length,
    hisLines: chat.his.length,
    avgLen: Math.round(avgLen * 10) / 10,
    median,
    questionRate: Math.round(questionRate * 100),
    emptyTalk,
    venomRate: hers.length ? Math.round(venom / hers.length * 100) : 0,
    careRate: hers.length ? Math.round(care / hers.length * 100) : 0,
    longRate: hers.length ? Math.round(longReply / hers.length * 100) : 0,
    repeats,
    media: chat.media,
    mediaPerTurn: bridge.stats.length ? Math.round((bridge.stats.reduce((a, s) => a + s.voice + s.sticker, 0) / bridge.stats.length) * 100) / 100 : null,
    intents: bridge.intents,
    ignores: bridge.ignores,
    selfs: bridge.selfs.length,
    shapes: bridge.shapes,
    tiers: bridge.stats.map(s => s.tier),
  }
}

function top(list, n = 5) {
  const m = new Map()
  for (const x of list) if (x) m.set(x, (m.get(x) ?? 0) + 1)
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k}×${v}`).join(' ') || '-'
}

/** 两个日期并排比。 */
function compare(a, b) {
  const rows = [
    ['她说的话（条）', a.textLines, b.textLines],
    ['平均句长（字）', a.avgLen, b.avgLen],
    ['中位句长', a.median, b.median],
    ['反问率 %', a.questionRate, b.questionRate],
    ['空话句数', a.emptyTalk, b.emptyTalk],
    ['怼人率 %', a.venomRate, b.venomRate],
    ['具体关心率 %', a.careRate, b.careRate],
    ['长句率 %（>60字）', a.longRate, b.longRate],
    ['连续重复句数', a.repeats, b.repeats],
    ['表情/语音/图', `${a.media.sticker}/${a.media.voice}/${a.media.image}`, `${b.media.sticker}/${b.media.voice}/${b.media.image}`],
    ['每轮媒体数', a.mediaPerTurn ?? '-', b.mediaPerTurn ?? '-'],
    ['自省次数', a.selfs, b.selfs],
    ['静默次数', a.ignores.length, b.ignores.length],
  ]
  const pad = (s, n) => String(s).padEnd(n)
  const lines = []
  lines.push(`| 指标 | ${a.date} | ${b.date} | 变化 |`)
  lines.push('|---|---:|---:|---|')
  for (const [name, va, vb] of rows) {
    let delta = ''
    if (typeof va === 'number' && typeof vb === 'number') {
      const d = vb - va
      delta = d === 0 ? '持平' : (d > 0 ? `+${Math.round(d * 10) / 10}` : `${Math.round(d * 10) / 10}`)
    }
    lines.push(`| ${name} | ${va} | ${vb} | ${delta} |`)
  }
  lines.push('')
  lines.push(`**意图分布** ${a.date}: ${top(a.intents)} ｜ ${b.date}: ${top(b.intents)}`)
  lines.push('')
  lines.push(`**静默原因** ${a.date}: ${top(a.ignores)} ｜ ${b.date}: ${top(b.ignores)}`)
  lines.push('')
  lines.push(`**回应形态** ${a.date}: ${top(a.shapes)} ｜ ${b.date}: ${top(b.shapes)}`)
  lines.push('')
  lines.push(`**长度档位** ${a.date}: ${top(a.tiers)} ｜ ${b.date}: ${top(b.tiers)}`)
  return lines.join('\n')
}

const args = process.argv.slice(2)
const today = args[0] ?? dayKey()
const yesterday = args[1] ?? dayKey(new Date(new Date(today).getTime() - 86_400_000))

const A = analyze(yesterday)
const B = analyze(today)
const table = compare(A, B)
console.log(`\n=== ${yesterday} → ${today} ===\n`)
console.log(table)

const out = path.join(ROOT, `_测量_${today}.md`)
fs.writeFileSync(out, `# 效果测量 ${yesterday} → ${today}\n\n生成时间：${new Date().toLocaleString('zh-CN')}\n\n${table}\n`, 'utf8')
console.log(`\n已写入 ${out}`)
