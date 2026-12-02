/**
 * lib/heart.mjs 的合成数据测试。不读活库 state/，不 import bridge.mjs。
 * 一律走本测试创建的临时目录。
 * 用法：node tools/test-heart.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  initHeart,
  getHeart,
  getWishes,
  noteResentment,
  resentmentWeight,
  changeTrust,
  trustValue,
  trustPhrase,
  heartBlock,
  markSpokeUp,
  acceptApology,
  isRealApology,
  isPerfunctoryComfort,
  settleHeart,
  leakNow,
  shouldInjectUnsaidQuote,
  noteUnrepliedTwice,
  notePerfunctory,
  noteEmotionCauseBurst,
  noteGoodSignal,
  noteCompanionshipBonus,
  upsertWish,
  pickWish,
  ageWishes,
  checkWishFulfilled,
  isQuietNight,
  heartStatusSummary,
  onColdWarEnded,
} from '../lib/heart.mjs'

let failed = 0
function check(name, cond, extra = '') {
  if (cond) {
    console.log('  ok  ' + name)
  } else {
    failed++
    console.log('  FAIL  ' + name + (extra ? '  ' + extra : ''))
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-heart-test-'))
let seq = 0

function shanghaiDay(ms) {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' })
}

function atHour(day, hour, minute = 0) {
  return Date.parse(`${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`)
}

function setup(opts = {}) {
  seq++
  const dir = fs.mkdtempSync(path.join(tmpRoot, `h${seq}-`))
  const workspaceDir = path.join(dir, 'workspace')
  const logDir = path.join(dir, 'logs')
  fs.mkdirSync(path.join(workspaceDir, '画'), { recursive: true })
  fs.mkdirSync(logDir, { recursive: true })
  const logs = []
  const hooks = {
    conflicts: [],
    repairs: [],
    lastConflictAt: 0,
    bumpConflict(what) { this.conflicts.push(what) },
    noteRepair(what) { this.repairs.push(what) },
    getLastConflictAt() { return this.lastConflictAt },
    setLastConflictAt(t) { this.lastConflictAt = t },
    getRhythmActivity() { return opts.activity || '' },
    getIgnoredToday() { return opts.ignoredToday ?? 0 },
    getDayInbound() { return opts.inbound ?? 0 },
    applyAffection() { this.affection = (this.affection ?? 0) + 1 },
    ...(opts.hooks || {}),
  }
  // bind this correctly if overwritten
  if (!opts.hooks) {
    hooks.bumpConflict = hooks.bumpConflict.bind(hooks)
    hooks.noteRepair = hooks.noteRepair.bind(hooks)
    hooks.getLastConflictAt = hooks.getLastConflictAt.bind(hooks)
    hooks.setLastConflictAt = hooks.setLastConflictAt.bind(hooks)
  }
  let t = opts.now ?? atHour('2026-12-02', 21)
  initHeart({
    cfg: {
      heart: { enable: opts.enable !== false, ...(opts.heartCfg || {}) },
      policy: { owner: opts.owner || '1001', inner: { wishes: { enable: true } } },
    },
    log: (s) => logs.push(String(s)),
    stateDir: dir,
    workspaceDir,
    logDir,
    now: () => t,
    hooks,
  })
  return {
    dir, workspaceDir, logDir, logs, hooks,
    setNow(n) { t = n },
    now: () => t,
    day(ms = t) { return shanghaiDay(ms) },
  }
}

console.log('1. noteResentment 6 小时去重')
{
  const ctx = setup({ now: atHour('2026-12-02', 10) })
  check('第一笔能记下', noteResentment('1001', '半夜还来找我，我明明说过要睡的', 1) === true)
  check('同文 6 小时内不再记', noteResentment('1001', '半夜还来找我，我明明说过要睡的', 1) === false)
  check('不同文可以再记', noteResentment('1001', '一直催我，我又不是不回', 1) === true)
  check('现在共 2 笔', getHeart().resentment.length === 2)
  const n = noteResentment('1001', '他说话挺难听', 2)
  check('当日软上限第 3 笔不再写', n === false && getHeart().resentment.length === 2)
  check('只记一笔时不会 bumpConflict', ctx.hooks.conflicts.length === 0)
}
{
  const ctx = setup({ now: atHour('2026-12-02', 10) })
  noteResentment('1001', '半夜还来找我，我明明说过要睡的', 1)
  ctx.setNow(ctx.now() + 6 * 3_600_000 + 1000)
  check('超时后同文可再记', noteResentment('1001', '半夜还来找我，我明明说过要睡的', 1) === true && getHeart().resentment.length === 2)
}

console.log('2. 新三类写入')
{
  const ctx = setup()
  const day = '2026-12-02'
  const t0 = atHour(day, 18, 0)
  ctx.setNow(atHour(day, 20, 0))
  const miss = (h, m) => ({ who: '1001', said: '在吗，今晚有空吗', replied: '', at: new Date(atHour(day, h, m)).toISOString() })
  const hit = (h, m) => ({ who: '1001', said: '在吗，今晚有空吗', replied: '有空', at: new Date(atHour(day, h, m)).toISOString() })
  check('一次未回不写', noteUnrepliedTwice('1001', [miss(18, 0)], ctx.now()) === false)
  check('中间回过就不算连续', noteUnrepliedTwice('1001', [miss(18, 0), hit(18, 50), miss(19, 0)], ctx.now()) === false)
  check('连续两次未回记一笔', noteUnrepliedTwice('1001', [miss(18, 0), miss(18, 50)], ctx.now()) === true)
  check('未回账是一笔', getHeart().resentment.filter(r => r.what.includes('连续两次')).length === 1)
}
{
  const ctx = setup({ now: atHour('2026-12-02', 16) })
  check('一次敷衍不写', notePerfunctory('1001', '哦') === false)
  check('两次敷衍不写', notePerfunctory('1001', '嗯') === false)
  check('满三次记一笔', notePerfunctory('1001', '随便') === true)
  check('未满三次的对照：新会话两次仍不写', (() => {
    const c2 = setup({ now: atHour('2026-12-02', 16) })
    notePerfunctory('1001', '好')
    notePerfunctory('1001', '行')
    return getHeart().resentment.length === 0
  })())
}
{
  setup({ now: atHour('2026-12-02', 16) })
  const hist = [
    { cause: '回得敷衍', at: '2026-12-02T08:00:00.000Z' },
    { cause: '回得敷衍', at: '2026-12-02T09:00:00.000Z' },
  ]
  check('同类原因 2 次不写', noteEmotionCauseBurst('1001', hist) === false && getHeart().resentment.length === 0)
  hist.push({ cause: '回得敷衍', at: '2026-12-02T10:00:00.000Z' })
  check('同类原因 3 次记一笔', noteEmotionCauseBurst('1001', hist) === true)
  check('不同原因未满 3 次不写', noteEmotionCauseBurst('1001', [
    { cause: '他说她烦' }, { cause: '他说她烦' }, { cause: '他怪她' },
  ]) === false)
}

console.log('3. 衰减：首夜不减，次夜 -1，spoken 保留')
{
  const ctx = setup({ now: atHour('2026-12-01', 21) })
  noteResentment('1001', '半夜还来找我，我明明说过要睡的', 2)
  noteResentment('1001', '一直催我，我又不是不回', 1)
  getHeart().resentment[1].spoken = true
  // 先 save 以留下 spoken
  await settleHeart('2026-12-01')
  check('首夜不减', getHeart().resentment.find(r => !r.spoken)?.weight === 2)
  check('首夜不删 spoken', getHeart().resentment.some(r => r.spoken && r.weight === 1))
  ctx.setNow(atHour('2026-12-02', 21))
  await settleHeart('2026-12-02')
  check('次夜未说的 -1', getHeart().resentment.find(r => !r.spoken)?.weight === 1)
  ctx.setNow(atHour('2026-12-03', 21))
  await settleHeart('2026-12-03')
  check('权重到 0 的未说被删', getHeart().resentment.every(r => r.spoken || (r.weight ?? 0) >= 1) && !getHeart().resentment.some(r => !r.spoken && r.what.includes('半夜')))
  check('spoken 仍保留', getHeart().resentment.some(r => r.spoken))
}

console.log('4. resentmentWeight 与发言门槛')
{
  const ctx = setup({ now: atHour('2026-12-01', 20) })
  noteResentment('1001', '甲件委屈事', 2)
  getHeart().resentment[0].spoken = true
  noteResentment('1001', '乙件还没说的事', 2)
  check('只计未说', resentmentWeight() === 2)
  const mid = heartBlock(false, true, '1001')
  check('权重 2 对非机主不注入', mid === '')
  ctx.setNow(atHour('2026-12-02', 20))
  noteResentment('1001', '丙件还没说的事', 2)
  const mild = heartBlock(false, true, '1001')
  check('3～5 只带一点', /带一点/.test(mild) && !/今晚要主动提/.test(mild), mild.slice(0, 80))
  ctx.setNow(atHour('2026-12-03', 20))
  noteResentment('1001', '丁件还没说的事', 2)
  const hot = heartBlock(false, true, '1001')
  check('门槛 6 才今晚要主动提', /今晚要主动提/.test(hot) && !/带一点/.test(hot), hot.slice(0, 120))
}

console.log('5. markSpokeUp 与道歉词表')
{
  const ctx = setup()
  noteResentment('1001', '半夜还来找我，我明明说过要睡的', 2)
  check('未提及且无真道歉不划', markSpokeUp('今天天气还行', '你怎么啦', '1001') === false)
  check('账还在', getHeart().resentment.filter(r => !r.spoken).length === 1)
  check('爱你不划', markSpokeUp('爱你', '爱你', '1001') === false)
  check('谢谢不划', markSpokeUp('谢谢你', '谢谢', '1001') === false)
  check('抱抱不划', markSpokeUp('抱抱', '抱抱', '1001') === false)
  check('敷衍安抚不算真道歉', isPerfunctoryComfort('爱你谢谢抱抱') && !isRealApology('爱你') && !isRealApology('谢谢') && !isRealApology('抱抱'))
  check('提及才划', markSpokeUp('你半夜还来找我，我说过要睡的', '在吗', '1001') === true)
  check('提及后 bumpConflict', ctx.hooks.conflicts.length === 1)
  check('提及后已 spoken', getHeart().resentment[0].spoken === true)
}
{
  const ctx = setup()
  noteResentment('1001', '一直催我，我又不是不回', 1)
  check('真道歉划账', acceptApology('1001', '对不起，是我不对') === true)
  check('真道歉不清空也会标 spoken', getHeart().resentment[0].spoken === true)
  check('真道歉不清 mask 以外还加信任', trustValue('1001') === 61)
  check('没有 lastConflictAt 不凭空 bumpConflict', ctx.hooks.conflicts.length === 0 && ctx.hooks.repairs.length === 0)
  check('抱歉/我错了也是真道歉', isRealApology('抱歉') && isRealApology('我错了') && isRealApology('是我不对'))
}
{
  const ctx = setup()
  noteResentment('1001', '他说话挺难听', 2)
  ctx.hooks.lastConflictAt = ctx.now() - 3_600_000
  acceptApology('1001', '我错了')
  check('24h 内有冲突才 noteRepair', ctx.hooks.repairs[0] === '他先软下来了')
  check('道歉后 maskUntil 清零', (getHeart().maskUntil ?? 0) === 0)
}

console.log('6. 信任上下限与 heartBlock 口径')
{
  setup()
  changeTrust('1001', 100)
  check('信任上限 100', trustValue('1001') === 100)
  changeTrust('1001', -200)
  check('信任下限 0', trustValue('1001') === 0)
  changeTrust('1001', 60)
  const phrase = trustPhrase('1001')
  const block = heartBlock(true, false, '1001')
  check('信任是自然语言', /信任/.test(phrase) && !/\d/.test(phrase))
  check('机主私聊 heartBlock 含信任自然语言', block.includes(phrase) && !/信任[:：]?\s*\d/.test(block))
  check('无待办时不含原始委屈原因', !block.includes('半夜') && !block.includes('挺难听'))
  noteResentment('1001', '他说话挺难听', 2)
  const mild = heartBlock(true, false, '1001')
  check('3 以下带一点之前仍不含原因', !mild.includes('他说话挺难听'))
  const unsaidBlock = (() => {
    const h = getHeart()
    h.unsaid.push({ at: new Date().toISOString(), text: '其实我想自己待一会儿', aboutHim: false })
    h.unsaid.push({ at: new Date().toISOString(), text: '还有一句没说的', aboutHim: false })
    return heartBlock(true, false, '1001')
  })()
  check('机主私聊可带 unsaid 摘句', unsaidBlock.includes('其实我想自己待一会儿'))
  check('群聊不带 unsaid 原文', !heartBlock(true, true, '1001').includes('其实我想自己待一会儿'))
}

console.log('7. shouldInjectUnsaidQuote 合同')
{
  check('机主私聊真', shouldInjectUnsaidQuote(true, false) === true)
  check('群聊假', shouldInjectUnsaidQuote(true, true) === false)
  check('非机主私聊假', shouldInjectUnsaidQuote(false, false) === false)
}

console.log('8. 泄漏时机')
{
  const ctx = setup({ now: atHour('2026-12-02', 21) })
  const h = getHeart()
  h.unsaid = [
    { at: new Date().toISOString(), text: '第一句没说的话', leaked: false },
    { at: new Date().toISOString(), text: '第二句没说的话', leaked: false },
  ]
  check('未泄漏不足 3 条不漏', leakNow() === false)
  h.unsaid.push({ at: new Date().toISOString(), text: '第三句没说的话', leaked: false })
  check('22 点前不漏', leakNow() === false)
  ctx.setNow(atHour('2026-12-02', 22, 5))
  ctx.hooks.lastConflictAt = atHour('2026-12-02', 10)
  check('当天有冲突不漏', leakNow() === false)
  ctx.hooks.lastConflictAt = 0
  check('满足条件漏一条', leakNow() === true)
  check('打上 leaked 并写 lastLeakAt', getHeart().unsaid.filter(u => u.leaked).length === 1 && getHeart().lastLeakAt > 0)
  check('当晚再调用不重复', leakNow() === false && getHeart().unsaid.filter(u => u.leaked).length === 1)
}

console.log('9. settleHeart 真实产物与愧疚周帽')
{
  const ctx = setup({ now: atHour('2026-12-02', 23), activity: '' })
  await settleHeart('2026-12-02')
  check('无产物不编', (getHeart().unsaid ?? []).length === 0)
  const img = path.join(ctx.workspaceDir, '画', 'today.png')
  fs.writeFileSync(img, 'png')
  const then = atHour('2026-12-02', 12)
  fs.utimesSync(img, then / 1000, then / 1000)
  await settleHeart('2026-12-02')
  const own = (getHeart().unsaid ?? []).filter(u => u.aboutHim === false)
  check('真实产物可长出 aboutHim:false', own.length >= 1, 'unsaid=' + JSON.stringify(getHeart().unsaid))
  check('本周至少一条非关于他', own.length >= 1)

  const ctx2 = setup({ now: atHour('2026-12-02', 23), ignoredToday: 3, inbound: 60 })
  await settleHeart('2026-12-02')
  const guilt1 = (getHeart().unsaid ?? []).filter(u => u.source === 'guilt')
  check('无产物时愧疚可长 1 条', guilt1.length === 1)
  await settleHeart('2026-12-02')
  const guilt2 = (getHeart().unsaid ?? []).filter(u => u.source === 'guilt')
  check('愧疚模板有周帽，不会再长', guilt2.length === 1)
}

console.log('10. heart.good')
{
  const ctx = setup({ now: atHour('2026-12-02', 23) })
  await settleHeart('2026-12-02')
  check('无信号则 good 为空', (getHeart().good ?? []).length === 0)
  noteGoodSignal('apology')
  noteCompanionshipBonus('1001')
  await settleHeart('2026-12-02')
  check('有信号每晚 0～1 条', (getHeart().good ?? []).length === 1)
  noteResentment('1001', '一直催我，我又不是不回', 2)
  const block = heartBlock(true, false, '1001')
  check('有未说委屈时可提他也有过好的时候', /他也有过好的时候/.test(block))
}

console.log('11. 愿望复用与怨气到 3')
{
  const ctx = setup({ now: atHour('2026-11-20', 21) })
  const a = upsertWish({ kind: '陪伴', want: '想让他多坐一会儿，别急着走' })
  const b = upsertWish({ kind: '陪伴', want: '想让他多坐一会儿，别急着走' })
  check('同 want 不新建档', getWishes().wishes.length === 1 && a.id === b.id)
  check('同 want 累加 asked', b.asked === 1)
  ctx.setNow(atHour('2026-11-29', 23))
  const aged = ageWishes(ctx.now())
  check('每 3 天 +1 封顶 3', getWishes().wishes[0].resentment === 3 && aged.quiet === true)
  check('到 3 当晚变安静', isQuietNight(ctx.now()) === true)
  check('未从兑现里抹掉', getWishes().wishes[0].fulfilled === false)
  check('不写入 heart.resentment', getHeart().resentment.length === 0)
  check('可长一句不重复的 unsaid', getHeart().unsaid.length === 1)
  ageWishes(ctx.now())
  check('同样的 unsaid 不重复', getHeart().unsaid.length === 1)
}

console.log('12. heart.enable === false')
{
  const ctx = setup({ enable: false, now: atHour('2026-12-02', 22, 30) })
  check('关闭时不记账', noteResentment('1001', '半夜还来找我', 1) === false && getHeart().resentment.length === 0)
  check('关闭时不注入', heartBlock(true, false, '1001') === '')
  getHeart().unsaid = [
    { text: '一', leaked: false }, { text: '二', leaked: false }, { text: '三', leaked: false },
  ]
  check('关闭时不泄漏', leakNow() === false)
  changeTrust('1001', 10)
  check('关闭时不加信任', trustValue('1001') === 60)
}

console.log('13. 日志不打印心事原文（RED-4）')
{
  const ctx = setup()
  const secret = '这是一句绝不能出现在日志里的委屈原因'
  noteResentment('1001', secret, 2)
  acceptApology('1001', '对不起')
  const h = getHeart()
  h.unsaid.push({ at: new Date().toISOString(), text: '秘密心事原文不该入日志', leaked: false })
  h.unsaid.push({ at: new Date().toISOString(), text: '第二句秘密', leaked: false })
  h.unsaid.push({ at: new Date().toISOString(), text: '第三句秘密', leaked: false })
  ctx.setNow(atHour('2026-12-02', 22, 10))
  leakNow()
  const dump = ctx.logs.join('\n')
  check('日志不含委屈原文', !dump.includes(secret))
  check('日志不含 unsaid 原文', !dump.includes('秘密心事原文不该入日志') && !dump.includes('第二句秘密') && !dump.includes('第三句秘密'))
  const st = heartStatusSummary()
  check('#状态只给笔数', st.pending === 0 && typeof st.unsaid === 'number' && !('text' in st))
}

console.log('14. 官方 API 与冷战到期回调（逻辑侧）')
{
  const ctx = setup()
  check('冷战到期回调一次 noteRepair', onColdWarEnded() === true && ctx.hooks.repairs.includes('冷战到点了，气自己消了一半'))
  upsertWish({ kind: '关心', want: '想知道他今天吃了什么、几点睡的' })
  check('愿望兑现加信任并记 good 信号', checkWishFulfilled('我今天吃了面，十点睡的', '1001') === true && trustValue('1001') === 61)
}

console.log('临时目录清理前确认未写到真实 state')
{
  check('本次测试根目录在系统临时文件夹', tmpRoot.includes('qqbot-heart-test-'))
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
}

if (failed > 0) {
  console.log('\n失败 ' + failed + ' 项')
  process.exit(1)
}
console.log('\n全部通过')
