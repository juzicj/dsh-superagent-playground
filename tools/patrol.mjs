// tools/patrol.mjs —— 一次巡检的收口脚本
//
// 输出一行状态，供值守时快速确认，不用每次手敲一堆查询。
//   node tools/patrol.mjs
// 退出码：0 = 一切正常；1 = 有值得看一眼的地方（桥/OneBot 不通、有 ERR、端口缺）
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { rootFromModule } from '../lib/project-paths.mjs'

const ROOT = rootFromModule(import.meta.url, 1)
const DAY = new Date().toLocaleDateString('sv-SE') // YYYY-MM-DD（本地时区）

function tail(file, n = 40) {
  try {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8')
    const lines = text.split(/\r?\n/).filter(Boolean)
    return lines.slice(-n)
  } catch {
    return []
  }
}

function count(file, needle) {
  try {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8')
    return text.split(/\r?\n/).filter(l => l.includes(needle)).length
  } catch {
    return -1
  }
}

function portUp(port) {
  return new Promise(resolve => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => {
      sock.destroy()
      resolve(true)
    })
    sock.on('error', () => resolve(false))
    sock.setTimeout(1200, () => {
      sock.destroy()
      resolve(false)
    })
  })
}

async function httpJson(url, body) {
  try {
    const res = await fetch(url, body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) }
      : { signal: AbortSignal.timeout(5000) })
    return await res.json()
  } catch {
    return null
  }
}

const heartbeat = tail('logs/keepalive.log', 1)[0] || '（没有心跳日志）'
const err = count(`logs/bridge-${DAY}.log`, 'ERR ')
const chat = count(`logs/chat-${DAY}.log`, ':')

const [bridge, onebot] = await Promise.all([
  httpJson('http://127.0.0.1:15500/health'),
  httpJson('http://127.0.0.1:3000/get_login_info', {}),
])

const voicePorts = [8081, 8989, 8990, 10096, 10097, 10098]
const voiceDown = []
for (const p of voicePorts) {
  if (!(await portUp(p))) voiceDown.push(p)
}

const mem = process.getBuiltinModule
  ? null
  : null
let freeMB = null
try {
  const os = await import('node:os')
  freeMB = Math.round(os.freemem() / 1048576)
} catch {}

// 心跳行形如「[2026/11/18 17:00:17] 心跳 桥=在 OneBot=在」，把方括号拆成「17:00:17 心跳…」
const hb = (() => {
  const m = heartbeat.match(/^\[[^\]]*?(\d{2}:\d{2}:\d{2})\]\s*(.*)$/)
  return m ? `${m[1]} ${m[2]}` : heartbeat
})()
const okBridge = Boolean(bridge?.ok)
const okOnebot = Boolean(onebot?.data?.nickname)
const bad = !okBridge || !okOnebot || err > 0 || voiceDown.length > 0

const parts = [
  hb,
  `桥=${okBridge ? '在' : '挂'}`,
  `OneBot=${okOnebot ? onebot.data.nickname : '断'}`,
  `今日ERR=${err < 0 ? '?' : err}`,
  `聊天=${chat < 0 ? 0 : chat}`,
  `语音栈=${voicePorts.length - voiceDown.length}/${voicePorts.length}${voiceDown.length ? `(缺${voiceDown.join(',')})` : ''}`,
]
if (freeMB !== null) parts.push(`内存=${freeMB}MB`)

console.log(parts.join(' ｜ '))
process.exitCode = bad ? 1 : 0
