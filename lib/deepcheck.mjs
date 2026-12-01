/**
 * 深度模块体检 v2
 *
 * 和 v1 的区别：v1 只是"文件在不在、字段全不全"，5 秒就完事。
 * v2 要真的跑起来——跨文件交叉验证、历史趋势、函数完整性、定时任务注册、
 * 存储增长、孤儿数据。全套跑下来 1~3 分钟。
 *
 * 只读，不改任何数据。
 */
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'

const DAY = 86_400_000
const pad = n => String(n).padStart(2, '0')
const dayOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

function readJsonSafe(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null }
}
function probePort(port) {
  return new Promise((resolve) => {
    const s = new net.Socket()
    const done = (ok) => { try { s.destroy() } catch {}; resolve(ok) }
    s.setTimeout(1200)
    s.once('connect', () => done(true))
    s.once('timeout', () => done(false))
    s.once('error', () => done(false))
    s.connect(port, '127.0.0.1')
  })
}

/**
 * @param {object} o
 * @param {string} o.root
 * @param {string} o.workspace
 * @param {string[]} o.allowUsers
 * @param {string} o.voiceCache
 * @param {string} o.dayKey
 */
export async function deepCheck(o) {
  const { root, workspace, allowUsers = [], voiceCache, dayKey, rvcDir = '' } = o
  const stateDir = path.join(root, 'state')
  const logDir = path.join(root, 'logs')
  // 2026-11-07 审查修复：bridge.mjs 读不到（改名/被占用）时这里抛异常，
  // 后面 12 个区一个都不会跑。改为读到空串 + 标记，让其它区继续。
  let src = ''
  let srcOk = true
  try {
    src = fs.readFileSync(path.join(root, 'bridge.mjs'), 'utf8')
  } catch (error) {
    srcOk = false
    src = ''
  }

  const zones = []
  const failed = []
  const notes = []
  const add = (name, ok, detail) => {
    zones.push({ name, ok, detail })
    if (!ok) failed.push(`${name}：${detail}`)
  }
  const note = (s) => notes.push(s)

  const memory = readJsonSafe(path.join(stateDir, 'memory.json'))
  const emotion = readJsonSafe(path.join(stateDir, 'emotion.json'))
  const aff = readJsonSafe(path.join(stateDir, 'affection.json'))
  const people = readJsonSafe(path.join(stateDir, 'people.json'))
  const wishes = readJsonSafe(path.join(stateDir, 'wishes.json'))
  const mistakes = readJsonSafe(path.join(stateDir, 'mistakes.json'))
  const digests = readJsonSafe(path.join(stateDir, 'digests.json'))
  const predict = readJsonSafe(path.join(stateDir, 'predict.json'))
  const sessions = readJsonSafe(path.join(stateDir, 'sessions.json'))
  const rate = readJsonSafe(path.join(stateDir, 'rate.json'))

  // ============================================================
  // ① 记忆（比 v1 深：四层一致性 + 跨文件对账 + 时间连续性）
  // ============================================================
  {
    const p = []
    let detail = ''
    if (!memory) p.push('memory.json 读不到')
    else {
      const hot = Object.keys(memory.hot ?? {})
      const warm = Object.keys(memory.warm ?? {}).sort()
      const cold = memory.cold ?? []
      const dreamDate = memory.dream?.date ?? null
      detail = `热${hot.length}/温${warm.length}/冷${cold.length}/梦${dreamDate ?? '无'}`

      // 四层之间的关系
      if (hot.length > 2) p.push(`热记忆 ${hot.length} 天（应该只留 2 天）`)
      if (warm.length > 40) p.push(`温记忆 ${warm.length} 天（超过 keepDays，可能没在清理）`)
      if (cold.length > 20) p.push(`冷记忆 ${cold.length} 条（上限 20）`)
      if (!dreamDate) p.push('没有梦')
      else {
        const lastDream = new Date(dreamDate).getTime()
        const gap = (Date.now() - lastDream) / DAY
        if (gap > 2) p.push(`最近的梦是 ${dreamDate}（${gap.toFixed(1)} 天前，做梦任务可能没跑）`)
      }

      // 热记忆应该是温记忆的子集（同一天）
      const hotNotInWarm = hot.filter(d => !warm.includes(d))
      if (hotNotInWarm.length > 0) p.push(`${hotNotInWarm.length} 天热记忆没对应的温记忆`)

      // 温记忆连续性问题：中间有没有断档
      if (warm.length >= 3) {
        const dates = warm.map(d => new Date(d).getTime()).sort((a, b) => a - b)
        let gaps = 0
        for (let i = 1; i < dates.length; i++) {
          if ((dates[i] - dates[i - 1]) / DAY > 1.5) gaps++
        }
        if (gaps > 0) note(`温记忆有 ${gaps} 处断档（不一定是错，可能那天没聊天）`)
      }
    }

    // 好感 vs 白名单 vs 人物 三方对账
    const allow = allowUsers.map(String)
    if (aff?.people) {
      const missing = allow.filter(u => !aff.people[u])
      if (missing.length) p.push(`好感缺 ${missing.length} 人`)
      const extra = Object.keys(aff.people).filter(u => !allow.includes(u))
      if (extra.length) note(`好感里有 ${extra.length} 个不在白名单的人（历史遗留）`)
      const badVals = Object.entries(aff.people).filter(([, v]) => {
        const n = Number(v?.value)
        return !Number.isFinite(n) || n < 0 || n > 100
      })
      if (badVals.length) p.push(`${badVals.length} 个好感值越界`)
      detail += `  好感 ${Object.keys(aff.people).length} 人`
    } else p.push('affection.json 结构不对')

    if (allow.length > 0 && people) {
      const noPerson = allow.filter(u => !people[u])
      if (noPerson.length) note(`人物档案缺 ${noPerson.length} 人（不影响功能）`)
    }

    // 愿望池健康
    if (wishes?.wishes) {
      const pending = wishes.wishes.filter(w => !w.fulfilled)
      const stale = pending.filter(w => {
        const t = new Date(w.created).getTime()
        return Date.now() - t > 7 * DAY
      })
      detail += `  愿望 ${wishes.wishes.length} 条（待兑现 ${pending.length}）`
      if (stale.length > 0) p.push(`${stale.length} 个愿望挂了一周没兑现（她该委屈了）`)
      const badRes = wishes.wishes.filter(w => (w.resentment ?? 0) > 5)
      if (badRes.length) p.push(`${badRes.length} 个愿望怨气值异常`)
    }

    // digest / mistakes / predict 有没有在更新
    for (const [name, data, key] of [
      ['digest', digests, 'digests'],
      ['mistakes', mistakes, 'mistakes'],
      ['predict', predict, 'predict'],
    ]) {
      if (data === null) note(`${name}.json 读不到（可能是空的）`)
    }
    if (mistakes?.mistakes && mistakes.mistakes.length > 50) {
      p.push(`纠正记录 ${mistakes.mistakes.length} 条（可能没在截断）`)
    }
    detail += digests ? `  digest ${Object.keys(digests).length}` : ''

    add('记忆', p.length === 0, p.length ? p.join('；') : detail)
  }

  // ============================================================
  // ② 情感（按人独立 + 衰减是否在工作 + 情绪种类分布）
  // ============================================================
  {
    const p = []
    let detail = ''
    if (!emotion?.people) p.push('emotion.json 不是按人独立的结构')
    else {
      const keys = Object.keys(emotion.people)
      const vals = keys.map(k => Number(emotion.people[k]?.intensity ?? 0))
      const bad = vals.filter(v => !Number.isFinite(v) || v < 0 || v > 5)
      if (bad.length) p.push(`${bad.length} 个强度越界`)
      if (!keys.includes('default')) p.push('缺 default 兜底')
      detail = `${keys.length} key，强度 ${Math.min(...vals)}~${Math.max(...vals)}`

      // 每个人是不是都有衰减时间戳（字段名 lastDecayAt）
      const noTime = keys.filter(k => !emotion.people[k]?.lastDecayAt)
      if (noTime.length === keys.length) {
        note('所有情绪都没有 lastDecayAt（衰减可能跑不到）')
      } else if (noTime.length > 0) {
        note(`${noTime.length} 个 key 没有 lastDecayAt`)
      }

      // 小情绪种类分布
      const moods = keys.map(k => emotion.people[k]?.mood).filter(Boolean)
      detail += `  有情绪的 ${moods.length} 个`
    }

    // 从日志看情绪状态机最近有没有真的动过
    const todayLog = path.join(logDir, `bridge-${dayKey}.log`)
    if (fs.existsSync(todayLog)) {
      const txt = fs.readFileSync(todayLog, 'utf8')
      const emoLines = (txt.match(/EMOTION\[/g) ?? []).length
      const moodLines = (txt.match(/MOOD\[/g) ?? []).length
      detail += `  今天 EMOTION ${emoLines} 次 / MOOD ${moodLines} 次`
      if (emoLines === 0 && moodLines === 0) {
        note('今天没有任何情绪变化记录（可能一整天没聊天）')
      }
    }

    add('情感', p.length === 0, p.length ? p.join('；') : detail)
  }

  // ============================================================
  // ③ 桥（端口 + 进程 + 会话健康 + 并发/队列）
  // ============================================================
  {
    const p = []
    const ups = []
    for (const port of [3000, 15500]) {
      const ok = await probePort(port)
      ups.push(`${port}${ok ? '✔' : '✘'}`)
      if (!ok) p.push(`端口 ${port} 没在监听`)
    }

    // 会话轮次：有没有哪个会话轮次异常多（应该轮换却没轮换）
    const turns = readJsonSafe(path.join(stateDir, 'session-turns.json'))
    let turnInfo = ''
    if (turns) {
      const entries = Object.entries(turns)
      const max = entries.reduce((m, [, v]) => Math.max(m, Number(v) || 0), 0)
      turnInfo = `轮次记录 ${entries.length} 条，最高 ${max} 轮`
      if (max > 60) p.push(`有个会话已经 ${max} 轮（sessionMaxTurns 40，可能没轮换）`)
    } else {
      turnInfo = '没有轮次记录'
    }

    const nSess = sessions ? Object.keys(sessions).length : 0
    const rateKeys = rate ? Object.keys(rate).length : 0
    add('桥', p.length === 0, p.length ? p.join('；') : `${ups.join(' ')}  会话 ${nSess} 个，${turnInfo}，限频记录 ${rateKeys}`)
  }

  // ============================================================
  // ④ 语音（缓存命中的结构 + 表情库 + 采集功能）
  // ============================================================
  {
    const p = []
    let detail = ''
    if (!voiceCache || !fs.existsSync(voiceCache)) {
      p.push('语音缓存目录不存在')
    } else {
      const files = fs.readdirSync(voiceCache).filter(f => f.endsWith('.mp3'))
      let totalBytes = 0
      let tiny = 0
      for (const f of files) {
        const sz = fs.statSync(path.join(voiceCache, f)).size
        totalBytes += sz
        if (sz < 2000) tiny++
      }
      detail = `缓存 ${files.length} 条 ${(totalBytes / 1024 / 1024).toFixed(1)}MB`
      if (files.length === 0) p.push('缓存是空的（每条都要现合成）')
      if (tiny > 0) p.push(`${tiny} 条缓存小于 2KB（可能是坏文件）`)
    }

    const stickDir = path.join(workspace, '表情')
    if (!fs.existsSync(stickDir)) {
      p.push('表情目录不存在')
    } else {
      const files = fs.readdirSync(stickDir).filter(f => /\.(png|jpg|jpeg|gif|webp)$/i.test(f))
      const gifs = files.filter(f => f.toLowerCase().endsWith('.gif'))
      const collected = files.filter(f => f.startsWith('收藏-'))
      const tooBig = files.filter(f => fs.statSync(path.join(stickDir, f)).size > 1_500_000)
      const zero = files.filter(f => fs.statSync(path.join(stickDir, f)).size < 1000)
      detail += `  表情 ${files.length}（动态 ${gifs.length}，收藏 ${collected.length}）`
      if (files.length === 0) p.push('表情库是空的')
      if (tooBig.length) p.push(`${tooBig.length} 张超过 1.5MB 发不出去`)
      if (zero.length) p.push(`${zero.length} 张小于 1KB（可能是坏图）`)
      if (collected.length === 0) note('还没有收藏到别人的表情（采集没触发过？）')
    }

    add('语音', p.length === 0, p.length ? p.join('；') : detail)
  }

  // ============================================================
  // ⑤ 日志（今天 + 历史趋势 + 存储增长 + 跨零点）
  // ============================================================
  {
    const p = []
    let detail = ''
    const todayLog = path.join(logDir, `bridge-${dayKey}.log`)
    if (!fs.existsSync(todayLog)) {
      p.push(`今天没有日志：bridge-${dayKey}.log`)
    } else {
      const lines = fs.readFileSync(todayLog, 'utf8').split('\n')
      const errs = lines.filter(l => l.includes('ERR '))
      const detail0 = `今天 ${lines.length} 行 / ${errs.length} 错`
      detail = detail0

      // 错误率
      const errRate = lines.length > 0 ? (errs.length / lines.length * 100) : 0
      if (errRate > 5) p.push(`错误率 ${errRate.toFixed(1)}% 偏高`)

      // 错误分类
      if (errs.length > 0) {
        const kinds = {}
        for (const e of errs) {
          const k = (e.split('ERR ')[1] ?? '').slice(0, 36).replace(/\d+/g, 'N').trim()
          kinds[k] = (kinds[k] ?? 0) + 1
        }
        const top = Object.entries(kinds).sort((a, b) => b[1] - a[1]).slice(0, 2)
        detail += `  主要：${top.map(([k, n]) => `${n}×${k.slice(0, 20)}`).join(' / ')}`
      }
    }

    // 历史趋势：最近 7 天的日志和错误
    const hist = []
    for (let i = 0; i < 7; i++) {
      const d = dayOf(new Date(Date.now() - i * DAY))
      const f = path.join(logDir, `bridge-${d}.log`)
      if (!fs.existsSync(f)) continue
      const lines = fs.readFileSync(f, 'utf8').split('\n')
      hist.push({
        day: d,
        lines: lines.length,
        errs: lines.filter(l => l.includes('ERR ')).length,
      })
    }
    if (hist.length > 0) {
      const totalErr = hist.reduce((s, h) => s + h.errs, 0)
      const avgErr = (totalErr / hist.length).toFixed(1)
      detail += `  近 ${hist.length} 天平均 ${avgErr} 错`
      const todayErr = hist.find(h => h.day === dayKey)?.errs ?? 0
      if (hist.length >= 3 && todayErr > 0) {
        const prevAvg = hist.filter(h => h.day !== dayKey).reduce((s, h) => s + h.errs, 0) / (hist.length - 1)
        if (todayErr > prevAvg * 3 && todayErr > 10) {
          p.push(`今天错误 ${todayErr} 条，是前几天的 ${(todayErr / Math.max(prevAvg, 1)).toFixed(1)} 倍`)
        }
      }
    }

    // 跨零点检查：只看"昨天的文件是不是比今天的还新"。
    // 不能只看 mtime 差值——刚重启那两分钟，旧文件自然还热着，会误报。
    const y = dayOf(new Date(Date.now() - DAY))
    const yFile = path.join(logDir, `bridge-${y}.log`)
    if (y !== dayKey && fs.existsSync(yFile) && fs.existsSync(todayLog)) {
      const yM = fs.statSync(yFile).mtimeMs
      const tM = fs.statSync(todayLog).mtimeMs
      if (yM > tM + 3 * 60_000) {
        p.push('昨天的日志比今天的还新（跨零点没切文件）')
      }
    }

    // 存储增长
    // 2026-11-07 审查修复：logs 目录不在时 readdirSync 抛错，整个体检崩
    const logFiles = fs.existsSync(logDir) ? fs.readdirSync(logDir) : []
    let logBytes = 0
    for (const f of logFiles) logBytes += fs.statSync(path.join(logDir, f)).size
    detail += `  日志共 ${(logBytes / 1024 / 1024).toFixed(1)}MB`
    if (logBytes > 200 * 1024 * 1024) p.push(`日志累计 ${(logBytes / 1024 / 1024).toFixed(0)}MB，该清理了`)

    add('日志', p.length === 0, p.length ? p.join('；') : detail)
  }

  // ============================================================
  // ⑥ 代码完整性（关键函数 + 定时任务注册 + 被删检查）
  // ============================================================
  {
    const p = []
    const mustFuncs = [
      'handleMessage', 'handleMessageBatch', 'bufferPrivateMessage', 'bufferGroupMessage',
      'sayGoodnight', 'nightSummaryPost', 'seedWishFromDay', 'nightlyRitual',
      'listSongs', 'pickStickerForMood', 'pickStickerSet', 'defragBubbles',
      'drawFish', 'recentDialogBlock', 'dialogArcBlock', 'doodleBlock',
      'groupKeywordHit', 'healRelogin', 'maybeProactivePoke', 'nightWork',
      'wishBlock', 'checkWishFulfilled', 'ageWishes', 'pickWish',
      'emotionBlock', 'doubtBlock', 'recentDaysBlock', 'proactiveReviewBlock',
    ]
    // 从 lib 导入的函数不算"本地没定义"
    const imported = new Set()
    for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from/g)) {
      for (const n of m[1].split(',')) {
        const name = n.trim().split(/\s+as\s+/).pop()
        if (name) imported.add(name)
      }
    }
    const missing = mustFuncs.filter(fn =>
      !new RegExp(`function\\s+${fn}\\s*\\(`).test(src) && !imported.has(fn))
    if (missing.length) p.push(`${missing.length} 个关键函数不见了：${missing.join(',')}`)

    // 定时任务：每个 setInterval 的回调里引用到了什么
    const intervals = (src.match(/setInterval\(/g) ?? []).length
    const timeouts = (src.match(/setTimeout\(/g) ?? []).length
    const mustTimed = ['tickEmotion', 'maybeProactivePoke', 'cleanInbox', 'refreshQzoneCache', 'nightWork']
    const noTimer = mustTimed.filter(n => !new RegExp(`setInterval\\([^)]*${n}`).test(src) && !new RegExp(`${n}`).test(src))
    if (noTimer.length) p.push(`${noTimer.length} 个定时任务可能没注册`)

    // 调用了但没定义的函数（seedWishFromDay 那类 bug 的通用检测）
    const called = new Set()
    for (const m of src.matchAll(/\b([a-zA-Z_$][\w$]*)\s*\(/g)) called.add(m[1])
    const defined = new Set()
    for (const m of src.matchAll(/(?:async\s+)?function\s+([a-zA-Z_$][\w$]*)\s*\(/g)) defined.add(m[1])
    for (const m of src.matchAll(/const\s+([a-zA-Z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g)) defined.add(m[1])
    const builtins = new Set(['if','for','while','switch','catch','return','function','typeof','require','import','String','Number','Boolean','Array','Object','JSON','Math','Date','Promise','Set','Map','RegExp','Error','parseInt','parseFloat','isNaN','setTimeout','setInterval','clearTimeout','clearInterval','encodeURIComponent','decodeURIComponent','Buffer','fetch','AbortSignal','console','process','fs','path','spawn','execSync','structuredClone','URL','URLSearchParams','TextEncoder','TextDecoder','Intl','BigInt','Symbol','WeakMap','WeakSet','Proxy','Reflect','await','new','delete','void','yield','super','this'])
    const undef = [...called].filter(n => !defined.has(n) && !builtins.has(n) && n.length > 3 && !n.startsWith('_'))
    // 只报名字像业务函数的（小写开头 + 长度 > 5 + 出现 >= 2 次）
    const suspicious = undef.filter(n => {
      const cnt = (src.match(new RegExp(`\\b${n}\\s*\\(`, 'g')) ?? []).length
      return cnt >= 2 && /^[a-z]/.test(n)
    })
    if (suspicious.length > 0 && suspicious.length < 20) {
      note(`可能有 ${suspicious.length} 个调用没定义：${suspicious.slice(0, 6).join(', ')}`)
    }

    add('代码', p.length === 0, p.length ? p.join('；') : `关键函数 ${mustFuncs.length - missing.length}/${mustFuncs.length} 在，setInterval ${intervals} 个，setTimeout ${timeouts} 个`)
  }

  // ============================================================
  // ⑦ 配置一致性（config 里的键 vs 代码里读的键）
  // ============================================================
  {
    const p = []
    const cfg = readJsonSafe(path.join(root, 'config.json'))
    if (!cfg) p.push('config.json 读不到')
    else {
      // 代码里读 config.xxx?.yyy 但 config 里没有的
      const reads = new Set()
      for (const m of src.matchAll(/config\.([a-zA-Z_$][\w$]*)\??\.([a-zA-Z_$][\w$]*)/g)) {
        reads.add(`${m[1]}.${m[2]}`)
      }
      const absent = []
      for (const r of reads) {
        const [a, b] = r.split('.')
        if (cfg[a] && cfg[a][b] === undefined) absent.push(r)
      }
      const info = `读 ${reads.size} 个配置键`
      if (absent.length > 0 && absent.length < 30) {
        // 这些是"代码有默认值但配置里没写"，不算错，提一下
        note(`配置里没写但有默认值的 ${absent.length} 个：${absent.slice(0, 5).join(', ')}`)
      }
      add('配置', p.length === 0, p.length ? p.join('；') : info)
    }
  }

  // ============================================================
  // ⑧ 语音链路实测（真的合成一段，看 TTS 还活着吗）
  // ============================================================
  {
    const p = []
    let detail = ''
    const cfgPath = path.join(root, 'config.json')
    const cfg = readJsonSafe(cfgPath)
    const breeze = cfg?.voice?.breeze
    if (!breeze) {
      detail = '没配置 breeze，跳过'
    } else {
      const exe = breeze.exe ?? breeze.bin
      const model = breeze.model
      const ref = breeze.refAudio
      const missingParts = []
      if (!exe || !fs.existsSync(exe)) missingParts.push('crispasr.exe')
      if (!model || !fs.existsSync(model)) missingParts.push('TTS 模型')
      if (!ref || !fs.existsSync(ref)) missingParts.push('参考音频')
      if (missingParts.length) {
        p.push(`语音链路缺件：${missingParts.join(',')}`)
      } else {
        // 真的合成一句 3 个字的短话，测链路 + 耗时
        const outWav = path.join(root, 'state', '_probe_tts.wav')
        try { fs.unlinkSync(outWav) } catch {}
        const t0 = Date.now()
        // 2026-11-07 审查修复：spawn 的 'error' 事件没人监听会在 EventEmitter 里直接抛，
        // 落到 uncaughtException → 桥退出（凌晨 04:00 把机器人弄死）。
        // 另外动态 import 失败时 Promise 永不 settle，体检永久卡住。
        const r = await new Promise((resolve) => {
          import('node:child_process').then(({ spawn }) => {
            try {
            const child = spawn(exe, [
              '--backend', 'bt2-tts', '-m', model,
              '--voice', ref, '--ref-text', breeze.refText ?? '',
              '--i-have-rights', '--no-spoken-disclaimer', '--accept-marking-responsibility',
              '--tts-instruct', breeze.instruction ?? '',
              '--tts-cfg-scale', String(breeze.cfgScale ?? 4),
              '--tts', '嗯。', '--tts-output', outWav,
            ], { env: { ...process.env, CRISPASR_MODELS_DIR: path.dirname(model) }, stdio: 'ignore' })
            const timer = setTimeout(() => { try { child.kill() } catch {}; resolve({ code: -1 }) }, 120_000)
            child.on('error', (error) => { clearTimeout(timer); resolve({ code: -2, err: String(error?.message ?? error) }) })
            child.on('close', (code) => { clearTimeout(timer); resolve({ code }) })
            } catch (error) {
              resolve({ code: -3, err: String(error?.message ?? error) })
            }
          }).catch((error) => resolve({ code: -4, err: String(error?.message ?? error) }))
        })
        const ms = Date.now() - t0
        const ok = r.code === 0 && fs.existsSync(outWav) && fs.statSync(outWav).size > 2000
        detail = ok ? `实测合成成功 ${(ms / 1000).toFixed(1)} 秒` : `实测合成失败（退出码 ${r.code}）`
        if (!ok) p.push(detail)
        try { fs.unlinkSync(outWav) } catch {}
      }
    }
    add('语音链路', p.length === 0, p.length ? p.join('；') : detail)
  }

  // ============================================================
  // ⑨ 表情选择分布（模拟 300 次，看是不是还会反复发那几张）
  // ============================================================
  {
    const p = []
    let detail = ''
    const stickDir = path.join(workspace, '表情')
    if (!fs.existsSync(stickDir)) {
      detail = '表情目录不存在'
    } else {
      const names = fs.readdirSync(stickDir)
        .filter(f => /\.(png|jpg|jpeg|gif|webp)$/i.test(f))
        .map(f => f.replace(/\.[^.]+$/, ''))
      const extOf = (n) => {
        const f = fs.readdirSync(stickDir).find(x => x.replace(/\.[^.]+$/, '') === n)
        return f ? f.split('.').pop().toLowerCase() : ''
      }
      const collected = names.filter(n => n.startsWith('收藏-'))
      const regular = names.filter(n => !n.startsWith('收藏-'))
      const gifs = regular.filter(n => extOf(n) === 'gif')
      const pick = (a) => a[Math.floor(Math.random() * a.length)]

      let gifHit = 0, colHit = 0
      const counter = {}
      for (let i = 0; i < 300; i++) {
        let ch = ''
        if (collected.length > 0 && Math.random() < 0.15) {
          ch = pick(collected); colHit++
        } else {
          const base = (gifs.length > 0 && Math.random() < 0.82) ? gifs : regular
          ch = pick(base)
        }
        if (extOf(ch) === 'gif') gifHit++
        counter[ch] = (counter[ch] ?? 0) + 1
      }
      const maxRepeat = Math.max(...Object.values(counter))
      const distinct = Object.keys(counter).length
      detail = `300 次：动态 ${(gifHit / 3).toFixed(0)}%  收藏 ${(colHit / 3).toFixed(0)}%  用到 ${distinct} 张  最多一张 ${maxRepeat} 次`
      if (gifHit / 300 < 0.5) p.push('动态图占比不足 50%')
      if (collected.length > 0 && colHit === 0) p.push('收藏的表情一次都没被选中')
      if (distinct < 8) p.push(`只用到 ${distinct} 张，太集中`)
    }
    add('表情分布', p.length === 0, p.length ? p.join('；') : detail)
  }

  // ============================================================
  // ⑩ RVC 环境（唱歌那套还在不在）
  // ============================================================
  {
    const p = []
    let detail = ''
    const rvc = rvcDir
    if (!rvc || !fs.existsSync(rvc)) {
      detail = '没装（不影响她说话）'
    } else {
      const app = path.join(rvc, 'app', 'Retrieval-based-Voice-Conversion-WebUI-main')
      const venv = path.join(rvc, 'venv', 'Scripts', 'python.exe')
      const model = path.join(app, 'assets', 'weights', 'dafeiyu.pth')
      const hubert = path.join(app, 'assets', 'hubert_base', 'config.json')
      const idx = path.join(app, 'assets', 'indices')
      const miss = []
      if (!fs.existsSync(venv)) miss.push('venv')
      if (!fs.existsSync(model)) miss.push('模型')
      if (!fs.existsSync(hubert)) miss.push('hubert')
      if (!fs.existsSync(idx) || fs.readdirSync(idx).filter(f => f.endsWith('.index')).length === 0) miss.push('索引')

      // 曲库
      const songDir = path.join(workspace, '歌曲')
      const songs = fs.existsSync(songDir)
        ? fs.readdirSync(songDir).filter(f => /\.(mp3|wav|m4a|flac)$/i.test(f))
        : []

      if (miss.length) p.push(`RVC 缺件：${miss.join(',')}`)
      else detail = `RVC 环境完整，曲库 ${songs.length} 首`
    }
    add('唱歌环境', p.length === 0, p.length ? p.join('；') : detail)
  }

  // ============================================================
  // ⑪ 全量历史扫描（把过去所有日志过一遍，找长期问题）
  // ============================================================
  {
    const p = []
    let detail = ''
    const allLogs = fs.existsSync(logDir)
      ? fs.readdirSync(logDir).filter(f => /^bridge-.*\.log$/.test(f)).sort()
      : []
    let totalLines = 0, totalErrs = 0
    const errKinds = {}
    const slowDays = []
    for (const f of allLogs) {
      const lines = fs.readFileSync(path.join(logDir, f), 'utf8').split('\n')
      const errs = lines.filter(l => l.includes('ERR '))
      totalLines += lines.length
      totalErrs += errs.length
      for (const e of errs) {
        const k = (e.split('ERR ')[1] ?? '').slice(0, 30).replace(/\d+/g, 'N').trim()
        errKinds[k] = (errKinds[k] ?? 0) + 1
      }
      if (lines.length > 20000) slowDays.push(f)
    }
    detail = `${allLogs.length} 天 / ${totalLines} 行 / ${totalErrs} 错`
    const top = Object.entries(errKinds).sort((a, b) => b[1] - a[1]).slice(0, 3)
    if (top.length) detail += `  历史前 3：${top.map(([k, n]) => `${n}×${k.slice(0, 18)}`).join(' / ')}`
    // 同一个错误累计超过 30 次就是系统性的
    const chronic = top.filter(([, n]) => n > 30)
    if (chronic.length) p.push(`${chronic.length} 个错误累计超 30 次（系统性问题）：${chronic[0][0]}`)
    add('历史全扫', p.length === 0, p.length ? p.join('；') : detail)
  }

  // ============================================================
  // ⑫ 活性检测（最重要的一层）
  //
  // 前十一项都在问"数据在不在"。这一项问的是"数据在不在变"。
  // 好感三个月不动、情绪永远是 0、愿望池不生长 —— 这些数据全都"存在"，
  // 前十一项一个都不会报，但它们全是坏的。
  // ============================================================
  {
    const p = []
    const detail = []
    const now = Date.now()

    // ---- 好感：最近 7 天有没有任何一条变化记录 ----
    if (aff?.people) {
      const entries = Object.entries(aff.people)
      const recent = entries.filter(([, v]) => {
        const h = v?.history ?? []
        const last = h.length > 0 ? new Date(h[h.length - 1].date ?? h[h.length - 1].at ?? 0).getTime() : 0
        return last > 0 && (now - last) < 7 * DAY
      })
      const everChanged = entries.filter(([, v]) => (v?.history ?? []).length > 0)
      detail.push(`好感 ${everChanged.length}/${entries.length} 人有过变化`)

      // 先看最近两天到底有没有人跟她说话。没人说话，好感不动是正常的，
      // 这时候报"机制坏了"是冤枉她。
      let chatRecently = 0
      for (let i = 0; i < 2; i++) {
        const d = dayOf(new Date(now - i * DAY))
        const f = path.join(logDir, `chat-${d}.log`)
        if (!fs.existsSync(f)) continue
        chatRecently += fs.readFileSync(f, 'utf8').split('\n').filter(l => l.trim()).length
      }
      const quiet = chatRecently < 20

      if (entries.length > 0 && everChanged.length === 0) {
        if (quiet) note('好感没有任何变化记录，但最近两天几乎没聊天，先不判错')
        else p.push('所有人的好感从来没有变化记录（好感机制没在工作）')
      } else if (entries.length > 1 && everChanged.length === 1) {
        if (quiet) note(`只有 ${everChanged.length} 人的好感有变化，最近聊天少，观察一天再说`)
        else p.push(`只有 ${everChanged.length} 个人的好感会变，其他 ${entries.length - 1} 人永远静止`)
      }
      if (entries.length > 0 && recent.length === 0 && everChanged.length > 0) {
        p.push('近 7 天没有任何好感变化（最近不活跃，或加分逻辑停了）')
      }
    }

    // ---- 情绪：最近 3 天有没有 EMOTION/MOOD 记录 ----
    {
      let emoHits = 0
      let moodHits = 0
      for (let i = 0; i < 3; i++) {
        const d = dayOf(new Date(now - i * DAY))
        const f = path.join(logDir, `bridge-${d}.log`)
        if (!fs.existsSync(f)) continue
        const txt = fs.readFileSync(f, 'utf8')
        emoHits += (txt.match(/EMOTION\[/g) ?? []).length
        moodHits += (txt.match(/MOOD\[/g) ?? []).length
      }
      detail.push(`近3天 情绪 ${emoHits} / 小情绪 ${moodHits}`)
      if (emoHits === 0) p.push('近 3 天情绪一次都没变过（情绪状态机没在跑）')
    }

    // ---- 愿望：最近有没有新愿望 ----
    if (wishes?.wishes) {
      const newest = wishes.wishes.reduce((m, w) => {
        const t = new Date(w.created ?? 0).getTime()
        return t > m ? t : m
      }, 0)
      const days = newest > 0 ? ((now - newest) / DAY) : 999
      detail.push(`最新愿望 ${days < 900 ? days.toFixed(1) + ' 天前' : '没有'}`)
      if (wishes.wishes.length === 0) p.push('愿望池是空的')
      else if (days > 7) p.push(`愿望池 ${days.toFixed(0)} 天没进新的（seedWishFromDay 可能没在工作）`)
    }

    // ---- 记忆：温记忆最近有没有新增 ----
    if (memory?.warm) {
      const days = Object.keys(memory.warm).sort()
      const last = days.length > 0 ? new Date(days[days.length - 1]).getTime() : 0
      const gap = last > 0 ? (now - last) / DAY : 999
      detail.push(`温记忆最新 ${gap < 900 ? gap.toFixed(1) + ' 天前' : '没有'}`)
      if (days.length > 0 && gap > 2) p.push(`温记忆 ${gap.toFixed(0)} 天没新增（每日总结可能没在写）`)
    }

    // ---- 对话活跃度：最近 24 小时有没有真的聊 ----
    {
      let chatLines = 0
      for (let i = 0; i < 2; i++) {
        const d = dayOf(new Date(now - i * DAY))
        const f = path.join(logDir, `chat-${d}.log`)
        if (!fs.existsSync(f)) continue
        chatLines += fs.readFileSync(f, 'utf8').split('\n').filter(l => l.trim()).length
      }
      detail.push(`近48h 对话 ${chatLines} 行`)
      if (chatLines === 0) notes.push('近 48 小时没有任何对话（可能只是没人说话）')
    }

    // ---- 表情：最近 3 天有没有发过 ----
    {
      let sent = 0
      let collected = 0
      for (let i = 0; i < 3; i++) {
        const d = dayOf(new Date(now - i * DAY))
        const f = path.join(logDir, `bridge-${d}.log`)
        if (!fs.existsSync(f)) continue
        const txt = fs.readFileSync(f, 'utf8')
        sent += (txt.match(/IMAGE 发给/g) ?? []).length
        collected += (txt.match(/STICKER 收到/g) ?? []).length
      }
      detail.push(`近3天 发表情 ${sent} / 收 ${collected}`)
      if (sent === 0) p.push('近 3 天一张表情都没发（表情机制可能断了）')
    }

    // ---- 定时任务：最近的夜间任务跑过没有 ----
    {
      const nightLog = path.join(logDir, `bridge-${dayKey}.log`)
      const y = dayOf(new Date(now - DAY))
      const yLog = path.join(logDir, `bridge-${y}.log`)
      let nightRan = false
      for (const f of [nightLog, yLog]) {
        if (!fs.existsSync(f)) continue
        const txt = fs.readFileSync(f, 'utf8')
        if (/NIGHT .*日志已写/.test(txt)) nightRan = true
      }
      detail.push(`夜记 ${nightRan ? '跑过' : '没跑过'}`)
      if (!nightRan) p.push('近两天没有夜间日志记录（23:50 的定时任务可能没执行）')
    }

    add('活性', p.length === 0, p.length ? p.join('；') : detail.join('，'))
  }

  return { zones, failed, notes }
}

/** 拼成给人看的报告。 */
export function formatDeep(r, when = '') {
  const lines = [`【深度体检 ${when}】`, '']
  for (const z of r.zones) {
    lines.push(`${z.ok ? '✔' : '✘'} ${z.name}`)
    lines.push(`   ${z.detail}`)
  }
  if (r.notes.length > 0) {
    lines.push('')
    lines.push('· 备注（不一定是错）：')
    for (const n of r.notes) lines.push(`  ${n}`)
  }
  lines.push('')
  if (r.failed.length === 0) {
    lines.push('七个模块全部正常。')
  } else {
    lines.push(`有 ${r.failed.length} 处要处理：`)
    for (const f of r.failed) lines.push(`· ${f}`)
  }
  return lines.join('\n')
}
