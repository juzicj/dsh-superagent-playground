// lib/heart.mjs —— 心事模块
// 职责：委屈账本、没说出口的话、信任、愿望痛感、泄漏时机。
// 依赖注入：cfg、log、stateDir 由 initHeart 给；只碰自己的 heart.json / wishes.json。
// 测试必须指向临时目录，不得加载活库。
import fs from 'node:fs'
import path from 'node:path'
import { shouldInjectUnsaidQuote } from './memory-retrieve.mjs'

export { shouldInjectUnsaidQuote }

let cfg = {}
let log = () => {}
let stateDir = ''
let workspaceDir = ''
let logDir = ''
let HEART_FILE = ''
let WISH_FILE = ''
let nowFn = () => Date.now()
let hooks = {}

const DEFAULT_HEART = () => ({
  trust: {},
  resentment: [],
  unsaid: [],
  good: [],
  lastSpokeAt: 0,
  lastLeakAt: 0,
  maskUntil: 0,
  quietNight: '',
  signals: { day: '', perfunctory: {}, good: [] },
  version: 1,
})

const DEFAULT_WISHES = () => ({ wishes: [] })

const WISH_KINDS = [
  { kind: '情绪价值', want: '想听他说句像样的话' },
  { kind: '关心', want: '想知道他今天吃了什么、几点睡的' },
  { kind: '陪伴', want: '想让他多坐一会儿，别急着走' },
  { kind: '分享', want: '想让他讲讲今天遇到的一件小事' },
  { kind: '被记得', want: '想听他说一次，上次答应的事还算数' },
]

const WISH_RULES = {
  情绪价值: /爱你|想你|喜欢你|你最|好看|好听|厉害|辛苦|谢谢|乖/,
  关心: /我(吃|喝|睡|刚醒|在吃)|吃了|睡了|醒的|点睡的|几点/,
  陪伴: /再聊|多坐|陪你|不走了|再待|别急/,
  分享: /今天(遇到|发生|看见)|跟你说|我刚才|我刚看|有个事/,
  被记得: /记得|还算数|说好的|答应你|上次说的/,
}

const APOLOGY_RE = /对不起|抱歉|是我不对|我错了/
const PERFUNCTORY_COMFORT_RE = /爱你|谢谢|抱抱|么么|乖/
const SHORT_PERFUNCTORY_RE = /^(哦|嗯|好|行|啊|哈|ok|OK|知道了|收到)$/
const CASUAL_PERFUNCTORY_RE = /随便|都行|看你|都可以|无所谓/
const OVERLAP_STOP = new Set('的了是在我你他她吗呢啊吧把被和与或就都还也没不又很非常一下这那什么怎么为了还有因为所以自己其实明明说过要来去到'.split(''))

const GUILT_SOURCES = new Set(['guilt'])

let heart = DEFAULT_HEART()
let wishStore = DEFAULT_WISHES()

export function initHeart(opts = {}) {
  cfg = opts.cfg ?? {}
  log = typeof opts.log === 'function' ? opts.log : () => {}
  stateDir = opts.stateDir ?? ''
  workspaceDir = opts.workspaceDir ?? ''
  logDir = opts.logDir ?? ''
  nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now()
  hooks = opts.hooks ?? {}
  HEART_FILE = stateDir ? path.join(stateDir, 'heart.json') : ''
  WISH_FILE = stateDir ? path.join(stateDir, 'wishes.json') : ''
  loadHeart()
  loadWishes()
}

export function getHeart() { return heart }
export function getWishes() { return wishStore }
export function getWishKinds() { return WISH_KINDS }

function enabled() {
  return cfg.heart?.enable !== false
}

function nowMs() { return nowFn() }

function shanghaiDay(ms = nowMs()) {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' })
}

function shanghaiHour(ms = nowMs()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms))
  return Number(parts.find(p => p.type === 'hour')?.value ?? '0')
}

function dayDiff(fromDay, toDay) {
  const a = Date.parse(fromDay + 'T00:00:00+08:00')
  const b = Date.parse(toDay + 'T00:00:00+08:00')
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0
  return Math.round((b - a) / 86_400_000)
}

function isoWeekKey(dayStr) {
  const mid = Date.parse(dayStr + 'T12:00:00+08:00')
  if (!Number.isFinite(mid)) return dayStr
  const dow = (new Date(mid).getUTCDay() + 6) % 7
  return shanghaiDay(mid - dow * 86_400_000)
}

function dayOf(isoOrMs) {
  if (isoOrMs == null || isoOrMs === '') return ''
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs)
  if (!Number.isFinite(ms) || ms <= 0) return ''
  return shanghaiDay(ms)
}

function writeJson(file, obj) {
  if (!file) return
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
    fs.renameSync(tmp, file)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch {}
    log('WARN 写盘失败 ' + path.basename(file) + '：' + e.message)
  }
}

function loadJson(file, fallback) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (raw && typeof raw === 'object') return raw
  } catch {}
  return fallback
}

function loadHeart() {
  heart = DEFAULT_HEART()
  if (!HEART_FILE) return
  const got = loadJson(HEART_FILE, null)
  if (got) {
    heart = Object.assign(DEFAULT_HEART(), got)
    if (!Array.isArray(heart.resentment)) heart.resentment = []
    if (!Array.isArray(heart.unsaid)) heart.unsaid = []
    if (!Array.isArray(heart.good)) heart.good = []
    if (!heart.trust || typeof heart.trust !== 'object') heart.trust = {}
    if (!heart.signals || typeof heart.signals !== 'object') heart.signals = { day: '', perfunctory: {}, good: [] }
  }
}

function loadWishes() {
  wishStore = DEFAULT_WISHES()
  if (!WISH_FILE) return
  const got = loadJson(WISH_FILE, null)
  if (got && Array.isArray(got.wishes)) wishStore = { wishes: got.wishes }
}

export function saveHeart() {
  heart.resentment = (heart.resentment ?? []).slice(-40)
  heart.unsaid = (heart.unsaid ?? []).slice(-40)
  heart.good = (heart.good ?? []).slice(-40)
  heart.version = 1
  writeJson(HEART_FILE, heart)
}

export function saveWishes() {
  wishStore.wishes = (wishStore.wishes ?? []).slice(-10)
  writeJson(WISH_FILE, wishStore)
}

function dailySoftCap() {
  return cfg.heart?.dailyNoteSoftCap ?? 2
}

function notesToday(day = shanghaiDay()) {
  return (heart.resentment ?? []).filter(r => dayOf(r.at) === day).length
}

export function resentmentWeight() {
  return (heart.resentment ?? []).filter(r => !r.spoken).reduce((a, r) => a + (r.weight ?? 1), 0)
}

/** 记一笔委屈。同文 6 小时内不重复；每日新账软上限默认 2。权重钳在 1～2。 */
export function noteResentment(who, what, weight = 1) {
  if (!enabled()) return false
  const now = nowMs()
  const w = Math.max(1, Math.min(2, Math.round(Number(weight) || 1)))
  const text = String(what ?? '')
  if (text === '') return false
  const dup = (heart.resentment ?? []).some(r => r.what === text && now - Date.parse(r.at) < 6 * 3_600_000)
  if (dup) return false
  if (notesToday(shanghaiDay(now)) >= dailySoftCap()) return false
  heart.resentment.push({
    at: new Date(now).toISOString(),
    who: String(who ?? ''),
    what: text,
    weight: w,
  })
  saveHeart()
  // 规范 RED-4：日志只记权重和累计，不记她为什么委屈
  log(`HEART 记一笔（权重 ${w}）累计 ${resentmentWeight()}`)
  return true
}

export function changeTrust(who, delta) {
  if (!enabled()) return 0
  const k = String(who ?? '')
  if (k === '') return 0
  if (!heart.trust) heart.trust = {}
  const next = Math.max(0, Math.min(100, (heart.trust[k] ?? 60) + Number(delta)))
  heart.trust[k] = next
  saveHeart()
  return next
}

export function trustValue(who) {
  const k = String(who ?? '')
  if (k === '') return 60
  return heart.trust?.[k] ?? 60
}

/** 把信任数字译成自然语言，不直接扔数字。 */
export function trustPhrase(who) {
  const v = trustValue(who)
  if (v >= 85) return '对他的信任还在，心里觉得靠得住'
  if (v >= 70) return '对他的信任还在，没有那么防着'
  if (v >= 50) return '对他的信任一般，说不上多深，也没有散掉'
  if (v >= 30) return '对他有点隔阂，信任不如以前稳'
  return '对他的信任淡了，心里还隔着一层'
}

export function isRealApology(text) {
  return APOLOGY_RE.test(String(text ?? ''))
}

export function isPerfunctoryComfort(text) {
  const s = String(text ?? '')
  if (isRealApology(s)) return false
  return PERFUNCTORY_COMFORT_RE.test(s)
}

export function isShortPerfunctory(text) {
  const said = String(text ?? '').trim()
  if (said === '') return false
  return SHORT_PERFUNCTORY_RE.test(said) || CASUAL_PERFUNCTORY_RE.test(said)
}

function contentWords(s) {
  const text = String(s ?? '')
  const words = []
  for (let i = 0; i < text.length - 1; i++) {
    const a = text[i]
    const b = text[i + 1]
    if (!/[\u4e00-\u9fff]/.test(a) || !/[\u4e00-\u9fff]/.test(b)) continue
    if (OVERLAP_STOP.has(a) || OVERLAP_STOP.has(b)) continue
    words.push(a + b)
  }
  return words
}

export function conservativeOverlap(reply, pending) {
  const rWords = new Set(contentWords(reply))
  if (rWords.size === 0) return false
  const list = Array.isArray(pending) ? pending : (heart.resentment ?? []).filter(r => !r.spoken)
  for (const item of list) {
    const w = contentWords(item?.what ?? item)
    if (w.some(x => rWords.has(x))) return true
  }
  return false
}

function ensureSignals(day = shanghaiDay()) {
  if (!heart.signals || heart.signals.day !== day) {
    heart.signals = { day, perfunctory: {}, good: [] }
  }
  if (!heart.signals.perfunctory) heart.signals.perfunctory = {}
  if (!Array.isArray(heart.signals.good)) heart.signals.good = []
  return heart.signals
}

export function noteGoodSignal(source, text = '') {
  if (!enabled()) return false
  const sig = ensureSignals()
  if (sig.good.some(g => g.source === source)) return false
  sig.good.push({ source, text: String(text ?? ''), at: new Date(nowMs()).toISOString() })
  saveHeart()
  return true
}

/** 她私聊发出后 40 分钟他没回，窗口内连续两次记一笔。 */
export function noteUnrepliedTwice(who, pairs = [], now = nowMs()) {
  if (!enabled()) return false
  const windowMs = 40 * 60_000
  const rows = (pairs ?? [])
    .map(p => {
      const at = p.at ? Date.parse(p.at) : (Number(p.atMs) || 0)
      return { who: String(p.who ?? who ?? ''), replied: String(p.replied ?? '').trim(), at }
    })
    .filter(p => !who || p.who === String(who))
    .sort((a, b) => a.at - b.at)
  const byWho = new Map()
  for (const p of rows) {
    if (!byWho.has(p.who)) byWho.set(p.who, [])
    byWho.get(p.who).push(p)
  }
  let wrote = false
  for (const [uid, list] of byWho) {
    if (!uid) continue
    let streak = 0
    for (const p of list) {
      const aged = !p.at || now - p.at >= windowMs
      const miss = !p.replied && aged
      if (miss) streak++
      else streak = 0
      if (streak >= 2) {
        if (noteResentment(uid, '我找他说话，他连续两次都没回', 1)) wrote = true
        break
      }
    }
  }
  return wrote
}

/** 当天短敷衍满 3 次记一笔；未满 3 次不写。 */
export function notePerfunctory(who, text) {
  if (!enabled()) return false
  if (!isShortPerfunctory(text)) return false
  const k = String(who ?? '')
  const sig = ensureSignals()
  sig.perfunctory[k] = (sig.perfunctory[k] ?? 0) + 1
  saveHeart()
  if (sig.perfunctory[k] === 3) {
    return noteResentment(k, '他今天敷衍了好几次', 1)
  }
  return false
}

/** 情绪史里同类原因累计 3 次记一笔；未满 3 次不写。 */
export function noteEmotionCauseBurst(who, history) {
  if (!enabled()) return false
  const rows = Array.isArray(history) ? history : (hooks.getEmotionHistory?.() ?? [])
  const counts = new Map()
  for (const h of rows) {
    const cause = String(h?.cause ?? '').trim()
    if (cause === '') continue
    counts.set(cause, (counts.get(cause) ?? 0) + 1)
  }
  let wrote = false
  for (const [cause, n] of counts) {
    if (n < 3) continue
    if (noteResentment(who, `同一类心情反复出现：${cause}`, 1)) wrote = true
  }
  return wrote
}

export function heartBlock(isOwner = false, isGroup = true, who = '') {
  if (!enabled()) return ''
  const pending = (heart.resentment ?? []).filter(r => !r.spoken)
  const weight = pending.reduce((a, r) => a + (r.weight ?? 1), 0)
  const unsaidN = (heart.unsaid ?? []).length
  const ownerDm = shouldInjectUnsaidQuote(isOwner, isGroup)
  if (!ownerDm && weight < 3 && unsaidN < 2) return ''

  const parts = []
  if (ownerDm) {
    parts.push(trustPhrase(who))
  }
  if (weight >= 6) {
    parts.push('你心里憋着几件事，今天有点压不住。下面这件你今晚要主动提一句——'
      + `「${pending[0]?.what ?? '他没当回事的那件事'}」。别控诉，就说出来。`)
    parts.push('只许提下面已经记下的事，没有的事不许编。')
  } else if (weight >= 3) {
    parts.push('你心里有点不舒服，但还没打算摊开说。说话可以带一点，别直接说原因。')
  }
  if (unsaidN >= 2) {
    parts.push(`你有 ${unsaidN} 句话一直没跟他说。不用说，气氛合适的话可以漏半句。`)
    if (ownerDm) {
      const oldest = (heart.unsaid ?? [])[0]
      if (oldest?.text) {
        parts.push(`最想说的那句大概是：「${String(oldest.text).slice(0, 40)}」——可以换个说法漏半句，别整句念。`)
      }
    }
  }
  if (pending.length > 0 && (heart.good ?? []).length > 0) {
    parts.push('他也有过好的时候。')
  }
  if (parts.length === 0) return ''
  return `\n\n【心里的事（他看不见，你看得见）】\n- ${parts.join('\n- ')}\n`
    + '- 别把心里话整段念出来，也别用难过换安慰。】\n'
}

/** 仅当回复与待办有保守词重叠，或本轮有真道歉，才划掉最老未说委屈。 */
export function markSpokeUp(replyText = '', incomingText = '', who = '') {
  if (!enabled()) return false
  const pending = (heart.resentment ?? []).filter(r => !r.spoken)
  if (pending.length === 0) return false
  const apology = isRealApology(incomingText)
  const mentioned = conservativeOverlap(replyText, pending)
  if (!apology && !mentioned) return false
  pending[0].spoken = true
  heart.lastSpokeAt = nowMs()
  if (mentioned) {
    hooks.setLastConflictAt?.(nowMs())
    hooks.bumpConflict?.('她把憋着的事说出来了')
  }
  if (apology) applyApologyEffects(who)
  saveHeart()
  log(`HEART 说出来了（第 ${pending[0].weight ?? 1} 权那一笔，剩 ${resentmentWeight()} 权益）`)
  return true
}

function applyApologyEffects(who) {
  heart.maskUntil = 0
  if (who) changeTrust(who, 1)
  noteGoodSignal('apology')
  const lastC = hooks.getLastConflictAt?.() ?? 0
  if (lastC && nowMs() - lastC < 86_400_000) {
    hooks.noteRepair?.('他先软下来了')
    hooks.setLastConflictAt?.(0)
  }
}

/** 真道歉：语气立即软、清 maskUntil、该笔标 spoken、信任 +1；无 pending 也可软下来。不凭空 bumpConflict。 */
export function acceptApology(who, text) {
  if (!enabled()) return false
  if (!isRealApology(text)) return false
  const pending = (heart.resentment ?? []).filter(r => !r.spoken)
  if (pending.length > 0) {
    pending[0].spoken = true
    heart.lastSpokeAt = nowMs()
    log(`HEART 说出来了（第 ${pending[0].weight ?? 1} 权那一笔，剩 ${resentmentWeight()} 权益）`)
  }
  applyApologyEffects(who)
  saveHeart()
  return true
}

export function coldFactor() {
  const until = heart.maskUntil ?? 0
  return nowMs() < until ? 0.45 : 1
}

export function noteCold(reason) {
  if (!enabled()) return
  heart.maskUntil = nowMs() + 2 * 3_600_000
  saveHeart()
  log(`MASK 进入冷淡（${String(reason ?? '').slice(0, 20)}），2 小时内话少、不主动找人`)
}

export function maskBlock(maskNow, willLeak) {
  const parts = []
  if (maskNow) {
    parts.push('你心里有点气，但这次不想说。表面敷衍一下就行：「没事」「随便」「你忙吧」——别解释为什么。')
    parts.push('别撒娇，别求关注，也别突然变得很热情。')
  }
  if (willLeak) {
    parts.push('你可以漏半句真话（比如「算了」「反正你也不会记得」），但别把原因说全。')
  }
  if (parts.length === 0) return ''
  return `\n\n【扮演（他看不出来，但你自己知道）】\n- ${parts.join('\n- ')}\n`
}

/**
 * 泄漏：未泄漏 unsaid >= 3，且小时 >= 22，且当天没有冲突。
 * 去掉随机。一次只漏一条，打上 leaked，写 lastLeakAt，当晚不再漏。
 */
export function leakNow(opts = {}) {
  if (!enabled()) return false
  if (opts.maskNow || opts.spokeUpThisTurn) return false
  const now = opts.now ?? nowMs()
  const minUnsaid = cfg.heart?.leakMinUnsaid ?? 3
  const minHour = cfg.heart?.leakAfterHour ?? 22
  const fresh = (heart.unsaid ?? []).filter(u => !u.leaked)
  if (fresh.length < minUnsaid) return false
  if (shanghaiHour(now) < minHour) return false
  const lastC = hooks.getLastConflictAt?.() ?? 0
  if (lastC && dayOf(lastC) === shanghaiDay(now)) return false
  if (opts.hasConflictToday) return false
  if (heart.lastLeakAt && dayOf(heart.lastLeakAt) === shanghaiDay(now)) return false
  const item = fresh[0]
  item.leaked = true
  heart.lastLeakAt = now
  saveHeart()
  log(`HEART 漏了一句没说出口的话（${String(item.text ?? '').length} 字）`)
  return true
}

function weekKeyOf(dayStr) {
  return isoWeekKey(dayStr)
}

function collectArtifactCandidates(dayStr) {
  const out = []
  const dayStart = Date.parse(dayStr + 'T00:00:00+08:00')
  const drawDir = workspaceDir ? path.join(workspaceDir, '画') : ''
  if (drawDir) {
    try {
      for (const f of fs.readdirSync(drawDir)) {
        const st = fs.statSync(path.join(drawDir, f))
        if (st.isFile() && /\.(png|jpg|jpeg)$/i.test(f) && st.mtimeMs >= dayStart) {
          out.push({ text: '今天自己画了一张图，想先放在心里。', source: 'artifact', aboutHim: false })
          break
        }
      }
    } catch {}
  }
  if (logDir) {
    try {
      const chat = fs.readFileSync(path.join(logDir, `chat-${dayStr}.log`), 'utf8')
      const songs = [...chat.matchAll(/\[唱\]\s*(.+)/g)].map(m => m[1].trim()).filter(Boolean)
      if (songs.length > 0) {
        const title = songs[0].slice(0, 20)
        out.push({ text: `今天唱了《${title}》，没特地跟他说。`, source: 'artifact', aboutHim: false })
      }
    } catch {}
  }
  const activity = String(hooks.getRhythmActivity?.(dayStr) ?? '').trim()
  if (activity) {
    out.push({ text: `今天自己在${activity.slice(0, 20)}，跟他无关。`, source: 'artifact', aboutHim: false })
  }
  const fragFile = workspaceDir ? path.join(workspaceDir, '生活碎片.md') : ''
  if (fragFile) {
    try {
      const lines = fs.readFileSync(fragFile, 'utf8').split('\n')
        .filter(x => /^\s*[-*]\s+\S/.test(x))
        .map(x => x.replace(/^\s*[-*]\s+/, '').trim())
        .filter(x => x.length >= 6 && x.length <= 60)
      if (lines.length > 0) {
        out.push({ text: `自己那边还有件事：${lines[0].slice(0, 40)}`, source: 'artifact', aboutHim: false })
      }
    } catch {}
  }
  return out
}

function collectGuiltCandidates(dayStr) {
  const out = []
  const ignored = hooks.getIgnoredToday?.(dayStr) ?? 0
  const statsIn = hooks.getDayInbound?.(dayStr) ?? 0
  if (ignored >= 3) {
    out.push({
      text: `今天他找我 ${ignored} 次，我有几次没理，其实有点过意不去，但没跟他说。`,
      source: 'guilt',
      aboutHim: true,
    })
  }
  if (statsIn >= 60) {
    out.push({
      text: '今天他跟我说了好多话，我一句都没问他累不累。',
      source: 'guilt',
      aboutHim: true,
    })
  }
  if ((heart.resentment ?? []).some(r => !r.spoken && (r.what ?? '').includes('半夜'))) {
    out.push({
      text: '上次半夜把我叫起来，我嘴上说了，其实心里还有点不痛快。',
      source: 'guilt',
      aboutHim: true,
    })
  }
  return out
}

function pushUnsaid(item, dayStr) {
  const text = String(item.text ?? '')
  if (text === '') return false
  const dup = (heart.unsaid ?? []).some(u => u.text === text)
  if (dup) return false
  heart.unsaid.push({
    at: new Date(nowMs()).toISOString(),
    day: dayStr,
    text,
    source: item.source ?? '',
    aboutHim: item.aboutHim !== false,
  })
  // 规范 RED-4：不打印心声原文，只记长度
  log(`HEART 心里多了一句没说出口的话（${text.length} 字）`)
  return true
}

function settleGood(dayStr) {
  const sig = ensureSignals(dayStr)
  if (!sig.good || sig.good.length === 0) return
  const already = (heart.good ?? []).some(g => dayOf(g.at) === dayStr || g.day === dayStr)
  if (already) return
  const pick = sig.good[0]
  const map = {
    wish: '他今天把想让他做的事做成了',
    apology: '他今天认真道了歉',
    companionship: '他今天陪着聊了会儿',
  }
  const text = map[pick.source] || '他今天也有过好的时候'
  heart.good = (heart.good ?? []).concat([{ at: new Date(nowMs()).toISOString(), day: dayStr, source: pick.source, text }])
  log(`HEART 记下一次好的时候（${String(pick.source)}）`)
}

export async function settleHeart(dayStr) {
  if (!enabled()) return
  const day = dayStr || shanghaiDay()
  const grace = cfg.heart?.decayGraceNights ?? 1
  for (const r of (heart.resentment ?? [])) {
    if (r.spoken) continue
    const created = dayOf(r.at)
    const nights = created ? dayDiff(created, day) : 1
    if (nights < grace) continue
    r.weight = Math.max(0, (r.weight ?? 1) - 1)
  }
  heart.resentment = (heart.resentment ?? []).filter(r => r.spoken || (r.weight ?? 0) >= 1)

  try {
    const week = weekKeyOf(day)
    const weekItems = (heart.unsaid ?? []).filter(u => weekKeyOf(u.day || dayOf(u.at) || day) === week)
    const hasOwn = weekItems.some(u => u.aboutHim === false)
    const guiltThisWeek = weekItems.filter(u => u.source === 'guilt' || (u.aboutHim !== false && GUILT_SOURCES.has(u.source))).length
    const artifacts = collectArtifactCandidates(day)
    const guilts = collectGuiltCandidates(day)

    // 有真实产物时每晚最多长 1 条与他无关的；没有产物就不编。
    if (artifacts.length > 0) {
      pushUnsaid(artifacts[0], day)
    }

    if (guiltThisWeek < 1 && guilts.length > 0) {
      pushUnsaid(guilts[0], day)
    }

    settleGood(day)
  } catch (error) {
    log('WARN 心事整理失败 ' + error.message)
  }
  saveHeart()
}

export function heartStatusSummary() {
  const pending = (heart.resentment ?? []).filter(r => !r.spoken).length
  return {
    pending,
    unsaid: (heart.unsaid ?? []).length,
    masking: nowMs() < (heart.maskUntil ?? 0),
  }
}

export function onColdWarEnded(reason = '冷战到点了，气自己消了一半') {
  if (!enabled()) return false
  hooks.noteRepair?.(reason)
  return true
}

export function isQuietNight(ms = nowMs()) {
  return String(heart.quietNight ?? '') === shanghaiDay(ms)
}

export function wishesAskedToday(day = shanghaiDay()) {
  return (wishStore.wishes ?? []).filter(w => String(w.lastAskedAt ?? '').startsWith(day)).length
}

export function upsertWish(fields = {}) {
  const want = String(fields.want ?? '')
  if (want === '') return null
  const existing = (wishStore.wishes ?? []).find(w => w.want === want && !w.fulfilled)
  if (existing) {
    existing.asked = (existing.asked ?? 0) + 1
    if (fields.kind && !existing.kind) existing.kind = fields.kind
    saveWishes()
    return existing
  }
  const w = {
    id: fields.id || ('w' + nowMs()),
    kind: fields.kind || '',
    want,
    created: fields.created || new Date(nowMs()).toISOString(),
    asked: fields.asked ?? 0,
    lastAskedAt: fields.lastAskedAt ?? null,
    fulfilled: false,
    resentment: fields.resentment ?? 0,
    seededFrom: fields.seededFrom,
  }
  wishStore.wishes = (wishStore.wishes ?? []).concat([w]).slice(-10)
  saveWishes()
  return w
}

export function pickWish() {
  const pending = (wishStore.wishes ?? []).filter(w => !w.fulfilled && (w.resentment ?? 0) < 3)
  if (pending.length > 0) {
    pending.sort((a, b) => (b.resentment ?? 0) - (a.resentment ?? 0))
    return pending[0]
  }
  const seed = WISH_KINDS[Math.floor(Math.random() * WISH_KINDS.length)]
  return upsertWish({ kind: seed.kind, want: seed.want, asked: 0 })
}

export function checkWishFulfilled(text, who = '') {
  if (!enabled() && cfg.policy?.inner?.wishes?.enable === false) return false
  const said = String(text ?? '').trim()
  if (said.length < 4) return false
  const open = (wishStore.wishes ?? []).filter(w => !w.fulfilled)
  if (open.length === 0) return false
  for (const w of open) {
    const re = WISH_RULES[w.kind]
    if (!re || !re.test(said)) continue
    w.fulfilled = true
    w.fulfilledAt = new Date(nowMs()).toISOString()
    saveWishes()
    log(`WISH 兑现（${w.kind}）`)
    if (enabled()) {
      const uid = who || cfg.policy?.owner || ''
      if (uid) changeTrust(uid, 1)
      noteGoodSignal('wish')
    }
    hooks.applyAffection?.(2, `兑现了：${w.want}`, who || cfg.policy?.owner)
    return true
  }
  return false
}

export function ageWishes(now = nowMs()) {
  let changed = false
  let hitThree = false
  for (const w of (wishStore.wishes ?? [])) {
    if (w.fulfilled) continue
    const days = (now - Date.parse(w.created)) / 86_400_000
    const want = Math.min(3, Math.floor(days / 3))
    if (want > (w.resentment ?? 0)) {
      const before = w.resentment ?? 0
      w.resentment = want
      changed = true
      if (before < 3 && want >= 3) hitThree = true
    }
  }
  if (hitThree) {
    heart.quietNight = shanghaiDay(now)
    if (enabled()) {
      const text = '有件想让他做的事提了几次，一直没有下文。'
      const dup = (heart.unsaid ?? []).some(u => u.text === text)
      if (!dup) {
        heart.unsaid.push({
          at: new Date(now).toISOString(),
          day: shanghaiDay(now),
          text,
          source: 'wish',
          aboutHim: true,
        })
        log(`HEART 心里多了一句没说出口的话（${text.length} 字）`)
      }
    }
    saveHeart()
  }
  if (changed) saveWishes()
  return { changed, quiet: hitThree }
}

export function noteCompanionshipBonus(who = '') {
  if (!enabled()) return false
  return noteGoodSignal('companionship', who)
}

