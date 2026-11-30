// _esp32server/llm_proxy/emoji_ws_proxy.mjs
//
// 给 ESP32 补上「情绪表情」：设备的固件其实支持 {"type":"llm","emotion":"happy"}，
// 但小智服务端从来不发。这层代理站在设备和服务端中间：
//
//   设备 → 8989(本代理) → 8990(小智服务)
//
// - HTTP 的 OTA 请求转发给 8990，并把返回 JSON 里的 websocket 地址改回 8989
// - WebSocket 双向透传（不改设备任何配置）
// - 服务端每次下发 tts sentence_start，就先给设备补一帧 llm/emotion
//
// 用法：node emoji_ws_proxy.mjs [监听端口] [上游端口]
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { isAbsolutePath, resolveFromRoot, rootFromModule } from '../../lib/project-paths.mjs'

const ROOT = rootFromModule(import.meta.url, 2)
const require = createRequire(import.meta.url)
function loadWs() {
  const override = process.env.QQBOT_WS_MODULE
  const candidates = []
  if (override) candidates.push(isAbsolutePath(override) ? override : resolveFromRoot(ROOT, override))
  candidates.push(resolveFromRoot(ROOT, 'dsh/node_modules/ws'))
  let lastErr
  for (const c of candidates) {
    try { return require(c) } catch (e) { lastErr = e }
  }
  try { return require('ws') } catch (e) { lastErr = e }
  throw new Error('找不到 ws 模块。请在 dsh/node_modules 安装 ws，或设置 QQBOT_WS_MODULE 为绝对/相对路径' + (lastErr ? '：' + lastErr.message : ''))
}
const { WebSocket, WebSocketServer } = loadWs()

// 调试用：这个文件里写一个表情名，就强制用它（不写/删掉就按关键词判）
const FORCE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'state', 'emoji_force.txt')

function forcedEmotion() {
  try {
    const v = fs.readFileSync(FORCE_FILE, 'utf8').trim()
    return v && EMOTIONS.includes(v) ? v : null
  } catch {
    return null
  }
}

const LISTEN_PORT = Number(process.argv[2] || 8989)
const UPSTREAM_PORT = Number(process.argv[3] || 8990)
const UPSTREAM_HOST = '127.0.0.1'

const EMOTIONS = ['neutral', 'happy', 'laughing', 'funny', 'sad', 'angry', 'crying', 'loving',
  'embarrassed', 'surprised', 'shocked', 'thinking', 'winking', 'cool', 'relaxed',
  'delicious', 'kissy', 'confident', 'sleepy', 'silly', 'confused']

// 关键词 → 表情。先粗后细，命中就返回。
// 她那套毒舌口吻的常用词基本都收进来了，宁可判错也别永远一张 neutral。
const RULES = [
  [/生气|烦死|有病|滚|闭嘴|凭什么|讨厌你|欠揍|少来这套|你说什么呢/, 'angry'],
  [/委屈|难过|难受|想哭|哭了|好惨|惨死|憋屈|心疼/, 'crying'],
  [/困|睡了|晚安|不说了|累|歇会儿|打哈欠/, 'sleepy'],
  [/嘿嘿|傻|逗|好笑|有趣|乐|笑死|哈哈|就这|菜|废物|丢人|服了|离谱|逆天|啊这|神金/, 'laughing'],
  [/喜欢|想你|爱你|亲亲|抱抱|宝贝|乖|亲一下/, 'kissy'],
  [/厉害|牛|可以啊|不错|好样的|真棒|稳|有点东西|我早说了|我就说/, 'confident'],
  [/真的假的|不会吧|怎么可能|惊|意外|吓一跳|啥？/, 'surprised'],
  [/嗯……|我想想|让我想想|等下|那个|我不太确定|说不清/, 'thinking'],
  [/你是不是|又来|你怎么|干嘛又|你自己说|自己想想/, 'confused'],
  [/丢脸|不好意思|别看我|别说了|脸红|羞/, 'embarrassed'],
  [/好呀|行|可以|好的|没问题|没事|还好|知道了|听你的/, 'happy'],
]
const DEFAULT_EMOTION = 'neutral'

// 返回 null 表示「这句没情绪信息」，交给调用方沿用上一句的表情。
function emotionFor(text) {
  if (!text) return null
  for (const [re, name] of RULES) {
    if (re.test(text)) return name
  }
  const s = String(text).trim()
  // 兜底规则：她那套口吻很多是靠语气的，没关键词就看句式和长度。
  if (/[？?]$/.test(s)) return 'thinking'        // 反问她
  if (/^(嗯|哦|啊|行|好|在呢|来了|知道了)[，。！!？?]?$/.test(s)) return null // 纯应答，沿用
  if (/[！!]$/.test(s)) return 'happy'
  if (s.length >= 12) return 'relaxed'            // 说得多，至少别板着脸
  return null
}

const log = (...args) => console.log(new Date().toISOString(), ...args)

// ── 给副屏(C3)看的「她现在的状态」 ──
const state = { text: '', emotion: DEFAULT_EMOTION, ts: 0 }

// ── OTA / 其它 HTTP 请求：原样转发给上游，只把 websocket 地址改成自己的端口 ──
const server = http.createServer((req, res) => {
  // 本地接口：副屏来问「她刚才说了什么、什么表情」
  if (req.method === 'GET' && req.url.startsWith('/status')) {
    const body = JSON.stringify({
      ok: true,
      emotion: state.emotion,
      text: state.text,
      age: state.ts ? Math.round((Date.now() - state.ts) / 1000) : -1,
    })
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'access-control-allow-origin': '*',
    })
    res.end(body)
    return
  }

  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    const headers = { ...req.headers, host: `${UPSTREAM_HOST}:${UPSTREAM_PORT}` }
    delete headers['content-length']
    if (body.length) headers['content-length'] = body.length

    const upstream = http.request(
      { host: UPSTREAM_HOST, port: UPSTREAM_PORT, method: req.method, path: req.url, headers },
      up => {
        const out = []
        up.on('data', c => out.push(c))
        up.on('end', () => {
          let buf = Buffer.concat(out)
          const ct = String(up.headers['content-type'] || '')
          if (ct.includes('application/json') && buf.length < 8 * 1024 * 1024) {
            try {
              const obj = JSON.parse(buf.toString('utf8'))
              if (obj?.websocket?.url) {
                obj.websocket.url = String(obj.websocket.url).replace(/\/\/[^/]+/, `//${req.headers.host}`)
                  .replace(/:8\d{3}\//, `:${LISTEN_PORT}/`)
              }
              buf = Buffer.from(JSON.stringify(obj), 'utf8')
            } catch { /* 不是 JSON 就原样返回 */ }
          }
          const outHeaders = { ...up.headers }
          delete outHeaders['content-length']
          outHeaders['content-length'] = buf.length
          res.writeHead(up.statusCode || 502, outHeaders)
          res.end(buf)
        })
      },
    )
    upstream.on('error', err => {
      log('HTTP 转发失败', req.url, err.message)
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: String(err.message) }))
    })
    if (body.length) upstream.write(body)
    upstream.end()
  })
})

// ── WebSocket 透传 + 注入 ──
const wss = new WebSocketServer({ noServer: true })

server.on('upgrade', (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, client => {
    let lastEmotion = DEFAULT_EMOTION
    // 只挑业务头透传：upgrade/connection/sec-websocket-* 必须让 ws 自己生成，
    // 原样带过去会让上游握手直接失败（2026-11-11 就这么空转了半小时）。
    const fwd = {}
    for (const [k, v] of Object.entries(req.headers)) {
      if (/^(host|connection|upgrade|sec-websocket-.*)$/i.test(k)) continue
      fwd[k] = v
    }
    const upstream = new WebSocket(`ws://${UPSTREAM_HOST}:${UPSTREAM_PORT}${req.url}`, {
      headers: fwd,
      handshakeTimeout: 8000,
    })
    const pending = []

    client.on('message', (data, isBinary) => {
      const preview = data.toString().slice(0, 80)
      if (process.env.EMOJI_PROXY_DEBUG) log(isBinary ? '→上游[bin]' : '→上游', preview)
      // 关键：必须原样保留帧类型。device→server 的 JSON 是文本帧、音频是二进制帧，
      // 一律当 Buffer 发出去会变成 binary，服务端直接忽略（2026-11-11 卡在这）。
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary })
      else pending.push([data, isBinary])
    })

    upstream.on('open', () => {
      log('设备已接入，上游已连上')
      for (const [d, bin] of pending.splice(0)) upstream.send(d, { binary: bin })
    })

    upstream.on('message', (data, isBinary) => {
      // 音频帧是二进制：必须原样转发 Buffer。先 toString 再发会把字节改坏，设备放出来就是「炸」的。
      if (isBinary) {
        if (client.readyState === WebSocket.OPEN) client.send(data, { binary: true })
        return
      }
      const text = data.toString()
      if (process.env.EMOJI_PROXY_DEBUG) log('←上游', text.slice(0, 80))
      // 每次她开口前，先给设备补一帧表情
      try {
        const msg = JSON.parse(text)
        if (msg?.type === 'tts' && msg.state === 'sentence_start') {
          const hit = forcedEmotion() || emotionFor(msg.text)
          // 像「嗯，」「在呢。」这种两三个字的开场白没有情绪信息，
          // 沿用上一句的表情，别把她刚变的脸色又刷回 neutral。
          if (hit) lastEmotion = hit
          const emotion = hit || lastEmotion
          state.emotion = emotion
          state.text = String(msg.text || '')
          state.ts = Date.now()
          if (EMOTIONS.includes(emotion)) {
            client.send(JSON.stringify({ type: 'llm', emotion, text: '' }))
            log('表情', emotion, hit ? '' : '(沿用)', '←', String(msg.text || '').slice(0, 20))
          }
        }
      } catch { /* 非 JSON 帧，直接透传 */ }
      if (client.readyState === WebSocket.OPEN) client.send(text, { binary: false })
    })

    const close = who => {
      try { if (client.readyState === WebSocket.OPEN) client.close() } catch {}
      try { if (upstream.readyState === WebSocket.OPEN) upstream.close() } catch {}
      log('连接关闭', who)
    }
    client.on('close', () => close('device'))
    client.on('error', e => { log('设备侧错误', e.message); close('device-err') })
    upstream.on('close', () => close('upstream'))
    upstream.on('error', e => { log('上游侧错误', e.message); close('upstream-err') })
  })
})

server.listen(LISTEN_PORT, '0.0.0.0', () => {
  log(`表情注入代理已启动：:${LISTEN_PORT} → :${UPSTREAM_PORT}`)
})
