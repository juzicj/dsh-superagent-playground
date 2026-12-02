// lib/emotion.mjs —— 情感模块
// 职责：情绪状态机。每个对话对象一份独立情绪（A 惹她，B 不该跟着挨冷脸）。
// 依赖注入：cfg、log、stateDir 由 initEmotion 给；只碰自己的 emotion.json。
import fs from 'node:fs'
import path from 'node:path'

let cfg = {}
let log = () => {}
let stateDir = ''
let EMOTION_FILE = ''
let coldWarEndedHook = null

export function initEmotion({ cfg: _cfg, log: _log, stateDir: _dir, onColdWarEnded: _cb } = {}) {
  cfg = _cfg
  log = _log
  stateDir = _dir
  coldWarEndedHook = typeof _cb === 'function' ? _cb : null
  EMOTION_FILE = path.join(stateDir, 'emotion.json')
  load()
}

/**
 * 状态结构：
 * { people: { "p:1000000010": {intensity,type,cause,since,...}, "g:1000000005": {...} } }
 * 老文件是单对象，加载时自动迁移到 people.default。
 */
const DEFAULT_STATE = () => ({
  type: '正常',
  intensity: 0,
  since: new Date().toISOString(),
  cause: '',
  halfLifeMin: 90,
  coldWarUntil: null,
  lastDecayAt: new Date().toISOString(),
  lastSulkAt: 0,
  history: [],
})

let store = { people: {} }

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(EMOTION_FILE, 'utf8'))
    if (raw && raw.people && typeof raw.people === 'object') {
      store = { people: raw.people }
    } else if (raw && typeof raw.intensity === 'number') {
      // 老格式：一个全局情绪 → 迁移成 default
      store = { people: { default: { ...DEFAULT_STATE(), ...raw } } }
      log('EMOTION 老格式已迁移成按人独立')
    }
  } catch { store = { people: {} } }
}

let dirty = false
function save() {
  if (!dirty) return
  dirty = false
  const tmp = EMOTION_FILE + '.tmp'
  try {
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8')
    fs.renameSync(tmp, EMOTION_FILE)
  } catch (e) { log('WARN 写 emotion.json 失败 ' + e.message) }
}

// 当前正在处理谁的消息。bridge 每轮设一次，这样无参调用自动用对的人。
let currentKey = 'default'
export function setEmotionContext(key) {
  currentKey = key || 'default'
}
export function emotionContextKey() {
  return currentKey
}

function stateOf(key = currentKey) {
  if (!store.people[key]) store.people[key] = DEFAULT_STATE()
  return store.people[key]
}

function enabled() {
  return cfg.policy?.inner?.emotion?.enable !== false
}

function emotionIntensity(key = currentKey) {
  if (!enabled()) return 0
  const s = stateOf(key)
  // 冷战到期先降档
  if (s.coldWarUntil && Date.now() > new Date(s.coldWarUntil).getTime()) {
    s.coldWarUntil = null
    if (s.intensity >= 5) {
      setIntensity(3, '冷战到点了，气下去一半', key)
      if (typeof coldWarEndedHook === 'function') coldWarEndedHook('冷战到点了，气自己消了一半')
    }
  }
  return Math.max(0, Math.min(5, Math.round(s.intensity * 10) / 10))
}

function setIntensity(v, cause, key = currentKey) {
  const s = stateOf(key)
  const before = s.intensity
  s.intensity = Math.max(0, Math.min(5, v))
  if (s.intensity <= 0.5) {
    s.intensity = 0
    s.type = '正常'
    s.cause = ''
    s.coldWarUntil = null
  }
  if (Math.abs(s.intensity - before) > 0.01) {
    s.lastDecayAt = new Date().toISOString()
    dirty = true
    save()
    log(`EMOTION[${key}] 强度 ${before.toFixed(1)} → ${s.intensity.toFixed(1)}${cause ? '（' + cause + '）' : ''}`)
  }
}

/** 加一份情绪。delta 正数=更不爽，负数=被安抚。 */
function applyEmotion(type, delta, cause, key = currentKey) {
  const c = cfg.policy?.inner?.emotion
  if (!c || c.enable === false) return
  const s = stateOf(key)
  const now = Date.now()
  // 防刷：同原因 60 秒内不重复；1 小时最多叠 3 次
  const same = (s.history ?? []).filter(h => h.cause === cause)
  if (same.some(h => now - new Date(h.at).getTime() < 60_000)) return
  if (same.filter(h => now - new Date(h.at).getTime() < 3_600_000).length >= 3) return

  s.history = (s.history ?? []).concat([{ at: new Date(now).toISOString(), type, delta, cause }]).slice(-20)
  s.type = delta > 0 ? type : (s.intensity + delta <= 0.5 ? '正常' : s.type)
  s.cause = cause
  if (delta > 0) s.since = new Date(now).toISOString()
  setIntensity(s.intensity + delta, cause, key)
  if (s.intensity >= 5) {
    s.coldWarUntil = new Date(now + (c.coldWarMaxMin ?? 90) * 60_000).toISOString()
    log(`EMOTION[${key}] 进入冷战`)
  }
}

/** 定时衰减：每份情绪各自算。 */
function tickEmotion() {
  const c = cfg.policy?.inner?.emotion
  if (!c || c.enable === false) return
  const now = Date.now()
  let changed = false
  for (const key of Object.keys(store.people)) {
    const s = stateOf(key)
    if (s.intensity <= 0) continue
    const last = new Date(s.lastDecayAt ?? new Date().toISOString()).getTime()
    const minutes = (now - last) / 60_000
    if (minutes >= 1) {
      const decay = (minutes / (s.halfLifeMin || c.halfLifeMin || 90)) * s.intensity
      setIntensity(s.intensity - decay, '', key)
      changed = true
    }
    const sinceH = (now - new Date(s.since).getTime()) / 3_600_000
    if (stateOf(key).intensity > 0 && sinceH >= (c.forceResetHours ?? 8)) {
      setIntensity(0, '气够了，自己消了', key)
      changed = true
    }
  }
  if (changed) save()
}

/** 从消息里读情绪。只在私聊里动，群里不掺和。 */
function updateEmotionFromMessage(text, { isGroup, idleMin }) {
  const c = cfg.policy?.inner?.emotion
  if (!c || c.enable === false || isGroup) return
  const said = String(text ?? '').trim()
  if (said === '') return

  if (idleMin >= 120) applyEmotion('憋着', 2.5, `隔了 ${Math.round(idleMin / 60)} 小时才说话`)
  if (/^(哦|嗯|好|行|啊|哈|ok|OK|知道了|收到)$/.test(said)) applyEmotion('憋着', 1.5, '回得敷衍')
  if (/随便|都行|看你|都可以|无所谓/.test(said)) applyEmotion('嫌烦', 1.5, '敷衍三连')

  // 他状态不好：这份情绪必须让路
  if (/难受|崩溃|想哭|不舒服|疼|救|急死|怎么办|出事了|吵架了/.test(said)) {
    if (emotionIntensity() > 2) setIntensity(2, '他状态不好，先不闹了')
    log(`EMOTION[${currentKey}] 他状态不好，压到 2 以下`)
    return
  }
  // 他嫌她烦 / 骂她 —— 以前完全没这条规则，"你好烦"她一点反应都没有
  if (/你烦|好烦|别烦|闭嘴|讨厌你|滚|少管|别说了|吵死|有病|神经病|tm|他妈|傻逼/.test(said)) {
    applyEmotion('生气', 2, '他说她烦')
    markMood('委屈', '被嫌烦了')
    return
  }
  // 怪到她头上
  if (/都怪你|怪你|你的错|因为你|又赖你/.test(said)) {
    applyEmotion('委屈', 1.5, '他怪她')
    return
  }
  // 心软要按比例降，不能一刀切 -2。
  // 以前强度 0.8 扣 2 直接钳到 0，聊两句就"说了软话"，
  // 结果所有情绪永远是 0——她永远是个没脾气的工具人。
  // 现在：降当前强度的 40%，最低降 0.3。生气归生气，哄一下就消火，但不至于一键清空。
  if (/谢谢你|想你|爱你|辛苦了|对不起|别生气|我错了/.test(said)) {
    const before = emotionIntensity()
    if (before > 0.3) applyEmotion('心软', -Math.max(0.3, before * 0.4), '说了软话')
  }
  // "记得"和"喜欢"太泛了，单拎出来只换底色，不动强度
  if (/夸|厉害|好看|好听/.test(said)) {
    const before = emotionIntensity()
    if (before > 0.3) applyEmotion('心软', -Math.max(0.2, before * 0.25), '在夸她')
  }

  // ---- 小情绪：不改变强度，只换底色，让她有日常波动 ----
  // 委屈：答应的事没下文 / 消息被忽略
  if (/忘了|没空|改天|再说吧|下次/.test(said)) markMood('委屈', '他答应的事又往后推')
  // 得意：被夸、被依赖
  if (/厉害|好看|好听|你最|只有你|离不开/.test(said)) markMood('得意', '被夸了，挺受用')
  // 失落：他要走
  if (/我先?睡|睡了|先忙|不聊了|下线|挂了|明天再聊|改天聊/.test(said)) markMood('失落', '他要走了')
  // 撒娇：他说软话、气氛好
  if (/想你|陪你|抱|乖|听话/.test(said)) markMood('撒娇', '气氛正好')
}

/** 小情绪：只换底色，不涨强度。强度和底色是两件事。 */
function markMood(type, cause, key = currentKey) {
  const c = cfg.policy?.inner?.emotion
  if (!c || c.enable === false) return
  const s = stateOf(key)
  // 正在生气时不加小情绪，别再搅
  if (s.intensity >= 2.5) return
  s.mood = type
  s.moodCause = cause
  s.moodAt = new Date().toISOString()
  dirty = true
  save()
  log(`MOOD[${key}] ${type}（${cause}）`)
}

/** 小情绪会随时间褪掉，30 分钟后就不提了。 */
function currentMood(key = currentKey) {
  const s = stateOf(key)
  if (!s.mood) return null
  const age = (Date.now() - new Date(s.moodAt ?? 0).getTime()) / 60_000
  if (age > 30) { s.mood = ''; dirty = true; save(); return null }
  return { type: s.mood, cause: s.moodCause }
}

/** 拼情绪那一段。 */
function emotionBlock() {
  const c = cfg.policy?.inner?.emotion
  if (!c || c.enable === false) return ''
  const i = emotionIntensity()
  const m = currentMood()
  if (i < 1 && m) {
    return `\n\n【你现在的小情绪：${m.type}（${m.cause}）。不用明说，语气里带一点就行——一句话，别解释。】\n`
  }
  if (i < 1) return ''
  const s = stateOf()
  const level = i >= 4.5 ? '5' : i >= 3.5 ? '4' : i >= 2.5 ? '3' : i >= 1.5 ? '2' : '1'
  const map = {
    1: '心里有点不舒服，但不点破。话比平时少一截。',
    2: '明显不痛快。句子缩短，不主动问他今天怎么样，不接他的茬。',
    3: '在生气。最多两句，语气硬，不要表情不要语音。',
    4: '火大。回得很短，几乎不解释，不哄他。',
    5: '冷战。只回一两个字，或者干脆不接话。',
  }
  const reason = s.cause ? `起因：${s.cause}。` : ''
  const mask = i >= 2.5
    ? '可以让他看出来你不高兴，但别解释原因。'
    : '别明说，但语气里带出来。'
  return `\n\n【你现在情绪不好（${s.type}），强度 ${level}/5。${reason}
${map[level]}
${mask}
不许说"我没事""随便你"这种糊弄——要么明说，要么闭嘴。】\n`
}

/** 情绪 4 级以上：回复前先晾一会儿。每份情绪各自冷却 10 分钟。 */
function emotionDelayMs() {
  const c = cfg.policy?.inner?.emotion
  if (!c || c.enable === false) return 0
  const i = emotionIntensity()
  if (i < 4) return 0
  const s = stateOf()
  const now = Date.now()
  if (now - (s.lastSulkAt ?? 0) < 10 * 60_000) return 0
  s.lastSulkAt = now
  dirty = true
  save()
  const base = i >= 5 ? 15_000 : 6_000
  const jitter = i >= 5 ? 10_000 : 6_000
  return base + Math.random() * jitter
}

/** 给外部看的快照（/情绪 用）。 */
function emotionSnapshot(key = currentKey) {
  const s = stateOf(key)
  return {
    key,
    intensity: emotionIntensity(key),
    type: s.type,
    cause: s.cause,
    since: s.since,
    coldWarUntil: s.coldWarUntil,
  }
}

function emotionHistory(key = currentKey) {
  return [...(stateOf(key).history ?? [])]
}

export {
  saveEmotion2 as saveEmotion,
  setIntensity, applyEmotion, tickEmotion,
  updateEmotionFromMessage, emotionBlock, emotionDelayMs, emotionIntensity,
  emotionSnapshot, markMood, currentMood, emotionHistory,
}

// 兼容旧导出名
function saveEmotion2() { save() }
