/**
 * 人物性格档案
 *
 * 每个人的聊天特征单独统计、单独存、单独判定——白名单里的八个人不该共用一套说话方式。
 *
 * 两层：
 *   stats    纯代码统计，每轮对话更新。客观、不会瞎判。
 *   profile  性格画像。规则先粗判，每天再用 dsh 结合聊天原文补细。
 *
 * 判定原则：数据不够就说"还不了解"，不硬编一个性格出来。
 */
import fs from 'node:fs'
import path from 'node:path'

let FILE = ''
let DATA = {}
let log = () => {}

export function initPersonality({ stateDir, log: _log }) {
  FILE = path.join(stateDir, 'personality.json')
  log = _log ?? (() => {})
  try {
    DATA = JSON.parse(fs.readFileSync(FILE, 'utf8'))
  } catch {
    DATA = {}
  }
}

function save() {
  // 原子写：这份每条消息都会落盘，直接 writeFile 被强杀就可能写坏。
  const tmp = `${FILE}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(DATA, null, 2), 'utf8')
    fs.renameSync(tmp, FILE)
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch {}
    log('WARN 写 personality.json 失败 ' + error.message)
  }
}

function blank() {
  return {
    stats: {
      msgs: 0,
      chars: 0,
      questions: 0,
      nightMsgs: 0,
      praise: 0,
      complain: 0,
      selfDisclose: 0,
      polite: 0,
      swear: 0,
      emoji: 0,
      firstAt: '',
      lastAt: '',
      byHour: {},
    },
    profile: null,
  }
}

export function getPerson(qq) {
  return DATA[String(qq)] ?? null
}

/** 每轮对话更新统计。纯计数，不改画像。 */
export function recordMessage(qq, text, opts = {}) {
  const key = String(qq)
  if (!key) return
  const rec = DATA[key] ?? blank()
  const s = rec.stats
  const said = String(text ?? '').trim()
  if (said.length > 0) {
    s.msgs += 1
    s.chars += said.length
    if (/(吗|什么|怎么|哪|谁|为啥|为什么|是不是|有没有|能不能|要不要|好不好|[?？])/.test(said)) s.questions += 1
    if (/(好厉害|真棒|厉害|喜欢你|乖|辛苦|谢谢|抱抱|亲亲|可爱)/.test(said)) s.praise += 1
    if (/(烦|累|难受|不想|郁闷|难受|崩溃|烦死|难受)/.test(said)) s.complain += 1
    if (/^(我|俺|咱)/.test(said) && said.length > 6) s.selfDisclose += 1
    if (/(谢谢|麻烦|请|不好意思|抱歉)/.test(said)) s.polite += 1
    if (/(他妈的|卧槽|操|靠|傻逼|滚)/.test(said)) s.swear += 1
    // QQ 表情在消息里是单独类型，这里只看文本里的 emoji 字符
    if (/[\u{1F300}-\u{1FAFF}]/u.test(said)) s.emoji += 1
  }
  const hour = opts.hour ?? new Date().getHours()
  s.byHour[hour] = (s.byHour[hour] ?? 0) + 1
  if (hour >= 0 && hour < 6) s.nightMsgs += 1
  const now = new Date().toISOString()
  if (!s.firstAt) s.firstAt = now
  s.lastAt = now
  DATA[key] = rec
  save()
}

/** 从 stats 里算出几个比值，给规则判定和 dsh 提示用。 */
export function ratios(qq) {
  const rec = getPerson(qq)
  if (!rec) return null
  const s = rec.stats
  const n = Math.max(1, s.msgs)
  const busiest = Object.entries(s.byHour ?? {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([h, c]) => `${h}点(${c})`)
  return {
    msgs: s.msgs,
    avgLen: +(s.chars / n).toFixed(1),
    questionRate: +(s.questions / n).toFixed(2),
    nightRate: +(s.nightMsgs / n).toFixed(2),
    praiseRate: +(s.praise / n).toFixed(2),
    complainRate: +(s.complain / n).toFixed(2),
    selfDiscloseRate: +(s.selfDisclose / n).toFixed(2),
    politeRate: +(s.polite / n).toFixed(2),
    swearRate: +(s.swear / n).toFixed(2),
    emojiRate: +(s.emoji / n).toFixed(2),
    busiestHours: busiest.join('、'),
  }
}

/**
 * 规则判定：先给一个粗画像，数据不够就返回 null（别硬编）。
 * 判据都写死了，不做玄学推断。
 */
export function roughProfile(qq) {
  const r = ratios(qq)
  if (!r || r.msgs < 20) return null   // 20 条以下不判，样本太小

  const traits = []
  // 话多话少
  if (r.avgLen >= 20) traits.push('话密，一开口就是一段')
  else if (r.avgLen <= 8) traits.push('话短，基本一句就完')
  // 提问习惯
  if (r.questionRate >= 0.25) traits.push('爱问，习惯把话头递回来')
  else if (r.questionRate <= 0.05) traits.push('很少发问，多是陈述')
  // 时段
  if (r.nightRate >= 0.3) traits.push('夜里话明显比白天多')
  // 情绪倾向
  if (r.complainRate >= 0.15) traits.push('经常说累、说烦')
  if (r.praiseRate >= 0.1) traits.push('嘴甜，爱夸人')
  // 表达习惯
  if (r.politeRate >= 0.15) traits.push('客气，说话带敬语')
  else if (r.politeRate <= 0.03) traits.push('说话直，不绕弯')
  if (r.swearRate >= 0.08) traits.push('说话带脏字，不避讳')
  // 自我暴露
  if (r.selfDiscloseRate >= 0.3) traits.push('愿意讲自己的事')

  // 定一个主类型
  let type = '普通人'
  if (r.nightRate >= 0.35 && r.avgLen >= 12) type = '夜聊型'
  else if (r.avgLen <= 8 && r.politeRate < 0.05) type = '寡言直给型'
  else if (r.complainRate >= 0.15) type = '情绪倾诉型'
  else if (r.praiseRate >= 0.12) type = '嘴甜黏人型'
  else if (r.questionRate >= 0.25) type = '爱问型'
  else if (r.selfDiscloseRate >= 0.3) type = '自述型'

  return {
    type,
    traits,
    ratios: r,
    confidence: Math.min(0.9, 0.3 + r.msgs / 500),
    source: 'rule',
  }
}

/** 把画像存起来（规则判定或 dsh 判定的结果都走这）。 */
export function saveProfile(qq, profile) {
  const key = String(qq)
  const rec = DATA[key] ?? blank()
  rec.profile = { ...profile, judgedAt: new Date().toISOString() }
  DATA[key] = rec
  save()
}

/** 生成给 dsh 看的统计摘要（判定人格时用）。 */
export function statsBrief(qq) {
  const r = ratios(qq)
  if (!r) return ''
  return [
    `消息 ${r.msgs} 条，平均 ${r.avgLen} 字`,
    `提问率 ${(r.questionRate * 100).toFixed(0)}%，夜里说的话占 ${(r.nightRate * 100).toFixed(0)}%`,
    `夸人 ${(r.praiseRate * 100).toFixed(0)}%，抱怨 ${(r.complainRate * 100).toFixed(0)}%，说自己 ${(r.selfDiscloseRate * 100).toFixed(0)}%`,
    `客气 ${(r.politeRate * 100).toFixed(0)}%，脏话 ${(r.swearRate * 100).toFixed(0)}%`,
    r.busiestHours ? `最常出现的时段：${r.busiestHours}` : '',
  ].filter(Boolean).join('；')
}

/** 聊天时注入的画像块。没画像就返回空。 */
export function personalityBlock(qq) {
  const rec = getPerson(qq)
  const p = rec?.profile
  if (!p) return ''
  const lines = []
  if (p.type) lines.push(`他大概是${p.type}。`)
  if (Array.isArray(p.howToTalk) && p.howToTalk.length > 0) {
    lines.push('跟他说话时：' + p.howToTalk.join('；') + '。')
  } else if (p.howToTalk && typeof p.howToTalk === 'string') {
    lines.push('跟他说话时：' + p.howToTalk + '。')
  }
  if (Array.isArray(p.traits) && p.traits.length > 0) {
    lines.push('他的习惯：' + p.traits.slice(0, 4).join('、') + '。')
  }
  if (lines.length === 0) return ''
  return `\n\n【你对这个人的判断（自己总结的，不是他说的）】\n${lines.join('\n')}\n别照着念，心里有数就行。】\n`
}

export function allQQ() {
  return Object.keys(DATA)
}
