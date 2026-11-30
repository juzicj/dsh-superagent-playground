/**
 * 五个模块的体检：记忆 / 情感 / 桥 / 语音 / 日志
 *
 * 只读，不改任何数据。发现问题返回 failed 列表，由调用方决定要不要发给人。
 */
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'

/**
 * @param {object} o
 * @param {string} o.root       qqbot 根目录
 * @param {string} o.workspace  工作区（表情/歌曲/日报 在这下面）
 * @param {number[]} o.ports    要探的端口
 * @param {string[]} o.allowUsers 白名单
 * @param {string} o.voiceCache 语音缓存目录
 * @param {string} o.dayKey     当天标识
 */
export async function moduleCheck(o) {
  const { root, workspace, ports = [3000, 15500], allowUsers = [], voiceCache, dayKey } = o
  const stateDir = path.join(root, 'state')
  const logDir = path.join(root, 'logs')
  const report = { zones: [], failed: [] }

  const readJson = (name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(stateDir, name), 'utf8'))
    } catch {
      return null
    }
  }
  const probe = (port) => new Promise((resolve) => {
    const s = new net.Socket()
    const done = (ok) => { try { s.destroy() } catch {}; resolve(ok) }
    s.setTimeout(1200)
    s.once('connect', () => done(true))
    s.once('timeout', () => done(false))
    s.once('error', () => done(false))
    s.connect(port, '127.0.0.1')
  })
  const add = (name, ok, detail) => {
    report.zones.push({ name, ok, detail })
    if (!ok) report.failed.push(`${name}：${detail}`)
  }

  // ---------- 1. 记忆 ----------
  {
    const memory = readJson('memory.json')
    const digests = readJson('digests.json')
    const aff = readJson('affection.json')
    const wishes = readJson('wishes.json')
    const problems = []
    let detail = ''

    if (!memory) problems.push('memory.json 读不到')
    else {
      const hot = Object.keys(memory.hot ?? {}).length
      const warm = Object.keys(memory.warm ?? {}).length
      const cold = (memory.cold ?? []).length
      const dream = memory.dream?.date ?? '无'
      detail = `热${hot}/温${warm}/冷${cold}/梦${dream}`
      if (warm === 0) problems.push('温记忆是空的')
      if (dream === '无') problems.push('没有梦')
    }
    if (!aff?.people) problems.push('affection.json 结构不对')
    else {
      const missing = allowUsers.filter(u => !aff.people[String(u)])
      if (missing.length > 0) problems.push(`好感缺 ${missing.length} 人：${missing.join(',')}`)
      detail += `  好感 ${Object.keys(aff.people).length} 人`
    }
    if (wishes?.wishes && wishes.wishes.length > 0) {
      detail += `  愿望 ${wishes.wishes.length} 条`
    }
    if (digests && typeof digests === 'object') {
      detail += `  digest ${Object.keys(digests).length} 条`
    }
    add('记忆', problems.length === 0, problems.length ? problems.join('；') : detail)
  }

  // ---------- 2. 情感 ----------
  {
    const emo = readJson('emotion.json')
    const problems = []
    let detail = ''
    if (!emo?.people) problems.push('emotion.json 不是按人独立的结构')
    else {
      const keys = Object.keys(emo.people)
      const vals = keys.map(k => Number(emo.people[k]?.intensity ?? 0))
      const bad = vals.filter(v => !Number.isFinite(v) || v < 0 || v > 5)
      if (bad.length > 0) problems.push(`有 ${bad.length} 个强度越界（应 0~5）`)
      const hasDefault = keys.includes('default')
      detail = `${keys.length} 个 key，强度 ${Math.min(...vals)}~${Math.max(...vals)}`
      if (!hasDefault) problems.push('缺 default 兜底（群聊会用）')
    }
    add('情感', problems.length === 0, problems.length ? problems.join('；') : detail)
  }

  // ---------- 3. 桥 ----------
  {
    const problems = []
    const ups = []
    for (const p of ports) {
      const ok = await probe(p)
      ups.push(`${p}${ok ? '✔' : '✘'}`)
      if (!ok) problems.push(`端口 ${p} 没在监听`)
    }
    const sessions = readJson('sessions.json')
    const nSess = sessions ? Object.keys(sessions).length : 0
    const turns = readJson('session-turns.json')
    const nTurns = turns ? Object.keys(turns).length : 0
    add('桥', problems.length === 0, problems.length ? problems.join('；') : `${ups.join(' ')}  会话 ${nSess} 个，轮次记录 ${nTurns} 条`)
  }

  // ---------- 4. 语音 ----------
  {
    const problems = []
    let detail = ''
    if (!voiceCache || !fs.existsSync(voiceCache)) {
      problems.push(`语音缓存目录不存在：${voiceCache}`)
    } else {
      const n = fs.readdirSync(voiceCache).filter(f => f.endsWith('.mp3')).length
      detail = `缓存 ${n} 条`
      if (n === 0) problems.push('语音缓存是空的（每次都要现合成，很慢）')
    }
    // 表情库一起看：语音和表情都是"她发出去的东西"
    const stickDir = path.join(workspace, '表情')
    if (fs.existsSync(stickDir)) {
      const files = fs.readdirSync(stickDir).filter(f => /\.(png|jpg|jpeg|gif|webp)$/i.test(f))
      const tooBig = files.filter(f => fs.statSync(path.join(stickDir, f)).size > 1_500_000)
      detail += `  表情 ${files.length} 张`
      if (tooBig.length > 0) problems.push(`${tooBig.length} 张表情超过 1.5MB 发不出去`)
    } else {
      problems.push('表情目录不存在')
    }
    add('语音', problems.length === 0, problems.length ? problems.join('；') : detail)
  }

  // ---------- 5. 日志 ----------
  {
    const problems = []
    let detail = ''
    const today = path.join(logDir, `bridge-${dayKey}.log`)
    if (!fs.existsSync(today)) {
      problems.push(`今天的日志不存在：bridge-${dayKey}.log`)
    } else {
      const txt = fs.readFileSync(today, 'utf8')
      const lines = txt.split('\n')
      const errs = lines.filter(l => l.includes('ERR '))
      detail = `今天 ${lines.length} 行，错误 ${errs.length} 条`
      if (errs.length > 0) {
        // 只报最近 3 类，避免刷屏
        const kinds = {}
        for (const e of errs) {
          const k = (e.split('ERR ')[1] ?? '').slice(0, 40).replace(/\d+/g, 'N')
          kinds[k] = (kinds[k] ?? 0) + 1
        }
        const top = Object.entries(kinds).sort((a, b) => b[1] - a[1]).slice(0, 3)
        detail += '  ' + top.map(([k, n]) => `${n}×${k}`).join(' / ')
        problems.push(`有 ${errs.length} 条错误`)
      }
    }
    // 跨零点检查：昨天的日志还在写？
    const d = new Date(Date.now() - 86_400_000)
    const pad = n => String(n).padStart(2, '0')
    const y = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    const yFile = path.join(logDir, `bridge-${y}.log`)
    if (y !== dayKey && fs.existsSync(yFile)) {
      const mtime = fs.statSync(yFile).mtime
      if (Date.now() - mtime.getTime() < 10 * 60_000) {
        problems.push('昨天的日志还在被写（跨零点没切文件）')
      }
    }
    add('日志', problems.length === 0, problems.length ? problems.join('；') : detail)
  }

  return report
}

/** 把体检结果拼成一段人话（发给她爸看的那种）。 */
export function formatCheck(report, when = '') {
  const head = `【模块自检${when ? ' ' + when : ''}】`
  const body = report.zones.map(z => `${z.ok ? '✔' : '✘'} ${z.name}  ${z.detail}`).join('\n')
  if (report.failed.length === 0) return `${head}\n${body}\n\n五个模块都正常。`
  return `${head}\n${body}\n\n有 ${report.failed.length} 处要你看：\n${report.failed.map(f => '· ' + f).join('\n')}`
}
