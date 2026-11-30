// tools/panel.mjs —— ESP32-C3 按键面板的接收端
//
// C3 那边（MicroPython）按键后 HTTP POST 过来，这边转成对她的动作：
//   POST /button  {"btn":1,"event":"short"}   → 她在 QQ 上主动找他
//   POST /button  {"btn":1,"event":"long"}    → 让他点一首歌（走 /say，带上想唱歌的暗示）
//   GET  /ping                                → 面板自检用
import http from 'node:http'
import net from 'node:net'
import dgram from 'node:dgram'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.PANEL_PORT || 15510)
const BRIDGE = 'http://127.0.0.1:15500'
const OWNER = '1000000010'

// ── 电脑状态（给副屏的 SYS 页用）──
let _prevCpu = os.cpus().map(c => c.times)

// 要盯的服务端口
const PORTS = [8989, 8990, 15500, 15510, 10097, 10098]

function checkPort(p, timeout = 400) {
  return new Promise(resolve => {
    const s = net.connect({ host: '127.0.0.1', port: p })
    let settled = false
    const done = ok => {
      if (settled) return
      settled = true
      try { s.destroy() } catch {}
      resolve(ok)
    }
    s.setTimeout(timeout, () => done(false))
    s.on('connect', () => done(true))
    s.on('error', () => done(false))
  })
}

function cpuPercent() {
  const cur = os.cpus().map(c => c.times)
  let idle = 0
  let total = 0
  for (let i = 0; i < cur.length; i++) {
    const a = _prevCpu[i]
    const b = cur[i]
    idle += b.idle - a.idle
    total += (b.user + b.nice + b.sys + b.idle + b.irq) - (a.user + a.nice + a.sys + a.idle + a.irq)
  }
  _prevCpu = cur
  return total > 0 ? Math.round(100 * (1 - idle / total)) : 0
}

// 2026-11-23：给 C3 的命令信箱。语音端识别到"关灯/开灯/换色"就往这塞一条，
// C3 每秒来取一次——它是纯客户端，开不了端口，只能轮询。
const CMDS = []

const HINTS = {
  '1:short': '他刚按了桌上那个按钮，想叫你一声',
  '1:long': '他按着按钮不撒手，摆明了想听你唱一首',
  '2:short': '他按了另一个键，估计是有点烦，想找人说话',
  '1:timer': '他的番茄钟到点了，该歇一会儿了，提醒他一下',
  '1:double': '他双击了按钮，想开个番茄钟',
  // 2026-11-22：副屏接了 HC-SR501，有人走近就发这个。
  '1:approach': '他走到桌边来了（副屏上的人体感应），主动跟他搭一句，别问"在吗"',
}


// ── 天气（wttr.in，免注册），缓存 10 分钟 ──
let _wx = { at: 0, data: null }

async function getWeather() {
  const now = Date.now()
  if (_wx.data && now - _wx.at < 10 * 60 * 1000) return _wx.data
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 6000)
  try {
    const r = await fetch('https://wttr.in/?format=j1', { signal: ctrl.signal })
    const j = await r.json()
    const c = j.current_condition[0]
    const data = {
      temp: Number(c.temp_C),
      code: String(c.weatherCode),
      desc: (c.weatherDesc && c.weatherDesc[0] && c.weatherDesc[0].value) || '',
    }
    _wx = { at: now, data }
    return data
  } catch {
    return _wx.data
  } finally {
    clearTimeout(timer)
  }
}
const log = (...a) => console.log(new Date().toISOString(), ...a)

async function askSay(hint) {
  const res = await fetch(`${BRIDGE}/say`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ to: OWNER, hint }),
  })
  const text = await res.text()
  return { status: res.status, text }
}

const server = http.createServer((req, res) => {
  const json = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(obj))
  }

  if (req.method === 'GET' && (req.url === '/ping' || req.url === '/')) {
    json(200, { ok: true, service: 'panel', port: PORT })
    return
  }

  // 电脑状态：CPU / 内存 / 开机时长
  if (req.method === 'GET' && req.url.startsWith('/sys')) {
    const total = os.totalmem()
    const free = os.freemem()
    json(200, {
      ok: true,
      cpu: cpuPercent(),
      mem: Math.round(100 * (1 - free / total)),
      uptime: Math.round(os.uptime() / 60),
    })
    return
  }



  // 天气
  if (req.method === 'GET' && req.url.startsWith('/weather')) {
    getWeather()
      .then(w => json(200, w ? { ok: true, ...w } : { ok: false }))
      .catch(() => json(500, { ok: false }))
    return
  }
  // 时间兜底：NTP 被墙的时候，设备拿电脑的时间
  if (req.method === 'GET' && req.url.startsWith('/time')) {
    const d = new Date()
    json(200, {
      ok: true,
      y: d.getFullYear(), mo: d.getMonth() + 1, day: d.getDate(),
      h: d.getHours(), mi: d.getMinutes(), s: d.getSeconds(),
    })
    return
  }
  // 今天的对话条数
  if (req.method === 'GET' && req.url.startsWith('/stats')) {
    const d = new Date()
    const pad = n => String(n).padStart(2, '0')
    const file = path.join(ROOT, 'logs', `chat-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.log`)
    let today = 0
    try {
      today = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim()).length
    } catch {}
    json(200, { ok: true, today })
    return
  }
  // 服务健康：六个关键端口活着没有
  if (req.method === 'GET' && req.url.startsWith('/health')) {
    Promise.all(PORTS.map(p => checkPort(p)))
      .then(list => {
        const out = {}
        PORTS.forEach((p, i) => { out[p] = list[i] })
        json(200, { ok: true, services: out })
      })
      .catch(() => json(500, { ok: false }))
    return
  }

  // 2026-11-23：C3 每 60 秒报一次温湿度，写进 state/env.json，
  // 桥那边读它，她 QQ 上就知道他屋里几度、多潮。
  if (req.method === 'POST' && req.url.startsWith('/env')) {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', c => { body += c; if (body.length > 1024) req.destroy() })
    req.on('end', () => {
      let data = {}
      try { data = JSON.parse(body || '{}') } catch {}
      const t = Number(data.t)
      const h = Number(data.h)
      if (!Number.isFinite(t)) { json(400, { ok: false, error: 'bad t' }); return }
      try {
        fs.writeFileSync(path.join(ROOT, 'state', 'env.json'),
          JSON.stringify({ ts: Date.now(), t, h: Number.isFinite(h) ? h : null }))
      } catch (error) { log('写 env 失败', error.message) }
      json(200, { ok: true })
    })
    return
  }

  // 命令信箱：POST 塞一条，GET 取走一条（取完就没了）
  if (req.method === 'POST' && req.url.startsWith('/cmd')) {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', c => { body += c; if (body.length > 2048) req.destroy() })
    req.on('end', () => {
      let data = {}
      try { data = JSON.parse(body || '{}') } catch {}
      const cmd = String(data.cmd || '').trim()
      if (!cmd) { json(400, { ok: false, error: 'no command' }); return }
      if (CMDS.length >= 8) CMDS.shift()
      CMDS.push(cmd)
      log('命令入队', cmd, '待取', CMDS.length)
      json(200, { ok: true, queued: CMDS.length })
    })
    return
  }
  if (req.method === 'GET' && req.url.startsWith('/cmd')) {
    json(200, { ok: true, cmd: CMDS.shift() || '' })
    return
  }

  if (req.method === 'POST' && req.url.startsWith('/button')) {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', c => { body += c; if (body.length > 4096) req.destroy() })
    req.on('end', () => {
      let data = {}
      try { data = JSON.parse(body || '{}') } catch {}
      const btn = Number(data.btn || 1)
      const event = String(data.event || 'short')
      const key = `${btn}:${event}`
      const hint = HINTS[key] || HINTS['1:short']
      log('按键', key, '→', hint)
      // 2026-11-23：他走到副屏前时记一笔，语音端（10097）会读这个文件，
      // 这样她在板子上说话时知道"人就在跟前"，而不是凭空猜。
      if (event === 'approach') {
        try {
          fs.writeFileSync(path.join(ROOT, 'state', 'presence.json'),
            JSON.stringify({ ts: Date.now(), iso: new Date().toISOString() }))
        } catch (error) { log('写 presence 失败', error.message) }
      }
      // 先回 200，别让设备等 LLM 生成（那要好几秒，设备会超时）
      json(200, { ok: true, key, accepted: true })
      // 后台慢慢处理
      askSay(hint)
        .then(out => log('桥回应', out.status, String(out.text).slice(0, 80)))
        .catch(error => log('出错', error.message))
    })
    return
  }

  json(404, { ok: false, error: 'not found' })
})

// ── 自动发现（2026-11-23）──
//
// 为什么要这个：C3 里把电脑 IP 写死在 config.py 的 HOST，可手机热点一换
// （换热点后网段会变），设备就全瞎，得改代码重烧两次。
//
// 开一个 UDP 15511，干两件事：
//   1) 设备广播 "DAFEIYU?" 过来 → 我们回一声，设备把**回复包的源地址**当电脑 IP。
//      不用我们去猜本机哪个网卡——操作系统自然会用对的那条路由。
//   2) 每 20 秒主动朝 255.255.255.255 播一声 "DAFEIYU!"。
//      万一 Windows 防火墙挡了入站 UDP（node.exe 的规则主要是 TCP 的），
//      设备靠听这个播报也能学到地址，出站默认是放行的。
const DISCO_PORT = Number(process.env.PANEL_DISCO_PORT || 15511)
const DISCO_ASK = 'DAFEIYU?'
const DISCO_HERE = 'DAFEIYU!'
const ANNOUNCE_MS = 20000

function lanIps() {
  const out = []
  const ifs = os.networkInterfaces()
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) {
      if (a.family !== 'IPv4' || a.internal) continue
      if (a.address.startsWith('169.254.')) continue          // 链路本地，设备够不着
      const o = a.address.split('.').map(Number)
      if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) continue // Tailscale / CGNAT
      out.push(a.address)
    }
  }
  // 家用 / 热点网段排前面，设备按顺序探活，第一个通的就用
  const rank = ip => (ip.startsWith('192.168.') ? 0
    : ip.startsWith('10.') ? 1
      : ip.startsWith('172.') ? 2 : 3)
  return out.sort((x, y) => rank(x) - rank(y))
}

// 回包要带候选地址：这台电脑有 Tailscale、WSL、Npcap 好几个网卡，
// 光看"包的源地址"经常是错的那张（本地实测拿到了 169.254.17.226）。
// 所以把能用的地址全列出来，设备自己挨个 HTTP 探活挑一个。
function payload() {
  return Buffer.from(`${DISCO_HERE} ${PORT} ${lanIps().join(',') || '-'}`)
}

function announce() {
  let s = null
  try {
    s = dgram.createSocket('udp4')
    s.on('error', () => {})
    s.bind(() => {
      try {
        s.setBroadcast(true)
        s.send(payload(), DISCO_PORT, '255.255.255.255',
          () => { try { s.close() } catch {} })
      } catch {
        try { s.close() } catch {}
      }
    })
  } catch {
    try { s && s.close() } catch {}
  }
}

try {
  const disco = dgram.createSocket({ type: 'udp4', reuseAddr: true })
  disco.on('error', e => log('自动发现出错', e.message))
  disco.on('message', (msg, rinfo) => {
    if (msg.toString('utf8').trim() !== DISCO_ASK) return
    disco.send(payload(), rinfo.port, rinfo.address, err => {
      if (!err) log('自动发现：回应了', rinfo.address)
    })
  })
  disco.bind(DISCO_PORT, () => {
    try { disco.setBroadcast(true) } catch {}
    log(`自动发现已就绪：UDP ${DISCO_PORT}，本机地址 ${lanIps().join(' / ') || '?'}`)
    announce()
  })
  setInterval(announce, ANNOUNCE_MS).unref?.()
} catch (e) {
  log('自动发现没起来', e.message)
}

server.listen(PORT, '0.0.0.0', () => log(`按键面板接收端已启动：:${PORT} → 桥 :15500`))
