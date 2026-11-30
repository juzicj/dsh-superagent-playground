#!/usr/bin/env node
/**
 * 每日健康哨兵（只读）
 *
 * 2026-11-07 建。动机是当天四次事故全是"事后才发现"：
 *   · OCR 的 python 环境坏了一整天，日志写"没认到字"，看着正常
 *   · 300 条语音缓存躺在盘上，被内存闸门挡着一条也用不上
 *   · 一条消息处理时 ReferenceError，用户侧只看到"她不回我"
 *   · 夜间链某步挂了，后面全跳过
 *
 * 这个脚本只算数、只打印，不改任何东西。
 * 退出码：0 = 全绿；1 = 有需要人看的东西。
 *
 * 用法：node tools/health-report.mjs [日期 YYYY-MM-DD]
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LOGS = path.join(ROOT, 'logs')
const STATE = path.join(ROOT, 'state')

const pad = n => String(n).padStart(2, '0')
const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

const argDay = process.argv[2] && /^\d{4}-\d{2}-\d{2}$/.test(process.argv[2]) ? process.argv[2] : ''
// 2026-11-07：默认看昨天——08:00 跑的时候，昨晚的仪式/对话都在昨天的日志里；今天的日志才几行。
const yday = new Date(Date.now() - 86_400_000)
const DAY = argDay || dayKey(yday)

function read(file) {
  try { return fs.readFileSync(file, 'utf8') } catch { return '' }
}

const bridgeLog = read(path.join(LOGS, `bridge-${DAY}.log`))
const chatLog = read(path.join(LOGS, `chat-${DAY}.log`))
const lines = bridgeLog.split(/\r?\n/).filter(Boolean)

// 2026-11-20：白名单里"还不是好友"的号（config.policy.unreachable）本来就发不出去，
// 桥已经不再往它们那儿群发晚安/拍一拍了；历史日志里那些 rich media / 请先加好友
// 也不该算成"发送故障"——否则每天固定两条，哨兵替一个收不到的号报警。
const cfgJson = (() => {
  try { return JSON.parse(read(path.join(ROOT, 'config.json')).replace(/^\uFEFF/, '')) } catch { return {} }
})()
const unreachableIds = (cfgJson.policy?.unreachable ?? []).map(String)
const fromUnreachable = l => unreachableIds.some(uid => l.includes(uid))

const count = re => lines.reduce((n, l) => (re.test(l) ? n + 1 : n), 0)
const alerts = []
const okLines = []

// ---- 1) 桥进程与端口 ----
let health = null
try {
  const r = await fetch('http://127.0.0.1:15500/health', { signal: AbortSignal.timeout(4000) })
  health = await r.json()
} catch { health = null }
if (health?.ok) {
  okLines.push(`桥现在在听：uptime ${Math.round((health.uptime ?? 0) / 60)} 分钟，running=${health.running ?? '?'}`)
} else {
  alerts.push('桥 /health 取不到或 ok=false —— 先看守护日志和 pid')
}

// ---- 2) 错误量 ----
const errN = count(/\] ERR /)
const warnN = count(/\] WARN /)
// 2026-11-14 修：原来把「空间动态刷新失败：fetch failed」也算成发送失败，
// 一天能误报 33 条。这里只认真发消息失败的，读取类、合成类、已知非好友都排除。
const READ_ONLY = /空间动态|拍一拍|刷新|拉取|读取/
const KNOWN_NOISE = /发语音失败|请先添加对方为好友/
const SEND_FAIL = /send_private_msg 失败|send_group_msg 失败|发送失败|rich media/
const warnSend = lines.filter(l => SEND_FAIL.test(l) && !READ_ONLY.test(l) && !KNOWN_NOISE.test(l) && !fromUnreachable(l)).length
if (warnSend >= 2) alerts.push('发送类失败 ' + warnSend + ' 条（消息可能真没发出去，翻 WARN 明细）')
const nonFriend = lines.filter(l => /请先添加对方为好友/.test(l)).length
if (nonFriend >= 1) okLines.push(`已知：非好友发不出去 ${nonFriend} 条（老问题，不算异常）`)
okLines.push(`日志：${lines.length} 行，ERR ${errN}，WARN ${warnN}`)

// ---- 3) 语音：缓存能不能用 ----
const voiceHit = count(/VOICE 命中缓存/)
const voiceSkip = count(/VOICE 跳过合成/)
okLines.push(`语音：命中缓存 ${voiceHit} 次，因内存跳过 ${voiceSkip} 次`)
if (voiceHit === 0 && voiceSkip > 0) {
  alerts.push(`语音一次缓存都没命中，却跳过了 ${voiceSkip} 次 —— 缓存查找/闸门顺序或缓存路径坏了`)
}

// ---- 4) OCR：真认出字没有 ----
const ocrOk = count(/OCR 认到字/)
const ocrFail = count(/OCR 失败/)
const ocrTried = count(/OCR 表情/)
okLines.push(`OCR：尝试 ${ocrTried} 批，认出字 ${ocrOk} 次${ocrFail > 0 ? `，报错 ${ocrFail} 次` : ''}`)
if (ocrFail > 0) alerts.push(`OCR 报错 ${ocrFail} 次 —— python 环境或依赖可能又坏了（跑 check.mjs --probe 确认）`)
if (ocrTried >= 3 && ocrOk === 0) alerts.push('OCR 试了 ' + ocrTried + ' 批、一次字都没认出来 —— 可能是环境坏了，跑 check.mjs --probe 确认')

// ---- 5) 模型调用失败率 ----
const runs = count(/\] RUN /)
const doneOk = count(/\] DONE code=0/)
// 2026-11-08：RUN 与 DONE 各数各的，跨轮跨天会串档（出现过 14 轮完成 15 次）。
// 完成数比轮数多，说明统计口径有问题，直接报异常。
const dshFail = count(/dsh 退出码 (?!0)/)
const failRate = runs > 0 ? dshFail / runs : 0
okLines.push(`模型：${runs} 轮，正常完成 ${doneOk}，失败 ${dshFail}（${(failRate * 100).toFixed(0)}%）`)
if (doneOk > runs + 2 && runs > 0) alerts.push('模型统计不自洽：' + runs + ' 轮却有 ' + doneOk + ' 次完成（跨天串档）')
if (failRate > 0.15 && runs >= 5) {
  alerts.push(`模型失败率 ${(failRate * 100).toFixed(0)}% —— 查 AUTH（key 失效）或服务端 500`)
}

// ---- 6) 收→回覆盖率（只算 5 分钟内）----
const events = []
for (const l of chatLog.split(/\r?\n/)) {
  const m = l.match(/^\[(\d{2}):(\d{2}):(\d{2})\] (←|→) ([^:]+):/)
  if (m) events.push({ t: +m[1] * 3600 + +m[2] * 60 + +m[3], dir: m[4], who: m[5].trim() })
}
let incoming = 0
let replied = 0
for (let i = 0; i < events.length; i++) {
  if (events[i].dir !== '←') continue
  incoming++
  for (let j = i + 1; j < events.length; j++) {
    if (events[j].t - events[i].t > 300) break
    if (events[j].dir === '→' && events[j].who === events[i].who) { replied++; break }
  }
}
const cover = incoming > 0 ? replied / incoming : 1
okLines.push(`回复：收到 ${incoming} 条，5 分钟内回了 ${replied} 条（${(cover * 100).toFixed(0)}%）`)
if (incoming >= 5 && cover < 0.7) {
  alerts.push(`回复覆盖率只有 ${(cover * 100).toFixed(0)}% —— 有消息被吞，翻 ERR 找"消息处理异常"`)
}

// ---- 7) 夜间仪式：哪步挂了 ----
// 2026-11-07：不再猜"函数名"，用日志里真实存在的标签（实测：NIGHT/DAILY/REPORT/MEMOIR/GROWTH/SELFREVIEW/HEART/LIFE/GOAL/TRAIN/PRUNE/PERSON/GOODNIGHT）
const nightLines = lines.filter(l => {
  const m = l.match(/^\[([^\]]+)\]/)
  if (!m) return false
  const d = new Date(m[1])
  if (Number.isNaN(d.getTime())) return false
  const h = d.getHours()
  return h >= 23 || h <= 4
})
const nightLog = nightLines.join("\n")
const coreMarkers = [["日记", "NIGHT"], ["摘要", "DAILY"], ["日报", "REPORT"], ["回忆录", "MEMOIR"], ["晚安", "GOODNIGHT"]]
const present = coreMarkers.filter(([, tag]) => new RegExp(`\\] ${tag} `).test(nightLog))
const nightFail = [...new Set(nightLines.filter(l => /ERR  夜间步骤 /.test(l)).map(l => (l.match(/夜间步骤 (\w+)/) ?? [])[1]).filter(Boolean))]
okLines.push(`夜间仪式：核心 ${present.length}/${coreMarkers.length} 步有日志（${present.map(p => p[0]).join("、") || "无"}）`)
if (DAY === dayKey() && new Date().getHours() < 23) okLines.push("  （今晚 23:50 的仪式还没到，所以日记/日报/晚安这一步缺是正常的）")
if (nightFail.length > 0) alerts.push(`夜间仪式有 ${nightFail.length} 步失败：${nightFail.join("、")}`)
const isToday = DAY === dayKey()
const beforeRitual = isToday && new Date().getHours() < 23
if (!beforeRitual && present.length < coreMarkers.length && lines.length > 50) alerts.push('夜间仪式只跑到 ' + present.length + '/' + coreMarkers.length + ' 步（缺：' + coreMarkers.filter(([, tag]) => !(new RegExp('\\\\] ' + tag + ' ')).test(nightLog)).map(([n]) => n).join('、') + '）')

// ---- 8) 内存 ----
const freeMB = Math.round(os.freemem() / 1024 / 1024)
okLines.push(`内存：可用 ${freeMB}MB / 共 ${Math.round(os.totalmem() / 1024 / 1024)}MB`)
if (freeMB < 600) alerts.push(`可用内存只剩 ${freeMB}MB —— 语音会跳过合成`)

// ---- 9) 状态文件完整性 ----
let badJson = 0
for (const f of fs.existsSync(STATE) ? fs.readdirSync(STATE).filter(f => f.endsWith('.json')) : []) {
  try { JSON.parse(fs.readFileSync(path.join(STATE, f), 'utf8').replace(/^\uFEFF/, '')) } catch { badJson++ }
}
okLines.push(`状态文件：${fs.existsSync(STATE) ? fs.readdirSync(STATE).filter(f => f.endsWith('.json')).length : 0} 个，坏 ${badJson} 个`)
if (badJson > 0) alerts.push(`state 里有 ${badJson} 个 JSON 坏了 —— 她的记忆可能受损`)

// ---- 输出 ----
console.log(`=== 健康哨兵 ${DAY} ===`)
for (const l of okLines) console.log('  ✓ ' + l)
if (alerts.length === 0) {
  console.log('结论：全绿')
  process.exit(0)
}
console.log('=== 需要人看 ===')
for (const a of alerts) console.log('  ✘ ' + a)
console.log(`结论：${alerts.length} 项异常`)
process.exit(1)
