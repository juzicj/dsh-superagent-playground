/**
 * 记忆检索前后对照演示（合成数据，不读 state/，不读真实日志）。
 *
 * 用法（在项目根目录）：
 *   node tools/demo-memory-retrieve.mjs
 *
 * 「改前」复现的是 2026-11-30 检索接入前 memoryBlock 的取用方式：
 *   热：今天+昨天全部（最多 6 条）
 *   温：今天之前最近 3 天整段塞入
 *   冷：最后 5 条整段塞入
 * 不检索、不看更早的温记忆或摘要。
 *
 * 「现在」调用已上线的 lib/memory-retrieve.mjs。
 */
import {
  isWeakQuery,
  isRecallCue,
  isGenericRecall,
  contentTokens,
  chineseBigrams,
  expandQuery,
  queryContentTokens,
  parseQueryTimeWindow,
  isTimeWindowOnlyQuery,
  aliasPhrases,
  selectMemoryItems,
  formatMemoryLines,
  evictToArchive,
} from '../lib/memory-retrieve.mjs'

const TODAY = '2026-11-30'
const YESTERDAY = '2026-11-29'

/** 合成语料：既有更早的「夜灯」「面试」，也有最近几天无关日常。 */
const corpus = {
  today: TODAY,
  yesterday: YESTERDAY,
  hot: {
    '2026-11-29': ['他今晚问了晚饭吃什么'],
    '2026-11-30': ['他在改课程实验'],
  },
  warm: {
    '2026-10-18': '他去过一次图书馆，借了两本书',
    '2026-11-02': '他让我挑个三十块以内的夜灯，要暖光不要感应的',
    '2026-11-10': '楼下那只猫又来了，他让我给它起名字',
    '2026-11-20': '他准备过一阵子的面试，一直在看题',
    '2026-11-27': '他最近在弄外设，键帽换了一套',
    '2026-11-28': '今天没聊几句，他好像有点忙',
    '2026-11-29': '晚上随便说了说吃饭的事',
  },
  cold: [
    '他怕被人说没用',
    '夜灯他要暖光，不要感应开关',
    '面试会让他提前紧张好几天',
    '他不喜欢被连着追问同一件事',
    '外设他换了键帽还在适应',
    '晚饭他随口问问就过了',
    '他最近说话比较少',
    '课程实验这件事还在进行',
  ],
  digests: {
    '2026-11-02': { facts: ['挑三十块以内暖光夜灯'], open: ['夜灯还没下单'], rules: [] },
    '2026-11-20': { facts: ['开始准备面试'], open: ['面试准备到哪步还没说'], rules: [] },
    '2026-11-27': { facts: ['换了一套键帽'], open: [], rules: [] },
    '2026-11-29': { facts: ['问了晚饭'], open: [], rules: [] },
  },
  archiveHot: {
    '2026-11-02': ['他让我挑夜灯 要暖光不要感应的'],
  },
}

function oldSelect(memory) {
  const today = memory.today
  const yesterday = memory.yesterday
  const hot = [...(memory.hot[yesterday] ?? []), ...(memory.hot[today] ?? [])].slice(-6)
    .map(text => ({ layer: 'hot', day: text === (memory.hot[today] ?? [])[0] && (memory.hot[today] ?? []).includes(text) && !(memory.hot[yesterday] ?? []).includes(text) ? today : findHotDay(memory.hot, text), text }))
  const warmDays = Object.keys(memory.warm).filter(day => day < today).sort().slice(-3)
  const warm = warmDays.map(day => ({ layer: 'warm', day, text: memory.warm[day] }))
  const cold = (memory.cold ?? []).slice(-5).map(text => ({ layer: 'cold', day: '', text }))
  return { hot, warm, cold, recalled: [] }
}

function findHotDay(hot, text) {
  for (const [day, arr] of Object.entries(hot ?? {})) {
    if ((arr ?? []).includes(text)) return day
  }
  return ''
}

function formatOld(sel) {
  const lines = []
  if (sel.hot.length) {
    lines.push('【热记忆（这两天）】')
    for (const x of sel.hot) lines.push(`- ${x.text}`)
  }
  if (sel.warm.length) {
    lines.push('【温记忆（前几天）】')
    for (const x of sel.warm) lines.push(`- ${String(x.day).slice(5)}：${x.text}`)
  }
  if (sel.cold.length) {
    lines.push('【冷记忆（长期结论）】')
    for (const x of sel.cold) lines.push(`- ${x.text}`)
  }
  return lines.join('\n')
}

function itemLines(sel) {
  const rows = []
  const push = (arr) => {
    for (const x of arr ?? []) {
      const when = x.day ? ` [${x.day}]` : ''
      const score = typeof x.score === 'number' ? ` score=${x.score.toFixed(3)}` : ''
      rows.push(`    - (${x.layer})${when}${score} ${x.text}`)
    }
  }
  push(sel.hot)
  push(sel.warm)
  push(sel.cold)
  push(sel.recalled)
  return rows.length ? rows.join('\n') : '    （没有取出条目）'
}

function hasTopic(sel, re) {
  return [...(sel.hot ?? []), ...(sel.warm ?? []), ...(sel.cold ?? []), ...(sel.recalled ?? [])]
    .some(x => re.test(String(x.text ?? '')) || re.test(String(x.day ?? '')))
}

/** 复现第二批结束时的弱查询判定（只认二字实词、无同义扩展），仅用于对照。 */
function legacyContentTokens(text) {
  const s = String(text || '').toLowerCase()
  const out = []
  for (const m of s.matchAll(/[a-z0-9]{2,}/g)) out.push(m[0])
  out.push(...chineseBigrams(s, { skipCues: true }))
  return out
}
function legacyIsWeakQuery(text) {
  const s = String(text || '').replace(/\s+/g, '')
  if (s === '') return true
  if (/^(嗯+|啊+|哦+|哈+|嘿+|额+|哈哈+|呵呵+|嘿嘿+|好+|哦哦+|收到|在吗|你好|嗯嗯)+[?？。.!！～~]*$/.test(s)) return true
  if (isGenericRecall(text)) return true
  return legacyContentTokens(text).length < 1
}
function packedTopics(sel) {
  return [...(sel.hot ?? []), ...(sel.warm ?? []), ...(sel.cold ?? []), ...(sel.recalled ?? [])].map(x => x.text).join('|')
}

const queries = [
  {
    id: 'A',
    query: '这几天怎么样',
    note: '空泛问法。现在应走最近窗口，不把更早的夜灯/面试翻出来。对照旧逻辑会整段塞最近 3 天温记忆 + 最后 5 条冷记忆。另附短句「嗯」的判定。',
  },
  {
    id: 'A2',
    query: '嗯',
    note: '短句寒暄。现在应走最近窗口，不翻旧账。',
  },
  {
    id: 'B',
    query: '上次那个面试怎么样了',
    note: '带具体词「面试」。现在应检索到 11-20 附近的旧事并带日期；旧逻辑只塞最近 3 天温记忆，更早的面试进不去。',
  },
  {
    id: 'C',
    query: '夜灯呢',
    note: '短而具体。第二批已修正弱查询判定：只要有实词（夜灯）就不再因字数<4 而放弃检索，应能召回 11-02 附近的夜灯旧事。',
  },
  {
    id: 'D',
    query: '灯呢',
    note: '第三批：单字线索。改前切不出二字实词，会被当成弱查询，错过夜灯；现在应召回 11-02 附近的夜灯旧事，且不翻面试。',
  },
  {
    id: 'E',
    query: '那盏灯',
    note: '第三批：半截说法。记忆原文是「夜灯」，改前二字组「盏灯」对不上；现在应召回夜灯，且不翻面试。',
  },
  {
    id: 'F',
    query: '找工作那事',
    note: '第三批：换一种说法。记忆原文是「面试」，改前词对不上；现在经同义/别名表应召回面试，且不翻夜灯。',
  },
  {
    id: 'G',
    query: '笔试准备得怎么样了',
    note: '第三批：换一种说法。记忆原文是「面试」，改前词对不上；现在应召回面试，且不翻夜灯。',
  },
  {
    id: 'H',
    query: '台灯呢',
    note: '第四批：别名已扩大。问「台灯」应召回夜灯，且不拿最近吃饭/键帽凑数，也不翻面试。',
  },
  {
    id: 'I',
    query: '工作还顺利吗',
    note: '第四批：一词多义。光说「工作」不能当成「找工作」去硬召面试。',
  },
  {
    id: 'J',
    query: '上周键帽怎么样了',
    note: '第四批：时间窗。今天 11-30，「上周」是 11-23 到 11-29，应召回 11-27 键帽，不翻 11-02 夜灯或 11-20 面试。',
  },
  {
    id: 'K',
    query: '上个月图书馆怎么样了',
    note: '第四批：时间窗。应召回 10-18 图书馆，不翻夜灯或面试。',
  },
  {
    id: 'L',
    query: '键帽后来怎么样了',
    note: '加码：带对象的「后来」问法。应召回键帽或外设，不翻夜灯/面试，也不拿最近吃饭或课程实验凑数。',
  },
  {
    id: 'M',
    query: '11月2日那天的夜灯',
    note: '加码：时间窗先全量打分再过滤，应召回 11-02 夜灯，不因窗内 IDF 塌缩召空，也不带面试。',
  },
]

console.log('========================================')
console.log('记忆检索前后对照演示（合成数据）')
console.log('不读 state/，不读真实聊天日志')
console.log(`对照基准日：${TODAY}`)
console.log('========================================')
console.log('')
console.log('【合成语料一览】')
console.log('热记忆（工作区，只留这两天）：')
for (const [d, arr] of Object.entries(corpus.hot)) {
  for (const t of arr) console.log(`  [${d}] ${t}`)
}
console.log('温记忆（含更早的旧事和最近日常）：')
for (const [d, t] of Object.entries(corpus.warm)) console.log(`  [${d}] ${t}`)
console.log('冷记忆（按时间排列，最后几条是最近的日常结论）：')
corpus.cold.forEach((t, i) => console.log(`  [${i + 1}/${corpus.cold.length}] ${t}`))
console.log('摘要：')
for (const [d, v] of Object.entries(corpus.digests)) {
  const bits = [...(v.facts || []), ...(v.open || []).map(x => '还没下文：' + x)]
  console.log(`  [${d}] ${bits.join('；')}`)
}
console.log('热档案：')
for (const [d, arr] of Object.entries(corpus.archiveHot)) {
  for (const t of arr) console.log(`  [${d}] ${t}`)
}
console.log('')

const old = oldSelect(corpus)
console.log('----------------------------------------')
console.log('【改前取用】与查询无关，每轮都是同一包：')
console.log('  规则：热=今+昨（最多 6 条）；温=今天之前最近 3 天整段；冷=最后 5 条整段。不检索。')
console.log(formatOld(old))
console.log('')
console.log('  条目清单：')
console.log(itemLines(old))
console.log(`  改前这包里有带日期的 11-20 面试温记忆？ ${hasTopic({...old, cold:[]}, /面试/) || old.warm.some(x => /面试/.test(x.text)) ? '有' : '没有（最近 3 天温记忆是 11-27/28/29，面试在 11-20）'}`)
console.log(`  改前这包里有带日期的 11-02 夜灯温记忆/摘要？ ${old.warm.some(x => /夜灯/.test(x.text)) ? '有' : '没有'}`)
console.log(`  改前最后 5 条冷记忆里有「面试」或「夜灯」？ 面试=${hasTopic({hot:[],warm:[],cold:old.cold,recalled:[]}, /面试/) ? '有' : '无'} 夜灯=${hasTopic({hot:[],warm:[],cold:old.cold,recalled:[]}, /夜灯/) ? '有' : '无'}（冷记忆只取最后 5 条，更早的结论不进提示词）`)
console.log(`  会不会带上最近日常（吃饭/外设/键帽）？ ${hasTopic(old, /晚饭|外设|键帽|没聊几句/) ? '会' : '不会'}`)
console.log('')

for (const q of queries) {
  const sel = selectMemoryItems({ ...corpus, query: q.query })
  const nowText = formatMemoryLines(sel).join('\n')
  console.log('========================================')
  console.log(`查询 ${q.id}：${JSON.stringify(q.query)}`)
  console.log(`说明：${q.note}`)
  console.log(`判定：weak=${sel.weak}  recall=${sel.recall}  generic=${isGenericRecall(q.query)}  isWeakQuery=${isWeakQuery(q.query)}  isRecallCue=${isRecallCue(q.query)}  contentTokens=${JSON.stringify(contentTokens(q.query))}`)
  console.log('')
  console.log('  --- 改前会塞进提示词的内容（与查询无关，固定那包）---')
  console.log(formatOld(old).split('\n').map(l => '  ' + l).join('\n'))
  console.log(`  改前能想到带日期的面试旧事（11-20 温记忆/摘要）？ ${old.warm.some(x => /面试/.test(x.text)) ? '能' : '不能，最近 3 天温记忆里没有'}`)
  console.log(`  改前最后 5 条冷记忆里有「面试」？ ${old.cold.some(x => /面试/.test(x.text)) ? '有' : '无，已被更近的冷记忆挤出这 5 条'}`)
  console.log(`  改前能想到带日期的夜灯旧事（11-02）？ ${old.warm.some(x => /夜灯/.test(x.text)) ? '能' : '不能，最近 3 天温记忆里没有'}`)
  console.log(`  改前最后 5 条冷记忆里有「夜灯」？ ${old.cold.some(x => /夜灯/.test(x.text)) ? '有' : '无，已被更近的冷记忆挤出这 5 条'}`)
  console.log('')
  console.log('  --- 现在实际取出的内容 ---')
  console.log(nowText ? nowText.split('\n').map(l => '  ' + l).join('\n') : '  （空）')
  console.log('')
  console.log('  现在条目清单：')
  console.log(itemLines(sel))
  console.log(`  现在能想到面试？ ${hasTopic(sel, /面试/) ? '能' : '不能'}`)
  console.log(`  现在能想到夜灯？ ${hasTopic(sel, /夜灯/) ? '能' : '不能'}`)
  console.log('')
}

console.log('========================================')
console.log('第三批对照：改前会错过、改后能召回（同一份合成语料）')
console.log('「改前」= 第二批结束时的规则：只认二字实词、没有同义/别名表，也不给单字半截线索加分。')
console.log('「现在」= 当前 selectMemoryItems。')
console.log('')
{
  const rows = [
    { q: '灯呢', want: /夜灯/, avoid: /面试/, miss: '改前是弱查询，提示词里没有夜灯旧事' },
    { q: '那盏灯', want: /夜灯/, avoid: /面试/, miss: '改前「盏灯」对不上「夜灯」，常召不回' },
    { q: '找工作那事', want: /面试/, avoid: /夜灯/, miss: '改前没有同义表，词对不上「面试」' },
    { q: '笔试准备得怎么样了', want: /面试/, avoid: /夜灯/, miss: '改前没有同义表，词对不上「面试」' },
  ]
  for (const row of rows) {
    const sel = selectMemoryItems({ ...corpus, query: row.q })
    const packed = packedTopics(sel)
    const hit = row.want.test(packed)
    const clean = !row.avoid.test(packed)
    const now = hit && clean ? `能召回（weak=${sel.weak}）` : `未达到预期 packed=${packed.slice(0, 80)}`
    console.log(`  问「${row.q}」`)
    console.log(`    改前：${row.miss}；legacyWeak=${legacyIsWeakQuery(row.q)}  展开=${JSON.stringify(expandQuery(row.q))}`)
    console.log(`    现在：${now}  contentTokens=${JSON.stringify(queryContentTokens(row.q))}`)
  }
  for (const q of ['嗯', '这几天怎么样']) {
    const sel = selectMemoryItems({ ...corpus, query: q })
    const packed = packedTopics(sel)
    const ok = sel.weak && sel.recalled.length === 0 && !/面试|夜灯/.test(packed) && sel.warm.every(x => x.day >= '2026-11-27')
    console.log(`  问「${q}」（回归）`)
    console.log(`    改前：只走最近窗口，不翻面试或夜灯`)
    console.log(`    现在：${ok ? '仍只走最近窗口，不翻面试或夜灯' : '回归失败 packed=' + packed.slice(0, 80)}`)
  }
}
console.log('')
console.log('========================================')
console.log('第四批对照：改写、干扰项、一词多义、时间窗')
console.log('「改前」= 第三批结束时：别名几乎只有面试一组，有命中时仍可能用最近温/冷凑数，也没有时间窗。')
console.log('')
{
  const rows = [
    { q: '台灯呢', want: /夜灯/, avoid: /面试/, miss: '改前没有「台灯→夜灯」别名，常召不回' },
    { q: '找工作那事', want: /面试/, avoid: /键帽|晚饭|没聊几句/, miss: '改前能召回面试，但缺温/冷命中时会拿最近窗口凑数' },
    { q: '工作还顺利吗', want: null, avoid: /面试/, miss: '改前若把「工作」当成「找工作」，会误召面试' },
    { q: '上周键帽怎么样了', want: /键帽/, avoid: /夜灯|面试/, miss: '改前没有上周时间窗，可能翻到更早的夜灯或面试' },
    { q: '上个月图书馆怎么样了', want: /图书馆/, avoid: /夜灯|面试/, miss: '改前没有上个月时间窗' },
    { q: '昨天的晚饭怎么样了', want: /晚饭|吃饭/, avoid: /夜灯|面试|图书馆|键帽/, miss: '改前已能解析昨天，但缺用例；也可能把更早旧事带进来' },
  ]
  for (const row of rows) {
    const sel = selectMemoryItems({ ...corpus, query: row.q })
    const packed = packedTopics(sel)
    const hit = row.want ? row.want.test(packed) : true
    const clean = !row.avoid.test(packed)
    const now = hit && clean ? `达到预期（weak=${sel.weak}）` : `未达到预期 packed=${packed.slice(0, 100)}`
    const win = parseQueryTimeWindow(row.q, TODAY)
    console.log(`  问「${row.q}」`)
    console.log(`    改前：${row.miss}`)
    console.log(`    现在：${now}  时间窗=${win ? win.start + '~' + win.end : '无'}  展开=${JSON.stringify(expandQuery(row.q))}`)
  }
  const sel = selectMemoryItems({ ...corpus, query: '嗯' })
  const packed = packedTopics(sel)
  const ok = sel.weak && !/面试|夜灯|图书馆/.test(packed)
  console.log('  问「嗯」（弱查询不能因时间窗翻旧账）')
  console.log(`    现在：${ok ? '仍只走最近窗口' : '回归失败 packed=' + packed.slice(0, 80)}`)
  const later = selectMemoryItems({ ...corpus, query: '键帽后来怎么样了' })
  const laterPacked = packedTopics(later)
  const laterOk = /键帽|外设/.test(laterPacked) && !/夜灯|面试|课程实验|晚饭/.test(laterPacked)
  console.log('  问「键帽后来怎么样了」')
  console.log('    改前：若把「后来怎么样了」当空泛问法或凑近条，会错过键帽或带上晚饭')
  console.log(`    现在：${laterOk ? '能召回键帽/外设，且不凑课程实验或晚饭' : '未达到预期 packed=' + laterPacked.slice(0, 100)}`)
}
console.log('')
console.log('========================================')
console.log('加码对照：薄语料（最近只有吃饭/课程实验，旧事里才有面试或杯垫）')
console.log('「改前」= 同义分过不了 0.8 时，用最近温/冷窗口凑数，包里会出现课程实验或晚饭。')
console.log('「现在」= 有区分度的别名命中必须收录，没有真命中宁可少带，不再凑数；已有旧事命中时热记忆也走门闸，打包把热记忆算进去。')
console.log('')
{
  const thin = {
    today: TODAY,
    yesterday: YESTERDAY,
    hot: corpus.hot,
    warm: {
      '2026-11-20': '他准备过一阵子的面试，一直在看题',
      '2026-11-28': '今天没聊几句，他好像有点忙',
      '2026-11-29': '晚上随便说了说吃饭的事',
    },
    cold: [
      '课程实验这件事还在进行',
      '晚饭他随口问问就过了',
    ],
  }
  const job = selectMemoryItems({ ...thin, query: '找工作那事' })
  const jobPacked = packedTopics(job)
  const jobOk = /面试/.test(jobPacked) && !/课程实验|晚饭|吃饭/.test(jobPacked)
  console.log('  问「找工作那事」（薄语料）')
  console.log('    改前：面试同义分约 0.52，过不了 0.8，包里会被课程实验/「同一件事」或最近晚饭占住')
  console.log(`    现在：${jobOk ? '召回面试，且不出现课程实验或晚饭' : '未达到预期 packed=' + jobPacked.slice(0, 120)}  覆盖率=${job.coverage}`)
  const pad = selectMemoryItems({
    ...thin,
    warm: { ...thin.warm, '2026-10-01': '那天他在挑青瓷色的杯垫' },
    query: '茶托还在吗',
    aliasGroups: [['杯垫', '茶托']],
  })
  const padPacked = packedTopics(pad)
  const padOk = /杯垫/.test(padPacked) && !/课程实验|晚饭|吃饭/.test(padPacked)
  console.log('  问「茶托还在吗」（薄语料，配置别名 茶托→杯垫）')
  console.log('    改前：别名正分约 0.38，过不了 0.8，被当成无命中，再用最近温/冷凑数')
  console.log(`    现在：${padOk ? '召回杯垫，且不出现课程实验或晚饭' : '未达到预期 packed=' + padPacked.slice(0, 120)}  覆盖率=${pad.coverage}`)
}
console.log('')

console.log('========================================')
console.log('第五批对照：时间窗仅查询、单字/套话误伤、弱重叠（独立合成语料）')
console.log('「改前」= 第四批加码后：有旧事命中时热记忆也走门闸；单字可半截命中；后来等套话仍当实词。')
console.log('')
{
  const dayCorpus = {
    today: '2026-12-02',
    yesterday: '2026-12-01',
    hot: {
      '2026-12-01': ['他说自己真没用，我让他收回去'],
      '2026-12-02': ['今天在写实验报告'],
    },
    warm: {
      '2026-12-01': '昨晚几点睡还没答，白天还聊过别的',
    },
    cold: [],
    digests: {
      '2026-12-01': { facts: ['昨晚几点睡还没答'], open: [], rules: [] },
    },
  }
  for (const q of ['昨天', '昨日']) {
    const sel = selectMemoryItems({ ...dayCorpus, query: q })
    const packed = packedTopics(sel)
    const ok = /真没用|收回去/.test(packed) && /昨晚/.test(packed) && !/实验报告/.test(packed)
    const win = parseQueryTimeWindow(q, '2026-12-02')
    console.log(`  问「${q}」`)
    console.log('    改前：时间窗对，但「昨晚」摘要先成为旧事命中，把当日主要热记忆门掉')
    console.log(`    现在：${ok ? '当日主事件进包，摘要仍在，且不带今天的实验报告' : '未达到预期 packed=' + packed.slice(0, 160)}  时间窗仅查询=${isTimeWindowOnlyQuery(q, '2026-12-02')}  窗=${win ? win.start : '无'}`)
  }

  const tea = selectMemoryItems({
    today: '2026-12-02',
    yesterday: '2026-12-01',
    hot: { '2026-12-01': ['昨天随口说了晚饭'], '2026-12-02': ['今天在写实验报告'] },
    warm: { '2026-11-15': '他下午点了一杯奶茶' },
    cold: ['课程实验这件事还在进行'],
    query: '茶托',
  })
  const teaPacked = packedTopics(tea)
  console.log('  问「茶托」（语料里只有奶茶，没有茶托）')
  console.log('    改前：单字「茶」打上「奶茶」')
  console.log(`    现在：${!/奶茶/.test(teaPacked) ? '不会因单字茶打上奶茶' : '未达到预期 packed=' + teaPacked.slice(0, 120)}`)

  const later = selectMemoryItems({
    today: '2026-12-02',
    yesterday: '2026-12-01',
    hot: { '2026-12-01': ['昨天随口说了晚饭'], '2026-12-02': ['今天在写实验报告'] },
    warm: {
      '2026-11-20': '他最近在弄外设，还在适应',
      '2026-11-28': '后来我们去逛了街，随便记了一笔',
      '2026-11-29': '后来他又提起天气，没有别的事',
    },
    cold: ['课程实验这件事还在进行'],
    query: '键帽后来怎么样了',
  })
  const laterPacked = packedTopics(later)
  const laterOk = /外设/.test(laterPacked) && !/逛了街|天气|课程实验|晚饭|吃饭|实验报告/.test(laterPacked)
  console.log('  问「键帽后来怎么样了」（正确条只有外设，另有两条后来日记）')
  console.log('    改前：「后来」抢先命中无关日记，别名可对上的外设被挤出最终包')
  console.log(`    现在：${laterOk ? '外设进包，后来日记和晚饭没有挤进来' : '未达到预期 packed=' + laterPacked.slice(0, 160)}`)

  const work = selectMemoryItems({
    today: '2026-12-02',
    yesterday: '2026-12-01',
    hot: { '2026-12-01': ['今天实习项目还在推进'], '2026-12-02': ['今天在写实验报告'] },
    warm: { '2026-11-29': '他去便利店买了点东西' },
    cold: ['课程实验这件事还在进行'],
    query: '工作还顺利吗',
  })
  const workPacked = packedTopics(work)
  console.log('  问「工作还顺利吗」（语料里有便利店，以及词面对不上的实习）')
  console.log('    改前：「顺利」的「利」弱命中「便利店」')
  console.log(`    现在：${!/便利店/.test(workPacked) && !/面试/.test(workPacked) ? '不取便利店，也不把工作展开成面试' : '未达到预期 packed=' + workPacked.slice(0, 120)}  覆盖率=${work.coverage}`)
}
console.log('')

console.log('========================================')
console.log('演示结束。本脚本只读 lib/memory-retrieve.mjs，没有访问 state/ 或真实日志。')
console.log('')
console.log('========================================')
console.log('第二批补充：挤出的温记忆进档案后仍能按词召回（合成数据）')
console.log('========================================')
{
  const memory = { hot: {}, warm: { ...corpus.warm, '2026-10-01': '那天他在挑青瓷色的杯垫' }, cold: [] }
  evictToArchive(memory, { warmKeep: 6 })
  console.log(`  工作区温记忆天数：${Object.keys(memory.warm).length}（演示里把上限设为 6，好看出归档）`)
  console.log(`  10-01 是否还在工作区：${memory.warm['2026-10-01'] ? '是' : '否，已进档案'}`)
  console.log(`  档案里有杯垫？ ${/杯垫/.test(memory.archive?.warm?.['2026-10-01'] || '') ? '有，日期 2026-10-01' : '没有'}`)
  const sel = selectMemoryItems({
    today: TODAY,
    yesterday: YESTERDAY,
    hot: {},
    warm: memory.warm,
    archiveWarm: memory.archive.warm,
    query: '青瓷色杯垫还在吗',
  })
  const hit = [...sel.warm, ...sel.recalled].find(x => /杯垫/.test(x.text))
  console.log(`  问「青瓷色杯垫还在吗」能否召回并带日期：${hit ? '能，' + hit.day + ' ' + hit.text : '不能'}`)
  console.log(`  「夜灯呢」是否仍被当成弱查询：${isWeakQuery('夜灯呢') ? '是（未修好）' : '否（已修好）'}`)
}
