/**
 * 零依赖记忆检索。
 *
 * 借鉴 Mem0 的多信号召回、Letta 的「核心块常驻 / 档案按需」、
 * Paramecium 的「原文为真、只为命中付费」，以及本项目《补强路线》P1-1：
 * 先做 BM25 + 原文，不上向量库、不加依赖。
 *
 * 中文没有空格分词，这里用单字 + 二字组，再乘新近度。
 * 短句或没有线索时退回「最近窗口」，避免「嗯」也把旧账翻出来。
 * tokensOf 与 contentTokens 共用「按原文相邻字切二字组」的方式，
 * 避免先去掉停用字后再拼接出假词。
 * 查询侧会展开一份很小的同义/别名表（可配置追加，扩展词数封顶）；
 * 同义命中权低于精确命中。单字或半截线索（「灯呢」）
 * 也能对上文档里的二字词（「夜灯」），不因此被当成弱查询。
 * 有具体线索且已有命中时，不再用最近温/冷窗口凑数。
 * 能解析「上周 / 上个月 / 那天」时限制时间窗，弱查询不会因此翻旧账。
 * 时间窗先打分再过滤；查询打分不用套话单字；完整别名词命中另有加分。
 * 准入门闸：旧事默认少带；只收录有区分度的精确或别名命中，
 * 只靠套话单字或 top 分差过小的不确定项会放弃，没有真命中不再凑数。
 * 覆盖率按原始查询概念计算。
 * 只有时间词、没有其他内容词时，仍带上时间窗内当日主事件（含热记忆），
 * 不靠关掉温记忆来放行热记忆。查询侧提高单字和套话虚词的误伤门槛，
 * 二字实词优先成概念，避免「利」打「便利」、「茶」打「奶茶」；
 * 别名命中不会被套话日记挤出最终包。
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const STOP = new Set(Array.from('的了是在我你他她它这那和与就都也还把被让给到说有没不个啊呀吧吗呢嘛嗯哦哈呀么着过得及很非常太'))

/** 回忆口吻、套话里那些本身不指向具体事情的词，不算检索线索。 */
const CUE_TOKENS = new Set([
  '记得', '还记', '记不', '上次', '那天', '之前', '从前', '说过', '答应',
  '那回', '那次', '几天', '最近', '那件', '那事', '件事', '那会', '过得', '过的',
  '怎样', '如何', '还好', '还行', '回顾', '什么', '那个', '这个', '一下',
  '是不', '有没', '说的', '提到', '说过', '怎么', '么样', '怎样',
  '后来',
])

const WEAK_CHAT = /^(嗯+|啊+|哦+|哈+|嘿+|额+|哈哈+|呵呵+|嘿嘿+|好+|哦哦+|收到|在吗|你好|嗯嗯)+[?？。.!！～~]*$/

/**
 * 检索用的小同义/别名表。只在查询侧展开，不改写入的记忆原文。
 * 一组里任一关键词出现在查询里，再追加同组其余词；扩展词数有封顶。
 * 配置里的 memory.queryAliases 只做追加，不会替换这张内置表。
 */
export const QUERY_ALIASES = [
  ['面试', '笔试', '找工作', '应聘', '求职', '招聘'],
  ['夜灯', '台灯', '床头灯'],
  ['外设', '键帽', '键盘'],
]

/** 查询里额外展开的别名词数上限，避免 BM25 被同义词稀释。 */
export const ALIAS_EXPAND_LIMIT = 4

/** 同义命中相对精确命中的权重（精确为 1）。 */
export const ALIAS_HIT_WEIGHT = 0.55

export function normalizeAliasGroups(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const group of raw) {
    if (!Array.isArray(group)) continue
    const terms = group.map(k => String(k || '').trim()).filter(k => k.length >= 2)
    if (terms.length) out.push(terms)
  }
  return out
}

export function activeAliasGroups(extraGroups) {
  return [...QUERY_ALIASES, ...normalizeAliasGroups(extraGroups)]
}

/** 查询命中某组后，返回将要追加的别名词（已封顶，不含原文已有的词）。 */
export function aliasPhrases(text, extraGroups) {
  const s = String(text || '')
  if (!s) return []
  const extra = []
  const seen = new Set()
  for (const group of activeAliasGroups(extraGroups)) {
    if (!group.some(k => k && s.includes(k))) continue
    for (const k of group) {
      if (!k || s.includes(k) || seen.has(k)) continue
      seen.add(k)
      extra.push(k)
      if (extra.length >= ALIAS_EXPAND_LIMIT) return extra
    }
  }
  return extra
}

/** 若查询命中某组别名，把同组其余词追加到查询文本后面（受封顶限制）。 */
export function expandQuery(text, extraGroups) {
  const s = String(text || '')
  if (!s) return s
  const extra = aliasPhrases(s, extraGroups)
  return extra.length ? `${s} ${extra.join(' ')}` : s
}

/**
 * 别名只以整词和二字组加入查询，不拆成单字。
 * 避免「应聘」里的「应」对上「感应」这类误伤。
 * 只返回封顶后的追加词，不含原文里已有的词。
 */
export function aliasContentTokens(text, extraGroups) {
  const out = []
  const seen = new Set()
  for (const k of aliasPhrases(text, extraGroups)) {
    const parts = []
    if (k.length >= 2) parts.push(k)
    parts.push(...chineseBigrams(k, { skipCues: true }))
    for (const t of parts) {
      if (seen.has(t)) continue
      seen.add(t)
      out.push(t)
    }
  }
  return out
}

/** 查询侧用的实词：原文实词 + 别名整词/二字组。 */
export function queryContentTokens(text, extraGroups) {
  return [...contentTokens(text), ...aliasContentTokens(text, extraGroups)]
}

/** 套话/虚字单字，单独命中时没有区分度。「灯」这类半截线索不在此列。 */
export const WEAK_UNIGRAMS = new Set(['事', '件', '样', '天', '日', '月', '人', '时', '候', '点', '些', '种', '次', '回'])

/** 查询侧量词。不单独成概念，也不和邻字绑成「强二字词」，避免「那盏灯」失去半截线索「灯」。 */
export const QUERY_CLASSIFIERS = new Set(['盏'])

/** 旧事默认最多带几条（参考 dsh-memory / Serein）。 */
export const OLD_MEMORY_LIMIT = 2

/** top1 与下一项分差小过这个值时，放弃未覆盖原始概念的不确定项。 */
export const MIN_TOP_SCORE_GAP = 0.2

/**
 * 原始查询概念：查询里触发的每一组别名算一个概念（组内词共用），
 * 其余未被别名收走的实词（二字组或有区分度的单字）各自成概念。
 */
export function originalQueryConcepts(query, extraGroups) {
  const s = String(query || '')
  const concepts = []
  const seen = new Set()
  for (const group of activeAliasGroups(extraGroups)) {
    if (!group.some(k => k && s.includes(k))) continue
    const terms = [...new Set(group.map(k => String(k || '').trim()).filter(k => k.length >= 2))]
    if (!terms.length) continue
    const key = terms.slice().sort().join('|')
    if (seen.has(key)) continue
    seen.add(key)
    concepts.push(terms)
  }
  // 先收二字及以上实词，再收单字；已有的较长词覆盖其中的单字。
  // 避免 contentTokens 先给出「茶/利」再把「茶托/顺利」当成已被覆盖，
  // 导致「茶」打「奶茶」、「利」打「便利」还算覆盖到了概念。
  const covered = t => concepts.some(terms => terms.includes(t) || terms.some(x => x.includes(t)))
  const terms = [...contentTokens(s)].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0))
  for (const t of terms) {
    if (t.length === 1 && (WEAK_UNIGRAMS.has(t) || STOP.has(t) || QUERY_CLASSIFIERS.has(t))) continue
    if (t.length >= 2 && [...t].some(c => QUERY_CLASSIFIERS.has(c))) continue
    if (covered(t)) continue
    concepts.push([t])
  }
  return concepts
}

/** 选中文本覆盖了多少比例的原始查询概念。 */
export function queryConceptCoverage(query, texts, extraGroups) {
  const concepts = originalQueryConcepts(query, extraGroups)
  if (concepts.length === 0) return 1
  const packed = (texts || []).map(t => String(t || '')).join('|')
  if (!packed) return 0
  let hit = 0
  for (const terms of concepts) {
    if (terms.some(t => t && packed.includes(t))) hit++
  }
  return hit / concepts.length
}

/** 文档是否对上了有区分度的精确词、别名词，或非虚字的半截线索。 */
export function isDistinctiveMatch(query, text, extraGroups) {
  const q = String(query || '')
  const doc = String(text || '')
  if (!q || !doc) return false
  for (const phrase of aliasPhrases(q, extraGroups)) {
    if (phrase.length >= 2 && doc.includes(phrase)) return true
  }
  const compounds = chineseBigrams(doc)
  const docTokens = new Set(tokensOf(doc))
  const bound = boundStrongQueryUnigrams(q)
  for (const t of contentTokens(q)) {
    if (t.length >= 2 && (doc.includes(t) || docTokens.has(t))) return true
    if (t.length === 1 && !WEAK_UNIGRAMS.has(t) && !STOP.has(t) && !QUERY_CLASSIFIERS.has(t) && !bound.has(t)) {
      if (compounds.some(bg => bg.includes(t))) return true
    }
  }
  return false
}

/**
 * 旧事准入：只收有区分度的命中；没有真命中就空着，不拿近条凑数。
 * 分差过小且未覆盖原始概念的项视为不确定，予以放弃。
 */
export function admitMemoryHits(candidates, query, opts = {}) {
  const aliasGroups = opts.aliasGroups
  const limit = opts.limit ?? OLD_MEMORY_LIMIT
  const gap = opts.minGap ?? MIN_TOP_SCORE_GAP
  const ranked = [...(candidates || [])]
    .filter(x => (Number(x?.score) || 0) > 0)
    .sort((a, b) => b.score - a.score)
  const distinctive = ranked.filter(x => isDistinctiveMatch(query, x.text, aliasGroups))
  if (distinctive.length === 0) return []
  const top = distinctive[0].score
  const kept = []
  for (const x of distinctive) {
    const covers = queryConceptCoverage(query, [x.text], aliasGroups) > 0
    if (!covers && (top - x.score) < gap) continue
    kept.push(x)
    if (kept.length >= limit) break
  }
  // 别名整词命中必须进最终包，避免「后来」这类套话日记凭分把外设/键帽挤掉。
  const aliasTerms = aliasPhrases(query, aliasGroups).filter(p => p.length >= 2)
  if (aliasTerms.length) {
    const isAliasHit = x => aliasTerms.some(p => String(x?.text || '').includes(p))
    const same = (a, b) => flattenText(a) === flattenText(b)
    for (const x of distinctive) {
      if (!isAliasHit(x)) continue
      if (kept.some(k => same(k.text, x.text))) continue
      if (queryConceptCoverage(query, [x.text], aliasGroups) <= 0) continue
      if (kept.length < limit) {
        kept.push(x)
        continue
      }
      let worst = -1
      for (let i = 0; i < kept.length; i++) {
        if (isAliasHit(kept[i])) continue
        if (worst < 0 || (Number(kept[i].score) || 0) < (Number(kept[worst].score) || 0)) worst = i
      }
      if (worst >= 0) kept[worst] = x
    }
  }
  return kept
}

export const ARCHIVE_DEFAULTS = {
  hotKeep: 2,
  coldKeep: 20,
  hotPerDay: 6,
  warmKeep: 30,
  digestKeep: 30,
  peopleKeep: 6,
  personNotesKeep: 12,
  pinnedKeep: 12,
  archiveHotDays: 365,
  archiveColdKeep: 200,
  archiveWarmDays: 365,
  archiveDigestDays: 365,
  archivePeopleKeep: 200,
  archivePersonNotesKeep: 80,
  archivePinnedKeep: 40,
}

function latinTokens(s) {
  const out = []
  for (const m of String(s || '').toLowerCase().matchAll(/[a-z0-9]{2,}/g)) out.push(m[0])
  return out
}

/** 按原文相邻汉字切二字组；任一字是停用字则跳过。 */
export function chineseBigrams(text, { skipCues = false } = {}) {
  const chars = [...String(text || '').toLowerCase()].filter(c => /[\u4e00-\u9fff]/.test(c))
  const out = []
  for (let i = 0; i < chars.length - 1; i++) {
    const a = chars[i], b = chars[i + 1], bg = a + b
    if (STOP.has(a) || STOP.has(b)) continue
    if (skipCues && CUE_TOKENS.has(bg)) continue
    if (skipCues && (QUERY_CLASSIFIERS.has(a) || QUERY_CLASSIFIERS.has(b))) continue
    if (skipCues) {
      const prev = i > 0 ? chars[i - 1] + a : ''
      const next = i + 2 < chars.length ? b + chars[i + 2] : ''
      // 「键帽后来」「后来怎么样」中间的「帽后」「来怎」不是检索词。
      if ((prev && CUE_TOKENS.has(prev)) || (next && CUE_TOKENS.has(next))) continue
    }
    out.push(bg)
  }
  return out
}

/**
 * 查询里已绑在「强二字实词」中的单字。
 * 「茶托」的茶/托、「顺利」的利不再拿去半截碰撞「奶茶」「便利」；
 * 「那盏灯」里量词「盏」不算强二字词，灯仍能对上夜灯。
 */
export function boundStrongQueryUnigrams(text) {
  const bound = new Set()
  for (const bg of chineseBigrams(text, { skipCues: true })) {
    const chars = [...bg]
    if (chars.length !== 2) continue
    if (chars.some(c => QUERY_CLASSIFIERS.has(c) || WEAK_UNIGRAMS.has(c) || STOP.has(c))) continue
    for (const c of chars) bound.add(c)
  }
  return bound
}

export function tokensOf(text) {
  const s = String(text || '').toLowerCase()
  const out = latinTokens(s)
  const chars = [...s].filter(c => /[\u4e00-\u9fff]/.test(c) && !STOP.has(c))
  for (const c of chars) out.push(c)
  out.push(...chineseBigrams(s))
  return out
}

export function isRecallCue(text) {
  return /还记得|记不记得|上次|那天|之前|从前|说过|答应过|不是说|你忘|忘了|那回|那次|前几[天日]|这几天|最近|那件|那会儿/.test(String(text || ''))
}

export function contentUnigrams(text) {
  const chars = [...String(text || '').toLowerCase()].filter(c => /[\u4e00-\u9fff]/.test(c))
  const out = []
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]
    if (STOP.has(c) || QUERY_CLASSIFIERS.has(c)) continue
    const pairs = []
    if (i > 0) pairs.push(chars[i - 1] + c)
    if (i + 1 < chars.length) pairs.push(c + chars[i + 1])
    // 单独一个实字，或邻接字对不全是回忆套话（「灯呢」里「灯」对上停用字「呢」）。
    // 「怎么样」里「怎/样」只出现在套话二字组里，不当成检索线索。
    // 落在套话二字组里的字（「后来」的「后/来」）即使另一侧不是套话，也不再当单字线索。
    if (pairs.some(p => CUE_TOKENS.has(p))) continue
    if (pairs.length === 0 || pairs.some(p => !CUE_TOKENS.has(p))) out.push(c)
  }
  return out
}

export function contentTokens(text) {
  const s = String(text || '').toLowerCase()
  const out = []
  for (const t of latinTokens(s)) {
    if (!CUE_TOKENS.has(t)) out.push(t)
  }
  out.push(...contentUnigrams(s))
  out.push(...chineseBigrams(s, { skipCues: true }))
  return out
}

/** 「还记得吗 / 这几天怎么样」这种只有口吻、没有具体对象的问法。 */
export function isGenericRecall(text) {
  const compact = String(text || '').replace(/\s+/g, '')
  if (/^(这几天|最近)(过得|过的)?(怎么样|怎样|如何|还好吗|还好|忙吗|忙不忙|干嘛|干啥了?)?[?？。.!！]*$/.test(compact)) return true
  if (/^还?(记得|记不记得)(之前|上次|那天)?(说的|提到的)?(那件事|那事|这件事)?[吗嘛]?[?？。.!！]*$/.test(compact)) return true
  if (/^(那件?事|这件事|那回事)[吗嘛呢]?[?？。.!！]*$/.test(compact)) return true
  return isRecallCue(text) && contentTokens(text).length < 1
}

/**
 * 只要 contentTokens 里有不少于 1 个实词或单字线索（夜灯/面试/灯）就不是弱查询。
 * 不再用总字数 < 4 一刀切，所以「夜灯呢」「灯呢」能检索旧事。
 * 「嗯」「哈哈」「好」「在吗」「这几天怎么样」仍是弱查询。
 */
export function isWeakQuery(text, extraGroups) {
  const s = String(text || '').replace(/\s+/g, '')
  if (s === '') return true
  if (WEAK_CHAT.test(s)) return true
  if (isGenericRecall(text)) return true
  return queryContentTokens(text, extraGroups).length < 1
}

export function shouldInjectReviewBlock(isOwner, isGroup) {
  return Boolean(isOwner) && !isGroup
}

export function shouldUseConstraints(isOwner, isGroup) {
  return Boolean(isOwner) && !isGroup
}

export function shouldInjectUnsaidQuote(isOwner, isGroup) {
  return Boolean(isOwner) && !isGroup
}

function termFreq(tokens) {
  const m = new Map()
  for (const t of tokens) m.set(t, (m.get(t) || 0) + 1)
  return m
}

function termWeight(term) {
  return term.length >= 2 ? 1 : 0.35
}

export function scoreDocuments(query, docs, opts = {}) {
  // 查询侧用 contentTokens，去掉「那事 / 那天」这类套话里的单字，
  // 避免「找工作那事」里的「事」把「这件事」打到面试前面。
  const exactTokens = contentTokens(query)
  const aliasTokens = aliasContentTokens(query, opts.aliasGroups)
  const aliasTerms = aliasPhrases(query, opts.aliasGroups)
  const qTokens = [...exactTokens, ...aliasTokens]
  if (qTokens.length === 0 || docs.length === 0) {
    return docs.map(d => ({ ...d, score: 0 }))
  }

  const exactSet = new Set(exactTokens)
  const qtf = termFreq(qTokens)
  const tokenized = docs.map(d => tokensOf(d.text))
  const N = docs.length
  const df = new Map()
  const docTfs = tokenized.map(toks => {
    const tf = termFreq(toks)
    for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1)
    return tf
  })
  const avgLen = tokenized.reduce((s, t) => s + t.length, 0) / N || 1
  const k1 = 1.2
  const b = 0.3

  return docs.map((d, i) => {
    const tf = docTfs[i]
    const dl = tokenized[i].length || 1
    let bm = 0
    for (const [term, qf] of qtf) {
      const f = tf.get(term) || 0
      if (f === 0) continue
      const n = df.get(term) || 0
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5))
      const denom = f + k1 * (1 - b + b * (dl / avgLen))
      const aliasMul = exactSet.has(term) ? 1 : ALIAS_HIT_WEIGHT
      bm += termWeight(term) * aliasMul * idf * ((f * (k1 + 1)) / denom) * Math.log(1 + qf)
    }
    // 半截线索：查询里的单字落在文档二字组中（「灯」对上「夜灯」）时加分，
    // 避免单字权重 0.35 过不了非回忆问法 0.8 的阈值。
    const compounds = [...tf.keys()].filter(t => t.length >= 2)
    const bound = boundStrongQueryUnigrams(query)
    for (const term of qtf.keys()) {
      if (term.length !== 1) continue
      if (WEAK_UNIGRAMS.has(term) || QUERY_CLASSIFIERS.has(term) || bound.has(term)) continue
      if (!compounds.some(bg => bg.includes(term))) continue
      const n = df.get(term) || 1
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5))
      bm += 1.05 * idf
    }
    // 完整别名词落在文档里时再加分：同义命中权是 0.55，
    // 只靠 BM25 常常过不了非回忆问法 0.8 的阈值。
    const docText = String(d.text || '')
    for (const phrase of aliasTerms) {
      if (phrase.length < 2 || !docText.includes(phrase)) continue
      const n = df.get(phrase) || 1
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5))
      bm += 1.05 * idf
    }
    const days = Number(d.daysAgo) || 0
    const recency = 1 / (1 + days / 14)
    return { ...d, score: bm * (0.55 + 0.45 * recency) }
  })
}

export function flattenText(s) {
  return String(s || '').replace(/[\s，。！？、,.!?;；：:\-—'"“”‘’（）()【】\[\]]/g, '')
}

export function dedupItems(items) {
  const kept = []
  for (const item of items) {
    const a = flattenText(item.text)
    if (a.length < 2) continue
    const i = kept.findIndex(k => {
      const b = flattenText(k.text)
      return a === b || (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a)))
    })
    if (i < 0) {
      kept.push(item)
      continue
    }
    const preferNew = flattenText(kept[i].text).length < a.length
      || ((kept[i].score || 0) < (item.score || 0) && flattenText(kept[i].text).length <= a.length)
    if (preferNew) kept[i] = item
  }
  return kept
}

function daysBetween(today, day) {
  if (!today || !day) return 0
  const a = Date.parse(today + 'T00:00:00+08:00')
  const b = Date.parse(day + 'T00:00:00+08:00')
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0
  return Math.max(0, Math.round((a - b) / 86_400_000))
}

function shanghaiDayFromMs(ms) {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' })
}

function shanghaiNoon(day) {
  return Date.parse(String(day) + 'T12:00:00+08:00')
}

/** 上海时区下，当天所在周的周一（周一起算）。 */
function weekMonday(today) {
  const ms = shanghaiNoon(today)
  if (!Number.isFinite(ms)) return today
  // 当天 12:00+08 对应 04:00Z，getUTCDay() 就是上海日历的星期。
  const dow = new Date(ms).getUTCDay()
  const offset = (dow + 6) % 7
  return shanghaiDayFromMs(ms - offset * 86_400_000)
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

/**
 * 从查询里解析时间窗。解不出就返回 null。
 * 「那天」单独出现不算，必须带上可解析的日期（如「11月2日那天」）。
 */
export function parseQueryTimeWindow(query, today) {
  const s = String(query || '').replace(/\s+/g, '')
  if (!s || !today) return null
  if (/上周|上星期|上个星期/.test(s)) {
    const mon = weekMonday(today)
    const monMs = shanghaiNoon(mon)
    if (!Number.isFinite(monMs)) return null
    return {
      start: shanghaiDayFromMs(monMs - 7 * 86_400_000),
      end: shanghaiDayFromMs(monMs - 1 * 86_400_000),
      label: '上周',
    }
  }
  if (/上个月|上月/.test(s)) {
    const parts = String(today).split('-').map(Number)
    const y = parts[0]
    const m = parts[1]
    if (!y || !m) return null
    const py = m === 1 ? y - 1 : y
    const pm = m === 1 ? 12 : m - 1
    const start = `${py}-${pad2(pm)}-01`
    const thisFirst = shanghaiNoon(`${y}-${pad2(m)}-01`)
    if (!Number.isFinite(thisFirst)) return null
    return { start, end: shanghaiDayFromMs(thisFirst - 86_400_000), label: '上个月' }
  }
  if (/昨天|昨日/.test(s)) {
    const ms = shanghaiNoon(today)
    if (!Number.isFinite(ms)) return null
    const day = shanghaiDayFromMs(ms - 86_400_000)
    return { start: day, end: day, label: '昨天' }
  }
  const dated = s.match(/(?:(\d{4})[-年])?(\d{1,2})月(\d{1,2})[日号]?(?:那天|那日)?/)
    || s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/)
  if (dated && /那天|那日|\d{4}-\d{2}-\d{2}|\d{1,2}月\d{1,2}[日号]/.test(s)) {
    const hasDayan = /那天|那日/.test(s)
    const hasYmd = /\d{4}-\d{1,2}-\d{1,2}/.test(s) || /\d{1,2}月\d{1,2}[日号]/.test(s)
    if (hasDayan || hasYmd) {
      let year = dated[1] ? Number(dated[1]) : Number(String(today).slice(0, 4))
      const month = Number(dated[2])
      const day = Number(dated[3])
      if (year && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        // 「11月2日那天」在 11-30 时用当年；若算出的日期在今天之后，退一年。
        let iso = `${year}-${pad2(month)}-${pad2(day)}`
        if (iso > today && !dated[1]) {
          year -= 1
          iso = `${year}-${pad2(month)}-${pad2(day)}`
        }
        if (iso <= today) return { start: iso, end: iso, label: '那天' }
      }
    }
  }
  return null
}

/** 去掉已解析的时间窗用语，剩下的才是内容词。 */
export function stripQueryTimeWindowTerms(query) {
  return String(query || '').replace(/\s+/g, '')
    .replace(/上周|上个星期|上星期|上个月|上月|昨天|昨日/g, '')
    .replace(/(?:(?:\d{4})[-年])?\d{1,2}月\d{1,2}[日号]?(?:那天|那日)?/g, '')
    .replace(/\d{4}-\d{1,2}-\d{1,2}/g, '')
    .replace(/那天|那日/g, '')
}

/**
 * 查询能解析出时间窗，且去掉时间词后没有其他内容词。
 * 「昨天」「昨日」是；「昨天的晚饭怎么样了」不是。
 */
export function isTimeWindowOnlyQuery(query, today) {
  if (!parseQueryTimeWindow(query, today)) return false
  return contentTokens(stripQueryTimeWindowTerms(query)).length === 0
}

function inTimeWindow(item, window) {
  if (!window) return true
  const day = String(item?.day || '')
  if (!day) return false
  return day >= window.start && day <= window.end
}

function recentWarm(warm, today, n) {
  return Object.keys(warm || {})
    .filter(d => !today || d < today)
    .sort()
    .slice(-n)
    .map(day => ({ layer: 'warm', day, text: String(warm[day] ?? '').trim(), daysAgo: daysBetween(today, day) }))
    .filter(x => x.text)
}

export function recentWarmDays(warm, n = 3) {
  return Object.keys(warm || {}).sort().slice(-n)
}

function recentCold(cold, n) {
  return (cold || [])
    .slice(-n)
    .map(text => ({ layer: 'cold', day: '', text: String(text ?? '').trim() }))
    .filter(x => x.text)
}

function digestBits(d) {
  const bits = []
  if (typeof d === 'string') bits.push(d)
  else if (d && typeof d === 'object') {
    for (const x of (d.facts || [])) bits.push(String(x))
    for (const x of (d.open || [])) bits.push('还没下文：' + x)
    for (const x of (d.rules || [])) bits.push('他要求过：' + x)
  }
  return bits
}

function overlapsExcluded(text, excluded) {
  if (!excluded || excluded.length === 0) return false
  const a = flattenText(text)
  if (a.length < 2) return false
  for (const raw of excluded) {
    const b = flattenText(raw)
    if (!b) continue
    if (a === b || (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a)))) return true
    if (b.length >= 2 && a.includes(b)) return true
  }
  return false
}

/**
 * 从四层记忆 + 摘要 + 档案里挑这一句该带上的条目。
 * 不改传入的对象，只返回选中结果。
 * overflowPath 若提供，只把命中的几条带回来，不会把溢出文件整份载入工作记忆。
 */
export function selectMemoryItems(opts = {}) {
  const {
    query = '',
    today,
    yesterday,
    hot = {},
    warm = {},
    cold = [],
    archiveHot = {},
    archiveCold = [],
    archiveWarm = {},
    archiveDigests = {},
    digests = {},
    peopleFacts = [],
    skipWarmDays = [],
    excludeTexts = [],
    overflowPath,
    aliasGroups,
  } = opts

  const weak = isWeakQuery(query, aliasGroups)
  const recall = isRecallCue(query)
  const generic = isGenericRecall(query)
  const skip = skipWarmDays instanceof Set ? skipWarmDays : new Set(skipWarmDays)
  const searchOld = !weak && !generic
  const timeWindow = searchOld ? parseQueryTimeWindow(query, today) : null
  const scoreOpts = { aliasGroups }

  const hotItems = []
  for (const day of [yesterday, today].filter(Boolean)) {
    for (const text of (hot[day] || [])) {
      const t = String(text ?? '').trim()
      if (t) hotItems.push({ layer: 'hot', day, text: t, daysAgo: daysBetween(today, day) })
    }
  }

  const pool = []
  for (const [day, text] of Object.entries(warm || {})) {
    const t = String(text ?? '').trim()
    if (t) pool.push({ layer: 'warm', day, text: t, daysAgo: daysBetween(today, day) })
  }
  const coldArr = Array.isArray(cold) ? cold : []
  for (const [i, text] of coldArr.entries()) {
    const t = String(text ?? '').trim()
    if (t) pool.push({ layer: 'cold', day: '', text: t, daysAgo: Math.max(0, coldArr.length - 1 - i) * 4 })
  }
  for (const [day, items] of Object.entries(archiveHot || {})) {
    if (day === today || day === yesterday) continue
    for (const text of items || []) {
      const t = String(text ?? '').trim()
      if (t) pool.push({ layer: 'archive', day, text: t, daysAgo: daysBetween(today, day) })
    }
  }
  for (const text of (archiveCold || [])) {
    const t = String(text ?? '').trim()
    if (t) pool.push({ layer: 'archive', day: '', text: t, daysAgo: 40 })
  }
  for (const [day, text] of Object.entries(archiveWarm || {})) {
    const t = String(text ?? '').trim()
    if (t) pool.push({ layer: 'archive', day, text: t, daysAgo: daysBetween(today, day) })
  }
  const digestSources = [
    [digests, 'digest'],
    [archiveDigests, 'digest'],
  ]
  for (const [src] of digestSources) {
    for (const [day, d] of Object.entries(src || {})) {
      if (today && !(day < today)) continue
      for (const text of digestBits(d)) {
        const t = String(text ?? '').trim()
        if (t) pool.push({ layer: 'digest', day, text: t, daysAgo: daysBetween(today, day) })
      }
    }
  }
  for (const text of (peopleFacts || [])) {
    const t = String(text ?? '').trim()
    if (t) pool.push({ layer: 'person', day: '', text: t, daysAgo: 10 })
  }

  let pickedWarm = []
  let pickedCold = []
  let recalled = []

  if (!searchOld) {
    pickedWarm = recentWarm(warm, today, 3)
    pickedCold = recentCold(coldArr, 4)
  } else if (timeWindow && isTimeWindowOnlyQuery(query, today)) {
    // 只有时间词、没有其他内容词：带上窗内当日条目（含温/摘要），
    // 不走区分度门闸，也不靠跳过昨天温记忆来让 hasOldHits 变假。
    const scored = scoreDocuments(query, pool, scoreOpts).sort((a, b) => b.score - a.score)
    const inWin = scored.filter(x => inTimeWindow(x, timeWindow))
    pickedWarm = inWin.filter(x => x.layer === 'warm')
    pickedCold = inWin.filter(x => x.layer === 'cold')
    const used = new Set([...pickedWarm, ...pickedCold].map(x => flattenText(x.text)))
    const overlaps = t => {
      const a = flattenText(t)
      if (used.has(a)) return true
      for (const u of used) {
        if (a.length >= 4 && u.length >= 4 && (a.includes(u) || u.includes(a))) return true
      }
      return false
    }
    recalled = inWin
      .filter(x => x.layer === 'digest' || x.layer === 'archive' || x.layer === 'person')
      .filter(x => !overlaps(x.text))
    if (overflowPath) {
      const extra = scanOverflowFile(overflowPath, query, { today, limit: OLD_MEMORY_LIMIT, aliasGroups })
      for (const x of extra) {
        const item = { layer: 'archive', day: x.day || '', text: x.text, daysAgo: daysBetween(today, x.day), score: x.score }
        if (!inTimeWindow(item, timeWindow)) continue
        if (overlaps(x.text) || overlapsExcluded(x.text, excludeTexts)) continue
        if (recalled.some(r => flattenText(r.text) === flattenText(x.text))) continue
        if (pickedWarm.length + pickedCold.length + recalled.length >= OLD_MEMORY_LIMIT) break
        recalled.push(item)
      }
    }
  } else {
    // 先对全集打分再套时间窗，避免窗内文档过少、词都撞在一起时 IDF 塌掉。
    const scored = scoreDocuments(query, pool, scoreOpts).sort((a, b) => b.score - a.score)
    const candidates = timeWindow ? scored.filter(x => inTimeWindow(x, timeWindow)) : scored
    // 有区分度的精确/别名命中必须收录，不因固定 0.8 丢掉后再凑数。
    // 没有真命中就空着，不再用最近温/冷窗口补位。
    const hits = admitMemoryHits(candidates, query, { aliasGroups })
    pickedWarm = hits.filter(x => x.layer === 'warm')
    pickedCold = hits.filter(x => x.layer === 'cold')
    const used = new Set([...pickedWarm, ...pickedCold].map(x => flattenText(x.text)))
    const overlaps = t => {
      const a = flattenText(t)
      if (used.has(a)) return true
      for (const u of used) {
        if (a.length >= 4 && u.length >= 4 && (a.includes(u) || u.includes(a))) return true
      }
      return false
    }
    recalled = hits
      .filter(x => x.layer === 'digest' || x.layer === 'archive' || x.layer === 'person')
      .filter(x => !overlaps(x.text))

    if (overflowPath) {
      const extra = scanOverflowFile(overflowPath, query, { today, limit: OLD_MEMORY_LIMIT, aliasGroups })
      for (const x of extra) {
        if (!isDistinctiveMatch(query, x.text, aliasGroups)) continue
        if (overlaps(x.text) || overlapsExcluded(x.text, excludeTexts)) continue
        if (recalled.some(r => flattenText(r.text) === flattenText(x.text))) continue
        if (pickedWarm.length + pickedCold.length + recalled.length >= OLD_MEMORY_LIMIT) break
        recalled.push({ layer: 'archive', day: x.day || '', text: x.text, daysAgo: daysBetween(today, x.day), score: x.score })
      }
    }
  }

  let pickedHot = hotItems
  const hasOldHits = searchOld && (pickedWarm.length + pickedCold.length + recalled.length) > 0
  const timeOnly = Boolean(timeWindow) && isTimeWindowOnlyQuery(query, today)
  if (hasOldHits && !timeOnly) {
    // 具体查询已有旧事命中时，热记忆也走区分度门闸，避免把今天/昨天的无关条目塞进包里。
    // 弱查询和空泛问法仍带上这两天热记忆；没有旧事命中时保持原热记忆策略。
    // 时间窗仅查询要保留窗内当日主事件，不能因为摘要先命中就把热记忆门掉。
    pickedHot = hotItems.filter(x => isDistinctiveMatch(query, x.text, aliasGroups))
  } else if (searchOld && !timeOnly && pickedHot.length > 4) {
    const hs = scoreDocuments(query, pickedHot, scoreOpts).sort((a, b) => b.score - a.score)
    const good = hs.filter(x => x.score > 0.4)
    pickedHot = (good.length > 0 ? good : hs).slice(0, 6)
    for (const h of hotItems.filter(x => x.day === today)) {
      if (!pickedHot.some(p => p.text === h.text && p.day === h.day)) pickedHot.unshift(h)
    }
    pickedHot = pickedHot.slice(0, 6)
  }
  if (timeWindow) pickedHot = pickedHot.filter(x => inTimeWindow(x, timeWindow))

  const all = dedupItems([...pickedHot, ...pickedWarm, ...pickedCold, ...recalled])
  pickedHot = all.filter(x => x.layer === 'hot').slice(0, 6)
  pickedWarm = all.filter(x => x.layer === 'warm').filter(x => !skip.has(x.day)).slice(0, 3)
  pickedCold = all.filter(x => x.layer === 'cold').slice(0, 5)
  recalled = all.filter(x => x.layer === 'digest' || x.layer === 'archive' || x.layer === 'person')
    .filter(x => !overlapsExcluded(x.text, excludeTexts))
    .slice(0, 4)

  const selectedTexts = [...pickedWarm, ...pickedCold, ...recalled].map(x => x.text)
  const coverage = searchOld ? queryConceptCoverage(query, selectedTexts, aliasGroups) : 0
  return { hot: pickedHot, warm: pickedWarm, cold: pickedCold, recalled, weak, recall, coverage }
}

export function formatMemoryLines(sel) {
  const lines = []
  if (sel.hot?.length) {
    lines.push('【热记忆（这两天）】')
    for (const x of sel.hot) lines.push(`- ${x.text}`)
  }
  if (sel.warm?.length) {
    lines.push('【温记忆（相关的几天）】')
    for (const x of sel.warm) lines.push(`- ${String(x.day).slice(5)}：${x.text}`)
  }
  if (sel.cold?.length) {
    lines.push('【冷记忆（长期结论）】')
    for (const x of sel.cold) lines.push(`- ${x.text}`)
  }
  if (sel.recalled?.length) {
    lines.push('【想起的旧事（不是今天发生的，对上了才提，别把旧事当成刚发生）】')
    for (const x of sel.recalled) {
      const when = x.day ? `${String(x.day).slice(5)}：` : ''
      lines.push(`- ${when}${x.text}`)
    }
  }
  return lines
}

export function selectPersonFacts(facts, query, limit = 3) {
  const arr = (facts || []).map(x => String(x).trim()).filter(Boolean)
  if (arr.length <= limit) return arr
  if (isWeakQuery(query) && !isRecallCue(query)) return arr.slice(-limit)
  const docs = arr.map((text, i) => ({ text, daysAgo: arr.length - 1 - i, layer: 'person' }))
  const scored = scoreDocuments(query, docs).sort((a, b) => b.score - a.score)
  const hits = scored.filter(x => x.score >= 0.5)
  const picked = []
  for (const h of hits.slice(0, limit)) picked.push(h.text)
  const last = arr[arr.length - 1]
  if (last && !picked.includes(last) && picked.length < limit) picked.push(last)
  if (picked.length === 0) return arr.slice(-limit)
  return picked.slice(0, limit)
}

/** 最近几条 + 与本句相关的几条，用于 describePerson。 */
export function selectPersonNotesForDescribe(notes, query, opts = {}) {
  const recentN = opts.recent ?? 3
  const relatedN = opts.related ?? 3
  const arr = (notes || []).map(x => String(x).trim()).filter(Boolean)
  if (arr.length === 0) return []
  const recent = arr.slice(-recentN)
  const rest = arr.slice(0, Math.max(0, arr.length - recentN))
  const related = []
  if (rest.length > 0 && query && !(isWeakQuery(query) && !isRecallCue(query))) {
    const docs = rest.map((text, i) => ({ text, daysAgo: rest.length - 1 - i }))
    const hits = scoreDocuments(query, docs).filter(x => x.score >= 0.5).sort((a, b) => b.score - a.score)
    for (const h of hits) {
      if (related.length >= relatedN) break
      if (!recent.includes(h.text) && !related.includes(h.text)) related.push(h.text)
    }
  }
  return [...related, ...recent]
}

/**
 * 仅用于机主私聊：若消息点到已有名称或 QQ，挑出对应人的条目。
 * 甲的条目不会放到乙的名下。
 */
export function selectMentionedPeople(query, opts = {}) {
  const directory = opts.directory || {}
  const facts = opts.facts || {}
  const archiveFacts = opts.archiveFacts || {}
  const excludeUid = opts.excludeUid != null ? String(opts.excludeUid) : ''
  const q = String(query || '')
  if (!q) return []
  const hits = []
  const seen = new Set()
  for (const [uid, info] of Object.entries(directory)) {
    const id = String(uid)
    if (!id || id === excludeUid) continue
    const name = String(info?.name ?? '').trim()
    const byId = q.includes(id)
    const byName = name.length >= 2 && q.includes(name)
    if (!byId && !byName) continue
    if (seen.has(id)) continue
    seen.add(id)
    const live = Array.isArray(facts[id]) ? facts[id] : []
    const archived = Array.isArray(archiveFacts[id]) ? archiveFacts[id] : []
    const combined = [...archived, ...live].map(x => String(x).trim()).filter(Boolean)
    const picked = selectPersonFacts(combined, q, 3)
    if (picked.length === 0 && combined.length === 0) continue
    hits.push({
      uid: id,
      name: name || `QQ ${id}`,
      facts: picked.length > 0 ? picked : combined.slice(-3),
    })
  }
  return hits
}

export function formatMentionedPeople(hits) {
  if (!hits || hits.length === 0) return ''
  const lines = ['【你记得 TA：】']
  for (const h of hits) {
    for (const fact of h.facts) lines.push(`- ${h.name}（QQ ${h.uid}）：${fact}`)
  }
  return lines.join('\n') + '\n'
}

const CHAT_LINE = /^\[([^\]]+)\]\s*(←|→)\s*(.+?):\s*([\s\S]*)$/

/**
 * 从聊天原文里捞跟这一句相关的几条（只取指定 QQ 的私聊，不要群、不要别人）。
 */
function pickQuotedDocs(query, docs, limit, aliasGroups) {
  if (!docs.length) return []
  const threshold = isRecallCue(query) ? 0.6 : 1.1
  const scored = scoreDocuments(query, docs, { aliasGroups })
  let hits = scored.filter(x => x.score >= threshold)
  // 文档很少时 BM25 的 IDF 偏低，可能过不了固定阈值。
  // 这时只要和查询有实词重叠，就把命中带回来。
  if (hits.length === 0) {
    const qset = new Set(queryContentTokens(query, aliasGroups))
    hits = scored.filter(x => x.score > 0 && contentTokens(x.text).some(t => qset.has(t)))
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit)
}

export function selectChatQuotes(query, dayBodies, opts = {}) {
  const who = String(opts.who ?? '')
  const limit = opts.limit ?? 2
  if (!who || isGenericRecall(query) || (isWeakQuery(query) && !isRecallCue(query))) return []
  const docs = []
  for (const { day, body } of dayBodies || []) {
    collectChatDocs(docs, day, body, who, opts.today)
  }
  return pickQuotedDocs(query, docs, limit, opts.aliasGroups)
}

function collectChatDocs(docs, day, body, who, today) {
  for (const line of String(body || '').split('\n')) {
    const m = CHAT_LINE.exec(line)
    if (!m) continue
    const speaker = m[3]
    if (speaker !== who) continue
    if (speaker.startsWith('群')) continue
    const said = String(m[4] || '').replace(/\s+/g, ' ').trim()
    if (said.length < 6) continue
    docs.push({
      layer: 'quote',
      day,
      text: said.slice(0, 60),
      daysAgo: daysBetween(today, day),
      arrow: m[2],
    })
  }
}

/**
 * 有具体线索时，解压 logs/archive/chat-*.log.gz，只取该 QQ 的私聊行，限条数。
 * 一次只保留命中候选，解压后的全文不会留在工作记忆里。
 */
export function selectGzipChatQuotes(query, archiveDir, opts = {}) {
  const who = String(opts.who ?? '')
  const limit = opts.limit ?? 2
  if (!who || !archiveDir) return []
  if (isGenericRecall(query) || (isWeakQuery(query) && !isRecallCue(query))) return []
  if (!fs.existsSync(archiveDir)) return []
  let names = []
  try { names = fs.readdirSync(archiveDir) } catch { return [] }
  const files = names.filter(f => /^chat-\d{4}-\d{2}-\d{2}\.log\.gz$/.test(f)).sort()
  const docs = []
  for (const f of files) {
    const day = f.slice(5, 15)
    let body = ''
    try {
      body = zlib.gunzipSync(fs.readFileSync(path.join(archiveDir, f))).toString('utf8')
    } catch { continue }
    collectChatDocs(docs, day, body, who, opts.today)
    body = ''
  }
  return pickQuotedDocs(query, docs, limit, opts.aliasGroups)
}

/**
 * 档案或关键词已经命中时，再从日记目录取相关一两句并标日期，不整篇塞入。
 * 目录由调用方传入；测试必须用临时目录。
 */
export function selectJournalSnippets(query, journalDir, opts = {}) {
  const limit = opts.limit ?? 2
  if (!opts.hit || !journalDir) return []
  if (isGenericRecall(query) || (isWeakQuery(query) && !isRecallCue(query))) return []
  if (!fs.existsSync(journalDir)) return []
  let names = []
  try { names = fs.readdirSync(journalDir) } catch { return [] }
  const files = names.filter(f => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort()
  const docs = []
  for (const f of files) {
    const day = f.slice(0, 10)
    let body = ''
    try { body = fs.readFileSync(path.join(journalDir, f), 'utf8') } catch { continue }
    const plain = body.replace(/^#.+$/m, '').replace(/---[\s\S]*$/, '').replace(/\s+/g, ' ').trim()
    const parts = plain.split(/(?<=[。！？!?；;])/).map(s => s.trim()).filter(s => s.length >= 6)
    const pickFrom = parts.length > 0 ? parts : (plain ? [plain.slice(0, 80)] : [])
    for (const sent of pickFrom) {
      docs.push({ layer: 'journal', day, text: sent.slice(0, 80), daysAgo: daysBetween(opts.today, day) })
    }
  }
  if (docs.length === 0) return []
  return scoreDocuments(query, docs, { aliasGroups: opts.aliasGroups })
    .filter(x => x.score >= 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
}

function ensureArchive(memory) {
  if (!memory.archive || typeof memory.archive !== 'object') memory.archive = {}
  const a = memory.archive
  if (!a.hot || typeof a.hot !== 'object') a.hot = {}
  if (!Array.isArray(a.cold)) a.cold = []
  if (!a.warm || typeof a.warm !== 'object') a.warm = {}
  if (!a.digests || typeof a.digests !== 'object') a.digests = {}
  if (!a.people || typeof a.people !== 'object') a.people = {}
  if (!a.personNotes || typeof a.personNotes !== 'object') a.personNotes = {}
  if (!a.pinned || typeof a.pinned !== 'object') a.pinned = {}
  return a
}

function pushUnique(arr, item) {
  if (!arr.some(x => flattenText(x) === flattenText(item))) arr.push(item)
  return arr
}

export function appendOverflowRecords(overflowPath, records) {
  if (!overflowPath || !records || records.length === 0) return 0
  const dir = path.dirname(overflowPath)
  if (dir && dir !== '.' && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const lines = records.map(r => JSON.stringify({
    day: r.day || '',
    layer: r.layer,
    ...(r.uid ? { uid: String(r.uid) } : {}),
    text: r.text,
  }))
  fs.appendFileSync(overflowPath, lines.join('\n') + '\n', 'utf8')
  return records.length
}

function overflowDayMap(map, keep, layer, overflowPath, textOf) {
  const days = Object.keys(map).sort()
  if (days.length <= keep) return false
  // 没有溢出路径时先留在档案里，不要静默丢掉。
  if (!overflowPath) return false
  const recs = []
  while (days.length > keep) {
    const d = days.shift()
    const val = map[d]
    delete map[d]
    const texts = textOf ? textOf(val, d) : []
    for (const t of texts) {
      if (t) recs.push({ day: d, layer, text: t, uid: undefined })
    }
  }
  appendOverflowRecords(overflowPath, recs)
  return recs.length > 0
}

function overflowArray(arr, keep, layer, overflowPath, extra = {}) {
  if (arr.length <= keep) return false
  if (!overflowPath) return false
  const dropped = arr.splice(0, arr.length - keep)
  const recs = dropped.map(it => ({
    day: extra.day || '',
    layer,
    uid: extra.uid,
    text: typeof it === 'string' ? it : (it?.text ?? String(it)),
  }))
  appendOverflowRecords(overflowPath, recs)
  return true
}

/**
 * 热/冷/温/摘要/人记超出保留窗口时，把挤掉的条目搬进 archive，而不是丢掉。
 * 档案再溢出时，只有传入 overflowPath 才追加写入该文件（测试必须传临时路径）。
 * 只追加、不去改还活着的条目。返回是否有改动。
 */
export function evictToArchive(memory, opts = {}) {
  const hotKeep = opts.hotKeep ?? ARCHIVE_DEFAULTS.hotKeep
  const coldKeep = opts.coldKeep ?? ARCHIVE_DEFAULTS.coldKeep
  const hotPerDay = opts.hotPerDay ?? ARCHIVE_DEFAULTS.hotPerDay
  const warmKeep = opts.warmKeep ?? ARCHIVE_DEFAULTS.warmKeep
  const digestKeep = opts.digestKeep ?? ARCHIVE_DEFAULTS.digestKeep
  const peopleKeep = opts.peopleKeep ?? ARCHIVE_DEFAULTS.peopleKeep
  const archiveHotDays = opts.archiveHotDays ?? ARCHIVE_DEFAULTS.archiveHotDays
  const archiveColdKeep = opts.archiveColdKeep ?? ARCHIVE_DEFAULTS.archiveColdKeep
  const archiveWarmDays = opts.archiveWarmDays ?? ARCHIVE_DEFAULTS.archiveWarmDays
  const archiveDigestDays = opts.archiveDigestDays ?? ARCHIVE_DEFAULTS.archiveDigestDays
  const archivePeopleKeep = opts.archivePeopleKeep ?? ARCHIVE_DEFAULTS.archivePeopleKeep
  const overflowPath = opts.overflowPath
  const digests = opts.digests
  if (!memory || typeof memory !== 'object') return false
  let changed = false
  const archive = ensureArchive(memory)

  // 单日热记忆超过 hotPerDay：先归档再截断
  for (const d of Object.keys(memory.hot || {})) {
    const arr = memory.hot[d]
    if (!Array.isArray(arr) || arr.length <= hotPerDay) continue
    const dropped = arr.slice(0, arr.length - hotPerDay)
    memory.hot[d] = arr.slice(-hotPerDay)
    const merged = [...(archive.hot[d] ?? [])]
    for (const it of dropped) pushUnique(merged, it)
    archive.hot[d] = merged
    changed = true
  }

  const hotDays = Object.keys(memory.hot || {}).sort()
  while (hotDays.length > hotKeep) {
    const d = hotDays.shift()
    const items = memory.hot[d]
    if (Array.isArray(items) && items.length > 0) {
      const merged = [...(archive.hot[d] ?? [])]
      for (const it of items) pushUnique(merged, it)
      archive.hot[d] = merged
    }
    delete memory.hot[d]
    changed = true
  }
  if (overflowDayMap(archive.hot, archiveHotDays, 'hot', overflowPath, (items) => Array.isArray(items) ? items.map(String) : [])) {
    changed = true
  }

  if (Array.isArray(memory.cold) && memory.cold.length > coldKeep) {
    const dropped = memory.cold.slice(0, memory.cold.length - coldKeep)
    memory.cold = memory.cold.slice(-coldKeep)
    for (const it of dropped) pushUnique(archive.cold, it)
    changed = true
  }
  if (overflowArray(archive.cold, archiveColdKeep, 'cold', overflowPath)) changed = true

  if (memory.warm && typeof memory.warm === 'object') {
    const warmDays = Object.keys(memory.warm).sort()
    while (warmDays.length > warmKeep) {
      const d = warmDays.shift()
      const text = memory.warm[d]
      delete memory.warm[d]
      if (text != null && String(text).trim() !== '') {
        if (archive.warm[d] == null) archive.warm[d] = text
        else if (flattenText(archive.warm[d]) !== flattenText(text)) {
          archive.warm[d] = String(archive.warm[d]) + '；' + String(text)
        }
      }
      changed = true
    }
    if (overflowDayMap(archive.warm, archiveWarmDays, 'warm', overflowPath, (text) => [String(text ?? '').trim()].filter(Boolean))) {
      changed = true
    }
  }

  if (digests && typeof digests === 'object') {
    const keys = Object.keys(digests).sort()
    while (keys.length > digestKeep) {
      const d = keys.shift()
      const val = digests[d]
      delete digests[d]
      if (val !== undefined && archive.digests[d] == null) archive.digests[d] = val
      changed = true
    }
    if (overflowDayMap(archive.digests, archiveDigestDays, 'digests', overflowPath, (val) => digestBits(val).map(s => String(s).trim()).filter(Boolean))) {
      changed = true
    }
  }

  if (memory.people && typeof memory.people === 'object') {
    for (const [uid, arr] of Object.entries(memory.people)) {
      if (!Array.isArray(arr) || arr.length <= peopleKeep) continue
      const dropped = arr.slice(0, arr.length - peopleKeep)
      memory.people[uid] = arr.slice(-peopleKeep)
      const dest = Array.isArray(archive.people[uid]) ? archive.people[uid] : []
      for (const it of dropped) pushUnique(dest, it)
      archive.people[uid] = dest
      changed = true
      if (overflowArray(archive.people[uid], archivePeopleKeep, 'people', overflowPath, { uid })) changed = true
    }
  }

  return changed
}

/** 人设 notes 超过 keep 条时，挤掉的进 memory.archive.personNotes[uid]。 */
export function evictPersonNotes(person, memory, opts = {}) {
  const keep = opts.keep ?? ARCHIVE_DEFAULTS.personNotesKeep
  const uid = String(opts.uid ?? '')
  if (!person || !Array.isArray(person.notes) || person.notes.length <= keep) return false
  const dropped = person.notes.slice(0, person.notes.length - keep)
  person.notes = person.notes.slice(-keep)
  if (!memory || !uid) return true
  const archive = ensureArchive(memory)
  const dest = Array.isArray(archive.personNotes[uid]) ? archive.personNotes[uid] : []
  for (const it of dropped) pushUnique(dest, it)
  archive.personNotes[uid] = dest
  const cap = opts.archiveKeep ?? ARCHIVE_DEFAULTS.archivePersonNotesKeep
  overflowArray(archive.personNotes[uid], cap, 'personNotes', opts.overflowPath, { uid })
  return true
}

/** 钉住超过 12 条时，挤掉的进该人档案 memory.archive.pinned[uid]。 */
export function evictPinned(pinnedList, memory, opts = {}) {
  const keep = opts.keep ?? ARCHIVE_DEFAULTS.pinnedKeep
  const uid = String(opts.uid ?? '')
  if (!Array.isArray(pinnedList) || !uid) return pinnedList
  const mine = pinnedList.filter(p => String(p?.uid ?? '') === uid)
  if (mine.length <= keep) return pinnedList
  const drop = mine.slice(0, mine.length - keep)
  if (memory) {
    const archive = ensureArchive(memory)
    const dest = Array.isArray(archive.pinned[uid]) ? archive.pinned[uid] : []
    for (const p of drop) pushUnique(dest, p?.text ?? p)
    archive.pinned[uid] = dest
    overflowArray(archive.pinned[uid], opts.archiveKeep ?? ARCHIVE_DEFAULTS.archivePinnedKeep, 'pinned', opts.overflowPath, { uid })
  }
  const dropSet = new Set(drop)
  return pinnedList.filter(p => !dropSet.has(p))
}

function textHasKey(val, key) {
  if (val == null) return false
  if (typeof val === 'string') return val.includes(key)
  if (Array.isArray(val)) return val.some(x => String(x).includes(key))
  if (typeof val === 'object') {
    return Object.values(val).some(x => textHasKey(x, key))
  }
  return String(val).includes(key)
}

function filterDigestValue(val, key) {
  if (typeof val === 'string') return val.includes(key) ? null : val
  if (!val || typeof val !== 'object') return val
  const next = { ...val }
  let changed = false
  for (const field of ['facts', 'open', 'rules']) {
    if (!Array.isArray(next[field])) continue
    const before = next[field].length
    next[field] = next[field].filter(x => !String(x).includes(key))
    if (next[field].length !== before) changed = true
  }
  if (typeof next.mood === 'string' && next.mood.includes(key)) {
    next.mood = ''
    changed = true
  }
  if (!changed) return val
  const empty = (!next.facts || next.facts.length === 0)
    && (!next.open || next.open.length === 0)
    && (!next.rules || next.rules.length === 0)
    && !next.mood
  return empty ? null : next
}

export function forgetInDigests(digests, keyword) {
  const key = String(keyword ?? '').trim()
  if (key === '' || !digests || typeof digests !== 'object') return 0
  let n = 0
  for (const [d, val] of Object.entries(digests)) {
    if (typeof val === 'string') {
      if (val.includes(key)) { delete digests[d]; n++ }
      continue
    }
    const before = JSON.stringify(val)
    const next = filterDigestValue(val, key)
    if (next == null) { delete digests[d]; n++ }
    else if (JSON.stringify(next) !== before) { digests[d] = next; n++ }
  }
  return n
}

export function forgetInPeopleNotes(people, keyword) {
  const key = String(keyword ?? '').trim()
  if (key === '' || !people || typeof people !== 'object') return 0
  let n = 0
  for (const person of Object.values(people)) {
    if (!person || !Array.isArray(person.notes)) continue
    const before = person.notes.length
    person.notes = person.notes.filter(x => !String(x).includes(key))
    n += before - person.notes.length
  }
  return n
}

export function forgetInOverflowFile(overflowPath, keyword) {
  const key = String(keyword ?? '').trim()
  if (key === '' || !overflowPath || !fs.existsSync(overflowPath)) return 0
  const raw = fs.readFileSync(overflowPath, 'utf8')
  const lines = raw.split('\n')
  const kept = []
  let n = 0
  for (const line of lines) {
    if (line.trim() === '') continue
    let obj
    try { obj = JSON.parse(line) } catch {
      if (line.includes(key)) { n++; continue }
      kept.push(line)
      continue
    }
    if (String(obj?.text ?? '').includes(key)) n++
    else kept.push(JSON.stringify(obj))
  }
  if (n > 0) fs.writeFileSync(overflowPath, kept.length ? kept.join('\n') + '\n' : '', 'utf8')
  return n
}

export function forgetInArchive(memory, keyword, opts = {}) {
  const key = String(keyword ?? '').trim()
  if (key === '' || !memory?.archive) return 0
  let n = 0
  const archive = memory.archive
  for (const [d, arr] of Object.entries(archive.hot || {})) {
    if (!Array.isArray(arr)) continue
    const before = arr.length
    archive.hot[d] = arr.filter(x => !String(x).includes(key))
    n += before - archive.hot[d].length
    if (archive.hot[d].length === 0) delete archive.hot[d]
  }
  if (Array.isArray(archive.cold)) {
    const before = archive.cold.length
    archive.cold = archive.cold.filter(x => !String(x).includes(key))
    n += before - archive.cold.length
  }
  for (const [d, tx] of Object.entries(archive.warm || {})) {
    if (String(tx).includes(key)) { delete archive.warm[d]; n++ }
  }
  n += forgetInDigests(archive.digests || {}, key)
  for (const [uid, arr] of Object.entries(archive.people || {})) {
    if (!Array.isArray(arr)) continue
    const before = arr.length
    archive.people[uid] = arr.filter(x => !String(x).includes(key))
    n += before - archive.people[uid].length
  }
  for (const [uid, arr] of Object.entries(archive.personNotes || {})) {
    if (!Array.isArray(arr)) continue
    const before = arr.length
    archive.personNotes[uid] = arr.filter(x => !String(x).includes(key))
    n += before - archive.personNotes[uid].length
  }
  for (const [uid, arr] of Object.entries(archive.pinned || {})) {
    if (!Array.isArray(arr)) continue
    const before = arr.length
    archive.pinned[uid] = arr.filter(x => !String(x).includes(key))
    n += before - archive.pinned[uid].length
  }
  if (opts.overflowPath) n += forgetInOverflowFile(opts.overflowPath, key)
  return n
}

/**
 * 扫描溢出文件，只把与查询相关的几条带回来，不把全部载入工作记忆。
 */
export function scanOverflowFile(overflowPath, query, opts = {}) {
  const limit = opts.limit ?? 4
  if (!overflowPath || !fs.existsSync(overflowPath)) return []
  if (isGenericRecall(query) || (isWeakQuery(query) && !isRecallCue(query))) return []
  const qTokens = new Set(queryContentTokens(query, opts.aliasGroups))
  if (qTokens.size === 0) return []
  const candidates = []
  // 同步按行扫描，只把有词重叠的候选留下来，避免把溢出文件整份载入。
  const buf = Buffer.alloc(64 * 1024)
  const fd = fs.openSync(overflowPath, 'r')
  let leftover = ''
  try {
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null)
      if (n === 0) break
      leftover += buf.toString('utf8', 0, n)
      const parts = leftover.split('\n')
      leftover = parts.pop() ?? ''
      for (const line of parts) considerOverflowLine(line, qTokens, candidates, opts.today)
    }
    if (leftover.trim()) considerOverflowLine(leftover, qTokens, candidates, opts.today)
  } finally {
    fs.closeSync(fd)
  }
  if (candidates.length === 0) return []
  return scoreDocuments(query, candidates, { aliasGroups: opts.aliasGroups })
    .filter(x => x.score >= 0.35)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
}

function considerOverflowLine(line, qTokens, candidates, today) {
  const s = String(line || '').trim()
  if (!s) return
  let obj
  try { obj = JSON.parse(s) } catch { return }
  const text = String(obj?.text ?? '').trim()
  if (!text) return
  const toks = contentTokens(text)
  if (!toks.some(t => qTokens.has(t))) return
  // 只留有词重叠的候选，最多攒 24 条，避免溢出文件全进来
  if (candidates.length >= 24) {
    // 已经够粗选，后续新行若完全同文就跳过
    if (candidates.some(c => flattenText(c.text) === flattenText(text))) return
    return
  }
  candidates.push({
    layer: 'archive',
    day: obj.day || '',
    text,
    uid: obj.uid || '',
    daysAgo: daysBetween(today, obj.day || ''),
  })
}
