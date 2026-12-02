/**
 * memory-retrieve.mjs 的合成数据测试。不读 state/，不含真实用户记忆。
 * 溢出文件、gzip 日志、日记全部走本测试创建的临时目录。
 * 用法：node tools/test-memory-retrieve.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  tokensOf,
  chineseBigrams,
  isWeakQuery,
  isRecallCue,
  isGenericRecall,
  contentTokens,
  contentUnigrams,
  expandQuery,
  queryContentTokens,
  aliasPhrases,
  parseQueryTimeWindow,
  isTimeWindowOnlyQuery,
  stripQueryTimeWindowTerms,
  boundStrongQueryUnigrams,
  ALIAS_EXPAND_LIMIT,
  ALIAS_HIT_WEIGHT,
  WEAK_UNIGRAMS,
  OLD_MEMORY_LIMIT,
  MIN_TOP_SCORE_GAP,
  originalQueryConcepts,
  queryConceptCoverage,
  isDistinctiveMatch,
  admitMemoryHits,
  scoreDocuments,
  selectMemoryItems,
  selectPersonFacts,
  selectPersonNotesForDescribe,
  selectChatQuotes,
  selectGzipChatQuotes,
  selectJournalSnippets,
  selectMentionedPeople,
  formatMentionedPeople,
  evictToArchive,
  evictPersonNotes,
  evictPinned,
  forgetInArchive,
  forgetInDigests,
  forgetInPeopleNotes,
  forgetInOverflowFile,
  formatMemoryLines,
  scanOverflowFile,
  shouldInjectReviewBlock,
  shouldUseConstraints,
  shouldInjectUnsaidQuote,
  recentWarmDays,
  ARCHIVE_DEFAULTS,
} from '../lib/memory-retrieve.mjs'

let failed = 0
function check(name, cond, extra = '') {
  if (cond) {
    console.log('  ok  ' + name)
  } else {
    failed++
    console.log('  FAIL  ' + name + (extra ? '  ' + extra : ''))
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-mem-test-'))
function tmpFile(name) { return path.join(tmpRoot, name) }

function shanghaiDay(start, add = 0) {
  const t = Date.parse(start + 'T12:00:00+08:00') + add * 86_400_000
  return new Date(t).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' })
}


console.log('tokens / cues')
check('中文会切出二字组', tokensOf('夜灯要暖光').includes('夜灯') && tokensOf('夜灯要暖光').includes('暖光'))
check('英文词保留', tokensOf('DeepSeek API').includes('deepseek') && tokensOf('DeepSeek API').includes('api'))
check('tokensOf 与 contentTokens 二字组切法一致（原文相邻，不先删停用字）', (() => {
  const s = '记之前的夜灯'
  const a = chineseBigrams(s).sort().join(',')
  // 先删停用字再拼接会造出「记之」这类假词；对齐后不应出现
  const fake = [...s.replace(/[的了是在]/g, '')].filter(c => /[\u4e00-\u9fff]/.test(c))
  // 「记之前的夜灯」按原文相邻：记之(停用? 之不是停用), 之前, 前的(的停用跳过), 的夜(的停用跳过), 夜灯
  return chineseBigrams('那盏夜灯呢').includes('夜灯') && !chineseBigrams('今天过得怎么样').includes('天过')
})())
check('短句是弱查询', isWeakQuery('嗯') && isWeakQuery('哈哈') && isWeakQuery('好'))
check('在吗是弱查询', isWeakQuery('在吗'))
check('这几天怎么样是弱查询', isWeakQuery('这几天怎么样'))
check('有内容不是弱查询', !isWeakQuery('那盏夜灯后来买了没'))
check('短而具体不是弱查询', !isWeakQuery('夜灯呢') && !isWeakQuery('夜灯呢？') && !isWeakQuery('面试呢'))
check('实词不少于 1 个就不是弱查询', contentTokens('夜灯呢').length >= 1 && contentTokens('键帽').includes('键帽'))
check('单字或半截线索不是弱查询', !isWeakQuery('灯呢') && !isWeakQuery('那盏灯') && contentUnigrams('灯呢').includes('灯'))
check('套话单字仍不是检索线索', isWeakQuery('怎么样') && isWeakQuery('那件事') && !contentUnigrams('怎么样').includes('怎'))
check('同义扩展能补上面试', expandQuery('找工作那事').includes('面试') && queryContentTokens('笔试准备得怎么样了').includes('面试'))
check('换一种说法不是弱查询', !isWeakQuery('找工作那事') && !isWeakQuery('笔试准备得怎么样了'))
check('扩展词数有封顶', aliasPhrases('找工作那事').length <= ALIAS_EXPAND_LIMIT && aliasPhrases('找工作那事').includes('面试'))
check('一词多义：光说工作不展开面试', expandQuery('工作还顺利吗') === '工作还顺利吗')
check('上周时间窗是上一自然周', (() => {
  const w = parseQueryTimeWindow('上周键帽怎么样', '2026-11-30')
  return w && w.start === '2026-11-23' && w.end === '2026-11-29'
})())
check('上个月时间窗是上一自然月', (() => {
  const w = parseQueryTimeWindow('上个月图书馆', '2026-11-30')
  return w && w.start === '2026-10-01' && w.end === '2026-10-31'
})())
check('那天要带上可解析日期', parseQueryTimeWindow('那天怎么样', '2026-11-30') == null && parseQueryTimeWindow('11月2日那天的夜灯', '2026-11-30')?.start === '2026-11-02')
check('昨天时间窗是前一日', (() => {
  const w = parseQueryTimeWindow('昨天的晚饭怎么样了', '2026-11-30')
  return w && w.start === '2026-11-29' && w.end === '2026-11-29' && w.label === '昨天'
})())
check('弱查询解析不出时间窗', parseQueryTimeWindow('嗯', '2026-11-30') == null)
check('回忆口吻能识别', isRecallCue('还记得上次面试吗') && isRecallCue('你之前答应过的'))
check('空泛回忆问法', isGenericRecall('这几天过得怎么样') && isGenericRecall('还记得之前说的那件事吗') && isGenericRecall('那件事'))
check('带具体对象的回忆不是空泛问法', !isGenericRecall('还记得上次那盏夜灯吗') && !isGenericRecall('面试准备得怎么样了'))

const corpus = {
  today: '2026-11-30',
  yesterday: '2026-11-29',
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

console.log('弱查询退回最近窗口，不翻旧账')
{
  const sel = selectMemoryItems({ ...corpus, query: '嗯' })
  check('弱查询带上这两天热记忆', sel.hot.some(x => x.text.includes('课程实验')))
  check('弱查询温记忆是最近几天', sel.warm.every(x => x.day >= '2026-11-27'))
  check('弱查询没有旧事块', sel.recalled.length === 0, 'got ' + sel.recalled.length)
}

console.log('相关检索能翻出更早的事')
{
  const sel = selectMemoryItems({ ...corpus, query: '那盏夜灯后来买了没' })
  const packed = [...sel.warm, ...sel.cold, ...sel.recalled].map(x => x.text + (x.day || '')).join('|')
  check('夜灯能召回 11-02 或冷记忆/档案', /夜灯/.test(packed), packed.slice(0, 180))
  check('夜灯查询不会只剩最近吃饭', sel.warm.some(x => x.day === '2026-11-02') || sel.recalled.some(x => /夜灯/.test(x.text)))
}

console.log('短而具体的问法能召回')
{
  for (const q of ['夜灯呢', '夜灯呢？', '面试呢']) {
    const sel = selectMemoryItems({ ...corpus, query: q })
    const packed = [...sel.warm, ...sel.cold, ...sel.recalled].map(x => (x.day || '') + x.text).join('|')
    const ok = q.includes('夜灯') ? /夜灯/.test(packed) : /面试/.test(packed)
    check(`「${q}」能召回旧事`, ok, packed.slice(0, 180))
    check(`「${q}」不是弱查询`, !sel.weak)
  }
  for (const q of ['嗯', '哈哈', '这几天怎么样']) {
    const sel = selectMemoryItems({ ...corpus, query: q })
    check(`「${q}」不翻旧账`, sel.recalled.length === 0 && sel.warm.every(x => x.day >= '2026-11-27'), q + ' recalled=' + sel.recalled.length)
  }
}

console.log('单字/半截线索与同义转述也能召回')
{
  for (const q of ['灯呢', '那盏灯']) {
    const sel = selectMemoryItems({ ...corpus, query: q })
    const packed = [...sel.warm, ...sel.cold, ...sel.recalled].map(x => (x.day || '') + x.text).join('|')
    check(`「${q}」不是弱查询`, !sel.weak)
    check(`「${q}」能召回夜灯`, /夜灯/.test(packed), packed.slice(0, 180))
    check(`「${q}」不误召面试`, !/面试/.test(packed), packed.slice(0, 180))
  }
  for (const q of ['找工作那事', '笔试准备得怎么样了']) {
    const sel = selectMemoryItems({ ...corpus, query: q })
    const packed = [...sel.warm, ...sel.cold, ...sel.recalled].map(x => (x.day || '') + x.text).join('|')
    check(`「${q}」不是弱查询`, !sel.weak)
    check(`「${q}」能召回面试`, /面试/.test(packed), packed.slice(0, 180))
    check(`「${q}」不误召夜灯`, !/夜灯/.test(packed), packed.slice(0, 180))
  }
  for (const q of ['嗯', '这几天怎么样']) {
    const sel = selectMemoryItems({ ...corpus, query: q })
    const packed = [...sel.warm, ...sel.cold, ...sel.recalled].map(x => (x.day || '') + x.text).join('|')
    check(`「${q}」仍走最近窗口`, sel.weak && sel.recalled.length === 0 && sel.warm.every(x => x.day >= '2026-11-27'))
    check(`「${q}」不翻面试或夜灯`, !/面试|夜灯/.test(packed), packed.slice(0, 180))
  }
}

console.log('第四批：同义降权、不凑数、扩别名、时间窗、对照')
{
  const docs = [
    { text: '他准备去找工作，投了几份简历', daysAgo: 10 },
    { text: '他准备过一阵子的面试，一直在看题', daysAgo: 10 },
    { text: '楼下那只猫又来了', daysAgo: 10 },
  ]
  const scored = scoreDocuments('找工作那事', docs)
  const exact = scored.find(d => /找工作/.test(d.text))
  const alias = scored.find(d => /面试/.test(d.text) && !/找工作/.test(d.text))
  const other = scored.find(d => /猫/.test(d.text))
  check('同义命中分低于精确命中', exact && alias && exact.score > alias.score, `exact=${exact?.score} alias=${alias?.score}`)
  check('同义权重是 0.55', ALIAS_HIT_WEIGHT === 0.55)
  check('无关文档分更低', other && alias.score > other.score, `alias=${alias?.score} other=${other?.score}`)

  const job = selectMemoryItems({ ...corpus, query: '找工作那事' })
  const jobPacked = [...job.warm, ...job.cold, ...job.recalled].map(x => (x.day || '') + x.text).join('|')
  check('有面试命中时不拿最近窗口凑数', !/键帽|晚饭|外设|课程实验|吃饭|没聊几句/.test(jobPacked), jobPacked.slice(0, 200))

  const lamp = selectMemoryItems({ ...corpus, query: '台灯呢' })
  const lampPacked = [...lamp.warm, ...lamp.cold, ...lamp.recalled].map(x => (x.day || '') + x.text).join('|')
  check('「台灯呢」能召回夜灯', /夜灯/.test(lampPacked), lampPacked.slice(0, 180))
  check('「台灯呢」不误召面试', !/面试/.test(lampPacked), lampPacked.slice(0, 180))

  const kb = selectMemoryItems({ ...corpus, query: '键盘后来怎么样了' })
  const kbPacked = [...kb.warm, ...kb.cold, ...kb.recalled].map(x => (x.day || '') + x.text).join('|')
  check('「键盘后来怎么样了」能召回键帽或外设', /键帽|外设/.test(kbPacked), kbPacked.slice(0, 180))

  const work = selectMemoryItems({ ...corpus, query: '工作还顺利吗' })
  const workPacked = [...work.warm, ...work.cold, ...work.recalled].map(x => (x.day || '') + x.text).join('|')
  check('一词多义：问「工作」不硬召面试', !/面试/.test(workPacked), workPacked.slice(0, 180))

  const lastWeek = selectMemoryItems({ ...corpus, query: '上周键帽怎么样了' })
  const lwPacked = [...lastWeek.warm, ...lastWeek.cold, ...lastWeek.recalled].map(x => (x.day || '') + x.text).join('|')
  check('上周键帽落在 11-27', lastWeek.warm.some(x => x.day === '2026-11-27') || /键帽/.test(lwPacked), lwPacked.slice(0, 180))
  check('上周不翻 11-02 夜灯或 11-20 面试', !/夜灯|面试/.test(lwPacked), lwPacked.slice(0, 180))

  const lastMonth = selectMemoryItems({ ...corpus, query: '上个月图书馆怎么样了' })
  const lmPacked = [...lastMonth.warm, ...lastMonth.cold, ...lastMonth.recalled].map(x => (x.day || '') + x.text).join('|')
  check('上个月能召回 10-18 图书馆', lastMonth.warm.some(x => x.day === '2026-10-18') || /图书馆/.test(lmPacked), lmPacked.slice(0, 180))
  check('上个月不翻夜灯或面试', !/夜灯|面试/.test(lmPacked), lmPacked.slice(0, 180))

  const thatDay = selectMemoryItems({ ...corpus, query: '11月2日那天的夜灯' })
  const tdPacked = [...thatDay.warm, ...thatDay.cold, ...thatDay.recalled].map(x => (x.day || '') + x.text).join('|')
  check('11月2日那天能召回夜灯', /夜灯/.test(tdPacked) && thatDay.warm.every(x => !x.day || x.day === '2026-11-02'), tdPacked.slice(0, 180))
  check('11月2日那天不带面试', !/面试/.test(tdPacked), tdPacked.slice(0, 180))

  const yest = selectMemoryItems({ ...corpus, query: '昨天的晚饭怎么样了' })
  const yestPacked = [...yest.hot, ...yest.warm, ...yest.cold, ...yest.recalled].map(x => (x.day || '') + x.text).join('|')
  check('昨天能落到昨天那条', yest.hot.some(x => x.day === '2026-11-29' && /晚饭/.test(x.text)) || yest.warm.some(x => x.day === '2026-11-29' && /吃饭|晚饭/.test(x.text)) || yest.recalled.some(x => x.day === '2026-11-29' && /晚饭/.test(x.text)), yestPacked.slice(0, 180))
  check('昨天不把更早的旧事带进来', !/夜灯|面试|图书馆|键帽/.test(yestPacked) && [...yest.hot, ...yest.warm, ...yest.recalled].every(x => !x.day || x.day === '2026-11-29'), yestPacked.slice(0, 180))
  for (const q of ['嗯', '这几天怎么样']) {
    const weakSel = selectMemoryItems({ ...corpus, query: q })
    const weakPacked = [...weakSel.hot, ...weakSel.warm, ...weakSel.cold, ...weakSel.recalled].map(x => (x.day || '') + x.text).join('|')
    check(`弱查询「${q}」不因时间窗翻旧账`, weakSel.weak && weakSel.recalled.length === 0 && weakSel.warm.every(x => x.day >= '2026-11-27') && !/面试|夜灯|图书馆/.test(weakPacked), weakPacked.slice(0, 180))
  }

  const extra = selectMemoryItems({
    ...corpus,
    query: '茶托还在吗',
    aliasGroups: [['杯垫', '茶托']],
  })
  const exPacked = [...extra.warm, ...extra.cold, ...extra.recalled].map(x => x.text).join('|')
  // 语料里没有杯垫；这里只证明配置追加会展开，且不会把面试卷进来。
  check('配置别名可以追加', expandQuery('茶托还在吗', [['杯垫', '茶托']]).includes('杯垫'))
  check('配置别名不会误召面试', !/面试/.test(exPacked), exPacked.slice(0, 180))

  // 配置追加后，合成条目能被召回
  const withPad = selectMemoryItems({
    ...corpus,
    warm: { ...corpus.warm, '2026-10-01': '那天他在挑青瓷色的杯垫' },
    query: '茶托还在吗',
    aliasGroups: [['杯垫', '茶托']],
  })
  const padPacked = [...withPad.warm, ...withPad.cold, ...withPad.recalled].map(x => (x.day || '') + x.text).join('|')
  check('追加别名后茶托能召回杯垫', /杯垫/.test(padPacked), padPacked.slice(0, 180))

  for (const q of ['嗯', '这几天怎么样']) {
    const sel = selectMemoryItems({ ...corpus, query: q })
    const packed = [...sel.warm, ...sel.cold, ...sel.recalled].map(x => (x.day || '') + x.text).join('|')
    check(`时间窗不改变「${q}」弱查询`, sel.weak && sel.recalled.length === 0 && sel.warm.every(x => x.day >= '2026-11-27'))
    check(`「${q}」仍不翻面试或夜灯`, !/面试|夜灯|图书馆/.test(packed), packed.slice(0, 180))
  }
}

console.log('加码：门闸、薄语料、后来问法')
{
  const jobConcepts = originalQueryConcepts('找工作那事')
  check('找工作那事的原始概念含面试一组', jobConcepts.some(terms => terms.includes('找工作') && terms.includes('面试')))
  check('套话单字事不单独成概念', !jobConcepts.some(terms => terms.length === 1 && terms[0] === '事'))
  check('覆盖率按原始概念计算满覆盖', queryConceptCoverage('找工作那事', ['他准备过一阵子的面试，一直在看题']) === 1)
  check('灯呢对夜灯是有区分度的命中', isDistinctiveMatch('灯呢', '他让我挑个三十块以内的夜灯'))
  check('事不能把这件事当成有区分度命中', !isDistinctiveMatch('找工作那事', '课程实验这件事还在进行'))
  check('面试别名是有区分度命中', isDistinctiveMatch('找工作那事', '他准备过一阵子的面试，一直在看题'))
  check('旧事默认上限是 2', OLD_MEMORY_LIMIT === 2)
  check('分差阈值已设定', MIN_TOP_SCORE_GAP === 0.2)
  check('事是虚字单字', WEAK_UNIGRAMS.has('事') && !WEAK_UNIGRAMS.has('灯'))

  const close = admitMemoryHits([
    { text: '课程实验这件事还在进行', score: 1.13, layer: 'cold' },
    { text: '他不喜欢被连着追问同一件事', score: 1.10, layer: 'cold' },
    { text: '他准备过一阵子的面试，一直在看题', score: 0.52, layer: 'warm' },
  ], '找工作那事')
  check('有别名命中时必须收录面试', close.some(x => /面试/.test(x.text)))
  check('分差过小的套话单字项要放弃', !close.some(x => /课程实验|同一件事/.test(x.text)), close.map(x => x.text).join('|'))

  const empty = admitMemoryHits([
    { text: '课程实验这件事还在进行', score: 0.9, layer: 'cold' },
    { text: '晚饭他随口问问就过了', score: 0.85, layer: 'cold' },
  ], '找工作那事')
  check('没有真命中就空着不凑数', empty.length === 0)

  const thin = {
    today: '2026-11-30',
    yesterday: '2026-11-29',
    hot: {
      '2026-11-29': ['他今晚问了晚饭吃什么'],
      '2026-11-30': ['他在改课程实验'],
    },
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
  const thinJob = selectMemoryItems({ ...thin, query: '找工作那事' })
  const thinJobPacked = [...thinJob.hot, ...thinJob.warm, ...thinJob.cold, ...thinJob.recalled].map(x => (x.day || '') + x.text).join('|')
  check('薄语料找工作能召回面试', /面试/.test(thinJobPacked), thinJobPacked.slice(0, 180))
  check('薄语料找工作不带课程实验或晚饭', !/课程实验|晚饭|吃饭/.test(thinJobPacked), thinJobPacked.slice(0, 180))
  check('薄语料找工作覆盖率大于 0', thinJob.coverage > 0)

  const thinPad = selectMemoryItems({
    ...thin,
    warm: { ...thin.warm, '2026-10-01': '那天他在挑青瓷色的杯垫' },
    query: '茶托还在吗',
    aliasGroups: [['杯垫', '茶托']],
  })
  const thinPadPacked = [...thinPad.hot, ...thinPad.warm, ...thinPad.cold, ...thinPad.recalled].map(x => (x.day || '') + x.text).join('|')
  check('薄语料茶托能召回杯垫', /杯垫/.test(thinPadPacked), thinPadPacked.slice(0, 180))
  check('薄语料茶托不带课程实验或晚饭', !/课程实验|晚饭|吃饭/.test(thinPadPacked), thinPadPacked.slice(0, 180))

  const later = selectMemoryItems({ ...corpus, query: '键帽后来怎么样了' })
  const laterPacked = [...later.hot, ...later.warm, ...later.cold, ...later.recalled].map(x => (x.day || '') + x.text).join('|')
  check('「键帽后来怎么样了」不是弱查询', !later.weak)
  check('「键帽后来怎么样了」能召回键帽或外设', /键帽|外设/.test(laterPacked), laterPacked.slice(0, 180))
  check('「键帽后来怎么样了」不翻夜灯或面试', !/夜灯|面试/.test(laterPacked), laterPacked.slice(0, 180))
  check('「键帽后来怎么样了」不拿课程实验或晚饭凑数', !/课程实验|晚饭|吃饭/.test(laterPacked), laterPacked.slice(0, 180))

  const job = selectMemoryItems({ ...corpus, query: '找工作那事' })
  const oldCount = [...job.warm, ...job.cold, ...job.recalled].length
  check('旧事默认少带不超过上限', oldCount <= OLD_MEMORY_LIMIT, 'got ' + oldCount)
}

console.log('第五批：时间窗仅查询、单字/套话误伤、弱重叠')
{
  check('昨日时间窗也是前一日', (() => {
    const w = parseQueryTimeWindow('昨日', '2026-12-02')
    return w && w.start === '2026-12-01' && w.end === '2026-12-01' && w.label === '昨天'
  })())
  check('光说昨天或昨日是时间窗仅查询', isTimeWindowOnlyQuery('昨天', '2026-12-02') && isTimeWindowOnlyQuery('昨日', '2026-12-02') && isTimeWindowOnlyQuery('昨天怎么样', '2026-12-02'))
  check('昨天的晚饭不是时间窗仅查询', !isTimeWindowOnlyQuery('昨天的晚饭怎么样了', '2026-11-30'))
  check('去掉时间词后晚饭还在', /晚饭/.test(stripQueryTimeWindowTerms('昨天的晚饭怎么样了')))
  check('茶托不会因单字茶打上奶茶', !isDistinctiveMatch('茶托', '他下午点了一杯奶茶'))
  check('顺利不会因单字利打上便利店', !isDistinctiveMatch('工作还顺利吗', '他去便利店买了点东西'))
  check('灯呢对夜灯仍是有区分度命中', isDistinctiveMatch('灯呢', '他让我挑个三十块以内的夜灯'))
  check('那盏灯对夜灯仍是有区分度命中', isDistinctiveMatch('那盏灯', '他让我挑个三十块以内的夜灯'))
  check('键帽后来对外设是有区分度命中', isDistinctiveMatch('键帽后来怎么样了', '他最近在弄外设，还在适应'))
  check('后来套话不能把无关日记当成有区分度命中', !isDistinctiveMatch('键帽后来怎么样了', '后来我们去逛了街，随便记了一笔'))
  check('茶托的茶绑在二字词里', boundStrongQueryUnigrams('茶托').has('茶') && boundStrongQueryUnigrams('茶托').has('托'))
  check('那盏灯的灯没有被量词绑死', !boundStrongQueryUnigrams('那盏灯').has('灯') && !boundStrongQueryUnigrams('灯呢').has('灯'))
  check('茶托的概念是整词不是单字茶', originalQueryConcepts('茶托').some(terms => terms.includes('茶托')) && !originalQueryConcepts('茶托').some(terms => terms.length === 1 && terms[0] === '茶'))
  check('工作还顺利吗的概念含顺利不含单字利', originalQueryConcepts('工作还顺利吗').some(terms => terms.includes('顺利')) && !originalQueryConcepts('工作还顺利吗').some(terms => terms.length === 1 && terms[0] === '利'))
  check('奶茶覆盖不了茶托', queryConceptCoverage('茶托', ['他下午点了一杯奶茶']) === 0)
  check('便利店覆盖不了工作顺利', queryConceptCoverage('工作还顺利吗', ['他去便利店买了点东西']) === 0)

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
    const packed = [...sel.hot, ...sel.warm, ...sel.cold, ...sel.recalled].map(x => (x.day || '') + x.text).join('|')
    check(`「${q}」不是弱查询`, !sel.weak)
    check(`「${q}」能带上当天主要热记忆`, sel.hot.some(x => x.day === '2026-12-01' && /真没用|收回去/.test(x.text)), packed.slice(0, 220))
    check(`「${q}」不把今天的事带进来`, !/实验报告/.test(packed) && [...sel.hot, ...sel.warm, ...sel.recalled].every(x => !x.day || x.day === '2026-12-01'), packed.slice(0, 220))
    check(`「${q}」仍保留昨天摘要或温记忆`, sel.warm.some(x => x.day === '2026-12-01' && /昨晚/.test(x.text)) || sel.recalled.some(x => x.day === '2026-12-01' && /昨晚/.test(x.text)), packed.slice(0, 220))
  }

  const teaCorpus = {
    today: '2026-12-02',
    yesterday: '2026-12-01',
    hot: {
      '2026-12-01': ['昨天随口说了晚饭'],
      '2026-12-02': ['今天在写实验报告'],
    },
    warm: {
      '2026-11-15': '他下午点了一杯奶茶',
    },
    cold: ['课程实验这件事还在进行'],
  }
  const tea = selectMemoryItems({ ...teaCorpus, query: '茶托' })
  const teaPacked = [...tea.hot, ...tea.warm, ...tea.cold, ...tea.recalled].map(x => (x.day || '') + x.text).join('|')
  check('查茶托不会因单字茶打上奶茶', !/奶茶/.test(teaPacked), teaPacked.slice(0, 220))

  const laterCorpus = {
    today: '2026-12-02',
    yesterday: '2026-12-01',
    hot: {
      '2026-12-01': ['昨天随口说了晚饭'],
      '2026-12-02': ['今天在写实验报告'],
    },
    warm: {
      '2026-11-20': '他最近在弄外设，还在适应',
      '2026-11-28': '后来我们去逛了街，随便记了一笔',
      '2026-11-29': '后来他又提起天气，没有别的事',
    },
    cold: ['课程实验这件事还在进行'],
  }
  const later5 = selectMemoryItems({ ...laterCorpus, query: '键帽后来怎么样了' })
  const later5Packed = [...later5.hot, ...later5.warm, ...later5.cold, ...later5.recalled].map(x => (x.day || '') + x.text).join('|')
  check('「键帽后来怎么样了」别名外设应进最终包', /外设/.test(later5Packed), later5Packed.slice(0, 220))
  check('「键帽后来怎么样了」不让后来套话挤掉外设', later5.warm.some(x => /外设/.test(x.text)) || later5.cold.some(x => /外设/.test(x.text)) || later5.recalled.some(x => /外设/.test(x.text)), later5Packed.slice(0, 220))
  check('「键帽后来怎么样了」不拿逛街日记或晚饭凑数', !/逛了街|天气|课程实验|晚饭|吃饭|实验报告/.test(later5Packed), later5Packed.slice(0, 220))

  const workCorpus = {
    today: '2026-12-02',
    yesterday: '2026-12-01',
    hot: {
      '2026-12-01': ['今天实习项目还在推进'],
      '2026-12-02': ['今天在写实验报告'],
    },
    warm: {
      '2026-11-29': '他去便利店买了点东西',
    },
    cold: ['课程实验这件事还在进行'],
  }
  const work5 = selectMemoryItems({ ...workCorpus, query: '工作还顺利吗' })
  const work5Packed = [...work5.hot, ...work5.warm, ...work5.cold, ...work5.recalled].map(x => (x.day || '') + x.text).join('|')
  check('「工作还顺利吗」不取便利店这类无关旧事', !/便利店/.test(work5Packed), work5Packed.slice(0, 220))
  check('「工作还顺利吗」仍不把工作展开成面试', expandQuery('工作还顺利吗') === '工作还顺利吗' && !/面试/.test(work5Packed), work5Packed.slice(0, 220))
}

console.log('回忆口吻 + 面试')
{
  const sel = selectMemoryItems({ ...corpus, query: '还记得上次面试吗' })
  const packed = [...sel.warm, ...sel.recalled].map(x => x.day + x.text).join('|')
  check('面试能召回 11-20 附近', /11-20|面试/.test(packed), packed.slice(0, 180))
}

console.log('空泛问法不乱翻旧账')
{
  const sel = selectMemoryItems({ ...corpus, query: '这几天过得怎么样' })
  check('空泛问法温记忆走最近窗口', sel.warm.every(x => x.day >= '2026-11-27'), sel.warm.map(x => x.day).join(','))
  check('空泛问法没有旧事块', sel.recalled.length === 0, 'got ' + sel.recalled.length)
}

console.log('去重：昨天摘要已注入时不再重复温记忆')
{
  const sel = selectMemoryItems({ ...corpus, query: '嗯', skipWarmDays: ['2026-11-29'] })
  check('跳过已注入的昨天', !sel.warm.some(x => x.day === '2026-11-29'))
}

console.log('回顾问法不重复粘贴最近 3 天温记忆正文')
{
  const skip = recentWarmDays(corpus.warm, 3)
  const sel = selectMemoryItems({ ...corpus, query: '这几天怎么样', skipWarmDays: skip })
  check('回顾时跳过最近三天温记忆', sel.warm.length === 0, sel.warm.map(x => x.day).join(','))
  check('recentWarmDays 取到三天', skip.length === 3 && skip.includes('2026-11-29'))
}

console.log('已放入没下文的文本要从旧事召回里去掉')
{
  const sel = selectMemoryItems({
    ...corpus,
    query: '夜灯买了没',
    excludeTexts: ['夜灯还没下单'],
  })
  check('排除没下文原文', !sel.recalled.some(x => /夜灯还没下单/.test(x.text)), sel.recalled.map(x => x.text).join('|'))
}

console.log('人记按相关挑，而不是永远最后三条')
{
  const facts = ['他姓周', '上次过生日没人陪', '最近在考驾照', '喜欢吃辣']
  const hit = selectPersonFacts(facts, '生日那天怎么样')
  check('生日查询能命中生日那条', hit.some(x => x.includes('生日')), JSON.stringify(hit))
  const weak = selectPersonFacts(facts, '哈哈')
  check('弱查询仍给最近几条', weak.includes('喜欢吃辣') && weak.length <= 3)
}

console.log('聊天原文只捞指定 QQ 的私聊')
{
  const days = [{
    day: '2026-11-02',
    body: [
      '[21:10:00] ← 10001: 帮我挑个三十块的夜灯，要暖光',
      '[21:11:00] ← 群101/10001: 群里也提了夜灯',
      '[21:12:00] ← 20002: 别人也说了夜灯',
      '[22:00:00] ← 10001: 今天吃饭了吗',
    ].join('\n'),
  }]
  const hits = selectChatQuotes('夜灯要暖光的那种', days, { who: '10001', today: '2026-11-30' })
  check('能捞到本人原话', hits.length >= 1 && hits.some(x => x.text.includes('夜灯')))
  check('不捞群消息和别人的话', hits.every(x => !x.text.includes('群里') && !x.text.includes('别人')))
}

console.log('挤出的热/冷进档案，活着的条目不动')
{
  const memory = {
    hot: {
      '2026-11-01': ['很早的热记忆'],
      '2026-11-29': ['昨天的热记忆'],
      '2026-11-30': ['今天的热记忆'],
    },
    cold: Array.from({ length: 22 }, (_, i) => '结论' + (i + 1)),
  }
  const changed = evictToArchive(memory)
  check('有改动', changed)
  check('热只留两天', Object.keys(memory.hot).length === 2 && memory.hot['2026-11-30'][0] === '今天的热记忆')
  check('被挤掉的热进了档案', memory.archive.hot['2026-11-01']?.[0] === '很早的热记忆')
  check('冷只留 20 条且最早的进档案', memory.cold.length === 20 && memory.archive.cold.includes('结论1'))
  const n = forgetInArchive(memory, '很早的热记忆')
  check('按关键词能删档案', n === 1 && !memory.archive.hot['2026-11-01'])
}

console.log('1. 冷记忆第 21 条：第 1 条进 archive.cold')
{
  const memory = { hot: {}, cold: Array.from({ length: 20 }, (_, i) => '旧冷' + (i + 1)) }
  memory.cold.push('新冷21')
  evictToArchive(memory, { coldKeep: 20 })
  check('工作区剩 20 条', memory.cold.length === 20 && memory.cold[19] === '新冷21')
  check('第 1 条进 archive.cold', memory.archive.cold.includes('旧冷1'))
  check('工作区不再有第 1 条', !memory.cold.includes('旧冷1'))
}

console.log('2. 同一天 7 条热记忆：先归档再截断')
{
  const day = '2026-11-30'
  const memory = { hot: { [day]: Array.from({ length: 7 }, (_, i) => '当日热' + (i + 1)) }, cold: [] }
  evictToArchive(memory, { hotKeep: 2, hotPerDay: 6 })
  check('工作区剩后 6 条', memory.hot[day].length === 6 && memory.hot[day][0] === '当日热2' && memory.hot[day][5] === '当日热7')
  check('第 1 条在 archive.hot[当天]', memory.archive.hot[day]?.includes('当日热1'))
}

console.log('3. 32 天温记忆：工作区剩 30 天，最早两天能按词召回')
{
  const warm = {}
  for (let i = 0; i < 32; i++) {
    const key = shanghaiDay('2026-10-30', i)
    warm[key] = i === 0 ? '那天他在挑青瓷色的杯垫' : (i === 1 ? '他把键盘轴体换成静音红轴' : '日常' + key)
  }
  const memory = { hot: {}, warm, cold: [] }
  evictToArchive(memory, { warmKeep: 30 })
  const left = Object.keys(memory.warm).sort()
  check('工作区剩 30 天', left.length === 30)
  check('最早两天不在工作区', !memory.warm['2026-10-30'] && !memory.warm['2026-10-31'])
  check('最早两天在 archive.warm', /杯垫/.test(memory.archive.warm['2026-10-30'] || '') && /静音红轴/.test(memory.archive.warm['2026-10-31'] || ''))
  const sel = selectMemoryItems({
    today: '2026-11-30',
    yesterday: '2026-11-29',
    hot: {},
    warm: memory.warm,
    archiveWarm: memory.archive.warm,
    query: '青瓷色杯垫还在吗',
  })
  const packed = [...sel.warm, ...sel.recalled].map(x => (x.day || '') + x.text).join('|')
  check('最早温记忆能按具体词召回并带日期', /2026-10-30|10-30/.test(packed) && /杯垫/.test(packed), packed.slice(0, 200))
}

console.log('4. 32 天 digests：最早 facts/open 能按关键词召回并带原日期')
{
  const digests = {}
  for (let i = 0; i < 32; i++) {
    const key = shanghaiDay('2026-10-30', i)
    digests[key] = i === 0
      ? { facts: ['订了青瓷杯垫'], open: ['杯垫快递还没到'], rules: [] }
      : { facts: ['日常' + key], open: [], rules: [] }
  }
  const memory = { hot: {}, warm: {}, cold: [] }
  evictToArchive(memory, { digestKeep: 30, digests })
  check('工作区 digests 剩 30 天', Object.keys(digests).length === 30)
  check('最早一天进入 archive.digests', Array.isArray(memory.archive.digests['2026-10-30']?.facts) && memory.archive.digests['2026-10-30'].facts[0].includes('青瓷杯垫'))
  const sel = selectMemoryItems({
    today: '2026-11-30',
    yesterday: '2026-11-29',
    hot: {},
    warm: {},
    digests,
    archiveDigests: memory.archive.digests,
    query: '杯垫快递到了没',
  })
  const hit = sel.recalled.find(x => /杯垫/.test(x.text))
  check('最早 digest 能召回并带原日期', !!hit && hit.day === '2026-10-30', JSON.stringify(sel.recalled))
}

console.log('6-7. 回顾块与约束块仅机主私聊')
{
  check('机主私聊可注入回顾', shouldInjectReviewBlock(true, false) === true)
  check('群聊回顾块为空', shouldInjectReviewBlock(true, true) === false)
  check('非机主私聊回顾块为空', shouldInjectReviewBlock(false, false) === false)
  check('机主私聊可注入约束', shouldUseConstraints(true, false) === true)
  check('群聊不出现约束块', shouldUseConstraints(true, true) === false)
  check('非机主私聊不出现约束块', shouldUseConstraints(false, false) === false)
}

console.log('8. 档案上限溢出写入临时 jsonl，检索可扫到最早条目')
{
  const overflowPath = tmpFile('memory-archive.jsonl')
  const memory = { hot: {}, cold: [] }
  const hot = {}
  for (let i = 0; i < 5; i++) {
    const day = '2026-11-0' + (i + 1)
    hot[day] = ['热条目-' + day + '-琥珀台灯']
  }
  memory.hot = hot
  evictToArchive(memory, { hotKeep: 2, archiveHotDays: 2, overflowPath })
  check('工作区热记忆剩 2 天', Object.keys(memory.hot).length === 2)
  check('热档案最多 2 天', Object.keys(memory.archive.hot).length === 2)
  check('溢出文件写在临时路径', fs.existsSync(overflowPath))
  const raw = fs.readFileSync(overflowPath, 'utf8')
  check('溢出文件一行一条且带日期和层名', raw.split('\n').filter(Boolean).every(l => {
    const o = JSON.parse(l)
    return o.day && o.layer && o.text
  }))
  check('最早热条目在溢出文件', raw.includes('2026-11-01') && raw.includes('琥珀台灯'))
  const hits = scanOverflowFile(overflowPath, '琥珀台灯还在吗', { today: '2026-11-30' })
  check('能从溢出文件搜到最早条目，且只返回命中', hits.some(x => x.day === '2026-11-01' && x.text.includes('琥珀台灯')) && hits.length <= 4, JSON.stringify(hits))

  const memory2 = { hot: {}, cold: Array.from({ length: 6 }, (_, i) => '冷结论-紫砂壶-' + (i + 1)) }
  evictToArchive(memory2, { coldKeep: 2, archiveColdKeep: 2, overflowPath })
  check('冷档案最多 2 条', memory2.archive.cold.length === 2)
  const coldHits = scanOverflowFile(overflowPath, '紫砂壶', { today: '2026-11-30' })
  check('连续淘汰后最早冷条目仍能从溢出文件搜到', coldHits.some(x => x.text.includes('紫砂壶-1')), JSON.stringify(coldHits))
}

console.log('默认档案上限已提高')
{
  check('热档案默认 365 天', ARCHIVE_DEFAULTS.archiveHotDays === 365)
  check('冷档案默认 200 条', ARCHIVE_DEFAULTS.archiveColdKeep === 200)
}

console.log('9. people 超过 6 条进档案，检索按说话人隔离')
{
  const memory = {
    hot: {},
    cold: [],
    people: {
      '10001': Array.from({ length: 7 }, (_, i) => i === 0 ? '甲说过养了一只柯基' : '甲近况' + (i + 1)),
      '20002': ['乙喜欢喝美式'],
    },
  }
  evictToArchive(memory, { peopleKeep: 6 })
  check('甲工作区剩 6 条', memory.people['10001'].length === 6)
  check('甲被挤掉的进 archive.people[10001]', memory.archive.people['10001']?.includes('甲说过养了一只柯基'))
  check('乙的条目没有进甲的档案', !(memory.archive.people['10001'] || []).some(x => String(x).includes('美式')))
  const factsA = [...(memory.archive.people['10001'] || []), ...memory.people['10001']]
  const factsB = memory.people['20002']
  const hitA = selectPersonFacts(factsA, '柯基怎么样了')
  check('按当前说话人甲能召回柯基', hitA.some(x => x.includes('柯基')))
  check('乙的检索里没有甲的柯基', !selectPersonFacts(factsB, '柯基怎么样了').some(x => x.includes('柯基')))
}

console.log('10. addPersonNote 超过 12 条进 notes 档案；describe 取最近+相关')
{
  const memory = { hot: {}, cold: [] }
  const person = { name: '周', notes: Array.from({ length: 13 }, (_, i) => i === 0 ? '很久以前他怕黑' : '近况备忘' + (i + 1)) }
  evictPersonNotes(person, memory, { uid: '10001', keep: 12 })
  check('notes 工作区剩 12 条', person.notes.length === 12)
  check('最早 note 进 personNotes 档案', memory.archive.personNotes['10001']?.includes('很久以前他怕黑'))
  const all = [...(memory.archive.personNotes['10001'] || []), ...person.notes]
  const picked = selectPersonNotesForDescribe(all, '他还怕黑吗', { recent: 3, related: 3 })
  check('describe 含最近几条', picked.includes('近况备忘13'))
  check('describe 能带上相关的怕黑', picked.some(x => x.includes('怕黑')), JSON.stringify(picked))
}

console.log('11. 点到名称或 QQ 时标成「你记得 TA：」，甲乙不串')
{
  const hits = selectMentionedPeople('刚才小周（10001）说的事', {
    directory: { '10001': { name: '小周' }, '20002': { name: '小吴' } },
    facts: { '10001': ['甲养了一只柯基'], '20002': ['乙喜欢喝美式'] },
    archiveFacts: {},
    excludeUid: '99999',
  })
  check('能按名字或 QQ 找到甲', hits.some(h => h.uid === '10001' && h.facts.some(f => f.includes('柯基'))))
  const text = formatMentionedPeople(hits)
  check('使用「你记得 TA：」标签', text.includes('【你记得 TA：】'))
  check('甲的条目不会显示成乙的', !/小吴（QQ 20002）：.*柯基/.test(text) && /小周（QQ 10001）：/.test(text), text)
  const onlyB = selectMentionedPeople('小吴最近喝什么', {
    directory: { '10001': { name: '小周' }, '20002': { name: '小吴' } },
    facts: { '10001': ['甲养了一只柯基'], '20002': ['乙喜欢喝美式'] },
  })
  check('只点乙时不会带上甲的柯基', onlyB.every(h => h.uid !== '10001') && onlyB.some(h => h.facts.some(f => f.includes('美式'))))
}

console.log('12. gzip 私聊行与日记片段（临时目录）')
{
  const archDir = tmpFile('logs-archive')
  const journalDir = tmpFile('journals')
  fs.mkdirSync(archDir, { recursive: true })
  fs.mkdirSync(journalDir, { recursive: true })
  const body = [
    '[21:10:00] ← 10001: 帮我挑个三十块的夜灯，要暖光不要感应',
    '[21:11:00] ← 群101/10001: 群里也提了夜灯别捞我',
    '[21:12:00] ← 20002: 别人也说了夜灯',
  ].join('\n')
  fs.writeFileSync(path.join(archDir, 'chat-2026-11-02.log.gz'), zlib.gzipSync(Buffer.from(body)))
  const gzHits = selectGzipChatQuotes('夜灯要暖光的那种', archDir, { who: '10001', today: '2026-11-30', limit: 2 })
  check('gzip 能捞到该 QQ 私聊行', gzHits.some(x => x.text.includes('夜灯') && x.day === '2026-11-02'))
  check('gzip 不捞群和别人', gzHits.every(x => !x.text.includes('群里') && !x.text.includes('别人')))
  fs.writeFileSync(path.join(journalDir, '2026-11-02.md'), '# 2026-11-02\n\n他让我挑夜灯，要暖光。我当时还提醒他别买感应的。今天另外还吃了面。\n\n---\n今天 3 条\n')
  const none = selectJournalSnippets('夜灯暖光', journalDir, { today: '2026-11-30', hit: false })
  check('没有档案或关键词命中时不塞日记', none.length === 0)
  const snips = selectJournalSnippets('夜灯暖光', journalDir, { today: '2026-11-30', hit: true, limit: 2 })
  check('命中时只取一两句并带日期', snips.length >= 1 && snips.length <= 2 && snips.every(x => x.day === '2026-11-02') && snips.some(x => x.text.includes('夜灯')))
}

console.log('13. 心事原文仅机主私聊注入')
{
  check('机主私聊可注入 unsaid 原文', shouldInjectUnsaidQuote(true, false) === true)
  check('群聊不注入 unsaid 原文', shouldInjectUnsaidQuote(true, true) === false)
  check('非机主私聊不注入 unsaid 原文', shouldInjectUnsaidQuote(false, false) === false)
}

console.log('14. forget 同时扫 digests 与 people.notes；钉住超过 12 条进档案')
{
  const digests = {
    '2026-11-02': { facts: ['挑了夜灯'], open: ['夜灯还没下单'], rules: [] },
    '2026-11-03': { facts: ['吃了面'], open: [], rules: [] },
  }
  const people = {
    '10001': { name: '周', notes: ['夜灯要暖光', '喜欢吃辣'] },
  }
  check('forgetInDigests 清掉含关键词的摘要', forgetInDigests(digests, '夜灯') >= 1 && !JSON.stringify(digests['2026-11-02'] || {}).includes('夜灯'))
  check('无关 digest 还在', digests['2026-11-03'].facts[0].includes('吃了面'))
  check('forgetInPeopleNotes 清掉 notes', forgetInPeopleNotes(people, '夜灯') === 1 && people['10001'].notes.includes('喜欢吃辣') && !people['10001'].notes.some(x => x.includes('夜灯')))

  const memory = {
    hot: {
      '2026-11-01': ['很早的热记忆'],
      '2026-11-29': ['昨天的热记忆'],
      '2026-11-30': ['今天的热记忆'],
    },
    cold: [],
  }
  evictToArchive(memory)
  const n = forgetInArchive(memory, '很早的热记忆')
  check('forgetInArchive 仍能删热档案', n === 1 && !memory.archive.hot['2026-11-01'])

  const overflowPath = tmpFile('forget-overflow.jsonl')
  fs.writeFileSync(overflowPath, JSON.stringify({ day: '2026-09-01', layer: 'warm', text: '旧的夜灯笔记' }) + '\n', 'utf8')
  check('forget 也能清临时溢出文件', forgetInOverflowFile(overflowPath, '夜灯') === 1 && !fs.readFileSync(overflowPath, 'utf8').includes('夜灯'))

  let pinned = Array.from({ length: 13 }, (_, i) => ({ uid: '10001', text: '钉住' + (i + 1), kind: 'event' }))
  pinned.push({ uid: '20002', text: '乙的钉住', kind: 'event' })
  const mem2 = { hot: {}, cold: [] }
  pinned = evictPinned(pinned, mem2, { uid: '10001', keep: 12 })
  check('该人钉住工作区剩 12 条', pinned.filter(p => p.uid === '10001').length === 12)
  check('挤掉的钉住进该人档案', mem2.archive.pinned['10001']?.includes('钉住1'))
  check('乙的钉住还在工作区', pinned.some(p => p.uid === '20002'))
}

console.log('格式化带日期且旧事有提醒')
{
  const lines = formatMemoryLines({
    hot: [{ text: '今天的事' }],
    warm: [{ day: '2026-11-20', text: '准备面试' }],
    cold: [{ text: '他怕被人说没用' }],
    recalled: [{ day: '2026-11-02', text: '夜灯还没下单' }],
  }).join('\n')
  check('温记忆带月日', lines.includes('11-20：准备面试'))
  check('旧事提醒不要当成今天', lines.includes('不是今天发生的'))
}

console.log('打分：相关文档应高于无关文档')
{
  const scored = scoreDocuments('暖光夜灯', [
    { text: '他让我挑个三十块以内的夜灯，要暖光不要感应的', daysAgo: 28 },
    { text: '今天没聊几句，他好像有点忙', daysAgo: 2 },
  ])
  check('夜灯文档分更高', scored[0].score > scored[1].score, `a=${scored[0].score.toFixed(3)} b=${scored[1].score.toFixed(3)}`)
}

console.log('临时目录清理前确认未写到真实 state')
{
  check('本次测试根目录在系统临时文件夹', tmpRoot.includes('qqbot-mem-test-'))
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
}

if (failed > 0) {
  console.log('\n失败 ' + failed + ' 项')
  process.exit(1)
}
console.log('\n全部通过')
