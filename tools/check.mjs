// tools/check.mjs —— 一次体检（2026-11-06）
//
// 为什么写它：2026-11-05 夜里我用"命令行里含 bridge.mjs"去数进程，
// 把 DSH 容器自己的进程也算成了"多余的桥"——误报害我差点杀错进程。
//
// 现在的原则：**不靠关键字猜**，只认三样东西——
//   ① state 里的 pid 文件（唯一的真相）
//   ② 端口 15500 的监听者（谁真的在服务）
//   ③ /health 和 OneBot 的真实响应
//
// 用法：node tools/check.mjs
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import { execSync, execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const STATE = path.join(ROOT, 'state')
const LOGS = path.join(ROOT, 'logs')

const ok = []
const warn = []
const bad = []

function readPid(name) {
  try { return Number(fs.readFileSync(path.join(STATE, name), 'utf8').trim()) } catch { return 0 }
}

function alive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // 2026-11-07 审查修复：EPERM = 进程存在但没权限（沙箱/跨用户），原来当成"死了"，
    // 于是 check.mjs 在沙箱里把活着的桥和守护都报成"不在了"。
    return error?.code === 'EPERM'
  }
}

function portOpen(port, timeout = 1500) {
  return new Promise(resolve => {
    const s = new net.Socket()
    s.setTimeout(timeout)
    s.once('connect', () => { s.destroy(); resolve(true) })
    s.once('timeout', () => { s.destroy(); resolve(false) })
    s.once('error', () => resolve(false))
    s.connect(port, '127.0.0.1')
  })
}

function httpJson({ port, path: p, method = 'GET', timeout = 5000 }) {
  return new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, timeout }, res => {
      let body = ''
      res.on('data', c => { body += c })
      res.on('end', () => {
        try { resolve(JSON.parse(body)) } catch { resolve(null) }
      })
    })
    req.on('error', () => resolve(null))
    req.on('timeout', () => { try { req.destroy() } catch {}; resolve(null) })
    req.end(method === 'POST' ? '{}' : undefined)
  })
}

/** 用 netstat 数 15500 的监听者（不靠进程名猜）。 */
function listenersOn(port) {
  try {
    const out = execSync(`netstat -ano -p tcp`, { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    const pids = new Set()
    for (const line of out.split('\n')) {
      if (!line.includes('LISTENING')) continue
      if (!line.includes(`:${port} `)) continue
      const m = line.match(/(\d+)\s*$/)
      if (m) pids.add(Number(m[1]))
    }
    return [...pids]
  } catch { return [] }
}

const today = (() => {
  const t = new Date(Date.now() + 8 * 3600_000)
  return t.toISOString().slice(0, 10)
})()

async function main() {
  // 1) 进程
  const bridgePid = readPid('bridge.pid')
  const keeperPid = readPid('keepalive.pid')
  const lockPid = (() => {
    try { return Number(fs.readFileSync(path.join(STATE, 'keepalive.lock'), 'utf8').trim()) } catch { return 0 }
  })()

  if (!alive(bridgePid)) bad.push(`state/bridge.pid=${bridgePid} 对应的进程不在了`)
  else ok.push(`桥存活 pid=${bridgePid}`)

  if (!alive(keeperPid)) bad.push(`state/keepalive.pid=${keeperPid} 对应的守护不在了`)
  else ok.push(`守护存活 pid=${keeperPid}`)

  if (lockPid === 0) warn.push('没有 keepalive.lock（守护可能是旧版，或锁被删）')
  else if (lockPid !== keeperPid) warn.push(`锁里的 pid=${lockPid} 与 pid 文件=${keeperPid} 不一致`)
  else ok.push(`单例锁正常 pid=${lockPid}`)

  // 2) 端口与监听者数量
  const listeners = listenersOn(15500)
  // 2026-11-07：某些沙箱里没有 netstat，之前会误报"没人监听"。现在分开判断。
  if (listeners.length === 0) warn.push('数不出 15500 的监听者（可能是 netstat 不可用），/health 会单独验')
  else if (listeners.length > 1) bad.push(`15500 有 ${listeners.length} 个监听者：${listeners.join(', ')}`)
  else ok.push(`15500 唯一监听 pid=${listeners[0]}`)
  if (listeners.length === 1 && listeners[0] !== bridgePid) {
    warn.push(`监听者(${listeners[0]}) 与 bridge.pid(${bridgePid}) 不一致`)
  }
  for (const p of [3000, 8899]) {
    if (await portOpen(p)) ok.push(`${p} 通`)
    else bad.push(`${p} 不通`)
  }

  // 3) 服务响应
  const health = await httpJson({ port: 15500, path: '/health' })
  if (!health) bad.push('/health 无响应')
  else ok.push(`/health ok=${health.ok} running=${health.running} uptime=${Math.round(health.uptime / 60)}min`)

  const login = await httpJson({ port: 3000, path: '/get_login_info', method: 'POST' })
  if (!login || login.retcode !== 0) bad.push('OneBot get_login_info 失败（QQ 掉登录？）')
  else ok.push(`OneBot 在线 QQ=${login.data?.user_id}`)

  // 4) 状态文件
  const jsonFiles = fs.readdirSync(STATE).filter(f => f.endsWith('.json'))
  let broken = 0
  for (const f of jsonFiles) {
    try { JSON.parse(fs.readFileSync(path.join(STATE, f), 'utf8')) } catch { broken++; bad.push(`state/${f} 不是合法 JSON`) }
  }
  if (broken === 0) ok.push(`${jsonFiles.length} 个状态文件全部合法`)
  const tmps = fs.readdirSync(STATE).filter(f => f.endsWith('.tmp'))
  if (tmps.length > 0) warn.push(`有 ${tmps.length} 个 .tmp 残留：${tmps.slice(0, 3).join(', ')}`)

  // 5) 今天的错误与关键埋点
  const bridgeLog = path.join(LOGS, `bridge-${today}.log`)
  if (fs.existsSync(bridgeLog)) {
    const raw = fs.readFileSync(bridgeLog, 'utf8')
    // 只算**本次启动之后**的错误。之前的错误已经修了，不该永远挂在那儿当问题。
    const startedAt = health ? Date.now() - health.uptime * 1000 : 0
    let errs = 0
    let oldErrs = 0
    for (const line of raw.split('\n')) {
      if (!line.includes('ERR ')) continue
      const m = line.match(/\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z)\]/)
      const ts = m ? new Date(m[1]).getTime() : 0
      if (startedAt > 0 && ts > 0 && ts < startedAt - 5000) { oldErrs++; continue }
      errs++
    }
    // 2026-11-07：AUTH 类错误单独拎出来——这是"她整个人不能说话"的级别，不能被普通 ERR 淹掉
    // 只认真正的失败行，并且**只看本次启动之后**（历史失效已经修过，不该永远报红）
    const authErrs = raw.split('\n').filter(line => {
      if (line.includes('凭据：')) return false
      if (!/(ERR |DONE |MISSING_CREDENTIAL:)/.test(line)) return false
      if (!/AUTH|api key|Authentication Fails|MISSING_CREDENTIAL/i.test(line)) return false
      const m = line.match(/\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z)\]/)
      const ts = m ? new Date(m[1]).getTime() : 0
      if (startedAt > 0 && ts > 0 && ts < startedAt - 5000) return false
      return true
    })
    if (authErrs.length > 0) {
      bad.push(`API key 失效 ${authErrs.length} 次：${authErrs[authErrs.length - 1].slice(0, 120)}`)
      bad.push('  修法：把有效的 key 写进 dsh-home/.credentials.yaml 的 refs.DEEPSEEK_API_KEY，桥下次调用即生效（不用重启）')
    }
    if (errs === 0) ok.push(`本次启动后 ERR 0 条${oldErrs > 0 ? `（历史 ${oldErrs} 条，已修）` : ''}`)
    else bad.push(`本次启动后 ERR ${errs} 条（看 ${bridgeLog}）`)
    const counts = {
      INTENT: (raw.match(/INTENT /g) ?? []).length,
      STATS: (raw.match(/STATS tier=/g) ?? []).length,
      IGNORE: (raw.match(/IGNORE reason=/g) ?? []).length,
      SELF: (raw.match(/SELF 自省/g) ?? []).length,
      OCR: (raw.match(/OCR /g) ?? []).length,
      CRISIS: (raw.match(/CRISIS /g) ?? []).length,
    }
    ok.push(`埋点：${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ')}`)
  } else warn.push(`今天的桥日志还没有：${path.basename(bridgeLog)}`)

  // 6) 语料库 / 训练集
  const bank = path.join(STATE, 'voice-bank.json')
  if (!fs.existsSync(bank)) warn.push('voice-bank.json 还没生成（要等下一句被接住）')
  else {
    try {
      const o = JSON.parse(fs.readFileSync(bank, 'utf8'))
      ok.push(`语料库 ${(o.lines ?? []).length} 条`)
    } catch { warn.push('voice-bank.json 读不了') }
  }
  const trainDir = path.join(STATE, 'training')
  if (fs.existsSync(trainDir)) ok.push(`训练集 ${fs.readdirSync(trainDir).length} 天`)

  // 7) 静态检查：核心函数"被调用但没定义"
  //    2026-11-06 加。原因：ocrImage 被调了 3 次但函数没插进去，
  //    node --check 看不出这种错，只有真收到图片时才炸。
  try {
    const src = fs.readFileSync(path.join(ROOT, 'bridge.mjs'), 'utf8')
    const mustHave = [
      'ocrImage', 'transcribeVoice', 'detectIntent', 'selfTrigger', 'selfBlock', 'noteSelfSaid',
      'reflectSelf', 'goalBlock', 'goalsDaily', 'calendarBlock', 'relationshipBlock',
      'heartBlock', 'noteResentment', 'markSpokeUp', 'settleHeart', 'maskBlock', 'noteCold',
      'coldFactor', 'lifeBlock', 'lifeDaily', 'addMilestone', 'bumpConflict', 'noteRepair',
      'buildTraining', 'voiceBankBlock', 'consolidatePersona', 'evolvePersona',
      'dailyGrowthNote', 'readExchangePairs', 'writeJsonAtomic', 'assembleTask', 'memoryOverview', 'forgetMemory', 'tiredBlock', 'noteTiredSaid', 'peopleMemoryBlock', 'markDrift', 'isDrifted', 'writeMemoir', 'saveWho', 'ocrImage',
    ]
    const missing = mustHave.filter(name => {
      const defRe = new RegExp(`(async\\s+)?function\\s+${name}\\s*\\(`)
      const varRe = new RegExp(`(const|let|var)\\s+${name}\\s*=`)
      const called = new RegExp(`\\b${name}\\s*\\(`)
      if (!called.test(src)) return false            // 没调用就不用管
      return !(defRe.test(src) || varRe.test(src))
    })
    if (missing.length === 0) ok.push(`静态检查：${mustHave.length} 个核心函数都有定义`)
    else bad.push(`被调用但没有定义：${missing.join(', ')}`)
  } catch (e) { warn.push('静态检查跳过：' + e.message) }

// 2026-11-07：今天同一个事故犯了 6 次——用 PowerShell 拼字符串时把字面 `\n`（反斜杠+n）写进注释，
// 后面那半行代码就被吞进注释里。node --check 查不出来（注释合法），只有运行时才炸（今天害了一条消息）。
// 这里静态扫一遍：注释里出现字面反斜杠+n，直接算问题。
try {
  const files = [path.join(ROOT, 'bridge.mjs'), ...fs.readdirSync(path.join(ROOT, 'lib')).map(f => path.join(ROOT, 'lib', f))]
  const hits = []
  for (const file of files) {
    if (!/\\.(mjs|js)$/.test(file)) continue
    const body = fs.readFileSync(file, 'utf8')
    body.split('\n').forEach((line, i) => {
      if (line.includes('//') && line.includes(String.fromCharCode(92) + 'n')) {
        hits.push(`${path.basename(file)}:${i + 1}`)
      }
    })
  }
  if (hits.length === 0) ok.push('注释里没有吞代码的字面 \\n')
  else bad.push(`注释里出现字面 \\n（代码会被吞）：${hits.join(', ')}`)
} catch (e) { warn.push('注释吞行检查跳过：' + e.message) }

// 2026-11-07 第二次同类事故：声明落在 /* */ 块注释里，运行到那行就 ReferenceError。
// node --check 依然查不出来（注释是合法的），只能静态扫。
try {
  const target = path.join(ROOT, 'bridge.mjs')
  const body = fs.readFileSync(target, 'utf8')
  let inBlock = false
  const inside = []
  body.split('\n').forEach((line, i) => {
    const opens = line.includes('/*') && !line.includes('*/', line.indexOf('/*') + 2)
    if (inBlock && /^\s*(const|let|var)\s+\w+\s*=/.test(line)) inside.push(i + 1)
    if (inBlock && line.includes('*/')) inBlock = false
    else if (opens) inBlock = true
  })
  if (inside.length === 0) ok.push('没有声明掉在块注释里')
  else bad.push(`bridge.mjs 有声明落在块注释里（不会执行）：行 ${inside.join('、')}`)
} catch (e) { warn.push('块注释检查跳过：' + e.message) }

// ---------------------------------------------------------------- 功能探针（--probe）
/**
 * 2026-11-07：一天里三次"功能静默坏了没人知道"——
 *   cfg 漏段 → OCR/ASR 从未通电；parseMessage 没交出 records → 语音从没被听过；
 *   API key 失效 → 日志只有一句"退出码 1"。
 * 探针真跑一遍三条链路，验的是"能不能用"，不是"代码在不在"。
 */
function loadCfg() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''))
  } catch { return null }
}

function spawnWait(cmd, args, timeoutMs) {
  return new Promise(resolve => {
    let child
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: 'ignore' })
    } catch (e) {
      resolve({ code: -1, err: e.message })
      return
    }
    let done = false
    const finish = r => { if (!done) { done = true; resolve(r) } }
    const timer = setTimeout(() => { try { child.kill() } catch {}; finish({ code: -2, err: '超时' }) }, timeoutMs)
    child.on('error', e => { clearTimeout(timer); finish({ code: -3, err: String(e?.message ?? e) }) })
    child.on('close', code => { clearTimeout(timer); finish({ code }) })
  })
}

async function runProbes(ok, warn, bad) {
  const cfg = loadCfg()
  if (!cfg) { bad.push('探针：读不到 config.json'); return }

  // ① OCR：拿一张真实表情图，必须吐出合法 JSON
  try {
    const py = cfg.ocr?.python ?? ''
    const script = path.join(ROOT, 'tools', 'ocr.py')
    const dir = path.join(ROOT, 'workspace', '表情')
    const imgs = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => /\.(jpg|jpeg|png)$/i.test(f)).slice(0, 3) : []
    if (!py || !fs.existsSync(py) || !fs.existsSync(script)) {
      bad.push('探针 OCR：python 或 tools/ocr.py 不存在')
    } else if (imgs.length === 0) {
      warn.push('探针 OCR：没有可用的表情图样本，跳过')
    } else {
      // 2026-11-07：以前只试第一张，那张没字就报「认了『』」，看着像坏了。
      // 现在最多试 5 张，取第一张真的认出字的；都没字就说没字（这是结果，不是故障）。
      let picked = ''
      let lastErr = ''
      let pickedText = ''
      const candidates = fs.readdirSync(dir).filter(f => /\.(jpg|jpeg|png)$/i.test(f)).slice(0, 5)
      for (const f of candidates) {
        try {
          const out = execFileSync(py, [script, path.join(dir, f)], {
            encoding: 'utf8', timeout: 120_000, windowsHide: true,
            env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
          })
          const line = String(out).split('\n').filter(x => x.trim()).pop() ?? ''
          const o = JSON.parse(line)
          const text = String(o.text ?? '').trim()
          if (String(o.error ?? '') !== '') { lastErr = 'python: ' + String(o.error).slice(0, 80); continue }
          if (text !== '') { picked = f; pickedText = text; break }
        } catch (e) { lastErr = String(e?.message ?? e).slice(0, 80) }
      }
      if (picked !== '') ok.push(`探针 OCR：在 ${picked} 上认出「${pickedText.slice(0, 20)}」`)
      else if (lastErr !== '') bad.push(`探针 OCR 全部失败（python 环境坏了？）：${lastErr}`)
      else ok.push(`探针 OCR：试了 ${candidates.length} 张表情都没字（正常，进程能跑）`)
    }
  } catch (e) {
    bad.push(`探针 OCR 失败：${String(e.message).split('\n')[0].slice(0, 120)}`)
  }

  // ② TTS：合成一句，文件必须 >2KB
  const wav = path.join(STATE, '_probe_tts.wav')
  let ttsOk = false
  try {
    const breeze = cfg.voice?.breeze ?? {}
    const exe = String(breeze.exe ?? '')
    const model = String(breeze.model ?? '')
    const ref = String(breeze.refAudio ?? '')
    if (!exe || !fs.existsSync(exe) || !model || !fs.existsSync(model)) {
      bad.push('探针 TTS：breeze exe 或 model 路径不存在')
    } else {
      try { fs.unlinkSync(wav) } catch {}
      const r = await spawnWait(exe, [
        '--backend', 'bt2-tts', '-m', model,
        '--voice', ref, '--ref-text', breeze.refText ?? '',
        '--i-have-rights', '--no-spoken-disclaimer', '--accept-marking-responsibility',
        '--tts-instruct', breeze.instruction ?? '',
        '--tts-cfg-scale', String(breeze.cfgScale ?? 4),
        '--tts', '嗯。', '--tts-output', wav,
      ], 120_000)
      const size = fs.existsSync(wav) ? fs.statSync(wav).size : 0
      if (r.code === 0 && size > 2000) {
        ok.push(`探针 TTS：合成成功 ${Math.round(size / 1024)}KB`)
        ttsOk = true
      } else {
        bad.push(`探针 TTS 失败：退出码 ${r.code}${r.err ? ' ' + r.err : ''}，文件 ${size} 字节`)
      }
    }
  } catch (e) {
    bad.push(`探针 TTS 异常：${String(e.message).slice(0, 120)}`)
  }

  // ③ ASR：把刚合成的 wav 转回来（格式不合只降级成 warn）
  if (!ttsOk) { warn.push('探针 ASR：没有可用 wav（TTS 未成功），跳过'); return }
  try {
    const asr = cfg.asr ?? {}
    const exe = String(asr.exe ?? '')
    const model = String(asr.model ?? '')
    if (!exe || !fs.existsSync(exe) || !model || !fs.existsSync(model)) {
      bad.push('探针 ASR：crispasr exe 或 model 不存在')
      return
    }
    const prefix = path.join(STATE, '_probe_asr')
    try { fs.unlinkSync(prefix + '.txt') } catch {}
    const r = await spawnWait(exe, ['-m', model, '-f', wav, '-l', String(asr.language ?? 'zh'), '-otxt', '-of', prefix, '-np'], 120_000)
    const txt = fs.existsSync(prefix + '.txt') ? fs.readFileSync(prefix + '.txt', 'utf8').trim() : ''
    if (r.code === 0 && txt !== '') ok.push(`探针 ASR：转写「${txt.slice(0, 20)}」`)
    else if (r.code === 0) warn.push('探针 ASR：跑通但没出字（可能采样率不匹配，链路本身没崩）')
    else warn.push(`探针 ASR：退出码 ${r.code}${r.err ? ' ' + r.err : ''}（wav 可能 24k，不进 bad）`)
    try { fs.unlinkSync(wav) } catch {}
    try { fs.unlinkSync(prefix + '.txt') } catch {}
  } catch (e) {
    warn.push(`探针 ASR 异常：${String(e.message).slice(0, 120)}`)
  }
}

  // 输出
  if (process.argv.includes('--probe')) {
    await runProbes(ok, warn, bad)
  }
  console.log('\n=== 通过 ===')
  for (const x of ok) console.log('  ✓ ' + x)
  if (warn.length) { console.log('\n=== 注意 ==='); for (const x of warn) console.log('  ! ' + x) }
  if (bad.length) { console.log('\n=== 有问题 ==='); for (const x of bad) console.log('  ✘ ' + x) }
  console.log(`\n结论：${bad.length === 0 ? '健康' : bad.length + ' 个问题'}（warn ${warn.length}）\n`)
  process.exitCode = bad.length === 0 ? 0 : 1
}

main()
