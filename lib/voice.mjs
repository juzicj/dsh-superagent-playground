// lib/voice.mjs —— 语音模块
// 职责：Breeze 克隆嗓合成、mp3 缓存、发送。依赖注入：cfg / log / onebot / chatLog。
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
// 2026-11-08：143 / 228 行用了 ROOT，但本模块从来没定义过它（平时走不到那两个分支，所以一直没炸）。
import { fileURLToPath } from 'node:url'
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

let cfg = {}
let log = () => {}
let onebot = async () => {}
let chatLog = () => {}

export function initVoice({ cfg: _cfg, log: _log, onebot: _onebot, chatLog: _chatLog }) {
  cfg = _cfg
  log = _log
  onebot = _onebot
  chatLog = _chatLog
}

export function runQuiet(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    // options 可以带 env —— 用来传授权码这类不该出现在命令行里的东西
    // 2026-11-07 审查修复：原来没有任何超时，子进程卡住时 Promise 永不 settle，
    // 外层 acquireSlot 的槽就永久占着（报告/邮件各踩一次就堵死三个槽）。
    const timeoutMs = Number(options.timeoutMs ?? 0)
    const spawnOpts = { stdio: 'ignore', windowsHide: true, ...options }
    delete spawnOpts.timeoutMs
    const child = spawn(cmd, args, spawnOpts)
    let timer = null
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try { child.kill() } catch {}
        reject(new Error(`${path.basename(cmd)} 超时 ${Math.round(timeoutMs / 1000)} 秒`))
      }, timeoutMs)
    }
    child.on('close', () => { if (timer) clearTimeout(timer) })
    child.on('error', reject)
    child.on('close', code => {
      if (code === 0) resolve()
      else reject(new Error(`${path.basename(cmd)} 退出码 ${code}`))
    })
  })
}

// 语音合成串行锁（2026-11-04 深夜加）。
// crispasr 一加载模型就占 2.6GB，同时跑两个直接把机器压到只剩 0.8GB，
// NapCat 就是这么被卡成"端口开着但 API 不响应"的（当晚 TTS 失败 10 次，多半也是它）。
// 这里保证同一时刻只有一路在合成，其余排队等。
let voiceLock = Promise.resolve()
function withVoiceLock(fn) {
  const next = voiceLock.then(() => fn())
  // 队列本身不能因为某次失败就断掉，但错误要原样抛给调用方
  voiceLock = next.then(() => {}, () => {})
  return next
}

/**
 * 文字 → 语音文件。
 * 走系统自带 TTS（SAPI）出声，再用 ffmpeg 转 mp3 —— NapCat 收 mp3 就能发语音条。
 */

/** 缓存键：同一句话 + 同一种念法 + 同一套指令才算同一份。 */
export function voiceCacheKey(text, mode) {
  const b = cfg.voice.breeze
  const instruction = mode === 'recite' ? b.reciteInstruction : b.instruction
  const scale = mode === 'recite' ? b.reciteCfgScale : b.cfgScale
  // 注意：这行原本想做"正斜杠规范化"，但正则 /\\\\/ 匹配的是两个连续反斜杠，
  // 对 D:\... 这种单反斜杠路径不生效，行为上等于原样使用配置里的绝对路径。
  // 别随手改成 /\\/g —— 那会让已有 109 条缓存的 key 全部失配，要改就得同时迁移缓存文件名。
  const refNorm = String(b.refAudio)
  const raw = [text.trim(), mode, instruction, scale, refNorm].join('|')
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 20)
}

/** 合成成功后把结果复制进缓存目录，并控制缓存体积。 */
export function storeVoiceCache(text, mode, mp3) {
  if (!cfg.voice.cacheEnable) return
  try {
    fs.mkdirSync(cfg.voice.cacheDir, { recursive: true })
    const dst = path.join(cfg.voice.cacheDir, `${voiceCacheKey(text, mode)}.mp3`)
    fs.copyFileSync(mp3, dst)
    pruneVoiceCache()
  } catch (error) {
    log(`WARN 写语音缓存失败 ${error.message}`)
  }
}

/** 缓存最多留 cfg.voice.cacheMax 条，按最后使用时间淘汰。 */
export function pruneVoiceCache() {
  try {
    const files = fs.readdirSync(cfg.voice.cacheDir)
      .filter(f => f.endsWith('.mp3'))
      .map(f => {
        const full = path.join(cfg.voice.cacheDir, f)
        return { full, at: fs.statSync(full).mtimeMs }
      })
    if (files.length <= cfg.voice.cacheMax) return
    files.sort((a, b) => a.at - b.at)
    for (const f of files.slice(0, files.length - cfg.voice.cacheMax)) {
      try { fs.unlinkSync(f.full) } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

export async function textToVoice(text, mode = 'say') {
  const dir = path.join(cfg.dsh.cwd, '语音')
  await fsp.mkdir(dir, { recursive: true })

  // 2026-11-07：缓存查找提到内存判断之前。
  // 命中缓存是零内存路径（直接返回已有 mp3），以前被 900MB 闸门挡在门外，
  // 盘上 300 条现成语音一条都用不上。
  const cacheKey = voiceCacheKey(text, mode)
  const cached = path.join(cfg.voice.cacheDir, `${cacheKey}.mp3`)
  if (cfg.voice.cacheEnable && fs.existsSync(cached) && fs.statSync(cached).size > 2000) {
    try { fs.utimesSync(cached, new Date(), new Date()) } catch { /* 更新访问时间失败无所谓 */ }
    log(`VOICE 命中缓存：${text.slice(0, 16)}`)
    return cached
  }

  // 2026-11-05：内存预检（只对真的要合成的路径生效）。
  // Breeze 合成峰值要吃 2.6GB；系统只剩几百兆时硬上，要么抛错要么把机器拖死。
  // 这里直接跳过并说清楚原因，调用方会 WARN 一句、文字照发。
  const freeMB = Math.round(os.freemem() / 1_048_576)
  const needMB = cfg.voice?.minFreeMB ?? 900
  // 2026-11-11：这个闸门只对本地 Breeze 有意义（它要 2.6GB）。云端音色零内存开销，不该被挡。
  if (cfg.voice.provider === 'breeze' && freeMB < needMB) {
    log(`VOICE 跳过合成：可用内存 ${freeMB}MB < ${needMB}MB（先去关点东西）`)
    throw new Error(`内存不足（可用 ${freeMB}MB），这次不发语音`)
  }

  const stamp = Date.now()
  const wav = path.join(dir, `${stamp}.wav`)
  const mp3 = path.join(dir, `${stamp}.mp3`)

  // 2026-11-11：云端克隆音色（硅基流动 CosyVoice2），走本机 10098 代理。
  // 零内存开销、两秒左右出结果，内存紧张时比 Breeze 稳；音色和 ESP32 那边同一副嗓子。
  if (cfg.voice.provider === 'siliconflow') {
    const s = cfg.voice.siliconflow || {}
    const url = s.url || 'http://127.0.0.1:10098/v1/audio/speech'
    log(`VOICE 云端合成中：${text.slice(0, 20)}`)
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        input: text,
        voice: s.voice || '',
        speed: mode === 'recite' ? Number(s.reciteSpeed ?? 0.92) : Number(s.speed ?? 1),
      }),
      signal: AbortSignal.timeout(60_000),
    })
    if (!resp.ok) throw new Error(`云端 TTS HTTP ${resp.status}`)
    const buf = Buffer.from(await resp.arrayBuffer())
    if (buf.length < 2000) throw new Error(`云端 TTS 返回太小：${buf.length} 字节`)
    await fsp.writeFile(mp3, buf)
    storeVoiceCache(text, mode, mp3)
    return mp3
  }

  // 首选：Breeze TTS 2 克隆音色（就是那条视频里的嗓子）
  if (cfg.voice.provider === 'breeze' && cfg.voice.breeze.exe !== ''
    && fs.existsSync(cfg.voice.breeze.exe)) {
    const b = cfg.voice.breeze
    try {
      if (b.modelsDir !== '') process.env.CRISPASR_MODELS_DIR = b.modelsDir
      // crispasr 读不了中文路径，输出必须走纯英文目录
      const asciiDir = b.outDir !== '' ? b.outDir : path.join(ROOT, 'voice-tmp')
      await fsp.mkdir(asciiDir, { recursive: true })
      const outWav = path.join(asciiDir, `${stamp}-breeze.wav`)
      const args = [
        '--backend', 'bt2-tts',
        '-m', b.model,
        '--voice', b.refAudio,
        '--ref-text', b.refText,
        '--i-have-rights',
        '--no-spoken-disclaimer',
        '--accept-marking-responsibility',
        '--tts', text,
        '--tts-output', outWav,
      ]
      const instruct = mode === 'recite' ? b.reciteInstruction : b.instruction
      const scale = mode === 'recite' ? b.reciteCfgScale : b.cfgScale
      if (instruct !== '') {
        args.push('--tts-instruct', instruct)
        args.push('--tts-cfg-scale', String(scale))
      }
      log(`VOICE breeze 合成中：${text.slice(0, 20)}`)
      // 克隆嗓失败最常见的原因是内存被别的活儿占了（跑训练集那会儿就是）。
      // 先重试一次，还不行就别硬发——发出去是别人的嗓子，比不发更糟。
      // 整段（含重试与 ffmpeg）走在串行锁里：同一时刻只允许一个 crispasr。
      // 2026-11-05 补：昨晚只加了 withVoiceLock 函数，忘了把这段包进去，
      // 锁一直是摆设——代码审查时抓到的。
      try {
        return await withVoiceLock(async () => {
          let lastError = null
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
  await runQuiet(b.exe, args, { timeoutMs: 180_000 })   // 2026-11-08：crispasr 卡住会永久占住语音锁
              if (fs.existsSync(outWav) && fs.statSync(outWav).size > 1000) {
                await runQuiet(cfg.voice.ffmpeg, [
                  '-y', '-i', outWav,
                  '-codec:a', 'libmp3lame', '-q:a', '4',
                  mp3,
                ], { timeoutMs: 60_000 })
                fsp.unlink(outWav).catch(() => {})
                storeVoiceCache(text, mode, mp3)
                return mp3
              }
              lastError = new Error('没出文件')
            } catch (error) {
              lastError = error
            }
            if (attempt === 0) {
              log(`WARN breeze 第 1 次失败（${lastError.message}），3 秒后重试`)
              await new Promise(r => setTimeout(r, 3000))
            }
          }
          // 两次都没成：默认不发，避免用户听到不是她的声音
          throw new Error(`breeze 两次都失败：${lastError?.message ?? '未知'}`)
        })
      } catch (error) {
        if (!cfg.voice.fallbackToOther) throw error
        log(`WARN breeze 两次都失败，按配置往下退：${error.message}`)
      }
    } catch (error) {
      if (!cfg.voice.fallbackToOther) throw error
      log(`WARN breeze 失败，往下退：${error.message}`)
    }
  }

  // 次选：edge-tts 的神经网络音色
  if (cfg.voice.provider === 'edge' && cfg.voice.python !== '' && fs.existsSync(cfg.voice.python)) {
    try {
      const args = [
        '-m', 'edge_tts',
        '--voice', cfg.voice.edgeVoice,
        '--text', text,
        '--write-media', mp3,
      ]
      if (cfg.voice.edgeRate !== '') args.push(`--rate=${cfg.voice.edgeRate}`)
      if (cfg.voice.edgePitch !== '') args.push(`--pitch=${cfg.voice.edgePitch}`)
  await runQuiet(cfg.voice.python, args, { timeoutMs: 90_000 })
      if (fs.existsSync(mp3) && fs.statSync(mp3).size > 1000) return mp3
      log('WARN edge-tts 没出文件，退回系统 TTS')
    } catch (error) {
      log(`WARN edge-tts 失败，退回系统 TTS：${error.message}`)
    }
  }

  await runQuiet(cfg.voice.powershell, [
    '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(ROOT, 'tools', 'tts.ps1'),
    '-Text', text,
    '-Out', wav,
    '-Voice', cfg.voice.voice,
    '-Rate', String(cfg.voice.rate),
  ], { timeoutMs: 90_000 })
  await runQuiet(cfg.voice.ffmpeg, [
    '-y', '-i', wav,
    '-codec:a', 'libmp3lame', '-q:a', '5',
    mp3,
  ], { timeoutMs: 60_000 })
  // wav 留着没用，删掉省空间
  fsp.unlink(wav).catch(() => {})
  return mp3
}

/** 发一条语音。mode: say=正常说话 / recite=念白（慢、气声、带情绪） */
/**
 * 语音出口气。
 *
 * 合成出来的语音一直是那几个调，听着像播报员——因为送进去的文本本身没语气，
 * TTS 只能平平地念。真人在句尾会带"呀/嘛/哦/啦/呢"这些尾巴，语调就活了。
 *
 * 节制：
 *  - 已经有语气词的结尾不再叠
 *  - "吗"结尾的问句不问语气词（"你吃了吗呀"很怪）
 *  - 太短的不加（"嗯"后面加个"呀"变成"嗯呀"，更怪）
 *  - 默认 65% 概率，剩下的保持原样，不然每句都拖个尾巴也假
 */
const VOICE_TONES = ['呀', '嘛', '哦', '啦', '呢']

export function softenForVoice(text, chance = 0.65) {
  let t = String(text ?? '').trim()
  if (!t) return t
  // 去掉结尾的成对引号/括号再判断
  t = t.replace(/[”"』」）)]+$/, '').trim()
  if (t.length < 5 || t.length > 70) return t
  if (Math.random() > chance) return t

  // 拆结尾标点
  const m = t.match(/^(.*?)([。！？!?…~～,，、]*)$/s)
  const body = (m?.[1] ?? t).trim()
  const tail = m?.[2] ?? ''
  if (!body) return t

  // 已经有语气词，别叠
  if (/[呀嘛哦啦呢啊吧呗咯嘞]$/.test(body)) return t
  // 疑问句的"吗/么"结尾不加
  if (/[吗么]$/.test(body)) return t
  // 数字/英文结尾不加，容易读破
  if (/[0-9A-Za-z]$/.test(body)) return t

  const tone = VOICE_TONES[Math.floor(Math.random() * VOICE_TONES.length)]
  // 问句用"呀/啊"更顺，陈述句后面随便
  const isQ = /[？?]/.test(tail)
  const qTones = ['呀', '啊']
  const picked = isQ ? qTones[Math.floor(Math.random() * qTones.length)] : tone
  return body + picked + tail
}

export async function speakTo(target, text, mode = 'say') {
  // 合成前先给句尾带点语气，不然 TTS 念出来像播报员
  const softened = softenForVoice(String(text).trim(), cfg.voice.toneChance ?? 0.65)
  const spoken = softened.slice(0, cfg.voice.maxChars)
  const mp3 = await textToVoice(spoken, mode)
  const payload = target.type === 'group'
    ? { group_id: Number(target.groupId), message: [{ type: 'record', data: { file: mp3 } }] }
    : { user_id: Number(target.userId), message: [{ type: 'record', data: { file: mp3 } }] }
  await onebot(target.type === 'group' ? 'send_group_msg' : 'send_private_msg', payload)
  log(`VOICE 发给 ${target.type === 'group' ? `群${target.groupId}` : target.userId}：${spoken.slice(0, 30)}`)
  chatLog('out', target.type === 'group' ? `群${target.groupId}` : target.userId, `[语音] ${spoken}`)
}
