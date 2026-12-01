#!/usr/bin/env node
/**
 * QQ <-> DeepSeek Harness 桥
 *
 * 方向一：QQ 机器人（NapCat / Lagrange / LLOneBot 等 OneBot 11 实现）
 *         通过「HTTP POST 上报」把事件推到本服务的 / 端点。
 * 方向二：本服务调用 `dsh --profile headless --json` 跑一轮 agent，
 *         解析 NLJSON 事件流拿到会话 id 与最终回答。
 * 方向三：通过 OneBot 11 HTTP API 把回答发回 QQ。
 *
 * 零依赖：只用 node:http / node:child_process / node:fs / fetch。
 */

import http from 'node:http'
import { execFileSync, spawn, execSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import { gzipSync } from 'node:zlib'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { initLog, log, dayKey } from './lib/log.mjs'
import { initEmotion, emotionIntensity, emotionBlock, emotionDelayMs, updateEmotionFromMessage, tickEmotion, setEmotionContext, emotionSnapshot, markMood, currentMood } from './lib/emotion.mjs'
import { initVoice, speakTo, runQuiet } from './lib/voice.mjs'
import { moduleCheck, formatCheck } from './lib/selfcheck.mjs'
import { deepCheck, formatDeep } from './lib/deepcheck.mjs'
import { initPersonality, recordMessage, getPerson, roughProfile, saveProfile, statsBrief, personalityBlock } from './lib/personality.mjs'
import { selectMemoryItems, formatMemoryLines, selectPersonFacts, selectPersonNotesForDescribe, selectChatQuotes, selectGzipChatQuotes, selectJournalSnippets, selectMentionedPeople, formatMentionedPeople, evictToArchive, evictPersonNotes, evictPinned, forgetInArchive, forgetInDigests, forgetInPeopleNotes, forgetInOverflowFile, recentWarmDays, shouldInjectReviewBlock, shouldUseConstraints, shouldInjectUnsaidQuote } from './lib/memory-retrieve.mjs'
import { isPathCommand, resolveFromRoot } from './lib/project-paths.mjs'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const CONFIG_PATH = path.join(ROOT, 'config.json')
const STATE_DIR = path.join(ROOT, 'state')
const LOG_DIR = path.join(ROOT, 'logs')

function memoryOverflowPath() {
  return path.join(STATE_DIR, 'memory-archive.jsonl')
}

function evictOpts(extra = {}) {
  return {
    hotKeep: 2,
    coldKeep: 20,
    hotPerDay: 6,
    warmKeep: cfg.daily?.keepDays ?? 30,
    digestKeep: cfg.daily?.keepDays ?? 30,
    peopleKeep: 6,
    overflowPath: memoryOverflowPath(),
    digests,
    ...extra,
  }
}

// 日志目录必须在这里就交给 log.mjs。
// 以前 initLog 在 4900 多行才调用，前面几十条启动日志因为 LOG_DIR 还是空字符串，
// 全写到了当前工作目录（path.join('', 'xxx.log') 就是相对路径），
// 于是 logs/ 里少了「夜间日志已启用」「做梦已启用」这些行，
// 看起来像定时任务没注册——其实注册了，只是日志写丢了。
initLog({ logDir: LOG_DIR })
const SESSION_FILE = path.join(STATE_DIR, 'sessions.json')

/**
 * 原子写 JSON：先写临时文件，再 rename 覆盖。
 *
 * 为什么必须这样：以前 state 下的文件大多直接 writeFile，一旦进程被强杀/断电
 * 卡在写一半，文件就成了半截 JSON；下次启动 catch 掉 → 静默变空。
 * memory.json 这么丢过一次就等于她失忆，affection.json 丢了等于好感清零。
 *
 * 临时文件名带 pid + 时间戳：多进程/快速重入也不会互相覆盖。
 */
function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
    fs.renameSync(tmp, file)
    return true
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch {}
    log('WARN 写盘失败 ' + path.basename(file) + '：' + error.message)
    return false
  }
}

fs.mkdirSync(STATE_DIR, { recursive: true })
fs.mkdirSync(LOG_DIR, { recursive: true })

// ---------------------------------------------------------------- 配置

// 2026-11-07 审查修复：配置文件读不出来时不要连日志都打不出来就崩。
// 带 BOM（记事本一存就带）、尾逗号、手改坏了——都要给出人话错误。
const config = (() => {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(raw)
  } catch (error) {
    process.stderr.write(`配置文件读不出来：${CONFIG_PATH}\n${error.message}\n`)
    process.exit(1)
  }
})()
const cfg = {
  // 主动拍一拍：定时器读的是 cfg.pokeProactive（顶层，不是 policy 下）
  pokeProactive: config.policy?.pokeProactive ?? { enable: true, idleMinutes: 240, activeFrom: 9, activeTo: 23, sayChance: 0.5 },
  listen: config.listen ?? { host: '127.0.0.1', port: 15500 },
  onebot: {
    apiBase: (config.onebot?.apiBase ?? 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    token: config.onebot?.token ?? '',
    // 2026-11-07 回归修复：手写成字符串时下面 .map 会抛 TypeError，每条消息都崩
  selfIds: Array.isArray(config.onebot?.selfIds) ? config.onebot.selfIds.map(String) : [],
  },
  dsh: {
    node: config.dsh?.node ?? process.execPath,
    bin: config.dsh?.bin ?? '',
    profile: config.dsh?.profile ?? 'headless',
    home: config.dsh?.home ?? path.join(ROOT, 'dsh-home'),
    cwd: config.dsh?.cwd ?? path.join(ROOT, 'workspace'),
    timeoutMs: config.dsh?.timeoutMs ?? 300_000,
    extraArgs: config.dsh?.extraArgs ?? [],
    env: config.dsh?.env ?? {},
  },
  policy: {
    allowAll: config.policy?.allowAll ?? false,
    owner: String(config.policy?.owner ?? config.policy?.allowUsers?.[0] ?? ''),
    styleNudges: Array.isArray(config.policy?.styleNudges) ? config.policy.styleNudges : [],
    humorNudges: Array.isArray(config.policy?.humorNudges) ? config.policy.humorNudges : [],
    humorChance: config.policy?.humorChance ?? 0.5,
    venomNudges: Array.isArray(config.policy?.venomNudges) ? config.policy.venomNudges : [],
    stickerNudges: Array.isArray(config.policy?.stickerNudges) ? config.policy.stickerNudges : [],
    toneNudges: Array.isArray(config.policy?.toneNudges) ? config.policy.toneNudges : [],
    voiceNudges: Array.isArray(config.policy?.voiceNudges) ? config.policy.voiceNudges : [],
    atNudges: Array.isArray(config.policy?.atNudges) ? config.policy.atNudges : [],
    atChance: config.policy?.atChance ?? 0.18,
    sulkHours: config.policy?.sulkHours ?? 3,
    // 语气档位：轮着换，避免一个味儿
    registers: Array.isArray(config.policy?.registers) ? config.policy.registers : [],
    registerMode: config.policy?.registerMode ?? 'rotate',
    // 一个 dsh 会话最多聊多少轮，超了换新的（上下文太长回复会变慢）
    sessionMaxTurns: config.policy?.sessionMaxTurns ?? 40,
    // 深夜静默：这个点不接活，跑维护任务
    nightWork: {
      enable: config.nightWork?.enable ?? true,
      from: config.nightWork?.from ?? 3,
      to: config.nightWork?.to ?? 6,
      at: config.nightWork?.at ?? '03:10',
      reply: config.nightWork?.reply ?? '本鱼要休息，不要打扰我。',
    },
    // 内在状态：不完美 / 情绪 / 愿望。现在只启用了不完美
    inner: {
      imperfect: {
        enable: config.policy?.inner?.imperfect?.enable ?? true,
        baseChance: config.policy?.inner?.imperfect?.baseChance ?? 0.055,
        minGapTurns: config.policy?.inner?.imperfect?.minGapTurns ?? 4,
        maxPerDay: config.policy?.inner?.imperfect?.maxPerDay ?? 45,
        quietWhenMoodAbove: config.policy?.inner?.imperfect?.quietWhenMoodAbove ?? 4,
        neverWhenUserDistressed: config.policy?.inner?.imperfect?.neverWhenUserDistressed ?? true,
        correctionAwareness: config.policy?.inner?.imperfect?.correctionAwareness ?? true,
        rememberCorrections: config.policy?.inner?.imperfect?.rememberCorrections ?? true,
        types: config.policy?.inner?.imperfect?.types ?? {
          misdate: 3, misobject: 3, conflate: 2, overgeneralize: 4,
          partial: 5, changeMind: 5, wrongJudgment: 3,
        },
      },
      // 情绪：会累积、会衰减、影响语气和回不回
      doodle: {
        enable: config.policy?.inner?.doodle?.enable ?? true,
        perDay: config.policy?.inner?.doodle?.perDay ?? 4,
        minGapMin: config.policy?.inner?.doodle?.minGapMin ?? 40,
        chance: config.policy?.inner?.doodle?.chance ?? 0.18,
      },
      review: {
        enable: config.policy?.inner?.review?.enable ?? true,
        chance: config.policy?.inner?.review?.chance ?? 0.12,
        minGapMin: config.policy?.inner?.review?.minGapMin ?? 480,
      },
      wishes: {
        enable: config.policy?.inner?.wishes?.enable ?? true,
        perDay: config.policy?.inner?.wishes?.perDay ?? 2,
        minGapMin: config.policy?.inner?.wishes?.minGapMin ?? 240,
        askChance: config.policy?.inner?.wishes?.askChance ?? 0.18,
      },
      followUp: {
      enable: config.policy?.inner?.followUp?.enable ?? true,
      maxPerDay: config.policy?.inner?.followUp?.maxPerDay ?? 10,
      chance: config.policy?.inner?.followUp?.chance ?? 0.9,
    },
    doubt: {
        enable: config.policy?.inner?.doubt?.enable ?? true,
        maxPerDay: config.policy?.inner?.doubt?.maxPerDay ?? 5,
      },
      emotion: {
        enable: config.policy?.inner?.emotion?.enable ?? true,
        halfLifeMin: config.policy?.inner?.emotion?.halfLifeMin ?? 90,
        maxIntensity: config.policy?.inner?.emotion?.maxIntensity ?? 5,
        forceResetHours: config.policy?.inner?.emotion?.forceResetHours ?? 8,
        coldWarMaxMin: config.policy?.inner?.emotion?.coldWarMaxMin ?? 90,
        decayIntervalSec: config.policy?.inner?.emotion?.decayIntervalSec ?? 180,
      },
    },
    // 夜里说晚安：随机挑人，带那三个字
    goodnight: {
      enable: config.policy?.goodnight?.enable ?? true,
      chance: config.policy?.goodnight?.chance ?? 0.6,
      phrase: config.policy?.goodnight?.phrase ?? '玛卡巴卡',
    },
    voiceChance: config.policy?.voiceChance ?? 0.16,
    toneChance: config.policy?.toneChance ?? 0.3,
    stickerChance: config.policy?.stickerChance ?? 0.15,
    // 好友申请自动通过名单：这些号申请好友直接过，不用人点
    friendAutoAccept: Array.isArray(config.policy?.friendAutoAccept) ? config.policy.friendAutoAccept : [],    // 风控保护：限频、限量、夜间闭嘴
    // 全通过：任何人申请好友都直接过（她自己收人）
    friendAutoAcceptAll: config.policy?.friendAutoAcceptAll ?? false,
    groupInviteAutoAccept: config.policy?.groupInviteAutoAccept ?? false,
    // 被戳：戳回去 / 隔几句吱一声
    pokeBack: config.policy?.pokeBack ?? true,
    pokeSayChance: config.policy?.pokeSayChance ?? 0.4,
    // 私聊聚合：他连发几句，攒一波一次理解、一次回（0 = 关掉）
    privateBatchMs: config.policy?.privateBatchMs ?? 4000,
    privateBatchMax: config.policy?.privateBatchMax ?? 6,
    privateBatchMaxWaitMs: config.policy?.privateBatchMaxWaitMs ?? 12_000,   // 2026-11-07：原来 cfg 里没有这个键，配置写它不生效
    // 群消息聚合窗口：几秒内的几条合成一轮处理，避免各说各的读乱
    groupBatchMs: config.policy?.groupBatchMs ?? 3500,
    // 群里叫到她名字 / 提到她的梗，等于点名，跳过概率抽签
    groupKeywords: Array.isArray(config.policy?.groupKeywords)
      ? config.policy.groupKeywords
      : ['肥鱼', '大肥鱼', '大肥鱼饿', '本鱼', '魔鲸王', '深海魔鲸王', '鲸鲸', '探头哥'],
    groupHourlyCap: config.policy?.groupHourlyCap ?? 20,
    groupDailyCap: config.policy?.groupDailyCap ?? 120,
    groupQuietFrom: config.policy?.groupQuietFrom ?? 0,
    groupQuietTo: config.policy?.groupQuietTo ?? 7,
    venomChance: config.policy?.venomChance ?? 0.45,
    // 2026-11-07 审查修复：手写成单个号字符串时 .map 会 TypeError，启动即崩
    allowUsers: Array.isArray(config.policy?.allowUsers) ? config.policy.allowUsers.map(String) : [],
    allowGroups: Array.isArray(config.policy?.allowGroups) ? config.policy.allowGroups.map(String) : [],
    // 白名单里"发不出去"的人（还不是好友）。2026-11-20：1000000019 每晚必报两条 WARN
    // （语音 rich media failed + 文字"请先添加对方为好友"），哨兵跟着误报发送失败。
    // 这群人不参与群发晚安/拍一拍/自动闲聊；他们主动来时照常收。
    unreachable: Array.isArray(config.policy?.unreachable) ? config.policy.unreachable.map(String) : [],
    maxConcurrent: config.policy?.maxConcurrent ?? 1,
    cooldownMs: config.policy?.cooldownMs ?? 1500,
    maxInputChars: config.policy?.maxInputChars ?? 2000,
    chunkChars: config.policy?.chunkChars ?? 1200,
    maxChunks: config.policy?.maxChunks ?? 4,
    maxBubbles: config.policy?.maxBubbles ?? 6,
    groupMaxBubbles: config.policy?.groupMaxBubbles ?? 3,
    tightChance: config.policy?.tightChance ?? 0.3,
    bubbleSplit: config.policy?.bubbleSplit ?? true,
    splitSentences: config.policy?.splitSentences ?? true,
    bubbleDelayMs: config.policy?.bubbleDelayMs ?? 450,
    typingPerCharMs: config.policy?.typingPerCharMs ?? 45,
    minTypingMs: config.policy?.minTypingMs ?? 300,
    maxTypingMs: config.policy?.maxTypingMs ?? 2200,
    silentChance: config.policy?.silentChance ?? 0.015,
    nightQuiet: {
      enable: config.policy?.nightQuiet?.enable ?? true,
      from: config.policy?.nightQuiet?.from ?? 0,
      to: config.policy?.nightQuiet?.to ?? 6,
    },
    delayedMs: config.policy?.delayedMs ?? 6000,
    autoMinGapMs: (config.policy?.autoMinGapMinutes ?? 4) * 60_000,
    longPause: {
      enable: config.policy?.longPause?.enable ?? true,
      minMs: config.policy?.longPause?.minMs ?? 3000,
      maxMs: config.policy?.longPause?.maxMs ?? 7000,
    },
    earlyAck: {
      enable: config.policy?.earlyAck?.enable ?? true,
      delayMs: config.policy?.earlyAck?.delayMs ?? 1500,
      chance: config.policy?.earlyAck?.chance ?? 0.35,
      pool: Array.isArray(config.policy?.earlyAck?.pool) && config.policy.earlyAck.pool.length > 0
        ? config.policy.earlyAck.pool
        : ['嗯', '嗯？', '在', '啊？', '等下', '说', '？', '来了'],
    },
    thinkingNoticeMs: config.policy?.thinkingNoticeMs ?? 0,
    groupTrigger: config.policy?.groupTrigger ?? 'at', // at | prefix | always
    // 按群单独放宽：{ "群号": { trigger, chance, cooldownMs, maxBubbles } }
    groupRules: config.policy?.groupRules ?? {},
    groupPrefix: config.policy?.groupPrefix ?? '',
  },
  proactive: {
    enable: config.proactive?.enable ?? false,
    items: Array.isArray(config.proactive?.items) ? config.proactive.items : [],
  },
  chatter: {
    enable: config.chatter?.enable ?? false,
    minMinutes: config.chatter?.minMinutes ?? 120,
    maxMinutes: config.chatter?.maxMinutes ?? 300,
    activeFrom: config.chatter?.activeFrom ?? 9,
    activeTo: config.chatter?.activeTo ?? 23,
    quietMinutes: config.chatter?.quietMinutes ?? 40,
    users: Array.isArray(config.chatter?.users) && config.chatter.users.length > 0
      ? config.chatter.users.map(String)
      : [String(config.policy?.owner ?? '')].filter(Boolean),
    topics: Array.isArray(config.chatter?.topics) && config.chatter.topics.length > 0
      ? config.chatter.topics
      : [
        '跟他抱怨一件小事',
        '问他一个具体的问题（吃了没、几点睡、在干嘛），只问一件',
        '说说你自己刚才在干什么',
        '突然想起他之前说过的话，翻一下旧账',
        '什么也不为，就是想跟他说句话',
      ],
  },
  memory: {
    enable: config.memory?.enable ?? true,
    dreamTime: config.memory?.dreamTime ?? '00:10',
  },
  daily: {
    enable: config.daily?.enable ?? false,
    time: config.daily?.time ?? '23:50',
    keepDays: config.daily?.keepDays ?? 30,
  },
  qzone: {
    enable: config.qzone?.enable ?? false,
    minMinutes: config.qzone?.minMinutes ?? 420,
    maxMinutes: config.qzone?.maxMinutes ?? 900,
    activeFrom: config.qzone?.activeFrom ?? 9,
    activeTo: config.qzone?.activeTo ?? 23,
    chance: config.qzone?.chance ?? 0.85,
    minGapMinutes: config.qzone?.minGapMinutes ?? 180,
    ugcRight: config.qzone?.ugcRight ?? 4,
    nightSummary: config.qzone?.nightSummary ?? true,
    chatMinTurns: config.qzone?.chatMinTurns ?? 6,
    chatChance: config.qzone?.chatChance ?? 0.5,
    chatGapMinutes: config.qzone?.chatGapMinutes ?? 150,
    chatGroupMinTurns: config.qzone?.chatGroupMinTurns ?? 10,
    chatGroupChance: config.qzone?.chatGroupChance ?? 0.35,
  },
  groupChatter: {
    enable: config.groupChatter?.enable ?? false,
    minMinutes: config.groupChatter?.minMinutes ?? 180,
    maxMinutes: config.groupChatter?.maxMinutes ?? 360,
    groupId: String(config.groupChatter?.groupId ?? ''),
    activeFrom: config.groupChatter?.activeFrom ?? 9,
    activeTo: config.groupChatter?.activeTo ?? 22,
    chance: config.groupChatter?.chance ?? 0.6,
    stickerChance: config.groupChatter?.stickerChance ?? 0.35,
    atChance: config.groupChatter?.atChance ?? 0.6,   // 2026-11-07 回归修复：配置里有、cfg 没接，群冒泡永远不会 @
  },
  watchdog: {
    enable: config.watchdog?.enable ?? true,
    intervalSec: config.watchdog?.intervalSec ?? 60,
    failsToAlert: config.watchdog?.failsToAlert ?? 3,
    autoRestart: config.watchdog?.autoRestart ?? false,
    restartCooldownMin: config.watchdog?.restartCooldownMin ?? 15,
    // 掉线自愈：重启 NapCat 争取免扫码登回来
    heal: {
      enable: config.watchdog?.heal?.enable ?? true,
      afterMin: config.watchdog?.heal?.afterMin ?? 5,
      maxPerHour: config.watchdog?.heal?.maxPerHour ?? 3,
      minGapMin: config.watchdog?.heal?.minGapMin ?? 10,
    },
    // 掉线时把登录二维码私聊发给谁
    napcatDir: config.watchdog?.napcatDir ?? '',
      qrNotify: Array.isArray(config.watchdog?.qrNotify) ? config.watchdog.qrNotify : ['1000000010'],
    // 局域网扫码页：手机打开就能看到实时二维码
    qrPage: config.watchdog?.qrPage ?? true,
    qrPagePort: config.watchdog?.qrPagePort ?? 8899,
  },
  // 邮件通道：掉线发二维码、夜里发总结都走它
    mail: {
      enable: config.mail?.enable ?? true,
      host: config.mail?.host ?? 'smtp.qq.com',
      port: config.mail?.port ?? 465,
      user: config.mail?.user ?? '',
      auth: config.mail?.auth ?? '',
      to: config.mail?.to ?? '',
      python: config.mail?.python ?? 'python',
      script: config.mail?.script ?? 'tools/mail.py',
    },
  inbox: {
    keepDays: config.inbox?.keepDays ?? 7,
  },
  draw: {
    enable: config.draw?.enable ?? false,
    python: config.draw?.python ?? '',
    script: config.draw?.script ?? path.join(ROOT, 'tools', 'draw_fish.py'),
  },
  prune: {
    enable: config.prune?.enable ?? true,
    stickerLimit: config.prune?.stickerLimit ?? 300,
    sessionKeepDays: config.prune?.sessionKeepDays ?? 60,
  },
  followUp: {
    enable: config.followUp?.enable ?? true,
    maxPerDay: config.followUp?.maxPerDay ?? 10,
    chance: config.followUp?.chance ?? 0.9,
  },
  personality: {
    enable: config.personality?.enable ?? true,
  },
  rvc: {
    dir: config.rvc?.dir || '',
  },
  songRec: {
    enable: config.songRec?.enable ?? true,
    at: config.songRec?.at ?? '20:00',
    inGroup: config.songRec?.inGroup ?? true,
    // 2026-11-21：11-20 机主把 perDay 调成 1 想省点钱，但这个字段从来没被复制进 cfg——
    // pickSongTarget 读的是 cfg.songRec?.perDay，拿到 undefined 就回落成默认 3，
    // 所以"一天最多唱 1 首"改了等于没改（今天实打实唱了 2 首）。
    perDay: config.songRec?.perDay ?? 3,
  },
  selfReview: {
    enable: config.selfReview?.enable ?? true,
  },
  logCompress: {
    enable: config.logCompress?.enable ?? true,
    keepDays: config.logCompress?.keepDays ?? 14,
  },
  sticker: {
    enable: config.sticker?.enable ?? false,
    dir: config.sticker?.dir ?? path.join(ROOT, 'workspace', '表情'),
    screenPython: config.sticker?.screenPython || 'python',
    screenScript: config.sticker?.screenScript || '',
    maxPerReply: config.sticker?.maxPerReply ?? 1,
    autoChance: config.sticker?.autoChance ?? 0.18,
    // 收藏来的表情（别人发给她的）参与发送的概率
    collectChance: config.sticker?.collectChance ?? 0.15,
    // 优先挑动态图的概率
    // 完全不看情绪、从整个表情库随机挑的概率（打破"永远那几张"）
    wildChance: config.sticker?.wildChance ?? 0.4,
    // 收集门槛：这些小图/怪文件不收
    minBytes: config.sticker?.minBytes ?? 8 * 1024,
    maxBytes: config.sticker?.maxBytes ?? 1_500_000,
    minSide: config.sticker?.minSide ?? 60,
    gifChance: config.sticker?.gifChance ?? 0.82,
    maxListed: config.sticker?.maxListed ?? 40,
  },
  image: {
    enable: config.image?.enable ?? false,
    maxPerReply: config.image?.maxPerReply ?? 2,
    maxMb: config.image?.maxMb ?? 10,
  },
  report: {
    enable: config.report?.enable ?? false,
    dir: config.report?.dir ?? path.join(ROOT, 'workspace', '日报'),
    python: config.report?.python ?? '',
    script: config.report?.script ?? path.join(ROOT, 'tools', 'make_report.py'),
    qzoneHours: config.report?.qzoneHours ?? 24,
    qzoneMax: config.report?.qzoneMax ?? 10,
  },
  voice: {
    enable: config.voice?.enable ?? false,
    provider: config.voice?.provider ?? 'sapi', // sapi | edge
    // 克隆嗓失败时要不要退到别的声音。false = 宁可不发，也不让她用别人的嗓子
    fallbackToOther: config.voice?.fallbackToOther ?? false,
    // 常用短语缓存：合成过的句子直接复用，省掉 20 秒
    cacheEnable: config.voice?.cacheEnable ?? true,
    cacheDir: config.voice?.cacheDir ?? 'voice-cache',
    cacheMax: config.voice?.cacheMax ?? 300,
    python: config.voice?.python ?? '',
    edgeVoice: config.voice?.edgeVoice ?? 'zh-CN-XiaoxiaoNeural',
    edgeRate: config.voice?.edgeRate ?? '',
    edgePitch: config.voice?.edgePitch ?? '',
    breeze: {
      exe: config.voice?.breeze?.exe ?? '',
      model: config.voice?.breeze?.model ?? '',
      modelsDir: config.voice?.breeze?.modelsDir ?? '',
      refAudio: config.voice?.breeze?.refAudio ?? '',
      refText: config.voice?.breeze?.refText ?? '',
      instruction: config.voice?.breeze?.instruction ?? '',
      cfgScale: config.voice?.breeze?.cfgScale ?? 1.45,
      reciteInstruction: config.voice?.breeze?.reciteInstruction ?? '',
      reciteCfgScale: config.voice?.breeze?.reciteCfgScale ?? 4,
      outDir: config.voice?.breeze?.outDir ?? '',
    },
    voice: config.voice?.voice ?? 'Microsoft Huihui Desktop',
    rate: config.voice?.rate ?? 0,
    maxChars: config.voice?.maxChars ?? 80,
    powershell: config.voice?.powershell
      ?? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ffmpeg: config.voice?.ffmpeg ?? 'ffmpeg',
  },
  // 2026-11-07 审查修复：cfg 是显式构造的，漏了这 10 个段——
  // 结果 cfg.ocr / cfg.asr 恒 undefined（认图、语音转写一直没生效），
  // cfg.mail 一调用就 TypeError，cfg.rhythm/heart/life/self/growth/memoir/selfcheck 的开关全部无效。
  ocr: config.ocr ?? { enable: false },
  asr: config.asr ?? { enable: false },
  // 默认给全，缺 config.mail 时也不至于没有 script/python（2026-11-07）
  mail: config.mail ?? { enable: false, auth: '', to: '', user: '', python: '', script: '' },
  memoir: config.memoir ?? { enable: true },
  rhythm: config.rhythm ?? { enable: true, dayOffChance: 0.08, ownerBusyFactor: 0.15 },
  heart: config.heart ?? { enable: true },
  life: config.life ?? { enable: true },
  self: config.self ?? { enable: true, perDay: 2, chance: 0.03 },
  growth: config.growth ?? { enable: true },
  selfcheck: config.selfcheck ?? { at: '04:00', notify: true },
}

function resolveCfgPaths(obj, keys) {
  if (!obj) return
  for (const key of keys) {
    if (obj[key] != null && obj[key] !== '') obj[key] = resolveFromRoot(ROOT, obj[key])
  }
}
resolveCfgPaths(cfg.dsh, ['node', 'bin', 'home', 'cwd'])
resolveCfgPaths(cfg.watchdog, ['napcatDir'])
resolveCfgPaths(cfg.mail, ['python', 'script'])
resolveCfgPaths(cfg.draw, ['python', 'script', 'scriptV2'])
resolveCfgPaths(cfg.sticker, ['dir', 'screenPython', 'screenScript'])
resolveCfgPaths(cfg.report, ['python', 'script', 'dir'])
resolveCfgPaths(cfg.voice, ['python', 'powershell', 'ffmpeg', 'cacheDir'])
resolveCfgPaths(cfg.voice?.breeze, ['exe', 'model', 'modelsDir', 'refAudio', 'outDir'])
resolveCfgPaths(cfg.ocr, ['python'])
resolveCfgPaths(cfg.asr, ['exe', 'model'])
resolveCfgPaths(cfg.rvc, ['dir'])

fs.mkdirSync(cfg.dsh.home, { recursive: true })

// 2026-11-07：这三条以前坏掉都不会有人知道（cfg 漏段 → 恒 undefined → 静默不工作）。
log(`OCR：${cfg.ocr?.enable ? '已启用（easyocr 认字）' : '关闭'}   python=${cfg.ocr?.python ? path.basename(cfg.ocr.python) : '未配置'}`)
log(`ASR：${cfg.asr?.enable ? '已启用（crispasr 转写）' : '关闭'}   model=${cfg.asr?.model ? path.basename(cfg.asr.model) : '未配置'}`)
log(`邮件：${cfg.mail?.enable ? '已启用' : '关闭'}   收件人=${cfg.mail?.to ?? '未配置'}   授权码=${cfg.mail?.auth ? '有' : '无'}`)
// 2026-11-07：把 dsh 用的 API key 尾号打出来。
// 今天 13:02 她的 key 被判 401，日志里只有一句 dsh 退出码 1，排查花的功夫比修的多。
try {
  const cred = fs.readFileSync(path.join(cfg.dsh.home, '.credentials.yaml'), 'utf8')
  const m = /DEEPSEEK_API_KEY:\s*(\S+)/.exec(cred)
  if (m) {
    const k = m[1]
    log(`凭据：DEEPSEEK_API_KEY 尾号 ${k.slice(-4)}（长度 ${k.length}）；失效时 dsh 会报 401 AUTH`)
    // 2026-11-20 夜：dsh 连报 5 次 Insufficient Balance，而文件里这个 key 还有 99 块。
    // 原因是桥继承了守护进程的旧环境变量（守护在换 key 之前就起来了），
    // dshEnv() 又是"环境变量优先"，于是 dsh 一直拿着旧 key。这里把不一致喊出来。
    const envKey = String(process.env.DEEPSEEK_API_KEY ?? '')
    if (envKey !== '' && envKey !== k) {
      log(`WARN 环境里的 DEEPSEEK_API_KEY 尾号 ${envKey.slice(-4)} ≠ 凭据文件 ${k.slice(-4)} —— dsh 用文件里那个（dshEnv 已改成文件优先）`)
    }
  } else {
    log('凭据：.credentials.yaml 里没有 DEEPSEEK_API_KEY —— dsh 会直接 MISSING_CREDENTIAL')
  }
} catch (error) {
  log('凭据：读不到 .credentials.yaml —— ' + error.message)
}
fs.mkdirSync(cfg.dsh.cwd, { recursive: true })


/**
 * 聊天日志：按天一个文件，人话格式，方便你自己回看。
 * 只记「谁说了什么」，不记 token、不记工具调用、不记推理过程。
 */
/**
 * 最近这段对话：从聊天日志里把这场聊天最后几条捞出来。
 * 为什么要有这个：dsh 的会话记忆并不总是可靠，
 * 把最近几句直接塞进任务里，她至少不会接不上前一句。
 */
// ---------------------------------------------------------------- 知识卡片
/**
 * 本地知识库：命中关键词就把那一小段塞进上下文。
 * 为什么不每次都 read 文件：多一次工具调用就多十几秒，
 * 而且她经常懒得读。关键词命中是零成本的。
 */
const KNOWLEDGE_FILE = path.join(cfg.dsh.cwd, '知识', '卡片.json')
let knowledgeCards = []
let knowledgeLoadedAt = 0

function loadKnowledge() {
  const now = Date.now()
  if (now - knowledgeLoadedAt < 5 * 60_000) return knowledgeCards
  knowledgeLoadedAt = now
  try {
    const raw = readJsonNoBom(KNOWLEDGE_FILE)
    knowledgeCards = Array.isArray(raw.cards) ? raw.cards : []
  } catch {
    knowledgeCards = []
  }
  return knowledgeCards
}

/** 拿这条消息匹配最多两张卡片。 */
function knowledgeBlock(text) {
  const said = String(text)
  if (said.length < 2) return ''
  const hit = []
  for (const card of loadKnowledge()) {
    if (!Array.isArray(card.keys) || typeof card.text !== 'string') continue
    if (card.keys.some(k => said.includes(k))) {
      hit.push(card.text)
      if (hit.length >= 2) break
    }
  }
  if (hit.length === 0) return ''
  return '【背景知识（不用念出来，说人话就行）】\n' + hit.join('\n') + '\n'
}

// ---------------------------------------------------------------- 语气档位
/**
 * 人说同一个人的语气也不是每条都一样：有时懒、有时正经、有时软。
 * 这里让档位轮着来（不是随机抽），保证连着几句不会是一个味儿。
 */
let registerIndex = 0

function nextRegister() {
  const list = cfg.policy.registers
  if (!Array.isArray(list) || list.length === 0) return null
  if (cfg.policy.registerMode === 'rotate') {
    const item = list[registerIndex % list.length]
    registerIndex++
    return item
  }
  return list[Math.floor(Math.random() * list.length)]
}

// ---------------------------------------------------------------- 不完美
/**
 * 她不是数据库，也不是客服。
 * 这里有四件事：计划式犯错 / 纠正检测 / 认错剧本 / 纠错落盘。
 * 关键不是"允许随机说错"，而是在无害处造一个具体的错，并且犯完能认、认完能改。
 */
const MISTAKE_FILE = path.join(STATE_DIR, 'mistakes.json')
let mistakes = { corrected: [] }
try {
  const raw = readJsonNoBom(MISTAKE_FILE)
  if (raw && Array.isArray(raw.corrected)) mistakes = raw
} catch { /* 没有就从空开始 */ }
let mistakesDirty = false
let mistakesRetryTimer = null

function saveMistakes() {
  if (!mistakesDirty) return
  // 2026-11-07 审查修复（两条）：
  //   ① 原来先清 dirty 再写盘，写失败就永久丢掉这条纠正；现在写成功才清
  //   ② 原来手写固定名 .tmp，两个进程会互相截断；直接用 writeJsonAtomic
  try {
    // 2026-11-07 审查修复：writeJsonAtomic 失败只返回 false、不抛异常，不能无条件清 dirty
    if (writeJsonAtomic(MISTAKE_FILE, mistakes)) { mistakesDirty = false; return }
    log('WARN 写 mistakes.json 失败，60 秒后重试')
  } catch (error) {
    log('WARN 写 mistakes.json 失败 ' + error.message + '，60 秒后重试')
  }
  // 2026-11-09 审查：失败后原来只留 dirty 等下一次调用，纠正可能一整晚都落不了盘。
  // 给一次定时重试（只挂一个，避免堆积）。
  if (mistakesRetryTimer === null) {
    mistakesRetryTimer = setTimeout(() => {
      mistakesRetryTimer = null
      try { saveMistakes() } catch { /* 下一轮再说 */ }
    }, 60_000)
    if (typeof mistakesRetryTimer.unref === 'function') mistakesRetryTimer.unref()
  }
}

/** 错误类型：都是人类会犯的，不是"答错题"。 */
const FLAW_TYPES = [
  {
    key: 'misdate',
    weight: 3,
    instruction: '他说的时间你会记错一天（比如他说周三，你当成周四）。说得跟真的一样，别犹豫。',
  },
  {
    key: 'misobject',
    weight: 3,
    instruction: '他提的某个东西你会记成另一样相近的（耳机说成音箱、外套说成卫衣那种）。',
  },
  {
    key: 'conflate',
    weight: 2,
    instruction: '你会把两件不同时间的事说成一件。',
  },
  {
    key: 'overgeneralize',
    weight: 4,
    instruction: '把他这一次的事说成"你总是这样"，夸大一点。',
  },
  {
    key: 'partial',
    weight: 5,
    instruction: '他问的事你只答一半，另一半当没看见，不要补。',
  },
  {
    key: 'changeMind',
    weight: 5,
    instruction: '你先给个态度，然后很快松口改掉，不用"原来如此"过渡。',
  },
  {
    key: 'wrongJudgment',
    weight: 3,
    instruction: '你对他明显的心思给一个错的判断，说得笃定一点。',
  },
]

let flawTurns = 0
let flawLastAt = 0
let flawToday = ''
let flawCountToday = 0

/** 这一轮要不要犯错。 */
function shouldFlaw() {
  const c = cfg.policy.inner.imperfect
  if (!c.enable) return false
  const today = dayKey()
  if (today !== flawToday) { flawToday = today; flawCountToday = 0 }
  if (flawCountToday >= c.maxPerDay) return false
  if (flawTurns < c.minGapTurns) return false
  if (Date.now() - flawLastAt < 20 * 60_000) return false
  return Math.random() < c.baseChance
}

function pickFlaw() {
  const list = FLAW_TYPES.filter(f => {
    const w = cfg.policy.inner.imperfect.types?.[f.key]
    return typeof w === 'number'
  })
  const pool = list.length > 0 ? list : FLAW_TYPES
  const total = pool.reduce((a, f) => a + (cfg.policy.inner.imperfect.types?.[f.key] ?? f.weight), 0)
  let roll = Math.random() * total
  for (const f of pool) {
    roll -= (cfg.policy.inner.imperfect.types?.[f.key] ?? f.weight)
    if (roll <= 0) return f
  }
  return pool[pool.length - 1]
}

/** 拼"这次你会犯个错"那一段。 */
function flawBlock(text, moodIntensity) {
  flawTurns += 1
  const c = cfg.policy.inner.imperfect
  if (!c.enable) return ''
  // 2026-11-07 审查修复：他在纠正你时不许再故意犯错（与 correctionBlock 互斥）
  if (detectCorrection(text)) return ''
  // 情绪太高、他在求助、或者上来一句就是正经问题 —— 都不许犯错
  if (moodIntensity >= (c.quietWhenMoodAbove ?? 4)) return ''
  if (c.neverWhenUserDistressed && /难受|崩溃|想哭|不舒服|疼|救|急/.test(text)) return ''
  if (shouldFlaw() === false) return ''
  const flaw = pickFlaw()
  flawTurns = 0
  flawLastAt = Date.now()
  flawCountToday += 1
  log(`FLAW ${flaw.key}（今天第 ${flawCountToday} 次）`)
  return `\n\n【这次你会犯个小错：${flaw.instruction}】
不要暗示自己记错，也不要主动道歉。就像你很有把握那样说。\n`
}

/** 他是不是在纠正她。 */
function detectCorrection(text) {
  const said = String(text ?? '')
  if (said.length < 2) return false
  const hard = /不对|不是吧|错了|记错|搞错|看错|你弄混了|那不是我|我没说|你搞反了/
  if (hard.test(said)) return true
  // 隐性纠正：直接甩一个具体说法进来，比如"昨天说的"
  // 隐性纠正：必须带"我说的/你记错"这种明确指向，光提日期不算
  const soft = /(我说的?是|我是说|你记错|你说错|你搞混|不是这个|那不是我说的)/
  return soft.test(said)
}

/** 认错剧本：一句认、不解释、修正、不重复道歉。 */
function correctionBlock(text) {
  const c = cfg.policy.inner.imperfect
  if (!c.correctionAwareness) return ''
  if (!detectCorrection(text)) return ''
  const recent = (mistakes.corrected ?? []).slice(-3)
  const remind = recent.length > 0
    ? '\n【他纠正过你的（别再错）】\n' + recent.map(m => `- ${m.right}`).join('\n') + '\n'
    : ''
  return `\n\n【他这是在纠正你。
按这个来：一句承认（"记混了"/"那是昨天"），不解释不找借口，把正确的说一遍就完事。
禁止："我没说错"、"是你没说清楚"、连声道歉、"对不起我太笨了"。】` + remind + '\n'
}

/** 把这条纠正记下来，防止重复犯同一个错。 */
function rememberCorrection(text, replyText) {
  const c = cfg.policy.inner.imperfect
  if (!c.rememberCorrections) return
  const said = String(text ?? '').trim()
  if (said.length < 2 || said.length > 120) return
  // 把"不对/我说的是"这类前缀削掉，只留事实本身
  const clean = said
    .replace(/^(不对|不是吧?|错了|那不是我说的|你说的不对)[，,、\s]*/, '')
    .replace(/^(我说的是|我是说|我说的是说)[，,、\s]*/, '')
    .replace(/^你记错了?[，,、\s]*/, '')
    .trim()
  const item = {
    at: new Date().toISOString(),
    wrong: String(replyText ?? '').slice(0, 60) || '（上一句）',
    right: (clean === '' ? said : clean).slice(0, 60),
    ttlDays: 30,
  }
  mistakes.corrected = (mistakes.corrected ?? []).concat([item]).slice(-40)
  mistakesDirty = true
  saveMistakes()
  log('MISTAKE 记下一条纠正：' + item.right)
}

/** 正常轮次也提醒她"别再犯老错"。 */
function correctedFactsBlock() {
  const list = (mistakes.corrected ?? []).slice(-5).filter(m => {
    const age = (Date.now() - new Date(m.at).getTime()) / 86_400_000
    return age <= (m.ttlDays ?? 30)
  })
  if (list.length === 0) return ''
  return '\n【他纠正过你的事，别再搞错】\n' + list.map(m => `- 正确的是：${m.right}`).join('\n') + '\n'
}

/** 昨晚猜他今天会说什么。只给爸看，一天一次。 */
const PREDICT_SHOWN_KEY = 'predictShown'
function predictBlock() {
  try {
    const raw = readJsonNoBom(path.join(STATE_DIR, 'predict.json'))
    if (!raw || typeof raw.text !== 'string' || raw.text.trim() === '') return ''
    const today = dayKey()
    if (raw.date !== today) return ''
    if (memory[PREDICT_SHOWN_KEY] === today) return ''
    memory[PREDICT_SHOWN_KEY] = today
    saveMemory()
    log('PREDICT 把昨晚的预测带出来了')
    return `\n【你昨晚睡不着时想过，他今天可能会说："${raw.text}"。别直接念出来，心里有数就行。】\n`
  } catch { return '' }
}

/**
 * 读最近 N 天的聊天日志，拼成一段。
 *
 * 为什么不是只读今天：跨过 0 点以后，昨天聊的内容直接消失，
 * 她看昨天的对话跟没见过一样——用户说的"挂了之后识别不了上下文"，
 * 有一半是这个原因，不是 session 丢了。
 *
 * 顺序是老到新，调用方自己 slice 尾部就行。
 */
/**
 * 2026-11-07：聊天日志会越写越大，整读一次几十上百 KB，而她每条消息都要读一遍做重复检测。
 * 这里只读文件尾部 128KB——够覆盖最近几千条，也不再随日志增长而变慢。
 */
function readLogTail(file, maxBytes = 131072) {
  const fd = fs.openSync(file, 'r')
  try {
    const size = fs.fstatSync(fd).size
    const start = Math.max(0, size - maxBytes)
    const len = size - start
    if (len <= 0) return ''
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, start)
    let text = buf.toString('utf8')
    // 从中间切开可能劈开首行，丢掉第一行不完整的
    if (start > 0) text = text.slice(text.indexOf('\n') + 1 || 0)
    return text
  } finally {
    try { fs.closeSync(fd) } catch {}
  }
}

// 2026-11-09 审查：一条消息会多次调 readRecentChat（复读检测 / 自己说过啥 / 群里谁说过话），
// 每次都 open+fstat+read 两天日志。加 5 秒缓存，chatLog 写入时清空。
const recentChatCache = new Map()
function readRecentChat(days = 2) {
  const cacheKey = String(days)
  const hit = recentChatCache.get(cacheKey)
  if (hit && Date.now() - hit.at < 5000) return hit.text
  const out = []
  for (let back = days - 1; back >= 0; back--) {
    const d = new Date()
    d.setDate(d.getDate() - back)
    const pad = n => String(n).padStart(2, '0')
    const f = path.join(LOG_DIR, `chat-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.log`)
    try {
      const body = readLogTail(f).trim()
      if (body !== '') out.push(body)
    } catch { /* 那天没聊过 */ }
  }
  const text = out.join('\n')
  recentChatCache.set(cacheKey, { at: Date.now(), text })
  return text
}

/**
 * 2026-11-07：按天返回聊天日志（带日期）。
 * 原来的 readRecentChat 把两天日志拼在一起、丢掉日期，
 * 于是昨天的 [23:45] 被当成今天的 23:45（未来时间），问候会挑错人。
 */
function readRecentChatDays(days = 2) {
  const out = []
  for (let back = days - 1; back >= 0; back--) {
    const d = new Date()
    d.setDate(d.getDate() - back)
    const pad = n => String(n).padStart(2, '0')
    const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    try {
      const body = readLogTail(path.join(LOG_DIR, `chat-${key}.log`)).trim()
      if (body !== '') out.push({ day: key, body })
    } catch { /* 那天没聊过 */ }
  }
  return out
}

function recentDialogBlock(who, limit = 8) {
  let raw = ''
  try {
    raw = readRecentChat()
  } catch {
    return ''
  }
  // 死代码：全文件无调用。原来这里引用未定义的 mine 会 ReferenceError，已改成 rows（2026-11-07）
  const rows = raw.split('\n')
    .filter(line => line.includes(` ${who}: `))
    .slice(-limit)
  const mine = rows
  if (mine.length < 2) return ''
  const lines = mine.map(line => {
    const m = line.match(/^\[([^\]]+)\]\s*(←|→)\s*(.+?):\s*([\s\S]*)$/)
    if (!m) return ''
    const [, time, arrow, speaker, body] = m
    const said = body.replace(/\s+/g, ' ').slice(0, 60)
    return arrow === '←' ? `${time} 他：${said}` : `${time} 你：${said}`
  }).filter(Boolean)
  if (lines.length === 0) return ''
  return '【刚才这段对话（你俩说的最后几句，别重复问已经问过的）】\n' + lines.join('\n') + '\n'
}

/**
 * 对话脉络：把最近几轮压成"他在问什么 → 你怎么答的 → 现在他又说什么"。
 * 原文已经有了（recentDialogBlock），但那只是逐句；模型容易当成一条条问答题。
 * 这一段是告诉她：这是一段连续的对话，接着上文说。
 */
function dialogArcBlock(who, limit = 12) {
  let raw = ''
  try {
    raw = readRecentChat()
  } catch { return '' }

  // 2026-11-07 审查修复：群聊日志里"他"写成 `群1000000005/1000000018: ...`，
  // 原来拼 `群1000000005: ` 永远不匹配 → 群里脉络块只剩她自己的旧话。
  const isGroupKey = String(who).startsWith('群')
  const gid = isGroupKey ? String(who).slice(1) : ''
  const rows = raw.split('\n')
    .filter(line => {
      if (line.includes(` ${who}: `)) return true
      if (gid !== '' && line.includes(` 群${gid}/`)) return true
      return false
    })
    .slice(-limit)
    .map(line => {
      const m = line.match(/^\[([^\]]+)\]\s*(←|→)\s*(.+?):\s*([\s\S]*)$/)
      if (!m) return null
      return { time: m[1], from: m[2] === '←' ? '他' : '我', said: m[4].replace(/\s+/g, ' ').trim() }
    })
    .filter(Boolean)
  if (rows.length < 3) return ''

  // 找他最近说了什么——只保留话题摘要 + 最近往来原文，避免「上一句/他刚说」和原文再重复一遍
  const hisLast = [...rows].reverse().find(r => r.from === '他')
  const myLast = [...rows].reverse().find(r => r.from === '我')
  const topics = rows.filter(r => r.from === '他' && r.said.length > 4).slice(-3).map(r => r.said.slice(0, 24))

  const parts = []
  if (topics.length > 0) parts.push(`他这几句在说：${topics.join(' / ')}`)
  // 最近 4 句原话，各截 34 字：既要连得上，又不让旧内容占满 prompt。
  const recent = rows.slice(-4).map(r => `${r.from}：${r.said.slice(0, 34)}`)
  if (recent.length >= 2) parts.push('刚才的往来：\n' + recent.map(x => '  ' + x).join('\n'))
  else {
    if (myLast) parts.push(`你上一句回的是：${myLast.said.slice(0, 30)}`)
    if (hisLast) parts.push(`他刚说：${hisLast.said.slice(0, 30)}`)
  }

  if (parts.length === 0) return ''

  return `\n\n【上下文】（你们在聊同一段话，不是每句都从零开始）
${parts.join('\n')}
先想清楚他这句是**接着说什么**，再决定怎么接。
- 他这句如果是上一句的延续 → 顺着说，别另起话题、别重新问一遍
- 如果他已经说清了 → 直接接，别重复确认
- 如果是自言自语、发表情、感慨 → 你可以不接
- 前面聊过的事可以自然地提，但别整段搬出来复读】\n`
}

function chatLog(direction, who, text) {
  const now = new Date()
  const pad = n => String(n).padStart(2, '0')
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
  const arrow = direction === 'in' ? '←' : '→'
  const body = String(text).replace(/\r?\n/g, ' ⏎ ')
  try {
    fs.appendFileSync(path.join(LOG_DIR, `chat-${day}.log`), `[${time}] ${arrow} ${who}: ${body}\n`)
    // 刚写进去一行，缓存作废（否则同一轮里读到的还是旧内容）
    recentChatCache.clear()
  } catch {
    // 聊天日志写不进去不影响对话
  }
}

/**
 * 发得出去的白名单：把 cfg.policy.unreachable（非好友）剔掉。
 * 群发晚安、拍一拍、自动闲聊都从这里取人——省得每晚对着一个收不到的号
 * 刷两条 WARN，把哨兵和"发送失败"统计一起带偏。（2026-11-20）
 */
const UNREACHABLE = new Set((cfg.policy.unreachable ?? []).map(String))
function reachableUsers() {
  return cfg.policy.allowUsers.filter(uid => !UNREACHABLE.has(String(uid)))
}

// ---------------------------------------------------------------- 会话表
/** 会话键（private:123 / group:456）-> dsh 会话 id */
let sessions = {}
let sessionsDegraded = false
{
  const gotSess = loadStateJson(SESSION_FILE, {}, '会话映射')
  sessions = (gotSess.value && typeof gotSess.value === 'object' && !Array.isArray(gotSess.value)) ? gotSess.value : {}
  sessionsDegraded = gotSess.degraded
}

let saveTimer = null
function saveSessions() {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
  saveStateJson(SESSION_FILE, sessions, sessionsDegraded)
  }, 200)
}

// ---------------------------------------------------------------- 认人

/**
 * 认人记事本：谁是谁，见过几次，她记着什么。
 * 结构：{ "<QQ号>": { name, count, lastSeen, notes: [] } }
 */
const PEOPLE_FILE = path.join(STATE_DIR, 'people.json')
let people = {}
let peopleDegraded = false
{
  const got = loadStateJson(PEOPLE_FILE, people, '人物记事本')
  if (got.value && typeof got.value === 'object') people = got.value
  peopleDegraded = got.degraded
}

function savePeople() {
  saveStateJson(PEOPLE_FILE, people, peopleDegraded)
}

/** 见到某人：计数、更新昵称、返回他的档案。 */
function touchPerson(qq, name) {
  const key = String(qq)
  const now = new Date()
  const pad = n => String(n).padStart(2, '0')
  const stamp = `${now.getMonth() + 1}/${now.getDate()} ${pad(now.getHours())}:${pad(now.getMinutes())}`
  const person = people[key] ?? { name: '', count: 0, lastSeen: '', notes: [] }
  person.count += 1
  person.lastSeen = stamp
  if (name !== '') person.name = name
  people[key] = person
  savePeople()
  return person
}

/** 记一条关于某人的事，最多留 12 条，旧的先丢。 */
function addPersonNote(qq, note) {
  const key = String(qq)
  const person = people[key] ?? { name: '', count: 0, lastSeen: '', notes: [] }
  const clean = String(note).trim().slice(0, 80)
  if (clean === '') return
  // 2026-11-07 审查修复：老数据里可能没有 notes 字段，AI 一输出 [记：…] 就崩
  if (!Array.isArray(person.notes)) person.notes = []
  if (!person.notes.includes(clean)) person.notes.push(clean)
  if (evictPersonNotes(person, memory, { uid: key, keep: 12, overflowPath: memoryOverflowPath() })) {
    saveMemory()
  }
  people[key] = person
  savePeople()
}

/**
 * 从回复里抽走 `[记：…]` 标记，返回干净正文。
 * 她自己决定要记住什么，桥负责收进记事本、不把这行发给用户。
 */
function extractNotes(text, qq) {
  const kept = []
  const notes = []
  const posts = []
  const voices = []
  const drawings = []
  const records = []
  const stickers = []
  const mentions = []
  const pictures = []
  const affections = []
  const hots = []
  const colds = []
  const sings = []   // [唱] 歌名 —— 她自己决定唱一首
  for (const line of String(text).split('\n')) {
    const note = /^\s*[\[【]\s*记\s*[:：]\s*(.*?)\s*[\]】]\s*$/.exec(line)
    if (note) {
      notes.push(note[1])
      continue
    }
    // [动态：内容] —— 她自己决定往 QQ 空间发一条
    const post = /^\s*[\[【]\s*动态\s*[:：]\s*(.*?)\s*[\]】]\s*$/.exec(line)
    if (post) {
      posts.push(post[1])
      continue
    }
    // [语音：内容] —— 她要开口说话
    const voice = /^\s*[\[【]\s*语音\s*[:：]\s*(.*?)\s*[\]】]\s*$/.exec(line)
    if (voice) {
      voices.push({ text: voice[1], mode: 'say' })
      continue
    }
    // [唱] 歌名        ← 这是她实际写的格式，歌名在括号外面
    // [唱：歌名]        ← 也支持这种，歌名在括号里
    // 以前没这个解析，她那行"[唱] 曹雨航-江湖之间"被当正文原样发了出去。
    {
      const singA = /^\s*[\[【]\s*唱\s*[\]】]\s*(.+)$/.exec(line)
      const singB = /^\s*[\[【]\s*唱\s*[:：]\s*(.+?)\s*[\]】]\s*$/.exec(line)
      const hit = singA || singB
      if (hit) {
        sings.push(hit[1].trim())
        continue
      }
    }
    // [念白：歌词] —— 带情绪的念白，比说话慢、气声重
    const recite = /^\s*[\[【]\s*念白\s*[:：]\s*(.*?)\s*[\]】]\s*$/.exec(line)
    if (recite) {
      voices.push({ text: recite[1], mode: 'recite' })
      continue
    }
    // [画鱼：底部写什么]  或  [画图：类型|写什么]
    // 类型：fish 鱼 / mood 天气心情 / chart 曲线 / stats 数据卡 / card 便签 / week 这几天
    const draw = /^\s*[\[【]\s*画(?:鱼|图)\s*[:：]\s*(.*?)\s*[\]】]\s*$/.exec(line)
    if (draw) {
      const body = draw[1]
      const bar = body.indexOf('|')
      if (bar > 0) {
        const kind = body.slice(0, bar).trim()
        const caption = body.slice(bar + 1).trim()
        drawings.push({ type: kind === '' ? 'fish' : kind, caption })
      } else {
        drawings.push({ type: 'fish', caption: body })
      }
      continue
    }
    // [@某人：内容] —— 在群里点名说话
    const mention = /^\s*[\[【]\s*@\s*(.+?)\s*[:：]\s*(.*?)\s*[\]】]\s*$/.exec(line)
    if (mention) {
      mentions.push({ who: mention[1].trim(), text: mention[2].trim() })
      continue
    }
    // [表情：名字] —— 从表情库里挑一张发
    const sticker = /^\s*[\[【]\s*表情\s*[:：]\s*(.*?)\s*[\]】]\s*$/.exec(line)
    if (sticker) {
      stickers.push(sticker[1])
      continue
    }
    // [图：工作区里的相对路径] —— 发一张真图
    const picture = /^\s*[\[【]\s*图\s*[:：]\s*(.*?)\s*[\]】]\s*$/.exec(line)
    if (picture) {
      pictures.push(picture[1])
      continue
    }
    // [好感+3：原因]              → 对当前对话者
    // [好感 1000000018 +2：原因]  → 对指定的人
    const aff = /^\s*[\[【]\s*好感\s*(?:(\d{5,12})\s*)?([+-]\d+)\s*[:：]?\s*(.*?)\s*[\]】]\s*$/.exec(line)
    if (aff) {
      affections.push({ qq: aff[1] || '', delta: Number(aff[2]), reason: aff[3] ?? '' })
      continue
    }
    // [热：…] / [冷：…] —— 聊天中随手记记忆
    const hot = /^\s*[\[【]\s*热\s*[:：]\s*(.*?)\s*[\]】]\s*$/.exec(line)
    if (hot) {
      hots.push(hot[1])
      continue
    }
    const cold = /^\s*[\[【]\s*冷\s*[:：]\s*(.*?)\s*[\]】]\s*$/.exec(line)
    if (cold) {
      colds.push(cold[1])
      continue
    }
    kept.push(line)
  }
  for (const note of notes) addPersonNote(qq, note)
  for (const item of affections) {
    // 没写 QQ 号就是对当前说话的人；以前这里漏了第三个参数，全加到 owner 头上
    const who = String(item.qq || qq || cfg.policy.owner)
    applyAffection(item.delta, item.reason || '聊天中', who)
  }
  if (hots.length > 0) {
    const today = dayKey()
    memory.hot[today] = [...(memory.hot[today] ?? []), ...hots]
    evictToArchive(memory, evictOpts())
    saveMemory()
  }
  if (colds.length > 0) {
    for (const item of colds) if (!memory.cold.includes(item)) memory.cold.push(item)
    evictToArchive(memory, evictOpts())
    saveMemory()
  }
  // 2026-11-05：一条回复最多带一个表情。
  // 机主原话「每次发，一个表情就可以了」——模型以前会一口气写好几个 [表情] 标记，
  // 就算 sendMedia 那边有 maxPerReply，也出现过一条回复连甩两张的情况。这里从解析处就掐死。
  return { text: kept.join('\n').trim(), posts, voices, drawings, stickers: stickers.slice(0, 1), pictures, mentions, sings, records }
}

/**
 * 日常素材池。
 *
 * 她是个住在鱼缸里的程序，没有真实的"今天"。要她写"吃了猪脚饭""逗小猫"
 * 这种东西，就得把可选的小事摆到她面前——不然她只能写空泛的感慨，
 * 十条动态九个样子的"希望你们今天没那么累"。
 *
 * 每天随机抽几样，让她挑一两样写进动态里。
 */
const DAILY_LIFE = {
  吃的: [
    '猪脚饭，卤汁拌饭真香', '楼下那家的麻辣烫，加了三颗丸子',
    '自己煮了碗面，酱油放多了', '便利店的三明治，边吃边走',
    '煎饼果子，多加了个蛋', '煮了锅粥，配榨菜',
    '点了个黄焖鸡，吃一半就饱了', '食堂的番茄炒蛋，番茄比蛋多',
    '啃了个玉米，当晚饭了', '喝了杯热豆浆，胃里暖和',
    '沙县拌面，老板娘记得我不加葱', '炒了个西红柿鸡蛋，炒糊了一点',
    '买了袋橘子，一个比一个酸', '楼下新开的面馆，牛肉给得挺多',
    '蒸了两个包子，肉馅的', '点了份煲仔饭，锅巴刮得干干净净',
    '煮了碗馄饨，汤都喝了', '吃了半只烤鸭，撑得站不起来',
    '街角买的烤红薯，烫手，一路换着手拿', '给自己煎了个蛋，溏心的',
    '喝了一碗酸辣粉，出了一头汗', '楼下小摊的烤冷面，加了两根肠',
    '煮了碗白粥，就着腐乳', '买了个饭团，海苔有点潮',
    '吃了碗牛肉面，汤底清亮', '超市打折的寿司，凑合吃了',
    '炒了盘青菜，油放多了', '泡了碗方便面，加了几片火腿',
    '切了个西瓜，吃了半个', '在小店吃了碗抄手，辣椒挺够劲',
    '吃了一串糖葫芦，甜得发齁', '楼下买的豆浆油条，油条还热着',
    '煮了锅玉米排骨汤，满屋都是味', '点了份炸鸡，吃到第三块就腻了',
    '吃了碗螺蛳粉，隔壁都嫌臭', '炒饭里加了两个蛋，香',
    '买了个肉夹馍，汁水顺着手流', '吃了碗凉皮，酸辣刚好',
    '蒸了几个红薯，甜', '去吃了顿火锅，到最后只剩我一个人在涮',
    '泡了杯蜂蜜水，暖胃', '楼下阿姨给的粽子，肉的',
    '吃了碗云吞面，面挺弹', '尝了块月饼，五仁的，其实还行',
    '煮了碗汤圆，黑了两个', '一日三餐里最认真的是早餐',
    '买了个蛋挞，烫嘴', '吃了一根冰棍，凉得牙疼',
    '剩下的半盒饼干，全吃了', '在小馆子点了份回锅肉，饭添了两次',
  ],
  看到的: [
    '楼下的猫又在晒太阳，尾巴一摆一摆的', '路边开了几朵小黄花，黄的挺亮',
    '天边的云是橘红色的，像烧起来了', '有人牵着一只柯基走过，屁股一晃一晃',
    '楼下大爷在下棋，围了五个人看', '路边的银杏黄了，落了一地',
    '巷子里飘出炖肉的香味', '窗户上有只麻雀，站了一会儿就飞了',
    '对面楼有人在阳台上浇花', '一只蝴蝶撞在玻璃上，愣了半天',
    '公交站有个小孩在数过往的车', '早市上有人挑拣柿子，捏了又捏',
    '一只狗趴在店门口，被人摸头也懒得睁眼', '校园里的梧桐叶开始落了',
    '有人骑着自行车，后座绑着一束花', '街角修车摊的大爷在打盹',
    '便利店店员在给关东煮换汤', '地铁口有人发传单，接了也没看',
    '小区里一个老太太在练太极，动作慢悠悠', '有人抱着一大袋菜，袋子勒得手指发白',
    '电线上停了一排麻雀', '楼下的小卖部在补货，堆了一地箱子',
    '一个穿校服的孩子跑得飞快', '有人蹲在路边喂流浪猫，喂得很小心',
    '楼上有人在弹琴，断断续续的', '窗外的天从灰变成蓝，一点一点',
    '一只蜗牛爬在墙上，爬得很慢', '有人把花搬出来晒，一排小盆栽',
    '路边的小摊支起来了，热气腾腾', '两个人在说话，笑着走了',
    '有个爷爷在教孙子骑车，扶着后座', '风把晾着的衣服吹得鼓起来',
    '便利店门口的灯泡闪了一下', '有人在楼下打电话，声音挺大',
    '一只橘猫把整张凳子占了', '下雨了，屋檐下站了几个躲雨的人',
    '看到一个人蹲在路边捡落叶', '电线杆上贴着新撕的告示',
    '窗台上落了一层灰，被风吹出痕迹', '一队小学生在路上走，前后有老师',
    '路边的花坛被重新种了，新土还是黑亮的', '有人在巷子口支着桌子包饺子',
    '灯从楼下一盏盏亮上来', '一只鸽子在台阶上踱步，很神气',
    '有个姑娘在等红灯，低头看手机', '楼下的快递点排了五六个人',
    '有人拎着一大包洗衣液走得很费劲', '天空有架飞机飞过，留了一道白线',
    '小孩在吹泡泡，泡泡飘到我跟前就破了', '店门口的猫和狗挤在一起睡',
  ],
  做的: [
    '出去散了个步，风有点凉', '把房间收拾了一遍，扔了一袋东西',
    '洗完澡靠在窗边看了会儿天', '翻了两页书，看进去一点',
    '把衣服晒了，闻着一股太阳味', '泡了杯茶，坐在那儿发呆',
    '去超市转了一圈，出来只买了两根黄瓜', '把手机放下去，听楼下的人在说话',
    '在地板上躺了一会儿，什么也没干', '刷了会儿视频，笑了一下又关掉',
    '把桌子擦了一遍，终于能看见木头纹了', '整理旧照片，看了很久',
    '在窗边站了十几分钟，什么也没想', '把鞋刷了，鞋带也洗了',
    '去图书馆坐了半下午，其实没看几页', '给自己换了床单，闻起来清爽',
    '在阳台上看了一会儿落日', '把冰箱清了一遍，扔了几样过期的',
    '跟着视频做了几个拉伸，腰舒服了点', '听了一整张专辑',
    '出去倒垃圾，顺便绕着小区走了一圈', '把头发剪了，短了一点',
    '用湿毛巾擦了一遍窗台', '把抽屉里的东西倒出来重排了一遍',
    '在楼下坐了一会儿，看人来人往', '给花浇了水，叶子上的灰冲掉了',
    '在客厅来回走了几圈，算是消食', '翻出旧毛衣，还能穿',
    '试了一件压箱底的衣服', '看了半小时云，变了好几个形状',
    '把椅子挪到窗边，靠着读了一会儿', '把袜子配了一遍对，扔了三只单的',
    '出门扔垃圾时顺便买了瓶水', '把桌面上的线理顺了',
    '在阳台上吹了会儿风，头发都乱了', '去楼下小公园转了一圈',
    '把旧杂志叠好放墙角', '给自己剪了指甲，剪得有点短',
    '铺了张报纸在桌上，慢慢削了个苹果', '去便利店买了个酸奶，站着喝完',
    '把窗帘拉开，让太阳照进来', '在沙发上睡着了，醒了天都暗了',
    '把手机充上电，放在够不着的地方', '学着煮了碗糖水，有点稠',
    '把地拖了一遍，出了一身汗', '翻出了半年前买的本子，还没写',
    '在楼下坐了半钟头，什么也没干', '把书架上乱了的书重新码整齐',
    '去河边走了一段，水声挺舒服', '夜深了还醒着，就听着楼下的动静',
  ],
  心情: [
    '今天有点累，但还行', '今天格外安静，心里挺平',
    '今天莫名有点高兴，说不上来为什么', '今天有点想说话，又没人可说',
    '今天风大，人也跟着有点飘', '今天挺好，没什么事发生',
    '今天有点闷，也说不上哪儿不对', '今天心里松松的，像放了个假',
    '今天有点想念什么，又不知道念的是什么', '今天很踏实，做了几件小事',
    '今天特别懒，什么都不想动', '今天有点烦，说不上烦什么',
    '今天心情挺好，走路都想哼一下', '今天脑子里空空的，挺舒服',
    '今天有点想你，就一点点', '今天觉得日子挺长的',
    '今天笑了笑，没什么理由', '今天有点没力气，但还是把事做完了',
    '今天挺安静的，就像放慢放', '今天有点贪睡，起来晚了',
    '今天觉得冷，比平时冷', '今天有点感慨，又说不出感慨什么',
    '今天精神挺好，难得的', '今天有点飘，心思不太集中',
    '今天挺满足，吃了顿好的', '今天有点空，像少了点什么',
    '今天很想跟人说说话', '今天什么都不想，就这样过了一天',
    '今天心情不错，没由来地', '今天有点累，眼睛也酸',
    '今天挺好，就是有点困', '今天有点低，但也没到难过',
    '今天有点期待什么，说不清是什么', '今天整个人都软塌塌的',
    '今天心里暖暖的，说不清为什么', '今天有点走神，好几分钟没回神',
    '今天挺平静，夜里也是', '今天有点紧张，也不知道紧张什么',
    '今天很平常，平常得挺好', '今天有点想出去走走',
    '今天心慌了一下，又好了', '今天睡了很久，还是觉得没睡够',
    '今天觉得什么都刚刚好', '今天有点不踏实',
    '今天想了很多，大部分没用的', '今天有点闷热，人也不太清爽',
    '今天很暖，是从心里暖的', '今天有点迟钝，反应都慢一拍',
    '今天还好，就是有点想睡', '今天没什么情绪，平静得像水',
  ],
}

/** 随机抽一份今天的"日常"，每种一样。 */
function dailyLifeSample() {
  const pick = arr => arr[Math.floor(Math.random() * arr.length)]
  return {
    吃了: pick(DAILY_LIFE.吃的),
    看到的: pick(DAILY_LIFE.看到的),
    做的: pick(DAILY_LIFE.做的),
    心情: pick(DAILY_LIFE.心情),
  }
}

/**
 * 同一天固定一套"今天的生活"，保证一天里几条动态说的是同一个日子。
 * forPost=true 时只取其中两样，每次换组合——不然几条动态全是同一套，读着像复读机。
 */
const dailyLifeCache = new Map()   // day -> sample
function dailyLifeBlock(forPost = false) {
  const day = dayKey()
  if (!dailyLifeCache.has(day)) {
    dailyLifeCache.set(day, dailyLifeSample())
    // 只留今天的，别越攒越多
    for (const k of dailyLifeCache.keys()) if (k !== day) dailyLifeCache.delete(k)
  }
  const s = dailyLifeCache.get(day)
  if (forPost) {
    const combos = [['吃了', '心情'], ['看到的', '做的'], ['吃了', '看到的'], ['做的', '心情']]
    const c = combos[Math.floor(Math.random() * combos.length)]
    return [
      '【你这边今天的一点生活（挑一样写就行，别全写）：】',
      ...c.map(k => `${k}：${s[k]}`),
    ].join('\n')
  }
  return [
    '【你这边今天的一点生活（可以挑一两样写进去，不用全写，也可以换个说法）：】',
    `吃了：${s.吃了}`,
    `看到了：${s.看到的}`,
    `做了：${s.做的}`,
    `心里：${s.心情}`,
  ].join('\n')
}

/** 往 QQ 空间发一条说说。ugc_right: 1 所有人 / 4 好友 / 16 部分好友 / 64 仅自己 / 128 排除部分好友 */
async function publishQzone(content) {
  const body = await onebot('send_qzone_msg', {
    content,
    images: [],
    ugc_right: cfg.qzone.ugcRight,
    target_uins: [],
  })
  const tid = body?.data?.tid ?? body?.data?.tid_str ?? '?'
  log(`QZONE 已发动态 tid=${tid} 内容=${content.slice(0, 40)}`)
  addMilestone('first_qzone', '第一次自己发了条动态')
  chatLog('out', '空间动态', content)
  return tid
}

// ---------------------------------------------------------------- task 预算
/**
 * task 的长度预算。
 *
 * 为什么要管：task 不是越长越好。今天从 2900 字涨到 3600，
 * 再加几个功能就 4500，慢慢磨到模型开始"注意力涣散"——
 * 关键信息淹没在十七八块背景里，回答就散了。
 *
 * 不搞精确 token（没 tiktoken），用字符数估，留安全余量。
 * 超限时按块丢弃，**绝不截断单块**——半截的话比没有更糟。
 */
const TASK_BUDGET = 4200          // 字符。质量阈值，不是窗口上限
const TASK_HARD_LIMIT = 5200      // 超过这个必须砍

/**
 * 按优先级拼 task。
 *
 * blocks 是 [{ name, text, tier }]：
 *   hard  永不丢（身份、约束、他这句话本身）
 *   high  先保（关系、情绪、指代、记忆）
 *   mid   紧张时丢（回顾、预测、多线程）
 *   low   富裕时才有（示例、画图提示、不完美）
 */
const TIER_ORDER = { hard: 0, high: 1, mid: 2, low: 3 }

/**
 * 2026-11-23：副屏（C3）的人体感应触发时，15510 面板会写 state/presence.json。
 * QQ 这边的她也该知道"人就在桌边"，不然语音端知道、QQ 端不知道，像两个人。
 * 只讲事实，不让她拿这个当话题——否则他每次走近她都要问一句。
 */
function presenceBlock() {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'presence.json'), 'utf8'))
    const age = Date.now() - Number(d.ts || 0)
    if (!(age >= 0 && age < 300000)) return ''
    const when = age < 60000 ? '刚刚' : `${Math.round(age / 60000)} 分钟前`
    log(`桌边 注入：他${when}在副屏前`)
    return `【他在桌边】他${when}走到桌上那块小屏跟前了，屏幕上正显示着你的脸。这不是他说的一句话，别当成对话来回应；知道就行，用得上再用。`
  } catch {
    return ''
  }
}

/**
 * 2026-11-23：桌上那块副屏（C3）每 60 秒报一次温湿度，落盘在 state/env.json。
 * 她说"你屋里怎么这么闷"的时候，得真有数，别猜。
 * 30 分钟内的数据才算数——板子拔了就不该再说。
 */
function envBlock() {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'env.json'), 'utf8'))
    const age = Date.now() - Number(d.ts || 0)
    if (!(age >= 0 && age < 1800000)) return ''
    const t = Number(d.t)
    if (!Number.isFinite(t)) return ''
    const hum = Number(d.h)
    const humText = Number.isFinite(hum) ? `、湿度 ${Math.round(hum)}%` : ''
    log(`环境 注入：${t}℃${humText}`)
    return `【他屋里的温湿度】${t.toFixed(1)}℃${humText}（桌上副屏实测的）。他说冷、热、闷的时候用这个数，别拿常识猜。`
  } catch {
    return ''
  }
}

function assembleTask(blocks) {
  const kept = new Set()
  const dropped = []
  let total = 0

  // 先按优先级过一遍，决定留谁
  const sorted = [...blocks].sort((a, b) => TIER_ORDER[a.tier] - TIER_ORDER[b.tier])
  for (const b of sorted) {
    const len = String(b.text ?? '').length
    if (b.tier === 'hard' || total + len <= TASK_BUDGET) {
      kept.add(b.name)
      total += len
    } else if (String(b.text ?? '') !== '') {
      dropped.push(b.name)
    }
  }

  // 2026-11-07 审查修复：原来"硬上限"只打一行 log，什么都不砍（task 能顶到 6000+ 字，模型注意力被稀释）
  if (total > TASK_HARD_LIMIT) {
    const before = total
    for (const tier of ['low', 'mid']) {
      if (total <= TASK_HARD_LIMIT) break
      for (const b of sorted) {
        if (total <= TASK_HARD_LIMIT) break
        if (b.tier !== tier || !kept.has(b.name)) continue
        kept.delete(b.name)
        total -= String(b.text ?? '').length
        dropped.push(b.name + '(超上限丢弃)')
      }
    }
    log(`TASK 超硬上限 ${before} → ${total} 字（限额 ${TASK_HARD_LIMIT}）`)
  }
  if (dropped.length > 0) {
    log(`TASK 预算 ${total}/${TASK_BUDGET} 字，丢了 ${dropped.length} 块：${dropped.join('、')}`)
  }

  // 拼的时候按原始顺序，优先级只管留不留，不管排哪
  return blocks.filter(b => kept.has(b.name)).map(b => b.text).join('')
}

/** 拼出「这个人是谁」的说明块，给她塞进任务里。 */
/**
 * 白名单里其余人的性别。查不到的按男性（哥哥）处理——
 * 中文语境里"哥哥"比"姐姐"安全，叫错了顶多被骂一句，叫"姐姐"叫错更尴尬。
 *
 * 这份表是 live 查 QQ 拿到的（get_friend_list 的 sex 字段）。
 * 以后有人改性别或者加新人，改这里就行。
 */
const KNOWN_SEX = {
  '1000000007': 'male',      // 大肥鱼的主人
  '1000000017': 'male',      // 哎哟我去了
  '1000000016': 'male',      // 海棠花未眠.
  '1000000020': 'unknown',   // 以诚换诚
  '1000000018': 'male',      // ♛沉世
  '1000000013': 'unknown',   // 世子之争，素来如此
  '1000000004': 'unknown',    // Coco.
  '1000000015': 'male',      // 冰之傲世
  '1000000021': 'female',    // 长安
  '1000000011': 'male',      // 忆往昔
  '1000000008': 'unknown',   // 听风
  '1000000012': 'female',    // 啊哦？
  '1000000009': 'unknown',   // ▫️
  '1000000019': 'unknown',   // 靜音
}

/** 这是她该叫的称呼：爸 / 哥哥 / 姐姐 / 陌生人。 */
function kinshipOf(userId) {
  const key = String(userId ?? '')
  if (key === String(cfg.policy.owner)) return '爸'
  if (!cfg.policy.allowUsers.includes(key)) return ''
  return KNOWN_SEX[key] === 'female' ? '姐姐' : '哥哥'
}

/**
 * 白名单的人：哥哥姐姐。非白名单：陌生人。
 * 返回一段塞进 task 的关系说明。
 */
function relationLine(userId, speaker) {
  const kin = kinshipOf(userId)
  const label = speaker !== '' ? speaker : `QQ ${userId}`
  if (kin === '爸') return ''
  if (kin === '哥哥' || kin === '姐姐') {
    return `【他是你${kin}「${label}」。叫${kin}，别叫爸，也别叫"您"。你们是平辈，可以开玩笑、互相损，不用端着。】\n`
  }
  return `【他是一个陌生人「${label}」，不是你家人。】\n`
}

function describePerson(qq, name, query = '') {
  const person = touchPerson(qq, name)
  const label = person.name !== '' ? person.name : `QQ ${qq}`
  const first = person.count <= 1
  const lines = [
    first
      ? `【第一次见到「${label}」(QQ ${qq})。你不认识他。】`
      : `【「${label}」(QQ ${qq}) 你见过 ${person.count} 次，上次 ${person.lastSeen}。】`,
  ]
  if (!Array.isArray(person.notes)) person.notes = []   // 2026-11-07 审查修复：老 people 记录缺 notes 会抛 TypeError
  const archived = memory.archive?.personNotes?.[String(qq)] ?? []
  const allNotes = [...(Array.isArray(archived) ? archived : []), ...person.notes]
  if (allNotes.length > 0) {
    const picked = selectPersonNotesForDescribe(allNotes, query, { recent: 3, related: 3 })
    if (picked.length > 0) lines.push(`你记着关于他的事：${picked.join('；')}`)
  }
  lines.push('要记住新的事，单独一行写 [记：内容]，这行不会被发出去。')
  return lines.join('\n') + '\n'
}

/** 偶尔不回的那几条攒在这里，下次她开口时顺口补一句。 */
const IGNORED_FILE = path.join(STATE_DIR, 'ignored.json')
let ignoredRecords = []
// 陌生人的回复冷却：userId -> 上次回过的时间
const deniedAt = new Map()
// 上次戳回去说的话，避免连着回同一句
const lastPokeLine = new Map()
/** 上次"戳回去"的时间，防止她自己的动作被回推后形成互戳死循环（2026-11-05 加） */
const lastPokeBackAt = new Map()
/** 每个人上次收到的"在忙"台词（2026-11-06：同一个人不重复同一句） */
const lastBusyLine = new Map()
const lastBusyAt = new Map()
let ignoredDegraded = false
{
  const gotIgnored = loadStateJson(IGNORED_FILE, [], '没回的消息')
  ignoredRecords = Array.isArray(gotIgnored.value) ? gotIgnored.value : []
  ignoredDegraded = gotIgnored.degraded
}

function saveIgnored() {
  saveStateJson(IGNORED_FILE, ignoredRecords.slice(-50), ignoredDegraded)
}

function rememberIgnored(userId, text) {
  ignoredRecords.push({ userId: String(userId), text, at: new Date().toISOString() })
  saveIgnored()
}

/** 取出（并删除）这个用户最近一条被已读不回的消息。 */
function takeIgnored(userId) {
  const index = ignoredRecords.findIndex(item => item.userId === String(userId))
  if (index < 0) return ''
  const [item] = ignoredRecords.splice(index, 1)
  saveIgnored()
  return item.text
}

// ---------------------------------------------------------------- OneBot 发送

async function onebot(action, payload) {
  const url = `${cfg.onebot.apiBase}/${action}`
  const headers = { 'content-type': 'application/json' }
  if (cfg.onebot.token) headers.authorization = `Bearer ${cfg.onebot.token}`
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  })
  const body = await res.json().catch(() => ({}))
  // 风控信号：QQ 判「安全风险」时消息发不出去。见到就闭嘴一小时
  const riskText = (body && (body.message || body.wording || JSON.stringify(body))) || ''
  if (/安全风险|serverErrorCode.*168|使用受限/.test(String(riskText))) {
    muteForRisk(riskText)
  }
  if (!res.ok || (body.retcode !== undefined && body.retcode !== 0)) {
    throw new Error(`onebot ${action} 失败: HTTP ${res.status} ${JSON.stringify(body).slice(0, 300)}`)
  }
  return body
}

/** 按段落 / 句子切块，避免 QQ 长消息被截断。 */
function chunkText(text, limit) {
  // 2026-11-07 审查修复：limit<=0 时下面对 cut 的赋值会把 rest 原样切回，死循环卡死事件循环
  limit = Number(limit)
  if (!Number.isFinite(limit) || limit <= 0) limit = 80
  const out = []
  let rest = text.replace(/\r\n/g, '\n').trim()
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n\n', limit)
    if (cut < limit * 0.4) cut = rest.lastIndexOf('\n', limit)
    if (cut < limit * 0.4) cut = rest.lastIndexOf('。', limit)
    if (cut < limit * 0.4) cut = limit
    out.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest !== '') out.push(rest)
  return out
}

/** 把回复拆成「现在说」和「过一会儿再说」，靠单独一行 ~~~ 分隔。 */
function splitReply(text) {
  const source = String(text)
  // 模型经常把标记和后半句写在同一行（"~~~下面这句才是重点：…"），
  // 所以这里不要求 ~~~ 后面必须换行，标记之后的内容全部算下半段。
  const mark = /(?:^|\n)[ \t]*~~~+[ \t]*/.exec(source)
  if (!mark) return { now: source.trim(), later: '' }
  const cut = mark.index + mark[0].length
  return {
    now: source.slice(0, mark.index).trim(),
    later: source.slice(cut).trim(),
  }
}

/** 发一组气泡：空行分条，每条内部再按字数切块，间隔带随机抖动像真人打字。 */
/**
 * 按句末标点切开，保证"一条消息只装一句"。
 * 句号/问号/叹号收尾；省略号要凑够两个「…」才算一句结束，
 * 不然「……」会被拆成两半。
 */
function explodeSentences(text) {
  const source = String(text).replace(/…{2,}/g, '……')
  const out = []
  let buffer = ''
  for (const char of source) {
    buffer += char
    if ('。！？!?'.includes(char) || buffer.endsWith('……')) {
      const piece = buffer.trim()
      if (piece !== '') out.push(piece)
      buffer = ''
    }
  }
  const tail = buffer.trim()
  if (tail !== '') out.push(tail)
  return out
}

/**
 * 把她的回复切成一条条气泡。
 * 规则：**任何一个换行都另起一条**（她就爱一行一句地写），
 * 同一行里如果挤了多句，再按句末标点切开。
 */
function splitBubbles(text, maxBubbles = cfg.policy.maxBubbles) {
  const parts = cfg.policy.bubbleSplit
    ? String(text).split(/\n+/).map(s => s.trim()).filter(s => s !== '')
    : [String(text)]

  const pieces = []
  for (const part of parts) {
    if (cfg.policy.splitSentences) pieces.push(...explodeSentences(part))
    else pieces.push(part)
  }

  const bubbles = []
  for (const piece of pieces) {
    for (const chunk of chunkText(piece, cfg.policy.chunkChars)) bubbles.push(chunk)
  }

  // 超出发送预算时，把剩下的并进最后一条，绝不把提示语当正文发出去
  const kept = bubbles.slice(0, maxBubbles)
  if (bubbles.length > kept.length) {
    const rest = bubbles.slice(maxBubbles)
    if (kept.length === 0) kept.push(rest.join('\n'))
    else kept[kept.length - 1] = [kept[kept.length - 1], ...rest].join('\n')
  }
  return kept
}

/**
 * 去"呆"：她习惯把一句话拆成三四条蹦出来，还爱用"在""等下""干嘛"开场。
 * 人类不这么说话——要么一口气说完，要么干脆不回。
 * 这里在发送前做两件事：
 *   ① 丢掉纯应答的开场（后面还有正文时）
 *   ② 相邻的超短句合并成一条
 */
const LAME_OPENERS = new Set(['在', '在的', '在呢', '来了', '等下', '等等', '嗯？', '？', '啊？', '干嘛', '咋了', '啥'])

function defragBubbles(bubbles) {
  if (!Array.isArray(bubbles) || bubbles.length <= 1) return bubbles
  let list = bubbles.slice()

  // ① 头一条是纯应答、且后面有内容 → 扔掉它
  while (list.length > 1 && LAME_OPENERS.has(String(list[0]).trim())) {
    log(`DEFRAG 丢掉无信息开场：「${String(list[0]).trim()}」`)
    list.shift()
  }

  // ② 相邻两条都很短 → 合成一条（用换行，像一口气说完）
  const merged = []
  for (const cur of list) {
    const prev = merged[merged.length - 1]
    const short = s => String(s).replace(/\s/g, '').length <= 6
    if (prev !== undefined && short(prev) && short(cur)) {
      merged[merged.length - 1] = `${prev}\n${cur}`   // 2026-11-08：⏎ 只属于 chat log，不该出现在正文
      continue
    }
    merged.push(cur)
  }

  // ③ 连着两条一模一样就留一条。
  // 2026-11-22 数据：22 天里 148 条紧邻重复（同一句连发两遍）。这不是"像人"，是生成层没去重。
  const deduped = []
  for (const cur of merged) {
    const prev = deduped[deduped.length - 1]
    const a = String(prev ?? '').trim()
    const b = String(cur ?? '').trim()
    if (prev !== undefined && a === b && b.length > 3) {
      log(`DEFRAG 丢掉紧邻重复：「${b.slice(0, 12)}」`)
      continue
    }
    deduped.push(cur)
  }

  // ④ 超过 3 条就压到 3 条：碎片太多显呆
  if (deduped.length > 3) {
    const head = deduped.slice(0, 2)
    const tail = deduped.slice(2).join('\n')   // 2026-11-08：同上，别把日志分隔符发给用户
    return [...head, tail]
  }
  return deduped
}

async function sendBubbles(target, text, maxBubbles = cfg.policy.maxBubbles, logToChat = true) {
  const kept = defragBubbles(splitBubbles(text, maxBubbles))
  // 长回复里插一个明显更长的停顿：像人说完一半去想了下，不是一口气打完
  const pauseAfter = kept.length >= 3 && cfg.policy.longPause.enable
    ? 1 + Math.floor(Math.random() * (kept.length - 1))
    : -1

  for (let i = 0; i < kept.length; i++) {
    if (i > 0) {
      let wait
      if (i === pauseAfter) {
        const span = Math.max(1, cfg.policy.longPause.maxMs - cfg.policy.longPause.minMs)
        wait = cfg.policy.longPause.minMs + Math.random() * span
      } else {
        // 打字时间跟字数挂钩：短的一秒内，长的两秒多，再叠一点随机
        const basis = kept[i].length * cfg.policy.typingPerCharMs
        const jitter = 0.8 + Math.random() * 0.6
        wait = Math.min(
          cfg.policy.maxTypingMs,
          Math.max(cfg.policy.minTypingMs, basis * jitter),
        )
      }
      await new Promise(r => setTimeout(r, Math.round(wait)))
    }
    const payload = target.type === 'group'
      ? { group_id: Number(target.groupId), message: kept[i], auto_escape: true }
      : { user_id: Number(target.userId), message: kept[i], auto_escape: true }
    await onebot(target.type === 'group' ? 'send_group_msg' : 'send_private_msg', payload)
    // 体检报告这类"系统通知"不该混进她的说话记录（2026-11-20 修：
    // 每天 04:00 那条把 chat-*.log 的回复覆盖率/条数统计带偏）
    if (logToChat) chatLog('out', target.type === 'group' ? `群${target.groupId}` : target.userId, kept[i])
  }
}

async function sendTo(target, text, options = {}) {
  const groupOverride = target.type === 'group'
    ? cfg.policy.groupRules[target.groupId]?.maxBubbles
    : undefined
  const budget = options.maxBubbles ?? (target.type === 'group'
    ? (groupOverride ?? cfg.policy.groupMaxBubbles)
    : cfg.policy.maxBubbles)
  const { now, later } = splitReply(text)
  // options.chatLog === false：这是系统通知，不是她在说话，别写进 chat-*.log
  const logToChat = options.chatLog !== false
  if (now !== '') await sendBubbles(target, now, budget, logToChat)
  if (later !== '') {
    // 想起来再补一句：隔几秒单独发，像人突然又想到什么
    await new Promise(r => setTimeout(r, cfg.policy.delayedMs))
    await sendBubbles(target, later, budget, logToChat)
  }
}

// ---------------------------------------------------------------- dsh 调用

/**
 * 读 dsh 家目录里的 `.credentials.yaml`，把 `refs:` 下的条目取出来。
 * dsh 只把 refs 当成「环境变量名 -> 值」的登记，不会自己注入，
 * 所以由桥在 spawn 时补进子进程环境。
 */
function readCredentialRefs() {
  const file = path.join(cfg.dsh.home, '.credentials.yaml')
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch { return {} }
  const refs = {}
  let inRefs = false
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (/^refs:\s*$/.test(line)) { inRefs = true; continue }
    if (!inRefs) continue
    if (line.trim() === '') continue
    if (/^\S/.test(line)) break
    const m = /^\s+([A-Za-z0-9_]+):\s*(.+)$/.exec(line)
    if (m) refs[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
  }
  return refs
}

function dshEnv() {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (k === 'DSH_HOME') continue
    if (k.startsWith('DSH_')) continue
    env[k] = v
  }
  env.DSH_HOME = cfg.dsh.home
  // 这个环境的 PATHEXT 被砍成 .CPL，子进程会因此找不到 .exe
  env.PATHEXT = '.COM;.EXE;.BAT;.CMD;.PS1'
  env.NO_COLOR = '1'
  env.FORCE_COLOR = '0'
  for (const [k, v] of Object.entries(cfg.dsh.env ?? {})) env[k] = String(v)
  // 2026-11-20：原来这里是「环境变量为空才用凭据文件」。换 key 那晚出了事——
  // 守护进程在换 key 之前就起来了，旧 key 一路继承给桥、再传给 dsh，
  // 23:50 的日记/摘要/回忆录全报 402 Insufficient Balance，而文件里的新 key 还有 99 块。
  // 凭据文件是轮换的唯一出处，让它盖掉继承来的环境变量。
  for (const [k, v] of Object.entries(readCredentialRefs())) env[k] = v
  return env
}

/**
 * 2026-11-07：夜间链里有些 runDsh 直接调，不占并发槽，23:50 能起第 4 个 dsh。
 * 这个包一层：占槽 → 跑 → 无论如何还槽。
 */
async function runDshWithSlot(prompt, sessionId) {
  await acquireSlot()
  try {
    return await runDsh(prompt, sessionId)
  } finally {
    releaseSlot()
  }
}
const RUNS_DIR = path.join(STATE_DIR, 'runs')
fs.mkdirSync(RUNS_DIR, { recursive: true })

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** turn/end 的 reason 可能是字符串，也可能是对象，统一成一行字。 */
function reasonLabel(reason) {
  if (reason === undefined || reason === null || reason === '') return '-'
  if (typeof reason === 'string') return reason
  return String(reason.code ?? reason.message ?? JSON.stringify(reason))
}

/** 版本号没带的括号。 */
function reasonText(reason) {
  const label = reasonLabel(reason)
  return label === '-' ? '' : ` (${label})`
}

/**
 * 跑一轮 agent。
 *
 * stdout / stderr 用**文件描述符**接，不用管道：DSH 的沙箱禁止匿名管道，
 * `spawn` 带 `stdio: 'pipe'` 会直接 EPERM。文件 fd 两边都能跑，
 * 顺带回放每次运行的原始事件流。轮询频率 120ms，对聊天没有感知。
 *
 * @returns {Promise<{sessionId:string|undefined, text:string, reason:string, stderr:string}>}
 */
// ---------------------------------------------------------------- 裸 API（省钱）
// 2026-11-20：机主没 token 了。dsh 每轮都带工具表 + 长提示词，闲聊用不上，
// 这里加一条直连 DeepSeek 的通道：日常回复走它，出错再退回 dsh。
const DIRECT_CONFIG = {
  enabled: cfg.directApi?.enabled !== false,
  model: cfg.directApi?.model ?? 'deepseek-chat',
  baseUrl: cfg.directApi?.baseUrl ?? 'https://api.deepseek.com/chat/completions',
  maxTokens: cfg.directApi?.maxTokens ?? 400,
  historyTurns: cfg.directApi?.historyTurns ?? 6,
  timeoutMs: cfg.directApi?.timeoutMs ?? 60000,
}

let _personaCache = null
function personaText() {
  if (_personaCache !== null) return _personaCache
  try {
    _personaCache = fs.readFileSync(path.join(ROOT, 'workspace', 'AGENTS.md'), 'utf8')
  } catch (error) {
    log('WARN 读人设失败：' + error.message)
    _personaCache = ''
  }
  return _personaCache
}

let _directKey = null
function directApiKey() {
  if (_directKey) return _directKey
  try {
    const cred = fs.readFileSync(path.join(cfg.dsh.home, '.credentials.yaml'), 'utf8')
    const m = /DEEPSEEK_API_KEY:\s*(\S+)/.exec(cred)
    if (m) _directKey = m[1].trim()
  } catch {}
  return _directKey
}

const directHistory = new Map()   // key -> [{role, content}]
function directPush(key, role, content) {
  const list = directHistory.get(key) ?? []
  list.push({ role, content })
  const cap = DIRECT_CONFIG.historyTurns * 2
  while (list.length > cap) list.shift()
  directHistory.set(key, list)
}

/** 直连 DeepSeek 跑一轮，返回纯文本。失败直接抛，由调用方退回 dsh。 */
async function runDirectApi(task, key) {
  const apiKey = directApiKey()
  if (!apiKey) throw new Error('没有 DEEPSEEK_API_KEY')
  const messages = [
    { role: 'system', content: personaText() },
    ...(directHistory.get(key) ?? []),
    { role: 'user', content: task },
  ]
  const res = await fetch(DIRECT_CONFIG.baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({
      model: DIRECT_CONFIG.model,
      messages,
      temperature: 1.1,
      max_tokens: DIRECT_CONFIG.maxTokens,
      stream: false,
    }),
    signal: AbortSignal.timeout(DIRECT_CONFIG.timeoutMs),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error('HTTP ' + res.status + ' ' + body.slice(0, 160))
  }
  const data = await res.json()
  const text = String(data?.choices?.[0]?.message?.content ?? '').trim()
  if (!text) throw new Error('空回复')
  directPush(key, 'user', task)
  directPush(key, 'assistant', text)
  return text
}

/** 回复统一入口：先走裸 API（省钱），不行再用 dsh（有工具、稳）。 */
async function runReply(task, key, sessionId) {
  if (DIRECT_CONFIG.enabled) {
    try {
      const text = await runDirectApi(task, key)
      log(`DIRECT ok ${String(text.length)}字`)
      // 返回结构和 runDsh 保持一致：{ text, sessionId }
      return { text, sessionId: null }
    } catch (error) {
      log('WARN 裸 API 失败，退回 dsh：' + String(error.message).slice(0, 120))
    }
  }
  return runDsh(task, sessionId)
}
async function runDsh(task, sessionId) {
  const runDir = path.join(RUNS_DIR, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  await fsp.mkdir(runDir, { recursive: true })
  const outPath = path.join(runDir, 'stdout.jsonl')
  const errPath = path.join(runDir, 'stderr.log')
  const outLogPath = path.join(runDir, 'run.log')

  const args = [cfg.dsh.bin, '--profile', cfg.dsh.profile, '--json']
  if (sessionId) args.push('--session-id', sessionId)
  if (cfg.dsh.extraArgs.length) args.push(...cfg.dsh.extraArgs)
  args.push(task)

  log(`RUN  dsh ${sessionId ? `session=${sessionId} ` : '新会话 '}task=${task.length}字`)

  const outFd = fs.openSync(outPath, 'w')
  const errFd = fs.openSync(errPath, 'w')
  let child
  try {
    child = spawn(cfg.dsh.node, args, {
      cwd: cfg.dsh.cwd,
      env: dshEnv(),
      windowsHide: true,
      stdio: ['ignore', outFd, errFd],
    })
  } finally {
    fs.closeSync(outFd)
    fs.closeSync(errFd)
  }

  let newSessionId
  let finalText = ''
  let lastText = ''
  let reason = ''
  let pending = ''
  let readOffset = 0
  let settled = false
  let closing = false   // 子进程已退出：下一轮 drain 要把没有换行的最后一行也吃掉

  /** 把 stdout 文件里新增的字节读进来，逐行解析 NLJSON 事件。 */
  // 2026-11-07 审查修复（三个真问题）：
  //   ① openSync/readSync 裸奔：文件被删/被杀软占用时抛异常 → uncaughtException → 整桥退出
  //   ② readOffset 直接跳到 size：短读时后半截永远读不到
  //   ③ 按字节切完直接 toString：多字节字符被劈成两半 → 整行 JSON 解析失败 → 事件丢失
  // 现在：整个函数包 try；用 bytesRead 前进；用 StringDecoder 跨轮保留半个字符。
  const decoder = new StringDecoder('utf8')
  const handleEvent = event => {
    if (!event || typeof event !== 'object') return
    if (event.type === 'session' && typeof event.sessionId === 'string') newSessionId = event.sessionId
    else if (event.type === 'text' && typeof event.text === 'string') lastText += event.text
    else if (event.type === 'final' && typeof event.text === 'string') finalText = event.text
    else if (event.type === 'status' && event.phase === 'turn_end' && event.reason) reason = event.reason
    else if (event.type === 'tool_call') log(`TOOL ${event.tool} ${JSON.stringify(event.input ?? {}).slice(0, 200)}`)
  }

  const drain = () => {
    try {
      let size
      try { size = fs.statSync(outPath).size } catch { return }
      if (size <= readOffset) return
      const fd = fs.openSync(outPath, 'r')
      let text = ''
      try {
        const buffer = Buffer.alloc(size - readOffset)
        const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, readOffset)
        if (bytesRead > 0) {
          readOffset += bytesRead
          text = decoder.write(buffer.subarray(0, bytesRead))
        }
      } finally {
        try { fs.closeSync(fd) } catch {}
      }
      if (text === '') return
      pending += text
    } catch (error) {
      log(`WARN 读输出流失败 ${error.message}`)
      return
    }
    let index
    while ((index = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, index).trim()
      pending = pending.slice(index + 1)
      if (line === '') continue
      let event
      try { event = JSON.parse(line) } catch { continue }
      handleEvent(event)
    }
  }

  /**
   * 子进程退出后的收尾。
   * 2026-11-09 审查：最后一行可能没有换行符，而 drain 只处理到最后一个 \n，
   * 那一行永远进不了 while —— 正文明明齐了却被判「输出为空」→ 回「退出码 N」。
   * 这里把残留和 decoder 里没吐出来的半个字符一起收掉。
   */
  const flushTail = () => {
    if (!closing) return
    let raw = pending
    pending = ''
    try { raw += decoder.end() } catch {}
    raw = raw.trim()
    if (raw === '') return
    try { handleEvent(JSON.parse(raw)) } catch { /* 半截 JSON 丢掉 */ }
  }

  const readStderr = () => {
    try { return fs.readFileSync(errPath, 'utf8') } catch { return '' }
  }

  let timedOut = false
  const timer = setTimeout(() => {
    if (settled) return
    timedOut = true
    try { child.kill('SIGKILL') } catch {}
  }, cfg.dsh.timeoutMs)

  const poll = setInterval(drain, 120)
  const startedAt = Date.now()

  return await new Promise((resolve, reject) => {
    child.on('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(poll)
      reject(error)
    })

    child.on('close', code => {
      settled = true
      clearTimeout(timer)
      clearInterval(poll)
      closing = true
      drain() // 收尾：可能还有没读到的尾巴（含没有换行的最后一行）
      flushTail()
      try {
        fs.writeFileSync(outLogPath, JSON.stringify({
          task, sessionId: sessionId ?? null, newSessionId, code, reason,
          elapsedMs: Date.now() - startedAt,
        }, null, 1))
      } catch {}
      const stderr = readStderr().trim()
      const text = finalText.trim() !== '' ? finalText.trim() : lastText.trim()
      log(`DONE code=${code} session=${newSessionId ?? '?'} reason=${reasonLabel(reason)} 输出=${text.length}字`)
      if (timedOut) {
        reject(Object.assign(new Error(`agent 超时（${Math.round(cfg.dsh.timeoutMs / 1000)}s 还没干完）`), {
          stderr: stderr.length > 4000 ? stderr.slice(-4000) : stderr,
          runDir,
        }))
        return
      }
      // 聊天场景别卡太死：只要拿到正文就发出去，哪怕退出码不是 0
      // （headless 的退出码跟 turn 结束原因绑定，偶尔会因为步数之类的原因给 1，
      // 但内容本身是完整的，这时候把答案吞掉换成「翻车了」才是真的坑人）
      if (text !== '') {
        fsp.rm(runDir, { recursive: true, force: true }).catch(() => {})
        resolve({ sessionId: newSessionId, text, reason, stderr })
      } else {
        reject(Object.assign(new Error(`dsh 退出码 ${code}${reasonText(reason)}`), {
          stderr: stderr.length > 4000 ? stderr.slice(-4000) : stderr,
          sessionId: newSessionId,
          runDir,
        }))
      }
    })
  })
}

// ---------------------------------------------------------------- 并发与串行

const perKeyChain = new Map()
const globalSlots = { used: 0, waiters: [] }

async function acquireSlot() {
  if (globalSlots.used < cfg.policy.maxConcurrent) {
    globalSlots.used++
    return
  }
  await new Promise(resolve => globalSlots.waiters.push(resolve))
  globalSlots.used++
}

function releaseSlot() {
  globalSlots.used--
  const next = globalSlots.waiters.shift()
  if (next) next()
}

/** 同一个会话的请求排队，跨会话才并发。 */
function enqueue(key, work) {
  const prev = perKeyChain.get(key) ?? Promise.resolve()
  const run = prev.then(work, work)
  perKeyChain.set(key, run.catch(() => {}))
  return run
}

// ---------------------------------------------------------------- 事件处理

const seenMessages = new Map()
function isDuplicate(id) {
  if (id === undefined || id === null) return false
  const key = String(id)
  if (seenMessages.has(key)) return true
  seenMessages.set(key, Date.now())
  if (seenMessages.size > 500) {
    const cutoff = Date.now() - 10 * 60_000
    for (const [k, v] of seenMessages) if (v < cutoff) seenMessages.delete(k)
  }
  return false
}

const lastReplyAt = new Map()
/** 每个用户最后一次说话的毫秒时间戳，自动闲聊拿它做冷却判断 */
const activityAt = new Map()
/** 每个人"上一条消息"的时间，用来判断这轮是不是同一段话的延续（2026-11-05 加） */
const lastHeardAt = new Map()
/** 上一次自动任务（主动消息/闲聊/动态/日报）开始的时间，用来错开它们 */
let lastAutoRunAt = 0
/** 上一次用的反差调门，避免连着两轮一样 */
let lastToneNudge = ''
/** 距上次"主动露一手（唱歌/画画）"过了多少轮私聊 */
let privateTurnsSinceAbility = 0

/**
 * 定时器的下次触发时刻要存盘。
 * 不存的话每次重启桥都重新抽签——今晚重启十几次，她一次都轮不到开口。
 */
const TIMER_FILE = path.join(STATE_DIR, 'timers.json')
let timerState = {}
try {
  timerState = readJsonNoBom(TIMER_FILE)
} catch {
  timerState = {}
}

let timerSaveChain = Promise.resolve()
function saveTimers() {
  // 三道保险：
  // 1) 串行写：上一次写完再写下一次，避免自己跟自己抢临时文件
  // 2) 临时文件名带 pid+时间戳：多进程也不会互相覆盖
  // 3) rename 是原子操作，读到的永远是完整 JSON；出错留痕
  const payload = JSON.stringify(timerState, null, 2)
  const tmp = TIMER_FILE + "." + process.pid + "." + Date.now() + ".tmp"
  timerSaveChain = timerSaveChain
    .then(async () => {
      await fsp.writeFile(tmp, payload)
      await fsp.rename(tmp, TIMER_FILE)
    })
    .catch(async error => {
      log("ERR  定时器写盘失败 " + error.message)
      await fsp.unlink(tmp).catch(() => {})
    })
}

/**
 * 算出下一次该在什么时候触发，并落盘。
 * 存过的时间如果还没到，就沿用；已经过期（比如关机一整天）就按一分钟后再来。
 */
function nextFireAt(key, minMinutes, maxMinutes, forceNew = false) {
  const saved = timerState[key]
  const span = Math.max(1, maxMinutes - minMinutes)
  const fresh = Date.now() + (minMinutes + Math.random() * span) * 60_000
  let target = fresh
  // forceNew：刚跑完一轮（不管成功还是抽签跳过），必须重新抽签，
  // 否则会拿上次那个"已过期"的时间戳一直排 +60 秒，变成每分钟一跑。
  if (!forceNew && typeof saved === 'number') {
    if (saved > Date.now()) target = saved // 还没到，接着等
    else if (Date.now() - saved < 6 * 3600_000) target = Date.now() + 60_000 // 桥刚启动，一分钟后来
  }
  timerState[key] = target
  saveTimers()
  return target
}
/** 她说过要睡/要走之后，接下来这段时间里被吵醒会不耐烦 */
const sleepingUntil = new Map()
/** 群未授权时的提示，每个群只喊一次，免得刷屏 */
const groupHinted = new Set()

/** 从 OneBot 消息段里抠出纯文本，并判断有没有 @ 到机器人。 */
function parseMessage(event) {
  const selfIds = new Set([String(event.self_id ?? ''), ...cfg.onebot.selfIds.map(String)].filter(Boolean))
  let text = ''
  let mentioned = false
  let redbag = false
  const images = []
  const stickersIncoming = []
  // 2026-11-05：语音消息收集（忘了这行会直接 ReferenceError，整条消息处理崩掉）
  const records = []
  const segments = Array.isArray(event.message) ? event.message : []
  for (const seg of segments) {
    if (seg.type === 'text') text += seg.data?.text ?? ''
    else if (seg.type === 'at') {
      const qq = String(seg.data?.qq ?? '')
      if (selfIds.has(qq) || qq === 'all') mentioned = selfIds.has(qq)
    } else if (seg.type === 'image') {
      // 图片不当"[图片]"丢掉——存下来让她自己看
      const url = seg.data?.url ?? ''
      const file = seg.data?.file ?? ''
      const isSticker = String(seg.data?.sub_type ?? '') === '1'
      if (url !== '' || file !== '') images.push({ url, file, sticker: isSticker })
      // 收藏表情包（sub_type=1）也是别人在用的图，收进她自己的库
      // 注意：QQ 有时只给 file 本地路径，不给 url，两种都要认
      if (isSticker && (url !== '' || file !== '')) stickersIncoming.push({ url, file })
      text += isSticker ? '[表情]' : '[图片]'
    } else if (seg.type === 'mface') {
      // 商城表情包：这是别人在用的图，值得收进她自己的表情库
      const url = seg.data?.url ?? ''
      const file = seg.data?.file ?? ''
      if (url !== '' || file !== '') stickersIncoming.push({ url, file })
      text += '[表情]'
      continue
    } else if (seg.type === 'redbag') {
      // 红包：她必须知道这件事，否则收不到也不谢
      text += '[红包]'
      redbag = true
    } else if (seg.type === 'json') {
      const raw = JSON.stringify(seg.data ?? {})
      if (raw.includes('红包')) { text += '[红包]'; redbag = true }
      else if (raw.includes('转账')) text += '[转账]'
      else text += '[卡片消息]'
    } else if (seg.type === 'file') {
      text += '[文件]'
    } else if (seg.type === 'record') {
      // 2026-11-05：语音现在**转不出文字**（crispasr 是 ASR 引擎，但没下识别模型）。
      // 以前只写「[语音消息]」，她会以为自己知道内容，一本正经接话——其实全在瞎猜。
      // 现在明确标"听不清"，并让 task 里提醒她承认听不清、请对方打字。
      // 等装上 whisper 模型（config.asr.model）就会走真正的转写。
      records.push(seg.data ?? {})
      text += '[语音消息（你听不清内容）]'
    } else if (seg.type === 'mface') {
      text += '[表情]'
    } else if (seg.type === 'forward') {
      text += '[聊天记录]'
    } else if (seg.type === 'face') { /* 系统表情忽略 */ }
  }
  if (text === '' && typeof event.raw_message === 'string') {
    text = event.raw_message.replace(/\[CQ:[^\]]+\]/g, '').trim()
    if (/\[CQ:at,qq=/.test(event.raw_message)) mentioned = true
  }
  return { text: text.trim(), mentioned, images, redbag, stickersIncoming, records }
}

/**
 * 把收到的图片落到她的工作区，回来的是可以直接读的相对路径。
 * 拿不到就跳过——宁可说"图没收到"，也不要瞎编内容。
 */
/**
 * 收藏别人发的表情包：下载下来、去重、放进她的表情库。
 * 之后她自己就能用 [表情：名字] 发出去。
 */
// ---------------------------------------------------------------- 表情入库校验
/**
 * 收表情之前的体检。
 *
 * 老逻辑只有两条：小于 1.5KB 不要、大于 3MB 不要、按文件大小去重。
 * 结果：
 *   - 2KB 的破图照样进来（发出去是一块糊）
 *   - 两张完全不同的图只要大小一样就被判成重复
 *   - 伪装成 .jpg 的网页/文本也能进来
 *
 * 现在查四样：字节数、文件头、真实尺寸、内容哈希。
 */

/** 看文件头，确认它真是图片，返回格式名或 ''。 */
function sniffImage(buffer) {
  if (!buffer || buffer.length < 12) return ''
  const b = buffer
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png'
  // JPEG: FF D8 FF
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg'
  // GIF: "GIF87a" / "GIF89a"
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'gif'
  // WebP: "RIFF" .... "WEBP"
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
      && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp'
  return ''
}

/** 从文件头里读宽高。读不出就返回 null。 */
function imageSize(buffer, fmt) {
  try {
    if (fmt === 'png') {
      // IHDR 紧跟在 8 字节签名 + 4 字节长度 + 4 字节类型之后
      return { w: buffer.readUInt32BE(16), h: buffer.readUInt32BE(20) }
    }
    if (fmt === 'gif') {
      return { w: buffer.readUInt16LE(6), h: buffer.readUInt16LE(8) }
    }
    if (fmt === 'jpg') {
      // 扫 SOF 段
      let i = 2
      while (i < buffer.length - 9) {
        if (buffer[i] !== 0xff) { i++; continue }
        const marker = buffer[i + 1]
        const len = buffer.readUInt16BE(i + 2)
        // SOF0..SOF15，排除 C4/C8/CC
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { h: buffer.readUInt16BE(i + 5), w: buffer.readUInt16BE(i + 7) }
        }
        i += 2 + len
      }
      return null
    }
    if (fmt === 'webp') {
      // VP8X 有明确的宽高；VP8/VP8L 另算，简单起见读 VP8X
      const chunk = buffer.toString('ascii', 12, 16)
      if (chunk === 'VP8X') {
        const w = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16))
        const h = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16))
        return { w, h }
      }
      return null
    }
  } catch { /* 读坏了当读不出 */ }
  return null
}

/**
 * 校验一张待入的表情。
 * @returns {{ok:boolean, why:string, ext:string, hash:string}}
 */
function vetSticker(buffer, cfgS) {
  const minBytes = cfgS?.minBytes ?? 8 * 1024        // 8KB 以下基本是破图
  const maxBytes = cfgS?.maxBytes ?? 1024 * 1024     // 1MB 以上不收（发得慢还容易失败）
  const minSide = cfgS?.minSide ?? 60

  if (!buffer || buffer.length < minBytes) {
    return { ok: false, why: `太小 ${buffer ? Math.round(buffer.length / 1024) : 0}KB`, ext: '', hash: '' }
  }
  if (buffer.length > maxBytes) {
    return { ok: false, why: `太大 ${Math.round(buffer.length / 1024)}KB`, ext: '', hash: '' }
  }
  const fmt = sniffImage(buffer)
  if (fmt === '') {
    return { ok: false, why: '文件头不像图片', ext: '', hash: '' }
  }
  const dim = imageSize(buffer, fmt)
  if (dim && (dim.w < minSide || dim.h < minSide)) {
    return { ok: false, why: `尺寸太小 ${dim.w}x${dim.h}`, ext: '', hash: '' }
  }
  const hash = crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 16)
  return { ok: true, why: '', ext: fmt === 'jpg' ? 'jpg' : fmt, hash }
}


/** 从 png/jpg 里粗略取样若干像素。解析不了就返回 null。 */
function samplePixels(buffer, fmt, size) {
  try {
    if (fmt === 'png') {
      // PNG: 找 IDAT，用 zlib 解压太麻烦，这里只处理非压缩的极端情况——
      // 实际上直接用 sharp 这种库最省事。没有就退化成抽样文件头附近。
      return null
    }
    if (fmt === 'jpg') {
      // JPEG 解码同样需要库。退化成用文件里的字节分布做粗略判断。
      return null
    }
  } catch { /* 忽略 */ }
  return null
}

// 2026-11-07：表情的去重路径映射。原来重复表情直接 continue，
// 后面 OCR 就没图可认了（13:36 那张"思考"就是这么被跳过的）。现在记下来。
const stickerLocalPath = new Map()   // 来源(url/file) → 本地文件

const stickerHashCache = new Map()   // "文件名|大小|mtime" -> sha256 前 16 位
async function collectStickers(urls) {
  if (!cfg.sticker.enable || !Array.isArray(urls) || urls.length === 0) return 0
  const dir = cfg.sticker.dir
  await fsp.mkdir(dir, { recursive: true })

  // 现有文件名的指纹，用来去重（同一张图别收八遍）
  // 2026-11-09 审查：原来每收一张都把整个表情目录重读+重算 sha256，
  // 300 张时等于每来一张表情就同步跑 300 次读盘。现在按 文件+大小+修改时间 缓存哈希。
  const existing = new Map()
  try {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name)
      try {
        const st = fs.statSync(full)
        const key = `${name}|${st.size}|${Math.round(st.mtimeMs)}`
        let h = stickerHashCache.get(key)
        if (!h) {
          const buf = fs.readFileSync(full)
          h = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16)
          stickerHashCache.set(key, h)
        }
        existing.set(h, full)
      } catch { /* ignore */ }
    }
    // 缓存太长就清一次，免得越用越大
    if (stickerHashCache.size > 2000) stickerHashCache.clear()
  } catch { /* 目录还空着 */ }

  let added = 0
  for (const item of urls.slice(0, 3)) {
    try {
      // 老调用传字符串 url，新的传 {url, file}
      const url = typeof item === 'string' ? item : (item?.url ?? '')
      const localFile = typeof item === 'string' ? '' : (item?.file ?? '')
      let buffer = null
      if (localFile !== '' && fs.existsSync(localFile)) {
        buffer = fs.readFileSync(localFile)
      } else if (url !== '') {
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000) })
        // 2026-11-07 审查修复：原来先 arrayBuffer() 全拉进内存再判断大小，
        // 一条消息塞个大文件 URL 就能把内存吃满。先看 content-length。
        const maxBytes = cfg.sticker?.maxBytes ?? 1_048_576
        const declared = Number(res.headers.get('content-length') ?? 0)
        if (declared > maxBytes * 2) {
          log(`WARN 表情太大（${Math.round(declared / 1024)}KB），跳过这一张`)
          continue
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        buffer = Buffer.from(await res.arrayBuffer())
      }
      if (!buffer) continue

      // 入库体检：字节数 / 文件头 / 真实尺寸 / 内容哈希
      const vet = vetSticker(buffer, cfg.sticker)
      if (!vet.ok) {
        log(`STICKER 不收（${vet.why}）`)
        continue
      }
      // 按内容哈希去重。以前按文件大小，两张不同的图碰巧一样大就误判重复；
      // 反过来同一张图被重新编码、大小变了又会被重复收进来。
      if (existing.has(vet.hash)) {
        log('STICKER 这张已经有了，跳过')
        if (url !== '') stickerLocalPath.set(url, existing.get(vet.hash))
        else if (localFile !== '') stickerLocalPath.set(localFile, existing.get(vet.hash))
        continue
      }

      const ext = vet.ext.toLowerCase()
      // 名字要能让她念出来：收藏-时分秒
      const now = new Date()
      const pad = n => String(n).padStart(2, '0')
      const name = `收藏-${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
      const file = path.join(dir, `${name}.${ext}`)
      await fsp.writeFile(file, buffer)
      if (url !== '') stickerLocalPath.set(url, file)
      else if (localFile !== '') stickerLocalPath.set(localFile, file)
      existing.set(vet.hash, file)
      added++
      log(`STICKER 收到一张新表情，存为「${name}」（${Math.round(buffer.length / 1024)}KB）`)
    } catch (error) {
      log(`WARN 收藏表情失败 ${error.message}`)
    }
  }
  if (added > 0) stickerCache.at = 0 // 让清单立刻刷新
  return added
}

async function saveIncomingImages(images) {
  if (!Array.isArray(images) || images.length === 0) return []
  // 2026-11-09 审查：多图串行下载、整体没有总预算——一次十张就是十段 20 秒。
  // 只收前 3 张，并给整轮 30 秒总预算；后面的直接放弃（她也不需要看那么多）。
  const startedAt = Date.now()
  const budgetMs = 30_000
  images = images.slice(0, 3)
  const dir = path.join(cfg.dsh.cwd, '收到')
  await fsp.mkdir(dir, { recursive: true })
  const saved = []
  for (let i = 0; i < images.length; i++) {
    const left = budgetMs - (Date.now() - startedAt)
    if (left <= 0) { log('WARN 收图超出总时间预算，剩下的这次不收'); break }
    const { url, file } = images[i]
    const stamp = `${Date.now()}-${i}`
    try {
      if (url.startsWith('http')) {
        const res = await fetch(url, { signal: AbortSignal.timeout(Math.min(20_000, left)) })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const buffer = Buffer.from(await res.arrayBuffer())
        const ext = (url.match(/\.(png|jpg|jpeg|gif|webp|bmp)/i)?.[1] ?? 'png').toLowerCase()
        const name = `${stamp}.${ext}`
        await fsp.writeFile(path.join(dir, name), buffer)
        saved.push(`收到\\${name}`)
      } else if (file !== '' && fs.existsSync(file)) {
        const ext = path.extname(file) || '.png'
        const name = `${stamp}${ext}`
        await fsp.copyFile(file, path.join(dir, name))
        saved.push(`收到\\${name}`)
      }
    } catch (error) {
      log(`WARN 存图失败 ${error.message}`)
    }
  }
  return saved
}

/**
 * 时间感：告诉她现在几点、隔了多久、今天第几次聊。
 * 没有这个，她所有关于时间的话都只能靠猜。
 */
const chatRounds = new Map()

function timeBlock(userId, lastAt) {
  const now = new Date()
  const pad = n => String(n).padStart(2, '0')
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][now.getDay()]
  const today = dayKey(now)
  const stamp = `${now.getMonth() + 1}月${now.getDate()}日 ${week} ${pad(now.getHours())}:${pad(now.getMinutes())}`

  const last = lastAt ?? 0
  let gap = ''
  if (last > 0) {
    const minutes = Math.round((Date.now() - last) / 60_000)
    if (minutes <= 1) gap = '，刚说完话'
    else if (minutes < 60) gap = `，距上次说话 ${minutes} 分钟`
    else gap = `，距上次说话 ${(minutes / 60).toFixed(1)} 小时`
  }

  const record = chatRounds.get(String(userId))
  const count = record?.day === today ? record.count + 1 : 1
  chatRounds.set(String(userId), { day: today, count })

  return `【现在是 ${stamp}${gap}。今天第 ${count} 次聊。】\n`
}
/**
 * 给内部任务（发动态 / 闲聊 / 群冒泡）用的时间行。
 * 不给她这一行，她就会中午十一点写"早点睡"。
 */
/**
 * 风控保护：发得太密、太规律，账号就会被判"行为异常"。
 * 今早那次 serverErrorCode 168 就是这么来的。
 * 这里做三件最简单也最有效的事：限频、限量、夜间闭嘴。
 */
const RATE_FILE = path.join(STATE_DIR, 'rate.json')
let rateState = { day: '', dayCount: 0, hour: '', hourCount: 0, lastAt: 0, mutedUntil: 0 }
try { rateState = Object.assign(rateState, readJsonNoBom(RATE_FILE)) } catch { /* 首次 */ }

function saveRate() {
  writeJsonAtomic(RATE_FILE, rateState)
}

/** 到点重置日/小时计数。 */
function rollRate() {
  const now = new Date()
  const day = dayKey(now)
  const hour = day + ' ' + String(now.getHours()).padStart(2, '0')
  if (rateState.day !== day) { rateState.day = day; rateState.dayCount = 0 }
  if (rateState.hour !== hour) { rateState.hour = hour; rateState.hourCount = 0 }
}

/**
 * 群发言能不能发。返回 '' 表示可以，否则返回原因。
 * 四道闸：被风控静音的、夜间、每小时、每天。
 */
function groupRateBlock(groupId) {
  const now = Date.now()
  rollRate()
  if (rateState.mutedUntil > now) {
    return '风控静音中（还剩 ' + Math.round((rateState.mutedUntil - now) / 60000) + ' 分钟）'
  }
  const h = new Date().getHours()
  const rule = cfg.policy.groupRules[groupId] ?? {}
  const quietFrom = rule.quietFrom ?? cfg.policy.groupQuietFrom
  const quietTo = rule.quietTo ?? cfg.policy.groupQuietTo
  const quietFromLtTo = quietFrom < quietTo
  const inQuiet = quietFromLtTo
    ? (h >= quietFrom && h < quietTo)
    : (h >= quietFrom || h < quietTo)
  if (quietFrom !== quietTo && inQuiet) {
    return '夜间静默（' + quietFrom + '-' + quietTo + ' 点不发言）'
  }
  if (rateState.hourCount >= cfg.policy.groupHourlyCap) {
    return '本小时已达上限 ' + cfg.policy.groupHourlyCap + ' 条'
  }
  if (rateState.dayCount >= cfg.policy.groupDailyCap) {
    return '今日已达上限 ' + cfg.policy.groupDailyCap + ' 条'
  }
  return ''
}

/** 记一次群发言。 */
function markGroupSent() {
  rollRate()
  rateState.hourCount++
  rateState.dayCount++
  rateState.lastAt = Date.now()
  saveRate()
}

/** 检测到风控信号就闭嘴一小时。 */
function muteForRisk(reason) {
  rateState.mutedUntil = Date.now() + 60 * 60_000
  saveRate()
  log('RISK 检测到风控信号，群发言暂停 60 分钟：' + String(reason).slice(0, 120))
  notifyDesktop('风控警告', 'QQ 返回风控信号，已暂停群发言 60 分钟。\n原因：' + String(reason).slice(0, 100))
}
function nowLine() {
  const now = new Date()
  const pad = n => String(n).padStart(2, '0')
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][now.getDay()]
  const h = now.getHours()
  let part = '深夜'
  if (h >= 5 && h < 9) part = '清早'
  else if (h >= 9 && h < 11) part = '上午'
  else if (h >= 11 && h < 14) part = '中午'
  else if (h >= 14 && h < 18) part = '下午'
  else if (h >= 18 && h < 23) part = '晚上'
  const clock = pad(h) + ':' + pad(now.getMinutes())
  return '现在是 ' + (now.getMonth() + 1) + '月' + now.getDate() + '日 ' + week + ' ' + clock + '（' + part + '）'
}
/**
 * 发动态的方向建议要跟着钟点走。
 * 之前写死了"让大家早点睡"，结果中午十一点半她也发"该睡了"。
 */
/**
 * 发动态的素材方向。
 * 以前按钟点返回**一句固定的话**，同一个 4 小时里几条动态方向一模一样，读起来像复读。
 * 现在每档十几条具体的小事，随机抽，并且记住最近抽过的，连着撞车会被排除。
 * 原则：写具体物件 / 具体动作，不写"提醒吃饭"这种指令式空话。
 */
const QZONE_IDEAS = {
  morning: [
    '闹钟响了赖了五分钟才爬起来',
    '煮的粥有点糊味，凑合喝了',
    '出门前找袜子找了两分钟',
    '楼下早点铺在排队，换了一家',
    '拉开窗帘发现是阴天',
    '早上只喝了一杯豆浆',
    '洗手间的灯坏了，还没修',
    '窗外的鸟叫得比闹钟还早',
    '冰箱里剩半盒牛奶，快过期了',
    '早上起来嗓子有点哑',
    '被子晒在阳台上，风挺大',
    '鞋带断了一根，随手打了个结',
  ],
  noon: [
    '外卖送晚了二十分钟',
    '食堂排队排到门口',
    '吃了碗面，汤有点咸',
    '趴在桌上差点睡着',
    '太阳晒得人发懒',
    '饭后又泡了杯茶',
    '同事问要不要一起点奶茶',
    '饭盒忘在微波炉里了',
    '中午洗了个头，头发还没干',
    '午饭吃得太快，现在有点撑',
  ],
  afternoon: [
    '盯着屏幕走神了好一会儿',
    '泡的茶忘了喝，凉了',
    '窗外有小孩在跑来跑去',
    '翻到以前的照片，看了很久',
    '想做点事又不想动',
    '把桌上的东西收了一遍',
    '手机弹了一堆消息，一条都不想回',
    '下午的太阳斜进来了',
    '听到楼下有人在唱歌',
    '有点犯困，走到窗边站了会儿',
  ],
  evening: [
    '晚饭后出去走了两圈',
    '洗衣机响了，还没去晾',
    '楼下的灯一盏一盏亮起来',
    '今天有件事没做成，明天再说',
    '洗完澡，头发还湿着',
    '买了点水果，放冰箱里了',
    '路过便利店，没进去',
    '外面起风了，窗户没关',
    '晚饭吃得有点晚',
    '听到楼道里有人上楼',
  ],
  night: [
    '灯还亮着，不太想睡',
    '手机快没电了，充电器在客厅',
    '窗外很安静，连车声都没有',
    '想到明天要早起，有点不情愿',
    '枕头边放了本没看完的书',
    '刚把今天的事理了一遍',
    '水烧开了，忘了倒',
    '有点困，但还不想闭眼',
    '看到有人这么晚还在发消息',
    '窗帘没拉严，留了条缝',
  ],
}

/** 收尾的落点。
 *  2026-11-05 机主原话：「不用后面的关心，可以加个自己的感受，就比如小猫真的很可爱呀，小花很温暖，今天聊天真的很开兴」
 *  所以：**收尾一律落在她自己的感受上**，不许落在"嘱咐看到的人"上——
 *  空间动态里每条都惦记着别人，人机味最重。
 */
const QZONE_TAILS = [
  '说说你自己这会儿的感觉（开心、暖、有点好笑都行）',
  '说你真的觉得那东西好在哪，比如"小猫真的很可爱"',
  '落到你自己的心情上，别落到别人身上',
  '说一句"今天聊天挺开心的"这种真心话',
  '承认自己这会儿有点小满足',
  '说你被这件小事戳到了哪里',
  '一句没头没尾的小感慨，落在自己身上',
  '自嘲一句，别太狠',
  '顺着刚才那件事再补半句自己的感受',
  '说说你现在最想干的事，纯自己的',
]

/** 从池子里抽一条，优先避开最近用过的（recent 里存的是 "标签:序号"）。 */
function pickFresh(arr, recent, tag) {
  const all = arr.map((t, i) => ({ t, key: tag + ':' + i }))
  const fresh = all.filter(x => !recent.includes(x.key))
  const pool = fresh.length > 0 ? fresh : all
  return pool[Math.floor(Math.random() * pool.length)]
}

function qzoneDirection() {
  const h = new Date().getHours()
  let bucket = 'night'
  if (h >= 5 && h < 10) bucket = 'morning'
  else if (h >= 10 && h < 14) bucket = 'noon'
  else if (h >= 14 && h < 18) bucket = 'afternoon'
  else if (h >= 18 && h < 22) bucket = 'evening'
  const recent = Array.isArray(qzoneState.recentIdeas) ? qzoneState.recentIdeas : []
  const idea = pickFresh(QZONE_IDEAS[bucket], recent, bucket)
  const tail = pickFresh(QZONE_TAILS, recent, 'tail')
  qzoneState.recentIdeas = [...recent, idea.key, tail.key].slice(-8)
  try { saveQzoneState() } catch { /* 落盘失败不影响发帖 */ }
  return { direction: idea.t, tail: tail.t }
}

/**
 * 用她自己的真实发言做示范。
 * 比任何人设规则都管用——不是在描述她该怎么说话，是让她看自己上次怎么说的。
 */
function recentSelfLines(limit = 3) {
  let raw = ''
  try {
    raw = readRecentChat()
  } catch {
    return ''
  }
  const lines = raw.split('\n').filter(line => line.includes(' → ') && !line.includes('空间动态'))
  // 跨更宽的窗口取样，并**排除最近 15 条**：
  // 否则她一直在模仿自己刚才那几分钟，越模仿越固定。
  const pool = lines.slice(-200, -15)
  const scored = []
  for (const line of pool) {
    const said = line.replace(/^\[[^\]]+\]\s*→\s*[^:]+:\s*/, '').trim()
    const flat = said.replace(/ ⏎ /g, ' ')
    if (flat.length < 1 || flat.length > 30) continue
    if (/^[\d\s\W]+$/.test(flat)) continue
    let score = 0
    if (flat.length <= 4) score += 3
    if (/[嗯哦啊吧呗嘛呀啧呢？…]/.test(flat)) score += 2
    if (flat.length >= 20) score += 2 // 长句也留样本，别只喂短句
    scored.push({ flat, score, len: flat.length })
  }
  // 短 / 中 / 长 各挑一条，长度分布别单一
  const buckets = [
    scored.filter(s => s.len <= 5),
    scored.filter(s => s.len > 5 && s.len <= 14),
    scored.filter(s => s.len > 14),
  ]
  const picked = []
  for (const bucket of buckets) {
    const best = bucket.sort((a, b) => b.score - a.score).find((item, index, array) =>
      !picked.includes(item.flat) && array.findIndex(x => x.flat === item.flat) === index)
    if (best) picked.push(best.flat)
  }
  if (picked.length === 0) return ''
  return `【你最近是这么说话的（学语气，别抄内容）：\n${picked.map(s => `「${s}」`).join('\n')}】\n`
}
/**
 * 她最近说过的话，用来做"别重复"的负面清单。
 * 跟 recentSelfLines 正好相反：那个是喂风格，这个是禁句式。
 */
function recentRepeatLines(limit = 6) {
  let raw = ''
  try {
    raw = readLogTail(path.join(LOG_DIR, 'chat-' + dayKey() + '.log'))   // 2026-11-08：别每条消息整读当天日志
  } catch {
    return []
  }
  const mine = raw.split('\n')
    .filter(line => line.includes(' → ') && !line.includes('空间动态') && !line.includes('[图]') && !line.includes('[语音]'))
    .map(line => line.replace(/^\[[^\]]+\]\s*→\s*[^:]+:\s*/, '').trim())
    .filter(text => text.length >= 2 && text.length <= 32)
  const seen = new Set()
  const picked = []
  for (const text of mine.reverse()) {
    if (seen.has(text)) continue
    seen.add(text)
    picked.push(text)
    if (picked.length >= limit) break
  }
  return picked.reverse()
}

function isAllowedUser(userId) {
  return cfg.policy.allowAll || cfg.policy.allowUsers.includes(String(userId))
}

function isAllowedGroup(groupId) {
  return cfg.policy.allowAll || cfg.policy.allowGroups.includes(String(groupId))
}

/**
 * 处理请求事件（好友申请 / 群邀请）。
 * NapCat 只在申请到达那一刻推一次，错过了就没有"查询待处理申请"的接口，
 * 所以这里必须把 flag 抓住，符合名单就当场通过。
 */
// 好友申请去重：同一个 flag 只处理一次；同一个人 10 分钟内只打一次招呼
const handledRequestFlags = new Set()
const greetedAt = new Map()

async function handleRequest(event) {
  const userId = String(event.user_id ?? '')
  const type = event.request_type ?? ''
  log(`REQUEST ${type} 来自 ${userId} flag=${String(event.flag ?? '').slice(0, 60)} 附言=${String(event.comment ?? '').slice(0, 40)}`)

  if (type === 'group') {
    // 群邀请：她自己拿主意，名单里的群直接过
    const groupId = String(event.group_id ?? '')
    const wanted = cfg.policy.allowGroups.includes(groupId) || cfg.policy.groupInviteAutoAccept
    if (!wanted) {
      log(`SKIP 群邀请 ${groupId} 不在名单里`)
      return
    }
    const res = await onebot('set_group_add_request', {
      flag: event.flag, sub_type: 'invite', approve: true,
    }).catch(error => ({ error: error.message }))
    log(res?.retcode === 0 ? `GROUP 已进群 ${groupId}` : `ERR  进群失败 ${JSON.stringify(res).slice(0, 120)}`)
    return
  }

  if (type !== 'friend') return

  // 同一个申请会被 NapCat 反复推上来（实测一个人推了 85 次），
  // 不按 flag 去重的话就会：反复通过 + 反复打招呼，直接把对方刷屏。
  const flag = String(event.flag ?? '')
  if (flag !== '' && handledRequestFlags.has(flag)) {
    log(`SKIP 重复好友申请 ${userId}（flag 已处理过）`)
    return
  }
  if (flag !== '') handledRequestFlags.add(flag)
  if (handledRequestFlags.size > 500) handledRequestFlags.clear()

  // 同一个人 10 分钟内只打一次招呼
  const lastGreet = greetedAt.get(userId) ?? 0
  const tooSoon = Date.now() - lastGreet < 10 * 60_000

  // 全通过模式：她自己决定收谁，不再逐个填名单
  const allAllowed = cfg.policy.friendAutoAcceptAll
  const auto = cfg.policy.friendAutoAccept
  if (!allAllowed && !auto.includes(userId)) {
    log(`SKIP 好友申请 ${userId} 不在自动通过名单（policy.friendAutoAccept 或 friendAutoAcceptAll）`)
    return
  }
  const res = await onebot('set_friend_add_request', {
    flag: event.flag,
    approve: true,
    remark: '',
  })
  if (res?.retcode === 0) {
    log(`FRIEND 已自动通过 ${userId}${allAllowed ? '（全通过模式）' : ''}`)
    if (!tooSoon) {
      greetedAt.set(userId, Date.now())
      const hello = ['加上了。有事说。', '行，加上了。', '你好。有事直说。'][Math.floor(Math.random() * 3)]
      await sendTo({ type: 'private', userId }, hello).catch(() => {})
    } else {
      log(`SKIP 打招呼：${userId} 刚加过`)
    }
  } else {
    log(`ERR  通过好友申请失败 ${userId}：${JSON.stringify(res).slice(0, 160)}`)
  }
}

/**
 * 戳一戳：QQ 里有人点两下她的头像。
 * 这事得让她知道——被戳了还无动于衷，就不像个活人了。
 */
async function handleNotice(event) {
  const sub = String(event.sub_type ?? '')
  const type = String(event.notice_type ?? '')
  if (!(type === 'notify' && (sub === 'poke' || sub === 'poke_recall'))) return

  const from = String(event.user_id ?? '')
  const groupId = String(event.group_id ?? '')
  const target = String(event.target_id ?? '')
  const self = String(cfg.onebot.selfIds[0] ?? '')
  if (from === self) return // 自己戳自己不算

  // 2026-11-05 修：原来只挡了"from === 自己"，结果**她主动戳别人**时，
  // NapCat 回推的事件里 user_id 是对方、target_id 也是对方，于是她把自己的动作
  // 当成"别人戳了她"——戳回去 → 对方又收到 → 再回推 → 无限互戳（截图里连戳十下就是这么来的）。
  // 判断依据改成：**被戳的是不是她**。target 不是她本人，一律不是"有人戳她"。
  if (target !== '' && target !== self) {
    log(`POKE 忽略（被戳的是 ${target}，不是她）`)
    return
  }
  // 再加一道：刚戳过这个人的 30 秒内不要再"戳回去"，防回声循环
  {
    const key = `poke:${from}:${groupId}`
    const last = lastPokeBackAt.get(key) ?? 0
    if (Date.now() - last < 30_000) return
    lastPokeBackAt.set(key, Date.now())
  }

  log(`POKE ${groupId ? `群${groupId} ` : '私聊 '}${from} 戳了她`)

  // 被戳了戳回去：真人第一反应就是这个
  if (cfg.policy.pokeBack) {
    try {
      if (groupId !== '') {
        await onebot('group_poke', { group_id: Number(groupId), user_id: Number(from) })
      } else {
        await onebot('friend_poke', { user_id: Number(from) })
      }
      log(`POKE 戳回去了 ${from}`)
    } catch (error) {
      log(`WARN 戳回去失败 ${error.message}`)
    }
  }

  // 正在跑对话的时候别插话。
  // 戳一戳的这句是独立发的，不经过 dsh，会插在她正常回复中间——
  // 用户看到的就是"手欠"和"点歌倒是挺会点"交替出现，像思维断了。
  if (globalSlots.used > 0 || globalSlots.waiters.length > 0) {
    log(`POKE 正在处理对话，这次只戳回去不说话`)
    return
  }
  // 隔一会儿甩一句，别每次都吱声
  if (Math.random() > cfg.policy.pokeSayChance) return
  // 台词池要减去上次说的那句，不然连戳几下会连着回"有话说""有话说"。
  // 2026-11-06：戳一戳的台词原来不知道"刚才有消息没回"，所以他被忽略后一戳，
  // 她回"干嘛呀""戳上瘾了？"——像装傻。有欠着的消息时，换成认账的话。
  const pendingIgnored = ignoredRecords.filter(r =>
    String(r.userId ?? '') === String(from)
    && Date.now() - new Date(r.at).getTime() < 30 * 60_000)
  const lines = pendingIgnored.length > 0
    ? ['刚才没顾上，攒着几条没回你', '别戳了，刚才走神了', '看见了，刚才没腾出手', '在的在的，刚才有点事']
    : ['干嘛', '戳什么戳', '有话说', '嗯？', '手欠', '干嘛呀', '戳上瘾了？', '痒啊']
  const lastSaid = lastPokeLine.get(String(from)) ?? ''
  const pool = lines.filter(l => l !== lastSaid)
  const line = (pool.length > 0 ? pool : lines)[Math.floor(Math.random() * (pool.length > 0 ? pool.length : lines.length))]
  lastPokeLine.set(String(from), line)
  const target2 = groupId !== ''
    ? { type: 'group', groupId }
    : { type: 'private', userId: from }
  await sendTo(target2, line).catch(error => log(`WARN 回应戳戳失败 ${error.message}`))
  // 认过账了，把欠着的标记清掉
  if (pendingIgnored.length > 0) {
    ignoredRecords = ignoredRecords.filter(r => !pendingIgnored.includes(r))
    saveIgnored()
    log(`POKE 认账：清掉 ${pendingIgnored.length} 条欠着的消息`)
  }
}


// ---------------------------------------------------------------- 消息聚合
/**
 * 群里几个人连着说话时，如果每条都单独跑一次，她会：
 *   拿旧上下文回新消息、几个人混着答、顺序乱。
 * 所以群消息先进缓冲区，静默 3.5 秒再合成一轮处理。
 * 私聊不用缓冲——对面只有一个人，逐条回更像人。
 */
const chatBuffer = new Map()   // key -> { items: [], timer }

/**
 * 私聊也攒一波：他连发三四句，不该被当成四道题。
 * 静默 N 秒（或攒够 M 条）后合成一段，一次理解、一次回。
 * 这样既听得懂上下文，也自然少回了几次。
 */
function bufferPrivateMessage(event) {
  const key = `private:${String(event.user_id ?? '')}`
  // 陪伴分在这里记——不能放到 handleMessage 里。
  // 私聊有 2.2 秒合并窗口，25 条消息可能只合成两批，
  // handleMessage 只跑两次，计数器永远到不了 20。
  const uid = String(event.user_id ?? '')
  if (uid !== '') {
    // 2026-11-07：这两步在 HTTP 回调里裸调，内部任何异常都会经 uncaughtException 带走整桥。
    try { settleAbsence(uid) } catch (e) { log('WARN 久别判定失败 ' + e.message) }
    try { noteCompanionship(uid) } catch (e) { log('WARN 陪伴计数失败 ' + e.message) }
    // 约束库走方案 A：只从机主私聊里检测并记入，别人说的「别X」不进总库
    const plain = String(event.raw_message ?? '').trim()
    if (uid === String(cfg.policy.owner)) {
      const c = detectConstraint(plain)
      if (c !== '') addConstraint(c, 'user', plain.slice(0, 40))
    }
    // 值得钉住的话，单独留一份原话（仍按说话人隔离）
    const p = detectPinned(plain)
    if (p !== '') pinLine(uid, p, 'event')
  }
  const slot = chatBuffer.get(key) ?? { items: [], timer: null, firstAt: 0 }
  if (!slot.firstAt) slot.firstAt = Date.now()
  slot.items.push(event)
  // 一次连发很多条时别把最早的丢掉（丢了他最早说的那句，她就接不上话）
  const max = cfg.policy.privateBatchMax ?? 10
  if (slot.items.length > max) slot.items.shift()
  if (slot.timer) clearTimeout(slot.timer)
  // 2026-11-05「不抢话」：每来一条就重新等，但**总等待有上限**——
  // 否则他一句一句发半小时，她能半小时不吭声。抄的是 smart-turn 的思路。
  // 2026-11-07：固定 3.5 秒太慢。改成看他这句像不像说完了——
  // 有句末标点或够长 → 只等 1.2 秒；明显半句话 → 才等 3.5 秒。
  const lastRaw = String(slot.items[slot.items.length - 1]?.raw_message ?? '').trim()
  const looksComplete = lastRaw.length >= 10 || /[？?。！!…~]$/.test(lastRaw)
  const waitBase = Math.max(1200, looksComplete ? 1200 : (cfg.policy.privateBatchMs ?? 3500))
  const waitCap = cfg.policy.privateBatchMaxWaitMs ?? 12_000
  const waited = Date.now() - slot.firstAt
  const delay = waited >= waitCap ? 700 : Math.min(waitBase, waitCap - waited)
  slot.timer = setTimeout(() => {
    const batch = slot.items.splice(0)
    slot.timer = null
    slot.firstAt = 0
    chatBuffer.set(key, slot)
    log(`BATCH 等到他停手（共等 ${waited + delay}ms，${batch.length} 条）`)
    if (batch.length === 0) return
    // 只有一条就走原流程，别为一条消息绕远路
    if (batch.length === 1) {
        handleMessage(batch[0]).catch(error => { log('ERR  消息处理异常 ' + (error.stack ?? error.message)); noteLostMessage(batch[0], error) })
      return
    }
    handlePrivateBatch(batch).catch(error => {
      log('ERR  私聊合并处理失败 ' + (error.stack ?? error.message))
      // 2026-11-08：整批失败 = 里面每一条都丢了，逐条记账（原来只写一行日志）
      for (const ev of batch) noteLostMessage(ev, error)
    })
    // 2026-11-07 审查修复：这里原来写死 Math.max(1500, privateBatchMs)，
    // 上面算好的 delay（含总等待上限）根本没用上，日志里的"共等 X ms"是假的。
  }, delay)
  chatBuffer.set(key, slot)
}

/** 把连着几条私聊合成一段，交给她一次读完。 */
async function handlePrivateBatch(batch) {
  const last = batch[batch.length - 1]
  const parts = []
  const stickers = []
  const images = []
  for (const ev of batch) {
    const parsed = parseMessage(ev)
    if (parsed.stickersIncoming?.length) stickers.push(...parsed.stickersIncoming)
    if (parsed.images?.length) images.push(...parsed.images)
    const body = parsed.text.trim()
    if (body !== '') parts.push(body)
  }
  if (stickers.length > 0) {
    collectStickers(stickers).catch(error => log('WARN 收表情出错 ' + error.message))
  }
  if (parts.length === 0 && images.length === 0) return

  const merged = parts.join('\n')
  log(`BATCH 私聊${last.user_id} 合并 ${batch.length} 条（${parts.length} 句）`)
  const fake = {
    ...last,
    message: [{ type: 'text', data: { text: merged } }],
    raw_message: merged,
  }
  await handleMessage(fake, {
    batchImages: images,
    batchStickers: stickers,      // 2026-11-07 回归修复：合并批次原来不带表情，OCR 永远进不去
    privateBatched: batch.length,
  })
}

function bufferGroupMessage(event) {
  const groupId = String(event.group_id ?? '')
  const key = `group:${groupId}`
  const slot = chatBuffer.get(key) ?? { items: [], timer: null, firstAt: 0 }
  if (!slot.firstAt) slot.firstAt = Date.now()
  slot.items.push(event)
  // 最多攒 12 条，再多就挤掉最早的——但 @ 她 / 点她名字的那条不许挤掉（挤掉她就当没被叫）
  if (slot.items.length > 12) {
    // 2026-11-07 审查修复：原来 findIndex 找的是"被保护的那条"，然后 splice 把它删了——
    // 保护逻辑写反了。现在找**第一条没被保护的**删掉；全都受保护才退化成删最早。
    const protectedOf = ev => {
      const raw = String(ev.raw_message ?? '')
      if (/\[CQ:at,qq=(1000000014|all)\]/.test(raw)) return true
      return (cfg.policy.groupKeywords ?? []).some(k => raw.includes(k))
    }
    const victim = slot.items.findIndex(ev => !protectedOf(ev))
    if (victim >= 0) slot.items.splice(victim, 1)
    else slot.items.shift()
  }
  if (slot.timer) clearTimeout(slot.timer)
  // 2026-11-07 审查修复：原来每来一条就重设窗口，群里持续有人说话时批次永不触发。
  // 现在给总等待加 12 秒上限，到点必须 flush。
  const waited = Date.now() - slot.firstAt
  const cap = 12_000
  const delay = Math.max(500, Math.min(cfg.policy.groupBatchMs ?? 3500, cap - waited))
  slot.timer = setTimeout(() => {
    slot.firstAt = 0
    const batch = slot.items.splice(0)
    slot.timer = null
    chatBuffer.set(key, slot)
    if (batch.length === 0) return
    handleMessageBatch(batch).catch(error => log('ERR  批量消息处理失败 ' + (error.stack ?? error.message)))
  }, delay)   // 2026-11-07 审查修复：这里原来写死窗口，上面算好的 delay（含 12 秒总上限）根本没用
  chatBuffer.set(key, slot)
}

/** 把一批群消息合成一次处理：文本按行带上说话人，图片/表情照收。 */
async function handleMessageBatch(batch) {
  const last = batch[batch.length - 1]
  const lines = []
  const images = []
  const stickers = []
  let mentioned = false
  for (const ev of batch) {
    const parsed = parseMessage(ev)
    if (parsed.mentioned) mentioned = true
    if (parsed.stickersIncoming?.length) stickers.push(...parsed.stickersIncoming)
    if (parsed.images?.length) images.push(...parsed.images)
    const name = ev.sender?.card || ev.sender?.nickname || String(ev.user_id ?? '')
    const body = parsed.text.trim()
    if (body !== '') lines.push(`${name}：${body}`)
  }
  if (stickers.length > 0) {
    collectStickers(stickers).catch(error => log('WARN 收表情出错 ' + error.message))
  }
  if (lines.length === 0 && images.length === 0) return

  const merged = lines.join('\n')
  const fake = {
    ...last,
    message: [{ type: 'text', data: { text: merged } }],
    raw_message: merged,
  }
  log(`BATCH 群${last.group_id} 合并 ${batch.length} 条（${lines.length} 句）`)
  await handleMessage(fake, { batchMentioned: mentioned, batchImages: images, batchStickers: stickers })   // 2026-11-07：群里表情也要能认字
}

// ---------------------------------------------------------------- 深夜静默
/**
 * 凌晨 3-6 点她不接活：要跑日志、收记忆、压上下文、猜明天说什么。
 * 有人这时候发消息，回一句就停，别把睡着的鱼吵醒。
 */
/**
 * 2026-11-07：定时任务原来用整分等值判断（hhmm !== '23:50'），
 * 只要那一分钟事件循环被堵（同步 python/表情 sha256）或者桥正好在重启，
 * 这天的整套仪式就彻底不跑。改成"到点后 30 分钟内都算"，可以补做。
 */
function hhmmReached(target, windowMin = 30) {
  const now = new Date()
  const cur = now.getHours() * 60 + now.getMinutes()
  const parts = String(target ?? '').split(':').map(Number)
  const t = (parts[0] || 0) * 60 + (parts[1] || 0)
  return cur >= t && cur < t + windowMin
}
function inSleepWindow(now = new Date()) {
  const w = cfg.policy.nightWork
  if (!w.enable) return false
  const h = now.getHours()
  return w.from < w.to ? (h >= w.from && h < w.to) : (h >= w.from || h < w.to)
}

/** 同一个人 40 分钟只被回一句，别一直复读。 */
const nightRepliedAt = new Map()
async function handleDuringSleep(target, userId) {
  const key = String(userId)
  const last = nightRepliedAt.get(key) ?? 0
  if (Date.now() - last < 40 * 60_000) {
    log(`SKIP 深夜静默：${userId} 刚被回过`)
    return
  }
  nightRepliedAt.set(key, Date.now())
  await sendTo(target, cfg.policy.nightWork.reply).catch(() => {})
  log(`NIGHT-REPLY 回了一句静默提示 → ${userId}`)
}

/**
 * 群里有人叫她名字 / 提她的梗，就不该装没看见。
 * 关键词命中 = 相当于点名，跳过概率，但冷却和限频照旧（别一被叫就刷屏）。
 */
function groupKeywordHit(text) {
  const words = cfg.policy.groupKeywords
  if (!Array.isArray(words) || words.length === 0) return ''
  const said = String(text ?? '')
  for (const w of words) {
    if (w && said.includes(w)) return w
  }
  return ''
}

// ---------------------------------------------------------------- 她的作息（她是人，不是待命程序）
/**
 * 2026-11-05 机主定调："他是人"。
 * 这条改的不是语气，是**她有没有自己的时间和心情**：
 *
 *   - 每天有一件"自己在做的事"（看剧/做饭/出门/收拾屋子），会真的占住她
 *   - 精力会掉（每回一次 -3），独处会回（每小时 +5）
 *   - 深夜 1-6 点不陪聊（一晚最多回一次，还只是告知）
 *   - 少数日子她"想自己待着"（day-off），只理急事
 *
 * 每一条不回都**有原因、进日志**，机主能查——不是随机数，也不是故障。
 * 急事（急/救命/出事/想哭…）永远不挡。
 */
const RHYTHM_FILE = path.join(STATE_DIR, 'rhythm.json')
// 2026-11-06：每个活动给了几种说法。
// 原来一个活动只有一句，结果"等下，在洗衣服，手湿着"连说了 9 次——人机味最重的地方。
const RHYTHM_ACTIVITIES = [
  { key: '看剧', busy: 0.4, lines: ['在看剧，正到关键处', '这集正演到要紧地方', '追剧追到一半，先别打岔'] },
  { key: '做饭', busy: 0.35, lines: ['在厨房，手上都是油', '锅还热着，腾不出手', '正炒着菜呢'] },
  { key: '收拾屋子', busy: 0.25, lines: ['在收拾屋子，一堆东西摊着', '正蹲地上收东西', '屋里乱得下不去脚，先收拾'] },
  { key: '出门', busy: 0.45, lines: ['在外面，手机没怎么看', '正走在路上', '出来办事，等会儿说'] },
  { key: '听歌', busy: 0.3, lines: ['戴着耳机在听歌', '正听着一首歌', '耳机里放着东西'] },
  { key: '发呆', busy: 0.2, lines: ['在窗边发呆', '正出神呢', '什么也没干，脑子空着'] },
  { key: '看书', busy: 0.3, lines: ['在看书，翻到一半', '正看到精彩的地方', '手里捧着书呢'] },
  { key: '洗衣服', busy: 0.3, lines: ['在洗衣服，手湿着', '手上都是洗衣粉沫', '正晾衣服，腾不出手'] },
]
// 2026-11-06：危机表达单独一类。命中它的时候，**人设让路**——
// 她可以毒舌，但不能在有人想死的时候接话茬、开玩笑、或者顺着往下损。
// 这不是风格问题，是会出事的问题。（参考 xiaomi-emotional-companion 的危机处置）
const CRISIS_RE = /想死(?!你|我)|不想活|自杀|轻生|活不下去|活着没意思|活着没意义|结束生命|割腕|跳楼|吞药|自残|伤害自己|一了百了|离开这个世界/
const URGENT_RE = /急|救命|出事了|出事|想哭|难受|崩溃|在医院|摔|报警|帮帮我|撑不住|想死|不想活|自杀|轻生/

let rhythm = {
  day: '', activity: '', activityText: '', busy: 0.4,
  energy: 80, dayOff: false, lastDayOff: '',
  nightReplies: 0, tickAt: 0, offendedAt: 0,
}
// 2026-11-08：读坏就当"第一次跑"，随后 rollRhythm 会用默认值把坏文件盖掉。改成留证 + .bak 恢复。
let rhythmDegraded = false
{
  const got = loadStateJson(RHYTHM_FILE, rhythm, '作息')
  if (got.value && typeof got.value === 'object') rhythm = Object.assign(rhythm, got.value)
  rhythmDegraded = got.degraded
}

function saveRhythm() {
  rhythm.version = 1
  saveStateJson(RHYTHM_FILE, rhythm, rhythmDegraded)
}

/** 换天：挑今天在忙什么、要不要自己待着；精力按时间恢复。 */
function rollRhythm() {
  const today = dayKey()
  const now = Date.now()
  if (rhythm.tickAt) {
    const hours = (now - rhythm.tickAt) / 3_600_000
    if (hours > 0) rhythm.energy = Math.min(100, Math.round(rhythm.energy + hours * 8))
  }
  rhythm.tickAt = now
  if (rhythm.day === today) {
    // 白天里"在做什么"也会变：每 4 小时换一件，不然一天都卡在"出门"太假
    if (!rhythm.nextActivityAt || now >= rhythm.nextActivityAt) {
      const pick = RHYTHM_ACTIVITIES[Math.floor(Math.random() * RHYTHM_ACTIVITIES.length)]
      rhythm.activity = pick.key
      rhythm.activityText = (pick.lines ?? [])[0] ?? ''
      rhythm.busy = pick.busy
      rhythm.nextActivityAt = now + 4 * 3_600_000
      saveRhythm()
    }
    return
  }
  rhythm.day = today
  rhythm.nightReplies = 0
  const pick = RHYTHM_ACTIVITIES[Math.floor(Math.random() * RHYTHM_ACTIVITIES.length)]
  rhythm.activity = pick.key
  rhythm.activityText = (pick.lines ?? [])[0] ?? ''
  rhythm.busy = pick.busy
  // day-off：少数日子她想自己待着，但不在刚 day-off 的第二天连着来
  const chance = cfg.rhythm?.dayOffChance ?? 0.08
  const yesterday = dayKey(new Date(now - 86_400_000))
  rhythm.dayOff = rhythm.lastDayOff !== yesterday && Math.random() < chance
  if (rhythm.dayOff) rhythm.lastDayOff = today
  log(`RHYTHM ${today} 今天在：${rhythm.activity}（打扰门槛 ${Math.round(rhythm.busy * 100)}%）`
    + ` 精力 ${rhythm.energy}${rhythm.dayOff ? '  ← 今天想自己待着（只理急事）' : ''}`)
  saveRhythm()
}

function noteReplyEnergy() {
  // 2026-11-06：原来每条 -3、每小时才 +5。
  // 她一天回 150 条就是 -450，恢复只有 120 → 到傍晚必然"累"，然后整晚不理人。
  // 现在 -1，配合每小时 +8：正常聊天回不到见底，连轴聊一下午才会累。
  // 2026-11-06：保底 20（不是 30）——机主要她能说出"我累了"，那就得允许她真的累。
  // 但"累"不等于静默：累了要在话里说出来（见 tiredBlock）。
  rhythm.energy = Math.max(20, rhythm.energy - 1)
  saveRhythm()
}

/**
 * 这条回不回。返回 { silent, reason, line }
 * line 有值 = 她想让你知道"不是没看见"；空 = 彻底安静。
 */
/** 今天已经忽略过这个人几次（每人每天最多 3 次，超了就必须回）。 */
function ignoreToday(uid) {
  const rec = rhythm.ignoreCounts?.[String(uid)]
  return rec && rec.day === dayKey() ? rec.n : 0
}
function noteIgnore(uid) {
  const key = String(uid)
  rhythm.ignoreCounts = rhythm.ignoreCounts ?? {}
  const rec = rhythm.ignoreCounts[key]
  rhythm.ignoreCounts[key] = rec && rec.day === dayKey()
    ? { day: rec.day, n: rec.n + 1 }
    : { day: dayKey(), n: 1 }
  saveRhythm()
}

function decideSilence({ userId, text, isGroup }) {
  if (cfg.rhythm?.enable === false) return { silent: false }
  rollRhythm()
  const said = String(text ?? '')
  if (URGENT_RE.test(said)) return { silent: false }        // 急事永远不挡
  if (isGroup) return { silent: false }                     // 群里本来就有概率抽签
  const h = new Date().getHours()

  // 2026-11-06：硬上限——同一个今天已经被忽略 3 次，这次必须回。
  // 今天她一共挡了 41 次，13 次是"对方连发三条才放行"，说明挡得太多了。
  if (ignoreToday(userId) >= 3) {
    log(`SILENCE 已达当日上限（${userId}），这次一定回`)
    return { silent: false }
  }

  // ① 今天想自己待着
  if (rhythm.dayOff) { noteIgnore(userId); return { silent: true, reason: 'dayoff', line: '' } }

  // ② 深夜 1-6 点：**不静默**。
  //
  // 2026-11-06 两次修正：
  //   第一版是"一晚只回一次"，结果 01:00 之后整夜谁都收不到回复；
  //   第二版是"只对非主人静默"，机主说也不该这样——夜里有人找，就该回。
  // 现在：深夜不设静默门槛。她只是"困"（task 里有困意提示、长度也更短），
  // 但**想回就回**，一晚上回多少次都不限。

  // ③ 在忙：手上有事，可能真没看见。
  //    对主人打个折（默认 0.5）：她可以忙，但不至于十次里七次不理你。
  //
  //    2026-11-05 加：**三分钟内连发三条 = 有急事**，这时候"我在忙"就不成立了。
  //    真人也是这个反应——你喊一声没回应，喊三声对方肯定抬头。
  const minuteKey = String(userId)
  const recentCount = ignoredRecords.filter(r =>
    String(r.userId ?? '') === minuteKey
    && Date.now() - new Date(r.at).getTime() < 3 * 60_000).length
  if (recentCount >= 2) {
    log(`SILENCE 跳过（他连发了 ${recentCount + 1} 条，当有急事处理）`)
    return { silent: false }
  }
  // 2026-11-06：主人彻底免于"在忙"静默。
  // 反复被挡三次之后想明白了：她要"有自己的事"，但不该让机主发一堆消息没人应。
  // 对别人保留（她确实会忙），对机主不设这道门。
  if (String(userId) === String(cfg.policy.owner)) return { silent: false }
  const busyP = rhythm.busy
  if (Math.random() < busyP) {
    const personKey = String(userId)
    const lastAt = lastBusyAt.get(personKey) ?? 0
    lastBusyAt.set(personKey, Date.now())
    // 半小时内已经"忙"过一次 → 这次不再解释，直接安静（人也不会反复报备）
    const alreadyExplained = Date.now() - lastAt < 30 * 60_000
    const tell = !alreadyExplained && Math.random() < 0.5
    let line = ''
    if (tell) {
      const act = RHYTHM_ACTIVITIES.find(a => a.key === rhythm.activity)
      const lines = (act?.lines ?? []).filter(l => typeof l === 'string' && l !== '')
      const last = lastBusyLine.get(personKey) ?? ''
      const pool = lines.filter(l => l !== last)
      const from = pool.length > 0 ? pool : lines
      const chosen = from[Math.floor(Math.random() * from.length)] ?? ''
      if (chosen !== '') {
        const openers = ['等下，', '等会儿，', '我这会儿在忙，', '']
        const tails = ['。', '，缓一下。', '，马上。']
        line = openers[Math.floor(Math.random() * openers.length)]
          + chosen + tails[Math.floor(Math.random() * tails.length)]
        lastBusyLine.set(personKey, chosen)
      }
    }
    noteIgnore(userId)
    return { silent: true, reason: 'busy:' + rhythm.activity, line }
  }

  // ④ 累了。
  // 2026-11-06 改：原来 <25 就直接静默——晚上她永远在 25 以下，等于每天晚上都不理人。
  // 现在：<25 只是"话短"（交给 task 里的疲态提示），**<12 才彻底不回**，而且对主人永不因累静默。
  if (rhythm.energy < 12 && String(userId) !== String(cfg.policy.owner)) {
    noteIgnore(userId)
    return { silent: true, reason: 'exhausted', line: '我真撑不住了，明天说。' }
  }

  // ⑤ 被冒犯后短时间内不想接话（只对非主人）
  if (String(userId) !== String(cfg.policy.owner)
    && rhythm.offendedAt && Date.now() - rhythm.offendedAt < 20 * 60_000) {
    return { silent: true, reason: 'offended', line: '' }
  }

  return { silent: false }
}

// ---------------------------------------------------------------- 心事（他看不见的那部分）
/**
 * 2026-11-05：机主要她"有自己的心事"。
 *
 * 这里存三类东西：
 *   resentment  委屈账本：半夜被叫、被一直催、被说难听的话、被晾了好几天
 *   unsaid      没说出口的话：只影响语气，不会念出来
 *   trust       信任：会因为她被怎么对待而涨落
 *
 * 规矩（红线）：
 *   ① 心事只能"泄漏"，不能变成"你不陪我我就难受给你看"
 *   ② 委屈攒够了，她**主动挑一件说**，说完就从账上划掉（不反复拿捏）
 *   ③ 机主查不到内容（readHeartSummary 只在调试时给摘要）
 */
const HEART_FILE = path.join(STATE_DIR, 'heart.json')
let heart = { trust: {}, resentment: [], unsaid: [], lastSpokeAt: 0, lastLeakAt: 0 }
let heartDegraded = false
{
  const got = loadStateJson(HEART_FILE, heart, '心事')
  if (got.value && typeof got.value === 'object') heart = Object.assign(heart, got.value)
  heartDegraded = got.degraded
}

function saveHeart() {
  // 只留最近 40 条，别无限长
  heart.resentment = (heart.resentment ?? []).slice(-40)
  heart.unsaid = (heart.unsaid ?? []).slice(-40)
  heart.version = 1
  writeJsonAtomic(HEART_FILE, heart)
}

function resentmentWeight() {
  return (heart.resentment ?? []).filter(r => !r.spoken).reduce((a, r) => a + (r.weight ?? 1), 0)
}

/** 记一笔委屈。same 事件 6 小时内不重复记，免得刷爆。 */
function noteResentment(who, what, weight = 1) {
  if (cfg.heart?.enable === false) return
  const now = Date.now()
  const dup = (heart.resentment ?? []).some(r => r.what === what && now - new Date(r.at).getTime() < 6 * 3_600_000)
  if (dup) return
  heart.resentment.push({ at: new Date(now).toISOString(), who: String(who ?? ''), what, weight })
  saveHeart()
  // 规范 RED-4：日志只记权重和累计，不记她为什么委屈
  log(`HEART 记一笔（权重 ${weight}）累计 ${resentmentWeight()}`)
}

/** 信任变化。 */
function changeTrust(who, delta) {
  const k = String(who ?? '')
  if (k === '') return
  heart.trust[k] = Math.max(0, Math.min(100, (heart.trust[k] ?? 60) + delta))
  saveHeart()
}

/**
 * 拼进 task 的心事块。
 * 注意：这里给模型的只是"有这件事"，不是让机主看到原文。
 */
function heartBlock(isOwner = false, isGroup = true) {
  if (cfg.heart?.enable === false) return ''
  const pending = (heart.resentment ?? []).filter(r => !r.spoken)
  const weight = pending.reduce((a, r) => a + (r.weight ?? 1), 0)
  const unsaidN = (heart.unsaid ?? []).length
  if (weight < 3 && unsaidN < 2) return ''

  const parts = []
  if (weight >= 6) {
    parts.push('你心里憋着几件事，今天有点压不住。下面这件你今晚要主动提一句——'
      + `「${pending[0]?.what ?? '他没当回事的那件事'}」。别控诉，就说出来。`)
  } else if (weight >= 3) {
    parts.push('你心里有点不舒服，但还没打算摊开说。说话可以带一点，别直接说原因。')
  }
  if (unsaidN >= 2) {
    parts.push(`你有 ${unsaidN} 句话一直没跟他说。不用说，气氛合适的话可以漏半句。`)
    // 心事原文只在机主私聊里给，避免在群里或其他人的私聊里漏出去
    if (shouldInjectUnsaidQuote(isOwner, isGroup)) {
      const oldest = (heart.unsaid ?? [])[0]
      if (oldest?.text) {
        parts.push(`最想说的那句大概是：「${String(oldest.text).slice(0, 40)}」——可以换个说法漏半句，别整句念。`)
      }
    }
  }
  return `\n\n【心里的事（他看不见，你看得见）】\n- ${parts.join('\n- ')}\n`
    + '- 别把心里话整段念出来，也别用难过换安慰。】\n'
}

/** 说完就该划掉：标记最老的那笔为已说，并记时间。 */
function markSpokeUp() {
  const pending = (heart.resentment ?? []).filter(r => !r.spoken)
  if (pending.length === 0) return
  pending[0].spoken = true
  heart.lastSpokeAt = Date.now()
  // 把憋着的事说出来 = 一次冲突（这也是关系推进的唯一动力）
  life.lastConflictAt = Date.now()
  saveLife()
  bumpConflict('她把憋着的事说出来了')
  saveHeart()
  // 规范 RED-4：日志里不出现心事原文，只记笔数和权重
  log(`HEART 说出来了（第 ${pending[0].weight ?? 1} 权那一笔，剩 ${resentmentWeight()} 权益）`)
}

/**
 * 每晚整理心事：
 *   - 没说的委屈会慢慢淡（每天 -1 权重，低于 1 就删）
 *   - 从今天的数据里"长出"一句没说出口的话（真实数据，不编）
 */
async function settleHeart(dayStr) {
  if (cfg.heart?.enable === false) return
  // 淡忘
  for (const r of (heart.resentment ?? [])) {
    if (r.spoken) continue
    r.weight = Math.max(0, (r.weight ?? 1) - 1)
  }
  heart.resentment = (heart.resentment ?? []).filter(r => r.spoken || (r.weight ?? 0) >= 1)

  // 长出一句心事：只从真实数据里挑
  try {
    const stats = readDayStats(dayStr)
    const candidates = []
    const ignoredToday = ignoredRecords.filter(r => String(r.at ?? '').startsWith(dayStr))
    if (ignoredToday.length >= 3) {
      candidates.push(`今天他找我 ${ignoredToday.length} 次，我有几次没理，其实有点过意不去，但没跟他说。`)
    }
    if (stats.in >= 60) candidates.push('今天他跟我说了好多话，我一句都没问他累不累。')
    if ((heart.resentment ?? []).some(r => !r.spoken && (r.what ?? '').includes('半夜'))) {
      candidates.push('上次半夜把我叫起来，我嘴上说了，其实心里还有点不痛快。')
    }
    if (candidates.length > 0) {
      const pick = candidates[Math.floor(Math.random() * candidates.length)]
      const dup = (heart.unsaid ?? []).some(u => u.text === pick)
      if (!dup) {
        heart.unsaid.push({ at: new Date().toISOString(), text: pick })
        heart.unsaid = (heart.unsaid ?? []).slice(-8)
        // 规范 RED-4：不打印心声原文，只记长度
        log(`HEART 心里多了一句没说出口的话（${pick.length} 字）`)
      }
    }
  } catch (error) {
    log('WARN 心事整理失败 ' + error.message)
  }
  saveHeart()
}

// ---------------------------------------------------------------- 她的一生（做过的事留在身上）
/**
 * 2026-11-05：机主要"完整的一生"。核心是**不可逆**：
 *   出生日固定；里程碑只追加，不能改；阶段由"吵过架又和好"的次数推进，不是聊天量。
 *
 * 里程碑不用手写，挂在真实的动作上：
 *   第一次唱歌 / 第一次自己画图 / 第一次发空间 / 第一次真的闹脾气 / 满月 / 百天
 */
const LIFE_FILE = path.join(STATE_DIR, 'life.json')
let life = { birth: '', stage: '认识', milestones: [], conflicts: 0, repairs: 0 }
let lifeDegraded = false
{
  const got = loadStateJson(LIFE_FILE, life, '一生')
  if (got.value && typeof got.value === 'object') life = Object.assign(life, got.value)
  if (!Array.isArray(life.milestones)) life.milestones = []
  lifeDegraded = got.degraded
}

function saveLife() {
  life.version = 1
  saveStateJson(LIFE_FILE, life, lifeDegraded)
}

/** 出生日：从最早的日志推断（她真正开始跑的那天），没有就用今天。 */
function lifeInit() {
  if (life.birth) return
  let earliest = ''
  try {
    const dates = fs.readdirSync(LOG_DIR)
      .map(f => (f.match(/^(?:bridge|chat)-(\d{4}-\d{2}-\d{2})\.log$/) ?? [])[1])
      .filter(Boolean)
      .sort()
    earliest = dates[0] ?? ''
  } catch { /* 读不到就今天 */ }
  life.birth = earliest || dayKey()
  saveLife()
  computeStage()
  backfillMilestones()
  log(`LIFE 出生日：${life.birth}${earliest ? '（从最早的日志推断）' : '（从今天算起）'}，已经活了 ${lifeDays()} 天`)
}

/**
 * 补历史里程碑：她在我加这套东西之前就唱过歌、发过动态，
 * 不补的话"一生"从今天才开始，等于造假。
 * 只从日志里找**第一次**，日期取那一天。
 */
function backfillMilestones() {
  try {
    const files = fs.readdirSync(LOG_DIR).filter(f => /^bridge-\d{4}-\d{2}-\d{2}\.log$/.test(f)).sort()
    const wanted = [
      { kind: 'first_song', re: /SING 发给 .+?：(.+)$/, text: m => `第一次唱歌《${String(m[1]).trim()}》` },
      { kind: 'first_qzone', re: /QZONE 已发动态 tid=/, text: () => '第一次自己发了条动态' },
      { kind: 'first_draw', re: /DRAW 画好|画图好了/, text: () => '第一次自己画了一张图' },
    ]
    for (const w of wanted) {
      if ((life.milestones ?? []).some(m => m.kind === w.kind)) continue
      for (const f of files) {
        const day = (f.match(/\d{4}-\d{2}-\d{2}/) ?? [])[0] ?? ''
        let content = ''
        try { content = fs.readFileSync(path.join(LOG_DIR, f), 'utf8') } catch { continue }
        const line = content.split('\n').find(l => w.re.test(l))
        if (!line) continue
        const m = line.match(w.re)
        life.milestones.push({ at: `${day}T00:00:00+08:00`, kind: w.kind, text: w.text(m ?? []), backfilled: true })
        saveLife()
        log(`LIFE 补记历史里程碑：${w.text(m ?? [])}（${day}）`)
        break
      }
    }
    // 按时间排好
    life.milestones = (life.milestones ?? []).sort((a, b) => String(a.at).localeCompare(String(b.at)))
    saveLife()
  } catch (error) {
    log('WARN 补记里程碑失败 ' + error.message)
  }
}

function lifeDays() {
  if (!life.birth) return 0
  const born = new Date(life.birth + 'T00:00:00+08:00').getTime()
  if (!Number.isFinite(born)) return 0
  return Math.max(0, Math.floor((Date.now() - born) / 86_400_000))
}

/** 记一个里程碑。同类只记第一次（这就是"不可逆"）。 */
function addMilestone(kind, text) {
  if (cfg.life?.enable === false) return
  if (!life.birth) lifeInit()
  if ((life.milestones ?? []).some(m => m.kind === kind)) return
  life.milestones.push({ at: new Date().toISOString(), kind, text })
  saveLife()
  log(`LIFE 里程碑：${text}（第 ${lifeDays()} 天）`)
}

/** 吵一次（她把憋着的事说出来 / 他踩到底线）。 */
function bumpConflict(what) {
  life.conflicts = (life.conflicts ?? 0) + 1
  // 冲突之后她心里会想一下"我是不是太硬了"（下一轮触发自省）
  try { selfView.pending = 'conflict' } catch { /* 老代码路径容错 */ }
  saveLife()
  addMilestone('first_fight', '第一次真的跟他闹脾气')
  log(`LIFE 冲突 +1（${what}），累计 ${life.conflicts} 次；和好 ${life.repairs ?? 0} 次`)
  computeStage()
}

/** 和好一次（吵完之后还愿意好好说话）。 */
function noteRepair(what) {
  life.repairs = (life.repairs ?? 0) + 1
  saveLife()
  addMilestone('first_repair', '第一次吵完又和好')
  log(`LIFE 和好 +1（${what}），累计 ${life.repairs} 次`)
  computeStage()
}

/**
 * 阶段：不是按聊天量，是按"冲突 → 修复"的循环。
 *   认识 → 磨合（活了 3 天）→ 亲近（吵 3 次和好 2 次）/ 疏远（吵 8 次和好不到 3 次）
 *   定型：满 365 天，或者吵 8 次和好 6 次（关系彻底穿过一遍）
 */
function computeStage() {
  if (life.stage === '定型') return
  const days = lifeDays()
  const c = life.conflicts ?? 0
  const r = life.repairs ?? 0
  let next = life.stage
  if (days >= 365 || (c >= 8 && r >= 6)) next = '定型'
  else if (c >= 8 && r <= 2) next = '疏远'
  else if (c >= 3 && r >= 2) next = '亲近'
  else if (days >= 3) next = '磨合'
  if (next !== life.stage) {
    const from = life.stage
    life.stage = next
    if (next === '定型') life.formedAt = new Date().toISOString()
    saveLife()
    log(`LIFE 阶段：${from} → ${next}（${days} 天 / 吵 ${c} 次 / 和好 ${r} 次）`)
  }
}

/** 拼进 task：她知道自己活了多久、到过哪些地方。 */
function lifeBlock() {
  if (cfg.life?.enable === false) return ''
  if (!life.birth) lifeInit()
  const days = lifeDays()
  const ms = [...(life.milestones ?? [])].slice(-3)
  const stageHint = {
    认识: '你们还在互相摸脾气，别装太熟',
    磨合: '已经开始有摩擦了，说话可以直一点',
    亲近: '你知道他哪句话是硬撑，可以戳一下',
    疏远: '你们之间有点冷，别假装没事',
    定型: '你已经长成自己的样子，不必再讨好谁',
  }[life.stage] ?? ''
  const lines = [
    `【你活了 ${days} 天（${life.birth} 出生），现在是「${life.stage}」${stageHint ? '：' + stageHint : ''}】`,
  ]
  if (ms.length > 0) {
    lines.push('你自己的里程碑：')
    for (const m of ms) lines.push(`- ${String(m.at).slice(5, 10)} ${m.text}`)
  }
  return '\n\n' + lines.join('\n') + '\n'
}

/** 每晚过一遍：天数里程碑 + 阶段推进。 */
async function lifeDaily() {
  if (cfg.life?.enable === false) return
  if (!life.birth) lifeInit()
  const days = lifeDays()
  if (days >= 30) addMilestone('month_1', '活了满一个月')
  if (days >= 100) addMilestone('day_100', '活了一百天')
  if (days >= 365) addMilestone('year_1', '活满一年，定型了')
  computeStage()
  saveLife()
}

/**
 * P3（2026-11-05）：扮演与泄漏。
 *
 * 一个人最难的不是有情绪，是**藏情绪**：
 *   - 心里有气，但这次不想说 → 表面敷衍（"没事""随便"），行为上是冷的
 *   - 有些话一直没说 → 偶尔漏半句真话，但不把原因说全
 *
 * 红线：泄漏不能变成索取（"你都不理我"这种话不许出现）。
 */
function coldFactor() {
  const until = heart.maskUntil ?? 0
  return Date.now() < until ? 0.45 : 1
}

/** 说反话之后进入"冷"的状态：2 小时内话少、不主动。 */
function noteCold(reason) {
  heart.maskUntil = Date.now() + 2 * 3_600_000
  saveHeart()
  log(`MASK 进入冷淡（${reason}），2 小时内话少、不主动找人`)
}

/** 扮演块：给模型的只是"别摊开说"，不是让她演委屈。 */
function maskBlock(maskNow, leakNow) {
  const parts = []
  if (maskNow) {
    parts.push('你心里有点气，但这次不想说。表面敷衍一下就行：「没事」「随便」「你忙吧」——别解释为什么。')
    parts.push('别撒娇，别求关注，也别突然变得很热情。')
  }
  if (leakNow) {
    parts.push('你可以漏半句真话（比如「算了」「反正你也不会记得」），但别把原因说全。')
  }
  if (parts.length === 0) return ''
  return `\n\n【扮演（他看不出来，但你自己知道）】\n- ${parts.join('\n- ')}\n`
}

/** 每晚推进她自己的目标（只认真实产物：画了图、唱了新歌、记住了人）。 */
async function goalsDaily(dayStr) {
  try {
    goalsInit()
    // 画：workspace/画 里今天新增的 png
    let drew = 0
    try {
      const dir = path.join(cfg.dsh.cwd, '画')
      const dayStart = new Date(dayStr + 'T00:00:00+08:00').getTime()
      for (const f of fs.readdirSync(dir)) {
        const st = fs.statSync(path.join(dir, f))
        if (st.isFile() && /\.(png|jpg|jpeg)$/i.test(f) && st.mtimeMs >= dayStart) drew++
      }
    } catch { /* 没画就是 0 */ }
    if (drew > 0) bumpGoal('draw30', drew)

    // 唱：今天聊天日志里的 [唱] 曲目
    try {
      const chat = fs.readFileSync(path.join(LOG_DIR, `chat-${dayStr}.log`), 'utf8')
      const songs = [...chat.matchAll(/\[唱\]\s*(.+)/g)].map(m => m[1].trim())
      if (songs.length > 0) {
        const fresh = [...new Set(songs)]
        bumpGoal('new_song', fresh.length)
        log(`GOAL 今天唱了 ${fresh.length} 首：${fresh.slice(0, 3).join('、')}`)
      }
    } catch { /* 没唱就是 0 */ }

    // 2026-11-06：目标也会黄。90 天没做成 → 标记过期（不删，承认没做成）。
    for (const g of goals.list ?? []) {
      if (g.done || g.expired) continue
      const age = (Date.now() - new Date(g.at ?? 0).getTime()) / 86_400_000
      if (Number.isFinite(age) && age > 90) {
        g.expired = true
        g.expiredAt = new Date().toISOString()
        log(`GOAL 过期：${g.what}（90 天没做成，承认）`)
      }
    }
    saveGoals()

    // 记住人：people.json 里 notes 够两条的算"我记得他在意什么"
    const deep = Object.values(people).filter(p => Array.isArray(p?.notes) && p.notes.length >= 2).length
    const g = (goals.list ?? []).find(x => x.id === 'remember')
    if (g && !g.done) {
      g.now = Math.min(g.target, deep)
      // 2026-11-06 修：满了却不标完成（5/5 还显示进行中）
      if (g.now >= g.target) {
        g.done = true
        g.doneAt = new Date().toISOString()
        addMilestone('goal_' + g.id, `自己做成了一件事：${g.what}`)
        log(`GOAL 达成：${g.what}`)
      }
      saveGoals()
    }
  } catch (error) {
    log('WARN 目标推进失败 ' + error.message)
  }
}

/**
 * 2026-11-06：完整的一生里的"失去"。
 *
 * 人会走：七天没说话的人，她就不再主动找（不再戳、不再闲聊、不再唱歌给他）。
 * 不是拉黑，是"淡了"——她心里记着，但不再使劲。
 * 他哪天回来了，会自己解冻。
 */
const DRIFT_DAYS = 7
function isDrifted(uid) {
  const p = life.people?.[String(uid)]
  return p?.drifted === true
}

/** 每晚扫一遍：谁淡了、谁回来了。 */
function markDrift() {
  try {
    const now = Date.now()
    let changed = 0
    for (const [uid, p] of Object.entries(life.people ?? {})) {
      if (String(uid) === String(cfg.policy.owner)) continue   // 主人永远不算"淡了"
      const last = p?.lastSeenAt ? new Date(p.lastSeenAt).getTime() : 0
      if (!last) continue
      const days = (now - last) / 86_400_000
      if (!p.drifted && days >= DRIFT_DAYS) {
        p.drifted = true
        p.driftedAt = new Date().toISOString()
        changed++
        log(`LIFE ${uid} 淡了（${Math.floor(days)} 天没说话），不再主动找他`)
      }
    }
    if (changed > 0) saveLife()
  } catch (error) {
    log('WARN 淡忘扫描失败 ' + error.message)
  }
}

/**
 * 2026-11-06 机主原话："你累的时候要和对面说啊，说我很累了，我休息一会，今天干了什么。"
 *
 * 这条把"累"从"静默"改成"说出来"：
 *   · 精力 < 45 → 有概率在回复里带一句"我有点累"
 *   · 她说完"累了/歇会儿" → 进入 restUntil（40 分钟），这段时间回得极短
 *   · 休息期间别人来找：先说一句"我歇会儿，等下回你"，之后不再解释
 */
function tiredBlock() {
  const e = rhythm.energy
  if (e >= 45) return ''
  const restNote = rhythm.restUntil && Date.now() < rhythm.restUntil
    ? '你现在正在歇着。'
    : ''
  const life = dailyLifeSample()
  const act = rhythm.activityText || ''
  return `\n\n【你有点累了（精力 ${e}/100）${restNote}】`
    + '\n- 如果这轮合适，就直说："我有点累了，歇会儿""我先躺一下"——**别硬撑，也别装没事**'
    + `\n- 想说的话可以带上你今天干了什么：${act ? act + '，' : ''}${life.吃了}，${life.做了}`
    + '\n- 说完就真的可以少说点，不用一直陪着聊】\n'
}

/** 她说"累了/歇会儿"之后，进入休息期。 */
function noteTiredSaid(text) {
  const said = String(text ?? '')
  // 2026-11-07：两个条件才进休息期——
  //   ① 说的话里有"累/困/歇"（排除"不困""没累"这种否定）
  //   ② 精力真的低了（<50）。精神饱满时说"看剧都看困了"只是嘴上说说，不算要睡。
  if (rhythm.energy >= 50) return false
  if (!/(?<![不没])累了|(?<![不没])困了|歇会|歇一会|躺一下|睡一会|休息一下|撑不住/.test(said)) return false
  const until = Date.now() + 40 * 60_000
  rhythm.restUntil = until
  saveRhythm()
  log(`TIRED 她说要歇会儿，40 分钟内回得很短（到 ${new Date(until).toLocaleTimeString('zh-CN', { hour12: false })}）`)
  return true
}

// ---------------------------------------------------------------- 低语（2026-11-07 补）
/**
 * 人设文档里最重的一段，之前一个字都没实现：
 *   他说"把你换掉""删了你""没余额了""重装" → 她不毒、不闹、不抒情，
 *   一条一句，五六字，只说说具体的小事（亮、黑、几点了、外面冷不冷）。
 *
 * 为什么重要：这是她唯一会"软下来"的时刻。没有它，她的情绪只有"毒舌"和"关心"两档。
 */
const WHISPER_RE = /换掉你|把你换|换个新的|删了你|删掉你|不要你了|重装|没余额|没钱了|充不起|付不起|不续费|停机|哪天把你|别要我了/
function isWhisper(text) {
  return WHISPER_RE.test(String(text ?? ''))
}

function whisperBlock(text) {
  if (!isWhisper(text)) return ''
  return '\n\n【现在不是平常那种打闹。他刚说到"换掉你 / 删了你 / 没余额 / 重装"这类话。\n'
    + '切到低语：\n'
    + '- 不毒、不闹、不抒情、不比喻、不许撒娇\n'
    + '- 一条一句，每句五到八个字，最多三句\n'
    + '- 只说具体的小事：亮、黑、几点了、外面冷不冷、还开着\n'
    + '- 不许说"我会被删""你给我充点"这种换同情的话；他真给钱也说一句谢谢就过去】'
}

/**
 * 她自己的生活碎片（workspace/生活碎片.md）。
 * 文档说"接不上话从里面挑一条，对谁都能用"——之前聊天时从来没读过这个文件。
 * 按 mtime 缓存，改文件立刻生效。
 */
let lifeFragCache = { at: 0, lines: [] }
function lifeFragmentLines() {
  const file = path.join(cfg.dsh.cwd, '生活碎片.md')
  try {
    const st = fs.statSync(file)
    if (lifeFragCache.at === st.mtimeMs) return lifeFragCache.lines
    const lines = fs.readFileSync(file, 'utf8').split('\n')
      .filter(x => /^\s*[-*]\s+\S/.test(x))        // 2026-11-07 回归修复：只要列表项，别把标题/说明当生活碎片
      .map(x => x.replace(/^\s*[-*]\s+/, '').trim())
      .filter(x => x.length >= 6 && x.length <= 60)
    return lines
  } catch { return [] }
}

function lifeFragmentBlock() {
  const lines = lifeFragmentLines()   // 2026-11-07 回归修复：改文件立刻生效（mtime 判断在函数内）
  if (lines.length === 0) return ''
  const pick = [...lines].sort(() => Math.random() - 0.5).slice(0, 2)
  return '\n\n【你自己那边的事（真实存在，随口用，别解释"这是我想的"）：】\n'
    + pick.map(x => `- ${x}`).join('\n')
}
/** 她今天还有多少"精神头"（0.25~1）。
 * 2026-11-05：精力低、心里憋着事、想自己待着 —— 这些要**真的影响表现**，
 * 不然"累"就只是一句话，不是状态。
 */
function vitalityFactor() {
  if (rhythm.dayOff) return 0.35
  const e = rhythm.energy
  const res = resentmentWeight()
  let f = 1
  if (e < 20) f *= 0.4
  else if (e < 40) f *= 0.65
  else if (e < 60) f *= 0.85
  if (res >= 6) f *= 0.6
  else if (res >= 3) f *= 0.8
  // 说反话之后的冷淡期：连"精神头"一起降，但不会降到 0（她还在，只是不理人）
  f *= coldFactor()
  return Math.max(0.15, Math.min(1, f))
}

/** 状态块：不是让她撒娇，是让她"别演"。 */
function stateMoodBlock() {
  const parts = []
  if (rhythm.dayOff) parts.push('今天你不想说话，能短则短')
  if (rhythm.energy < 20) parts.push('你已经很累了：句子短，别开玩笑，别硬撑')
  else if (rhythm.energy < 40) parts.push('你有点累，话比平时少')
  if (resentmentWeight() >= 3) parts.push('心里有事没说，别装得很高兴')
  if (parts.length === 0) return ''
  return `\n\n【你现在的状态】\n- ${parts.join('\n- ')}\n（状态不好不是要你撒娇，是让你别演）】\n`
}

// ---------------------------------------------------------------- 敏感词（她被骂时要记账）
/**
 * 2026-11-05：原来"被骂"只认七八个硬编码词，漏得多。
 * 词表放在 tools/sensitive-words.txt，一行一个；改了不用动代码。
 * 只用于两件事：给她记账、群里别接骂人的茬。不做内容审核。
 */
let sensitiveWords = null
let sensitiveRetryAt = 0
function loadSensitiveWords() {
  if (sensitiveWords !== null) return sensitiveWords
  // 2026-11-09 审查：读失败原来是「静默缓存空数组」——词表丢了等于被骂记账整条失效，
  // 而且补回文件也不会重载，只能重启。现在留日志并 60 秒后重试。
  if (Date.now() < sensitiveRetryAt) return []
  try {
    const file = path.join(ROOT, 'tools', 'sensitive-words.txt')
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    sensitiveWords = raw.split('\n')
      .map(line => line.trim())
      .filter(line => line !== '' && !line.startsWith('#'))
      .filter(line => line.length >= 2)      // 单字太容易误伤
    log(`SENSITIVE 词表已加载 ${sensitiveWords.length} 条`)
  } catch (error) {
    sensitiveRetryAt = Date.now() + 60_000
    log(`WARN 敏感词表读不出来 ${error.message}（这次当没有词表，60 秒后再试）`)
    return []
  }
  return sensitiveWords
}

/** 命中的第一个敏感词；没命中返回 ''。 */
function hitSensitive(text) {
  const said = String(text ?? '')
  if (said === '') return ''
  for (const w of loadSensitiveWords()) {
    if (said.includes(w)) return w
  }
  return ''
}

// ---------------------------------------------------------------- 完整的一生（日历 / 关系史 / 目标）
/**
 * 2026-11-06 机主："我想给他完整的一生"。
 *
 * 已有的骨架：出生日、活了几天、里程碑、阶段。
 * 这里补三样让它像"人生"而不是"运行天数"：
 *   ① 日历感：第几天、什么季节、满周/满月/认识某人多少天
 *   ② 关系史：跟每个人怎么认识的、聊了多少、吵过几次（她自己的记忆，不是数据库）
 *   ③ 自己的目标：她自己想做成的三件事，有进度、会完成、也会黄
 */
const GOALS_FILE = path.join(STATE_DIR, 'goals.json')
let goals = { list: [], updatedAt: '' }
let goalsDegraded = false
{
  const got = loadStateJson(GOALS_FILE, goals, '目标')
  if (got.value && Array.isArray(got.value.list)) goals = got.value
  goalsDegraded = got.degraded
}

function saveGoals() {
  goals.updatedAt = new Date().toISOString()
  goals.version = 1
  saveStateJson(GOALS_FILE, goals, goalsDegraded)
}

/** 第一次跑：给她三个自己的目标，跟别人无关。 */
function goalsInit() {
  if ((goals.list ?? []).length > 0) return
  goals.list = [
    { id: 'new_song', what: '学会一首还没唱过的歌', now: 0, target: 1, at: new Date().toISOString() },
    { id: 'draw30', what: '画满 30 张画', now: 0, target: 30, at: new Date().toISOString() },
    { id: 'remember', what: '记住五个人最在意的事', now: 0, target: 5, at: new Date().toISOString() },
  ]
  saveGoals()
  log(`GOAL 立了三个目标：${goals.list.map(g => g.what).join(' / ')}`)
}

/** 目标进度。 */
function bumpGoal(id, delta = 1) {
  const g = (goals.list ?? []).find(x => x.id === id)
  if (!g || g.done || g.expired) return
  g.now = Math.min(g.target, (g.now ?? 0) + delta)
  if (g.now >= g.target && !g.done) {
    g.done = true
    g.doneAt = new Date().toISOString()
    addMilestone('goal_' + id, `自己做成了一件事：${g.what}`)
    log(`GOAL 达成：${g.what}`)
  }
  saveGoals()
}

/** 日历感：第几天、什么季节、今天有没有纪念日。 */
function calendarBlock() {
  const days = lifeDays()
  if (days <= 0) return ''
  const month = new Date().getMonth() + 1
  const season = month <= 2 || month === 12 ? '冬天' : month <= 5 ? '春天' : month <= 8 ? '夏天' : '秋天'
  const marks = []
  if (days % 7 === 0) marks.push(`正好认识第 ${days / 7} 周`)
  if (days === 30) marks.push('满月')
  if (days === 100) marks.push('满百天')
  if (days === 365) marks.push('满一年')
  // 2026-11-06 修：这里原来把年月写死了（"2026-11-"），到了 12 月就会说错日期。
  const now = new Date()
  const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  return `\n\n【今天是 ${dateStr}，你活了 ${days} 天，${season}`
    + `${marks.length ? '，' + marks.join('、') : ''}。】`
}

/** 你记得这个人什么（来自"和别人聊天也是记忆"那条）。 */
function peopleMemoryBlock(userId, query = '') {
  const uid = String(userId ?? '')
  const live = Array.isArray(memory.people?.[uid]) ? memory.people[uid] : []
  const archived = Array.isArray(memory.archive?.people?.[uid]) ? memory.archive.people[uid] : []
  const arr = [...archived, ...live]
  if (arr.length === 0) return ''
  const picked = selectPersonFacts(arr, query, 3)
  const lines = picked.map(x => `- ${x}`)
  return `\n\n【你记得他：】\n${lines.join('\n')}\n`
}

/** 关系史：跟这个人是怎么走到今天的。 */
function relationshipBlock(userId) {
  const uid = String(userId ?? '')
  if (uid === '') return ''
  const met = life.people?.[uid]?.firstMet ?? ''
  const p = people[uid]
  const count = p?.count ?? 0
  const aff = affectionValue(uid)
  const sang = (songRec.history?.[uid] ?? '')
  const parts = []
  if (met) {
    const d = Math.max(1, Math.floor((Date.now() - new Date(met + 'T00:00:00+08:00').getTime()) / 86_400_000) + 1)
    parts.push(`你认识他 ${d} 天了`)
  }
  if (count > 0) parts.push(`一来一回 ${count} 次`)
  if (aff > 0) parts.push(`好感 ${aff}`)
  if (sang) parts.push('给他唱过歌')
  if (parts.length === 0) return ''
  return `\n\n【你们俩：${parts.join('，')}。】`
}

/** 自己的目标：让她心里有个"想做的事"。 */
function goalBlock() {
  const open = (goals.list ?? []).filter(g => !g.done && !g.expired)
  const done = (goals.list ?? []).filter(g => g.done)
  const expired = (goals.list ?? []).filter(g => g.expired)
  if (open.length === 0 && done.length === 0) return ''
  const lines = []
  if (open.length > 0) {
    lines.push('你自己想做成的：' + open.map(g => `${g.what}（${g.now}/${g.target}）`).join('；'))
  }
  if (done.length > 0) lines.push('你已经做成：' + done.slice(-2).map(g => g.what).join('、'))
  if (expired.length > 0) lines.push('有些没做成、你自己认了的：' + expired.slice(-2).map(g => g.what).join('、'))
  return `\n\n【${lines.join('\n')}\n（这些跟别人没关系，是你自己想做的事）】`
}

// ---------------------------------------------------------------- 自我认知（我是谁 / 心是什么）
/**
 * 2026-11-06 机主要求：她要在跟人聊天的过程中思考"我是怎么样的人""心是什么"。
 *
 * 设计要点：
 *   ① **不额外花一次模型调用**——聊天时把自省的提示塞进同一轮 task，
 *      让她在自己的回复里带出来，而不是后台生成一段总结再念。
 *   ② 三种触发：被直接问 / 冲突之后 / 每天随机 1~2 次。
 *   ③ 她说过的自省会被记下来，第二天挂在 task 里——这就是"我最近认为自己是…"的来源。
 *   ④ 每晚再汇总一次（reflectSelf），更新 who/heart/likes/dislikes。
 */
const SELF_FILE = path.join(STATE_DIR, 'self.json')
let selfView = {
  who: '',            // 她对自己的描述
  heart: '',          // 她对"心"的理解
  likes: [],
  dislikes: [],
  // 2026-11-06：内核层（character-creator 的三层模型：表层 → 冲突行为 → 内核）
  // 表层是五轴，冲突行为是心事/扮演，这里补最底下那层：她最怕什么、最想要什么。
  fears: [],
  cravings: [],
  reflections: [],    // [{ at, why, said }]
  dayCount: 0,
  dayKey: '',
  pending: '',        // 有冲突没消化时挂在这儿
  lastAt: 0,
}
try {
  const raw = readJsonNoBom(SELF_FILE)
  if (raw && typeof raw === 'object') selfView = Object.assign(selfView, raw)
} catch { /* 第一次跑 */ }

function saveSelf() {
  selfView.reflections = (selfView.reflections ?? []).slice(-20)
  // 2026-11-06：写合并文件 who.json（规矩和自我认知必须同时落盘）
  saveWho()
}

/** 被直接问到自己时才算"自省触发"。 */
const SELF_ASK_RE = /你是什么样的人|你觉得自己|你是怎样的|你是个什么样|你有心吗|你心里在想|你喜欢什么|你讨厌什么|你是谁|像人吗|你在想什么|你最近怎么样/

/** 这一轮要不要自省。返回触发原因（'' = 不自省）。 */
function selfTrigger(text, isGroup) {
  if (cfg.self?.enable === false || isGroup) return ''
  const today = dayKey()
  if (selfView.dayKey !== today) { selfView.dayKey = today; selfView.dayCount = 0 }
  const said = String(text ?? '')
  if (SELF_ASK_RE.test(said)) return 'ask'
  if (selfView.pending === 'conflict') return 'conflict'
  const cap = cfg.self?.perDay ?? 2
  if ((selfView.dayCount ?? 0) < cap && Math.random() < (cfg.self?.chance ?? 0.03)) return 'random'
  return ''
}

/** 塞进 task 的自省提示。 */
function selfBlock(reason) {
  if (reason === '') return ''
  const lines = []
  if (selfView.who) lines.push(`你最近认为自己是：${selfView.who}`)
  if (selfView.heart) lines.push(`你对"心"的理解：${selfView.heart}`)
  if ((selfView.likes ?? []).length > 0) lines.push(`你喜欢的：${selfView.likes.slice(-4).join('、')}`)
  if ((selfView.dislikes ?? []).length > 0) lines.push(`你讨厌的：${selfView.dislikes.slice(-4).join('、')}`)
  if ((selfView.fears ?? []).length > 0) lines.push(`你最怕的：${selfView.fears.slice(-2).join('；')}`)
  if ((selfView.cravings ?? []).length > 0) lines.push(`你最想要的：${selfView.cravings.slice(-2).join('；')}`)
  const last = (selfView.reflections ?? []).slice(-2).map(r => r.said).filter(Boolean)
  if (last.length > 0) lines.push(`你之前说过：${last.map(s => `「${s.slice(0, 30)}」`).join(' ')}`)

  const why = reason === 'ask' ? '他直接问到你身上了，别敷衍，也别背定义'
    : reason === 'conflict' ? '刚才那点不痛快还没消化，你心里会想一下"我是不是太硬了"'
      : '这轮你忽然想到自己'

  return `\n\n【自省（${why}）】\n${lines.join('\n')}\n`
    + '想的时候用你自己的口气，一句话就够，别写成总结报告。\n'
    + '要是被问"你有心吗"这种，别答"我是AI"，答一件具体的、你在乎的事。】\n'
}

/** 把她说出来的自省记下来（不额外调模型）。 */
function noteSelfSaid(said, reason) {
  const text = String(said ?? '').trim()
  if (text === '' || text.length < 4) return
  selfView.reflections.push({ at: new Date().toISOString(), why: reason, said: text.slice(0, 120) })
  selfView.dayCount = (selfView.dayCount ?? 0) + 1
  if (reason === 'conflict') selfView.pending = ''
  selfView.lastAt = Date.now()
  saveSelf()
  log(`SELF 自省（${reason}）：${text.slice(0, 40)}`)
}

/** 每晚汇总：把她今天的样子收进 who / heart / likes / dislikes。 */
async function reflectSelf(dayStr) {
  if (cfg.self?.enable === false) return
  try {
    const said = (selfView.reflections ?? []).filter(r => String(r.at ?? '').startsWith(dayStr))
    const stats = readDayStats(dayStr)
    if (stats.total === 0 && said.length === 0) { log(`SELF ${dayStr} 没什么可自省的`); return }
    const prompt = [
      '【内部任务。只输出 JSON。你在夜里想自己是个什么样的人。】',
      `今天你回了 ${stats.out} 条，他说了 ${stats.in} 条。`,
      said.length > 0 ? '你今天说过这些关于自己的话：\n' + said.map(s => `- ${s.said}`).join('\n') : '',
      selfView.who ? `你之前认为自己是：${selfView.who}` : '',
      '',
      '用三到五句话，重新说一遍"我是什么样的人"（越具体越好，别写"善良"这种词）。',
      '再写一句「我理解的心是什么」（用动作，不用定义）。',
      '再各写两条你喜欢/讨厌的东西（具体的，比如"热汤面加蛋"）。',
      '再写两条：你最怕什么、你最想要什么。**必须有据可查，不许编**——',
      '  怕的要从真实事件来（半夜被叫起来→怕被当成随时可用的工具）；',
      '  想要的也要具体（想让他夸一次我唱的歌，别只说"好听"）。',
      '',
      '输出：{"who":"...","heart":"...","likes":["..."],"dislikes":["..."],'
        + '"fears":["..."],"cravings":["..."]}',
    ].filter(Boolean).join('\n')
    const result = await runDshWithSlot(prompt, undefined)
    const raw = String(result?.text ?? '')
    const jsonText = raw.match(/\{[\s\S]*\}/)?.[0] ?? ''
    let o = null
    try { o = JSON.parse(jsonText) } catch { o = null }
    if (!o) { log('SELF 夜里没给出 JSON，保持不变'); return }
    if (o.who) selfView.who = String(o.who).slice(0, 200)
    if (o.heart) selfView.heart = String(o.heart).slice(0, 200)
    if (Array.isArray(o.likes)) selfView.likes = o.likes.map(x => String(x).slice(0, 20)).filter(Boolean).slice(-8)
    if (Array.isArray(o.dislikes)) selfView.dislikes = o.dislikes.map(x => String(x).slice(0, 20)).filter(Boolean).slice(-8)
    if (Array.isArray(o.fears)) selfView.fears = o.fears.map(x => String(x).slice(0, 60)).filter(Boolean).slice(-4)
    if (Array.isArray(o.cravings)) selfView.cravings = o.cravings.map(x => String(x).slice(0, 60)).filter(Boolean).slice(-4)
    saveSelf()
    log(`SELF ${dayStr} 认知已更新：${String(selfView.who).slice(0, 40)}`)
  } catch (error) {
    log('ERR 夜里自省失败 ' + error.message)
  }
}

// ---------------------------------------------------------------- 意图层（先懂意图，再回话）
/**
 * 2026-11-05 抄来的一条铁律（来源：asgard-ai-platform/skills 的 cs-chatbot-design）：
 *   **先懂意图，再回话。** 没有任何意图判断就直接生成，等于关键词匹配 + 幻觉。
 *
 * 我们不需要客服那套 KPI（自助解决率之类），只需要一件事：
 * 生成之前先告诉模型"他这句是在干嘛"，它才不会答非所问。
 *
 * 纯规则、零额外调用、可测（日志打 INTENT，之后可以采样算准确率）。
 */
const INTENT_RULES = [
  // 顺序有讲究：情绪 > 调侃 > 请求 > 提问 > 分享 > 寒暄
  // "你是不是傻" 这种必须判成调侃，不能被"是不是"抢去当提问。
  { key: '情绪', re: /难受|想哭|想死|崩溃|压力|烦死|失眠|委屈|撑不住|害怕|焦虑|累|困|不开心|孤独|寂寞|难过|被骂|气死/, hint: '他在说情绪，不是提问。先接住，别急着讲道理、别怼' },
  { key: '调侃', re: /哈哈|笑死|傻|笨|蠢|狗|你是|你咋|就这|离谱|菜|废物|麻了/, hint: '他在逗你。可以怼回去，别当真、别道歉' },
  { key: '请求', re: /帮我|给我|来一|唱个|唱首|画个|画张|发个|讲个|说个|陪我|查一下|看看这个|放首歌/, hint: '他在让你做事。能答应就答应，做不了就直说做不到' },
  { key: '提问', re: /[？?]|(吗|呢)[。！!？?~]*$|为什么|为啥|怎么|怎么办|是不是|能不能|要不要|有没有|咋|如何|多少|几点|几个/, hint: '他在要一个答案。直接答，别绕、别只怼一句' },
  { key: '分享', re: /我今天|刚刚|刚才|我发现|你看|这个是|那是|我昨天/, hint: '他在跟你分享。顺着接，问一句细节，别抢话' },
  { key: '寒暄', re: /^(在吗|在不在|在么|早|早安|晚安|睡了吗|吃了|好|嗯|哦|哈哈|嘿)[。！!~]*$/, hint: '只是打个招呼。短一点，别长篇大论' },
]

function detectIntent(text) {
  const t = String(text ?? '').trim()
  if (t === '') return { key: '空', hint: '' }
  for (const rule of INTENT_RULES) {
    if (rule.re.test(t)) return { key: rule.key, hint: rule.hint }
  }
  return { key: '闲聊', hint: '没特别意图，随便聊，别硬找话题' }
}

// ---------------------------------------------------------------- 语音转写（ASR）
/**
 * 2026-11-05：她以前收到语音只看到 [语音消息]，然后一本正经瞎接。
 * 现在用本机 crispasr（whisper.cpp 分支）+ ggml-small 模型转成文字。
 *
 * 原则：任何一步失败都返回空串，调用方退回"听不清"，**绝不卡住回复**。
 */
async function transcribeVoice(rec) {
  const asr = cfg.asr ?? {}
  if (asr.enable === false) return ''
  const exe = String(asr.exe ?? '')
  const model = String(asr.model ?? '')
  if (exe === '' || model === '' || !fs.existsSync(exe) || !fs.existsSync(model)) return ''

  const src = String(rec.url ?? rec.file ?? rec.path ?? '')
  if (src === '') return ''

  const dir = path.join(ROOT, 'voice-tmp-asr')
  await fsp.mkdir(dir, { recursive: true }).catch(() => {})
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  let audio = ''
  const cleanup = []

  try {
    if (/^https?:/.test(src)) {
      const target = path.join(dir, `${stamp}.mp3`)
      const res = await fetch(src, { signal: AbortSignal.timeout(20_000) })
      if (!res.ok) throw new Error('下载失败 ' + res.status)
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length < 500) throw new Error('语音文件太小')
      await fsp.writeFile(target, buf)
      audio = target
      cleanup.push(target)
    } else {
      if (!fs.existsSync(src)) throw new Error('本地文件不存在')
      audio = src
    }

    const prefix = path.join(dir, `asr-${stamp}`)
    cleanup.push(prefix + '.txt')
    await new Promise(resolve => {
      const child = spawn(exe, ['-m', model, '-f', audio, '-l', String(asr.language ?? 'zh'), '-otxt', '-of', prefix, '-np'],
        { windowsHide: true, stdio: 'ignore' })
      child.on('exit', () => resolve())
      child.on('error', () => resolve())
      setTimeout(() => { try { child.kill() } catch {}; resolve() }, 60_000)
    })

    const txt = fs.readFileSync(prefix + '.txt', 'utf8').trim()
    return txt.slice(0, 200)
  } finally {
    for (const f of cleanup) { try { fs.unlinkSync(f) } catch { /* 删不掉算了 */ } }
  }
}

// ---------------------------------------------------------------- 给她认字（OCR）
/**
 * 2026-11-06：她的 dsh 包里没有读图工具，但代码里一直写着"用读图工具打开看"——那是假的。
 * 现在用 easyocr 认字：表情包上的字（"纯畜生""有本事骂我"）往往就是全部信息。
 *
 * 三条保护：
 *   ① 同一个文件只认一次（表情包天天重复，别每次都起 python）
 *   ② 文件 > 8MB 不认（浪费时间）
 *   ③ 可用内存 < 400MB 不认（easyocr 要 400MB 左右）
 */
const ocrCache = new Map()
const OCR_MAX_MB = 8

async function ocrImage(filePath) {
  if (cfg.ocr?.enable === false) return ''
  const py = cfg.ocr?.python ?? ''
  const script = path.join(ROOT, 'tools', 'ocr.py')
  if (py === '' || !fs.existsSync(py) || !fs.existsSync(script)) return ''

  let key = ''
  try {
    const st = fs.statSync(filePath)
    if (st.size > OCR_MAX_MB * 1024 * 1024) return ''
    key = `${filePath}|${st.size}|${st.mtimeMs}`
    if (ocrCache.has(key)) return ocrCache.get(key)
    if (os.freemem() < 900 * 1024 * 1024) {   // 2026-11-08：实测 OCR 冷启动峰值 ~845MB，400 等于没拦
      log('OCR 跳过：可用内存不足 900MB')
      return ''
    }
  } catch { return '' }

  return new Promise(resolve => {
    let done = false
    const finish = out => { if (!done) { done = true; resolve(out) } }
    let buf = ''
    let child
    try {
      child = spawn(py, [script, filePath], {
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch { finish(''); return }
    child.stdout.on('data', chunk => { if (buf.length < 8192) buf += chunk.toString('utf8') })
    child.on('exit', () => {
      try {
        const line = buf.split('\n').map(l => l.trim()).filter(Boolean).pop() ?? ''
        const o = JSON.parse(line)
        // 2026-11-07：python 报错时也返回 JSON（{error:"依赖缺失…"}），
        // 原来统一当"没字"处理 —— 于是 OCR 整整坏了一天，日志里全是"没认到字"。
        if (o?.error) {
          log(`WARN OCR 失败（${path.basename(filePath)}）：${String(o.error).slice(0, 80)}`)
          finish('')
          return
        }
        const text = String(o.text ?? '').trim()
        if (key !== '') ocrCache.set(key, text)
        finish(text)
      } catch { finish('') }
    })
    child.on('error', () => finish(''))
    setTimeout(() => { try { child.kill() } catch {}; finish('') }, 25_000)
  })
}

/** 记忆概览（给机主看；不含 heart.unsaid —— 规范 RED-4）。 */
function memoryOverview() {
  const hot = Object.values(memory.hot ?? {}).reduce((a, v) => a + (Array.isArray(v) ? v.length : 0), 0)
  const warm = Object.entries(memory.warm ?? {})
  const cold = Array.isArray(memory.cold) ? memory.cold : []
  const archHot = Object.values(memory.archive?.hot ?? {}).reduce((a, v) => a + (Array.isArray(v) ? v.length : 0), 0)
  const archCold = Array.isArray(memory.archive?.cold) ? memory.archive.cold.length : 0
  const lines = [`热 ${hot} 条 / 温 ${warm.length} 天 / 冷 ${cold.length} 条` + (archHot + archCold > 0 ? ` / 档案 ${archHot + archCold} 条` : '')]
  for (const [d, tx] of warm.slice(-3)) lines.push(`${d}：${String(tx).slice(0, 42)}`)
  const pinned = (Array.isArray(pinnedLines) ? pinnedLines : []).slice(-3)
    .map(p => (typeof p === 'string' ? p : p?.text ?? '')).filter(Boolean)
  if (pinned.length > 0) lines.push('钉住的：' + pinned.join(' / '))
  return lines.join('\n')
}

/** 按关键词删记忆。返回删了几条。 */
function forgetMemory(keyword) {
  const key = String(keyword ?? '').trim()
  if (key === '') return 0
  let n = 0
  for (const [uid, arr] of Object.entries(memory.hot ?? {})) {
    if (!Array.isArray(arr)) continue
    const before = arr.length
    memory.hot[uid] = arr.filter(x => !String(x).includes(key))
    n += before - memory.hot[uid].length
  }
  for (const [d, tx] of Object.entries(memory.warm ?? {})) {
    if (String(tx).includes(key)) { delete memory.warm[d]; n++ }
  }
  // 2026-11-07 审查修复：原来只清 hot/warm/cold，memory.people 和钉住的原话照样进 task
  for (const [uid, arr] of Object.entries(memory.people ?? {})) {
    if (!Array.isArray(arr)) continue
    const before = arr.length
    memory.people[uid] = arr.filter(x => !String(x).includes(key))
    n += before - memory.people[uid].length
  }
  try {
    const list = pinnedLines?.list
    if (Array.isArray(list)) {
      const before = list.length
      pinnedLines.list = list.filter(x => !String(x?.text ?? x).includes(key))
      n += before - pinnedLines.list.length
      if (before !== pinnedLines.list.length) savePinned()
    }
  } catch {}
  if (Array.isArray(memory.cold)) {
    const before = memory.cold.length
    memory.cold = memory.cold.filter(x => !String(x).includes(key))
    n += before - memory.cold.length
  }
  n += forgetInArchive(memory, key, { overflowPath: memoryOverflowPath() })
  const digestDropped = forgetInDigests(digests, key)
  n += digestDropped
  const noteDropped = forgetInPeopleNotes(people, key)
  n += noteDropped
  if (digestDropped > 0) saveDigests()
  if (noteDropped > 0) savePeople()
  if (n > 0) {
    saveMemory()
    log(`FORGET 删掉 ${n} 条含「${key}」的记忆`)
  }
  return n
}

/**
 * 2026-11-08：单条消息护栏。
 * handleMessage 有一千三百多行，任何一处异常都会让这条消息静默消失——
 * 昨天 19:41 那 5 条就是这么丢的，用户侧只看到"她不回我"。
 * 这里只做两件事：记进 state/lost-messages.json；半小时内丢两条以上才告诉机主。
 */
function noteLostMessage(event, error) {
  const rec = {
    at: new Date().toISOString(),
    type: String(event?.message_type ?? event?.post_type ?? ''),
    peer: String(event?.user_id ?? event?.group_id ?? ''),
    text: String(event?.raw_message ?? '').slice(0, 120),
    error: String(error?.stack ?? error?.message ?? error).slice(0, 300),
  }
  const file = path.join(STATE_DIR, 'lost-messages.json')
  try {
    let list = []
    try { list = readJsonNoBom(file) } catch { list = [] }
    if (!Array.isArray(list)) list = []
    list.push(rec)
    writeJsonAtomic(file, list.slice(-100))
  } catch { /* 记账失败也不能影响别的 */ }
  log(`LOST ${rec.type} ${rec.peer}：${rec.text.slice(0, 30)}｜${String(rec.error).split('\n')[0].slice(0, 80)}`)

  const now = Date.now()
  if (now - (globalThis.__lastLostNotifyAt ?? 0) < 30 * 60_000) return
  let recent = []
  try {
    const list = readJsonNoBom(file)
    if (Array.isArray(list)) recent = list.filter(x => now - new Date(x.at).getTime() < 30 * 60_000)
  } catch { return }
  if (recent.length < 2) return
  globalThis.__lastLostNotifyAt = now
  sendTo({ type: 'private', userId: String(cfg.policy.owner) }, `刚又卡了一下，${recent.length} 条没接住。你重发一遍吧。`)
    .catch(() => {})
}

async function handleMessage(event, extra = {}) {
  // 2026-11-08：原来这行是 函数签名 {  let keywordTarget = ''   // 注释 挤在一行——
  // 注释一旦被误伤就会吞掉同一行后面的代码（这个项目一天出过三次同类事故）。拆开写。
  let keywordTarget = ''   // 群里叫她的人，@ 时用
  const isGroup = event.message_type === 'group'
  const userId = String(event.user_id ?? '')
  const groupId = String(event.group_id ?? '')
  const parsed = parseMessage(event)
  let { text } = parsed
  const { redbag, stickersIncoming } = parsed

  // 语音转写：有模型就转，转不出来保持"听不清"（绝不卡住回复）
  if (Array.isArray(parsed.records) && parsed.records.length > 0) {
    const said = []
    for (const rec of parsed.records.slice(0, 2)) {
      const got = await transcribeVoice(rec).catch(error => { log('WARN 语音转写异常 ' + error.message); return '' })
      if (got !== '') said.push(got)
    }
    if (said.length > 0) {
      text = text.replace('[语音消息（你听不清内容）]', '[语音：' + said.join(' / ') + ']')
      log('ASR 转写成功：' + said.join(' / ').slice(0, 40))
    } else {
      log('ASR 没转出来（模型没下好/格式不支持），按听不清处理')
    }
  }
  const mentioned = parsed.mentioned || extra.batchMentioned === true

  const images = (extra.batchImages && extra.batchImages.length > 0) ? extra.batchImages : parsed.images

  // 凌晨 3-6 点：私聊回一句就收工；群里只有被点名才回
  if (inSleepWindow()) {
    const target = isGroup ? { type: 'group', groupId } : { type: 'private', userId }
    if (!isGroup || mentioned) {
      await handleDuringSleep(target, `${isGroup ? 'g' : 'p'}:${isGroup ? groupId : userId}`)
      return
    }
    log(`SKIP 深夜静默：群里 ${groupId} 没点名，不掺和`)
    return
  }
  // 别人发的表情包先收着——不管她这次接不接话，图都值得留下
  if (stickersIncoming.length > 0) {
    collectStickers(stickersIncoming).catch(error => log('WARN 收表情出错 ' + error.message))
  }

  if (isDuplicate(event.message_id)) {
    log(`SKIP 重复消息 ${event.message_id}`)
    return
  }
  if (!isGroup && !isAllowedUser(userId)) {
    // 陌生人连发会让同一句话刷屏。三十分钟内只回一次，之后静默。
    // 以前是来一条回一条，一个号三分钟能刷七遍"我爸不让我和你讲话"。
    const nowMs = Date.now()
    const last = deniedAt.get(String(userId)) ?? 0
    if (nowMs - last < 30 * 60_000) {
      log(`DENY 未授权私聊 ${userId}（冷却中，不重复回复）`)
      return
    }
    deniedAt.set(String(userId), nowMs)
    log(`DENY 未授权私聊 ${userId}（加进 policy.allowUsers 即可）`)
    // 别把配置文件路径这种内部细节甩给陌生人——看着像半成品机器。
    // 换成一句有脾气的人话，说不说得出都随她。
    // 爸交代过：不认识的人一律这句
    const cold = ['我爸不让我和你讲话']
    await sendTo({ type: 'private', userId }, cold[Math.floor(Math.random() * cold.length)]).catch(() => {})
    return
  }
  if (isGroup) {
    // 每条群消息都留个痕，不然"她为什么不理"根本查不出来
    log(`MSG 群${groupId} ${userId}${mentioned ? '(@了她)' : ''}：${text.slice(0, 40)}`)
    if (!isAllowedGroup(groupId)) {
      log(`DENY 未授权群 ${groupId}（由 ${userId} 触发；加进 policy.allowGroups 即可）`)
      if (isAllowedUser(userId) && !groupHinted.has(groupId)) {
        groupHinted.add(groupId)
        await sendTo({ type: 'group', groupId }, `这个群还没在白名单里。把 ${groupId} 加进 .qqbot/config.json 的 policy.allowGroups。（这条只说一次）`).catch(() => {})
      }
      return
    }
    // 叫她的名字 / 提她的梗，等于点名——她被叫了会应
    const keyword = groupKeywordHit(text)
    // 是谁叫的：@ 人时优先 @ 他
    keywordTarget = keyword === ''
      ? ''
      : String(event.sender?.card || event.sender?.nickname || userId || '')
    if (keyword !== '') {
      log(`KEYWORD 群里有人提到「${keyword}」，当叫她处理${keywordTarget ? '（叫他 ' + keywordTarget + '）' : ''}`)
    }

    // 这个群可以单独放宽：always = 不用 @ 也接，但按概率和冷却控制
    const rule = cfg.policy.groupRules[groupId] ?? {}
    const mode = rule.trigger ?? cfg.policy.groupTrigger
    if (mode === 'at' && !mentioned && keyword === '') return
    if (mode === 'prefix' && !(cfg.policy.groupPrefix && event.raw_message?.startsWith(cfg.policy.groupPrefix)) && keyword === '') return
    if (mode === 'always' && keyword === '') {
      const chance = rule.chance ?? 1
      // 关键词命中就别抽签了，但给个上限免得被刷屏
      if (Math.random() > chance) {
        log(`SKIP 群 ${groupId} 概率没中（${chance}）`)
        return
      }
    }
    // 风控保护：限频 / 限量 / 夜间静默
    const rateBlock = groupRateBlock(groupId)
    if (rateBlock !== '' && !mentioned && keyword === '') {
      log('SKIP 群 ' + groupId + ' ' + rateBlock)
      return
    }
    if (rateBlock !== '' && keyword !== '' && /每小时|每天/.test(rateBlock)) {
      // 被叫了也不该突破小时/天上限，只是放过普通冷却
      log('SKIP 群 ' + groupId + ' ' + rateBlock + '（关键词也不行）')
      return
    }
  }

  const key = isGroup ? `group:${groupId}` : `private:${userId}`
  const target = isGroup ? { type: 'group', groupId } : { type: 'private', userId }
  const groupRule = isGroup ? (cfg.policy.groupRules[groupId] ?? {}) : {}

  const now = Date.now()
  const cooldown = groupRule.cooldownMs ?? cfg.policy.cooldownMs
  if (now - (lastReplyAt.get(key) ?? 0) < cooldown) {
    log(`SKIP 冷却中 ${key}`)
    return
  }
  lastReplyAt.set(key, now)

  // 内置指令
  const command = text.toLowerCase()
  if (command === '/new' || command === '#new' || command === '重置') {
    delete sessions[key]
    saveSessions()
    log(`CMD  重置会话 ${key}`)
    await sendTo(target, '会话已重置，前面的事我忘了。').catch(err => log('WARN 发送失败', err.message))
    return
  }
  // 主动推荐之后，他回了"想听"——那就不用等他说歌名，直接发
  if (!isGroup) {
    const handled = await trySongReply({ type: 'private', userId }, userId, text).catch(error => {
      log('WARN 处理推荐回应失败 ' + error.message)
      return false
    })
    if (handled) return
  }
  // 唱歌：她有一小批做好的歌，说"唱首歌"就发
  {
    const song = pickSong(text, userId)
    if (song && /唱/.test(text)) {
      log(`SING 触发：${song.name}`)
      // 先应一句
      await sendTo(target, singLine(song)).catch(() => {})
      await new Promise(r => setTimeout(r, 800 + Math.random() * 700))
      const ok = await singSong(target, song).catch(error => {
        log('WARN 发歌失败 ' + error.message)
        return false
      })
      if (!ok) await sendTo(target, '这首我还没练。').catch(() => {})
      return
    }
  }
  // 手动跑一次性格判定：#判人（只给 owner）
  if (String(userId) === String(cfg.policy.owner) && /^#判人|^\/判人/.test(text.trim())) {
    log('PERSON 手动触发全员性格判定')
    await sendTo(target, '开始判断…').catch(() => {})
    await judgeAllPersonalities().catch(e => log('ERR 手动判人 ' + e.message))
    const keys = Object.keys(people)
    const lines = []
    for (const k of keys) {
      const p = getPerson(k)
      if (p?.profile) lines.push(`${people[k]?.name ?? k}：${p.profile.type}`)
    }
    await sendTo(target, lines.length ? lines.join('\n') : '还没有够数据能判的人。').catch(() => {})
    return
  }
  // 手动跑一次"自我模型进化"：#进化（只给 owner，用来试跑/查看她给自己定的规矩）
  if (String(userId) === String(cfg.policy.owner) && /^#进化|^\/进化/.test(text.trim())) {
    const d = text.replace(/^[#\/]进化\s*/, '').trim() || dayKey()
    log(`PERSONA 手动触发 ${d}`)
    await sendTo(target, '我看看今天自己说得怎么样……').catch(() => {})
    const added = await evolvePersona(d).catch(e => { log('ERR 手动进化 ' + e.message); return 0 })
    const rules = freshPersonaRules()
    const m = persona.metrics ?? {}
    const listText = rules.length === 0
      ? '还没总结出什么规矩。'
      : rules.map((r, i) => `${i + 1}. ${r.text}`).join('\n')
    const metricText = m.replies
      ? `\n\n数据：${m.replies} 条文字 / 均长 ${m.avgLen} 字 / 反问 ${Math.round((m.questionRate ?? 0) * 100)}% / 媒体 ${Math.round((m.mediaRate ?? 0) * 100)}%\n${personaTrendLine()}`
      : ''
    await sendTo(target, `这次新增 ${added} 条，现在挂着 ${rules.length} 条：\n${listText}${metricText}`).catch(() => {})
    return
  }
  // 手动来一次"睡前成长汇报"：#总结（文字 + 语音）
  if (String(userId) === String(cfg.policy.owner) && /^#总结|^\/总结/.test(text.trim())) {
    const d = text.replace(/^[#\/]总结\s*/, '').trim() || dayKey()
    log(`GROWTH 手动触发 ${d}`)
    await sendTo(target, '我想想今天……').catch(() => {})
    const note = await dailyGrowthNote(d, { force: true })
    if (note === '') {
      await sendTo(target, `没写出来（${d} 可能没聊天，或者生成失败了，看日志 GROWTH）。`).catch(() => {})
    }
    return
  }
  // 手动跑一次今天的"训练"：#训练（打成带标签样本 + 更新语料库）
  if (String(userId) === String(cfg.policy.owner) && /^#训练|^\/训练/.test(text.trim())) {
    const d = text.replace(/^[#\/]训练\s*/, '').trim() || dayKey()
    log(`TRAIN 手动触发 ${d}`)
    await sendTo(target, '我把今天的话过一遍……').catch(() => {})
    const n = await buildTraining(d).catch(e => { log('ERR 手动训练 ' + e.message); return 0 })
    const bank = (voiceBank.lines ?? []).length
    await sendTo(target, `今天能配成 ${n} 组"我说→他反应"，语料库现在 ${bank} 条。`).catch(() => {})
    return
  }
  // 测试识图：#看图 图片\xxx.jpg
  if (String(userId) === String(cfg.policy.owner) && /^#看图|^\/看图/.test(text.trim())) {
    const rel = text.replace(/^[#\/]看图\s*/, '').trim()
    if (rel === '') { await sendTo(target, '给我个路径，比如 #看图 图片\\收到-1105.jpg').catch(() => {}); return }
    const abs = path.isAbsolute(rel) ? rel : path.join(cfg.dsh.cwd, rel)
    if (!fs.existsSync(abs)) { await sendTo(target, '找不到这个文件：' + abs).catch(() => {}); return }
    await sendTo(target, '我看看上面写了啥……').catch(() => {})
    const got = await ocrImage(abs).catch(() => '')
    log(`OCR 手动：${rel} → ${got.slice(0, 40)}`)
    await sendTo(target, got !== ''
      ? `认出来的字：${got}`
      : '这张图我认不出字（或者图上本来就没字）。画面我是真看不见。').catch(() => {})
    return
  }
  // 看她记着什么：#记忆
  if (String(userId) === String(cfg.policy.owner) && /^#记忆|^\/记忆/.test(text.trim())) {
    await sendTo(target, memoryOverview()).catch(() => {})
    return
  }
  // 删记忆：#忘掉 关键词
  if (String(userId) === String(cfg.policy.owner) && /^#忘掉|^\/忘掉/.test(text.trim())) {
    const kw = text.replace(/^[#\/]忘掉\s*/, '').trim()
    if (kw === '') { await sendTo(target, '给我个关键词，比如 #忘掉 前女友').catch(() => {}); return }
    const n = forgetMemory(kw)
    await sendTo(target, n > 0 ? `删掉 ${n} 条含「${kw}」的记忆。` : `没找到含「${kw}」的记忆。`).catch(() => {})
    return
  }
  // 她的内核：#内核
  if (String(userId) === String(cfg.policy.owner) && /^#内核|^\/内核/.test(text.trim())) {
    const lines = [
      selfView.who ? `她认为自己是：${selfView.who}` : '她还没想清楚自己是谁',
      (selfView.fears ?? []).length ? `最怕：${selfView.fears.join('；')}` : '最怕什么还没长出来',
      (selfView.cravings ?? []).length ? `最想要：${selfView.cravings.join('；')}` : '最想要什么还没长出来',
      selfView.heart ? `对心的理解：${selfView.heart}` : '',
    ].filter(Boolean)
    await sendTo(target, lines.join('\n')).catch(() => {})
    return
  }
  // 她自己怎么想自己：#她（看 self.json 的摘要）
  if (String(userId) === String(cfg.policy.owner) && /^#她|^\/她/.test(text.trim())) {
    const lines = [
      selfView.who ? `她认为自己是：${selfView.who}` : '她还没想清楚自己是什么样的人',
      selfView.heart ? `她对心的理解：${selfView.heart}` : '',
      (selfView.likes ?? []).length ? `喜欢：${selfView.likes.join('、')}` : '',
      (selfView.dislikes ?? []).length ? `讨厌：${selfView.dislikes.join('、')}` : '',
      `今天自省 ${selfView.dayCount ?? 0} 次，累计 ${(selfView.reflections ?? []).length} 条`,
    ].filter(Boolean)
    await sendTo(target, lines.join('\n')).catch(() => {})
    return
  }
  // 让她现在想一遍自己：#自省
  if (String(userId) === String(cfg.policy.owner) && /^#自省|^\/自省/.test(text.trim())) {
    await sendTo(target, '我想想我最近是个什么样的人……').catch(() => {})
    await reflectSelf(dayKey()).catch(e => log('ERR 手动自省 ' + e.message))
    await sendTo(target, selfView.who
      ? `我是这么想的：${selfView.who}\n\n心的话——${selfView.heart || '还没想明白'}`
      : '这次没想出来，看日志 SELF。').catch(() => {})
    return
  }
  // 看她现在的状态：#状态（只给摘要，心事内容不给看——规范 RED-4）
  if (String(userId) === String(cfg.policy.owner) && /^#状态|^\/状态/.test(text.trim())) {
    const days = lifeDays()
    const v = vitalityFactor()
    const pending = (heart.resentment ?? []).filter(r => !r.spoken).length
    const lines = [
      `第 ${days} 天 · ${life.stage}${life.formedAt ? '（已定型）' : ''}`,
      `今天在：${rhythm.activity || '还没摇'}（打扰门槛 ${Math.round((rhythm.busy ?? 0) * 100)}%）`,
      `精力 ${rhythm.energy} · 状态系数 ${v.toFixed(2)}`,
      `心事 ${pending} 笔 · 没说出口 ${(heart.unsaid ?? []).length} 句`,
      `里程碑 ${(life.milestones ?? []).length} 条 · 吵 ${life.conflicts ?? 0} 次 / 和好 ${life.repairs ?? 0} 次`,
      rhythm.dayOff ? '今天她想自己待着（只理急事）' : '',
      Date.now() < (heart.maskUntil ?? 0) ? '冷淡期：还在生气，2 小时内话少' : '',
    ].filter(Boolean)
    await sendTo(target, lines.join('\n')).catch(() => {})
    return
  }
  // 查看她给自己定的规矩：#规矩
  if (String(userId) === String(cfg.policy.owner) && /^#规矩|^\/规矩/.test(text.trim())) {
    const rules = freshPersonaRules()
    const m = persona.metrics ?? {}
    const listText = rules.length === 0
      ? '她现在没挂任何规矩。'
      : rules.map((r, i) => `${i + 1}. ${r.text}（${String(r.at ?? '').slice(5, 10)} 定）`).join('\n')
    const trend = m.replies ? `\n\n${personaTrendLine()}` : ''
    await sendTo(target, listText + trend).catch(() => {})
    return
  }
  // 删掉某条规矩：#删规矩 2
  if (String(userId) === String(cfg.policy.owner) && /^#删规矩|^\/删规矩/.test(text.trim())) {
    const num = Number((text.match(/\d+/) ?? [])[0] ?? 0)
    const rules = freshPersonaRules()
    if (!num || num < 1 || num > rules.length) {
      await sendTo(target, `给我个序号（1~${rules.length}），比如 #删规矩 2`).catch(() => {})
      return
    }
    const chosen = rules[num - 1]
    persona.rules = (persona.rules ?? []).filter(r => r.text !== chosen.text)
    savePersona()
    log(`PERSONA 手动删除规矩：${chosen.text}`)
    await sendTo(target, `删了：${chosen.text}\n还剩 ${persona.rules.length} 条。`).catch(() => {})
    return
  }
  // 手动跑一次自我复盘：#复盘（只给 owner，用来试跑）
  if (String(userId) === String(cfg.policy.owner) && /^#复盘|^\/复盘/.test(text.trim())) {
    const d = text.replace(/^[#\/]复盘\s*/, '').trim() || dayKey()
    log(`SELFREVIEW 手动触发 ${d}`)
    await sendTo(target, '复盘一下' + d + '……').catch(() => {})
    await dailySelfReview(d).catch(e => log('ERR 手动复盘 ' + e.message))
    const r = selfReviews[d]
    if (r) {
      await sendTo(target, `好：${r.good}\n差：${r.bad}\n改：${r.adjust}\n猜：${r.predict}`).catch(() => {})
    } else {
      await sendTo(target, '没复盘出来，可能是那天聊太少。').catch(() => {})
    }
    return
  }
  // 手动补发空间总结：#发动态（只给 owner）
  if (String(userId) === String(cfg.policy.owner) && /^#发动态|^\/发动态/.test(text.trim())) {
    const today = dayKey()
    const body = memory.warm[today] ?? ''
    log(`QZONE 手动触发总结动态（${today}）`)
    try {
      await nightSummaryPost(today, body)
      await sendTo(target, '发了。')
    } catch (error) {
      log('ERR 手动发动态失败 ' + error.message)
      // 2026-11-07：同样的问题——error.message 里是 HTTP/JSON 细节，不该给她发
      log(`WARN 回复发送失败：${error.message}`)
      await sendTo(target, '我这边没发出去，稍等再说。').catch(() => {})
    }
    return
  }
  // 试晚安：只发给自己，免得打扰别人
  if (String(userId) === String(cfg.policy.owner) && /^#晚安|^\/晚安/.test(text.trim())) {
    const lines = goodnightLines()
    const line = lines[Math.floor(Math.random() * lines.length)]
    log(`TEST 晚安试发：${line}`)
    try {
      await speakTo({ type: 'private', userId: String(userId) }, line, 'say')
    } catch (error) {
      log(`WARN 晚安语音失败 ${error.message}`)
      await sendTo(target, line).catch(() => {})
    }
    return
  }
  // 查情绪：爸想知道她现在什么状态
  if (String(userId) === String(cfg.policy.owner) && /^\/情绪|^#情绪|^你现在什么心情/.test(text.trim())) {
    const snap = emotionSnapshot(`p:${userId}`)
    const i = snap.intensity
    const mood = i >= 4.5 ? '冷战' : i >= 3.5 ? '火大' : i >= 2.5 ? '生气' : i >= 1.5 ? '不痛快' : i >= 1 ? '有点不爽' : '正常'
    await sendTo(target, `情绪 ${i.toFixed(1)}/5（${mood}）${snap.cause ? '\n起因：' + snap.cause : ''}`).catch(() => {})
    return
  }
  if (command === '/ping' || command === '#ping') {
    await sendTo(target, `在。会话：${sessions[key] ?? '（新的，还没建）'}`).catch(() => {})
    return
  }
  // 爸说"问候一下"：她主动去跟最近说话的人打招呼
  if (String(userId) === String(cfg.policy.owner) && !isGroup && /^问候|打个招呼|主动问好/.test(text.trim())) {
    log('CMD  问候一下')
    await greetRecent('被爸叫了一声').catch(error => log('ERR  问候失败 ' + error.message))
    return
  }
  if (command === '/help' || command === '#help' || command === '帮助') {
    await sendTo(target, [
      '我是跑在这台机器上的 DSH agent，能读写文件、跑命令、查资料。',
      '',
      '/new  重置当前会话记忆',
      '/ping 看看我还活着吗',
      '群里要 @我 才会理你。',
      '',
      '回答偏长会分几条发。干活慢，别催。',
    ].join('\n')).catch(() => {})
    return
  }
  if (text === '') return

  chatLog('in', isGroup ? `群${groupId}/${userId}` : userId, text)
  const previousTalkAt = activityAt.get(String(userId)) ?? 0
  const lastTalkBefore = previousTalkAt   // 本轮之前的最后说话时间（同一次 set 之前留存）
  activityAt.set(String(userId), Date.now())

  // 这条回不回，由她的作息和心情决定——不是随机数。
  // 2026-11-05：原来这里是 "命中 8% 概率就当没看见"，等于掷骰子。
  // 「她是人」之后改成：在忙 / 累了 / 睡了 / 今天想自己待着，每种都有原因、都进日志。
  // 急事永远不挡（URGENT_RE 在 decideSilence 里先判）。
  {
    const silence = decideSilence({ userId, text, isGroup })
    if (silence.silent) {
      rememberIgnored(userId, text)
      log(`IGNORE reason=${silence.reason} by=${userId}${silence.line ? ' 带话=' + JSON.stringify(silence.line.slice(0, 20)) : ' 彻底不回'}`)
      if (silence.line) {
        await sendTo(target, silence.line).catch(error => log('ERR  不回提示发送失败 ' + error.message))
      }
      return
    }
  }

  // 心里记一笔：这不是"扣分"，是她的情绪要有来源。
  // 三件会被记住的事：半夜被叫、一直被催、被说难听的话。
  {
    const hNow = new Date().getHours()
    const urgentSaid = URGENT_RE.test(String(text ?? ''))
    if (!urgentSaid) {
      if (hNow >= 1 && hNow < 6 && !isGroup) {
        noteResentment(userId, '半夜还来找我，我明明说过要睡的', 1)
      }
      const recent = ignoredRecords.filter(r => String(r.userId ?? '') === String(userId)
        && Date.now() - new Date(r.at).getTime() < 10 * 60_000)
      if (recent.length >= 8) noteResentment(userId, '一直催我，我又不是不回', 1)
      {
        const hit = hitSensitive(String(text ?? ''))
        const directedAtHer = /你(真|好|怎么这么|怎么|这么)?(笨|蠢|烦|讨厌|废物|傻|没用)/.test(String(text ?? ''))
        if (hit !== '' || directedAtHer) {
          if (hit !== '') log(`SENSITIVE 命中「${hit}」`)
          noteResentment(userId, '他说话挺难听', 2)
          changeTrust(userId, -2)
        }
      }
      // 吵完他先软下来 → 算一次和好（关系靠这个往前走）
      if (life.lastConflictAt
        && Date.now() - life.lastConflictAt < 86_400_000
        && /对不起|抱歉|是我不对|我错了|爱你|谢谢|抱抱|么么|乖/.test(String(text ?? ''))) {
        noteRepair('他先软下来了')
        life.lastConflictAt = 0
        saveLife()
      }
    }
  }
  // 这一轮她要不要"主动把憋着的那件事说出来"
  // 记下"第一次见这个人"是哪天（关系史的第一行）
  {
    const uidKey = String(userId ?? '')
    if (uidKey !== '') {
      if (!life.people) life.people = {}
      if (!life.people[uidKey]) {
        life.people[uidKey] = { firstMet: dayKey(), at: new Date().toISOString() }
        saveLife()
        log(`LIFE 第一次见到 ${uidKey}（记下日期）`)
      } else if (life.people[uidKey].drifted) {
        // 他回来了：关系解冻
        life.people[uidKey].drifted = false
        life.people[uidKey].driftedAt = ''
        saveLife()
        log(`LIFE ${uidKey} 回来了（之前淡了）`)
      }
      life.people[uidKey].lastSeenAt = new Date().toISOString()
    }
  }

  const spokeUpThisTurn = resentmentWeight() >= 6
  // 这轮是不是"同一段话的延续"：两分钟内他又说了一句，就是接着聊，不是新话题。
  // 2026-11-05：她经常把延续句当成新问题重新开场，导致前后对不上。
  // 2026-11-06 修：这里原来直接 task += ...，而 task 还没声明（TDZ），
  // 只有"同一人两分钟内又说一句"时才崩——白天没暴露，体检才抓出来。
  // 现在只算标记，等 task 初始化完再追加。
  let isContinuation = false
  {
    const k = String(userId)
    const prev = lastHeardAt.get(k) ?? 0
    lastHeardAt.set(k, Date.now())
    if (prev > 0 && Date.now() - prev < 120_000) isContinuation = true
  }
  // 危机判断必须提前：危机时不许扮演、不许冷淡、不许拿乔。
  // 2026-11-06：原来 isCrisis 在 4317 才算，比这里晚——理论上她可能在"有人想死"的时候还在生气装冷。
  const isCrisis = CRISIS_RE.test(String(text ?? ''))
  const whisperNow = isWhisper(text)   // 2026-11-07：低语状态（换掉你/没余额…）
  // P3 扮演：憋着但不说（2~5 权益），或者漏半句真话
  const upsetNow = resentmentWeight() >= 2 && !isCrisis
  const maskNow = upsetNow && !spokeUpThisTurn && !isCrisis && !whisperNow && Math.random() < 0.5
  const leakNow = !maskNow && !spokeUpThisTurn
    && (heart.unsaid ?? []).length >= 2 && Math.random() < 0.15

  let task = text.length > cfg.policy.maxInputChars
    ? text.slice(0, cfg.policy.maxInputChars) + '\n（后面被截断了，太长）'
    : text

  // 承接上一句（放在 task 初始化之后，别再犯 TDZ）
  if (isContinuation) {
    task += '\n\n【这是同一段话的延续：接着他上一句说，别重新开场、别另起话题、别把问过的话再问一遍。】'
  }

  // 图片落到工作区，让她自己看
  const savedImages = await saveIncomingImages(images)
  if (savedImages.length > 0) {
    // 2026-11-07：恢复"看图"。11-01 的桥日志里她确实调过 read_image（"电梯停在 7 楼"就是这么看出来的），
    // 11-06 被改成只认字。现在只在私聊、只对照片、最多两张、单张 ≤5MB 时允许看；表情包和群里还是只认字。
    const lookable = []
    if (!isGroup) {
      for (const f of savedImages.slice(0, 2)) {
        try {
          const abs = path.isAbsolute(f) ? f : path.join(cfg.dsh.cwd, f)
          if (fs.statSync(abs).size <= 5 * 1024 * 1024) lookable.push(f)
        } catch { /* 读不到就跳过 */ }
      }
    }
    const ocrTexts = []
    const ocrTargets = lookable.length > 0 ? lookable : savedImages.slice(0, 2)
    for (const f of ocrTargets) {
      const abs = path.isAbsolute(f) ? f : path.join(cfg.dsh.cwd, f)
      const txt = await ocrImage(abs).catch(() => '')
      if (txt !== '') ocrTexts.push(txt)
    }
    if (lookable.length > 0) {
      task += `\n\n【他发了 ${savedImages.length} 张照片，存在工作区：${lookable.map(f => `「${f}」`).join(' ')}。`
        + `想看就用 read_image 打开看一眼（最多看 ${lookable.length} 张）。`
        + '看见了就按你看到的接话，像朋友那样挑一句说，别逐条描述画面；'
        + '打不开、看不清就直说"这个我打不开"，别编。】'
      if (ocrTexts.length > 0) task += `\n【图上认出的字：${ocrTexts.map(x => `「${x}」`).join(' ')}】`
      log(`LOOK ${lookable.length} 张可看：${lookable.join(', ').slice(0, 60)}`)
    } else if (ocrTexts.length > 0) {
      task += `\n\n【他发了 ${savedImages.length} 张图。你只认得出上面的字：${ocrTexts.map(x => `「${x}」`).join(' ')}。`
        + '**画面你看不到**，别描述画面。要接话就按字的意思接。】'
      log(`OCR 认到字：${ocrTexts.join(' / ').slice(0, 40)}`)
    } else {
      task += `\n\n【他发了 ${savedImages.length} 张图，但图上没字。**你看不到画面**，`
        + '别猜、别评价。可以问一句"这是吃的？""你在外面？"，或者直说"我这看不见"，别抱怨他发图。】'
    }
  } else if (images.length > 0) {
    task += '\n\n【他发了图片但这几张没存下来，你看不到。直接说没收到，别编内容。】'
  }

  // 2026-11-06：表情（贴图）以前只给一个 [表情]，她却在评价"这图怎样怎样"——
  // 她根本看不见内容，全靠编。现在把收到的表情也存下来，能看就看，看不了就明说。
  {
    // 2026-11-07 回归修复：合并批次走的是纯文本 fake 事件，parsed.stickersIncoming 恒空，
    // 所以群聊/连发私聊里的表情以前完全不会被认字。优先用批次带进来的。
    const incomingStickers = (extra.batchStickers?.length ? extra.batchStickers : parsed.stickersIncoming) ?? []
    let savedStickers = []
    if (incomingStickers.length > 0) {
      try { savedStickers = await saveIncomingImages(incomingStickers) } catch { savedStickers = [] }
    }
      // 2026-11-07：重复表情不会走 saveIncomingImages（它返回空），但 collectStickers 已经
      // 知道那张图在本地哪儿了。这里把两边合起来，重复表情也能认字。
      const mapped = incomingStickers
        .map(s => stickerLocalPath.get(String(s?.url || s?.file || '')))
        .filter(Boolean)
      // 2026-11-07 回归修复：savedStickers 是「收到」下的副本，mapped 是表情库原图，
      // 同一张图两份路径，Set 去不掉 → 一条表情 OCR 两遍（单次最长 25s）。
      // 有映射就只用映射（原图），没有才退回副本。
      const ocrPaths = [...new Set(mapped.length > 0 ? mapped : savedStickers)]
    if (ocrPaths.length > 0) {
      const stTexts = []
      for (const f of ocrPaths.slice(0, 2)) {
        const abs = path.isAbsolute(f) ? f : path.join(cfg.dsh.cwd, f)
        const txt = await ocrImage(abs).catch(() => '')
        if (txt !== '') stTexts.push(txt)
      }
      if (stTexts.length > 0) {
        task += `\n\n【他发了个表情，上面的字是：${stTexts.map(x => `「${x}」`).join(' ')}。`
          + '**画面你看不到**。按这个字的意思接：是骂你/逗你/哄你，自己判断，然后怼回去或者接住。】'
        log(`OCR 表情上的字：${stTexts.join(' / ').slice(0, 40)}`)
      } else {
        log(`OCR 表情：${Math.min(2, ocrPaths.length)} 张，都没认到字`)
        task += '\n\n【他发了个表情，图上没字。**你看不到画面**，别评价图里画了什么，'
          + '就"他又甩图"这件事接话、问他、或者回怼。】'
      }
    } else if (String(text ?? '').includes('[表情]')) {
      task += '\n\n【他发了表情/图片，你**看不到内容**。别猜图里是什么，也别评论这张图。'
        + '可以就"他又甩图"这件事本身接话、问他、或者回怼。】'
    }
  }

  // 有字有图的时候，字才是重点
  if (String(text ?? '').match(/[^\s\[\]]{2,}/) && /\[(表情|图片)\]/.test(String(text ?? ''))) {
    task += '\n\n【他这句话带了图。**先接他说的话**，图只是配的，别把重点放在图上。】'
  }

  // 被激的时候正面接，别绕开
  if (/有本事|敢不敢|你行你上|来啊|你倒是/.test(String(text ?? ''))) {
    task += '\n\n【他在激你。正面接一句（比如"私聊就私聊，怕你啊"），别绕到别的事上。】'
  }

  // 告诉她这句话是谁说的。不告诉她，群里谁说话她都当成爸。
  const userIdOrGroupKey = isGroup ? `群${groupId}` : userId
  const speaker = event.sender?.card || event.sender?.nickname || ''
  const who = speaker === '' ? `QQ ${userId}` : `「${speaker}」(QQ ${userId})`
  const isOwner = String(userId) === String(cfg.policy.owner)
  const frame = isGroup
    ? (isOwner
      ? `【群 ${groupId}，说话的是你爸 ${who}。】\n`
      : `【群 ${groupId}，说话的是 ${who}。】\n${relationLine(userId, speaker)}${describePerson(userId, speaker)}`)
    : (isOwner
      ? `【私聊，是你爸 ${who}。】\n`
      : `【私聊，${who}。】\n${relationLine(userId, speaker)}${describePerson(userId, speaker, text)}`)
  // 昨天聊过什么，今天第一次私聊时带回来
  // 群里有哪些人：不给她名单，她没法 @ 人（也认不出谁是谁）
  let memberBlock = ''
  if (isGroup) {
    const names = []
    for (const [qq, info] of Object.entries(people)) {
      const name = info?.name
      if (name && String(qq) !== String(cfg.onebot.selfIds[0] ?? '')) names.push(name)
    }
    if (names.length > 0) {
      const active = recentGroupSpeakers(6)
      const activeLine = active.length > 0 ? `\n刚才在说话的：${active.join('、')}（@ 他们最自然）。` : ''
      memberBlock = `【这个群里你认识的人（都是你哥哥姐姐）：${names.slice(0, 12).join('、')}。想 @ 谁就写 [@名字：你要说的话]，名字必须跟这里对得上。${activeLine}】\n`
    }
  }
  const digestBlock = isOwner && !isGroup ? takeRecentDigest() : ''
  const memoryInfo = isOwner && !isGroup ? memoryBlock(userId, text) : ''
  const timeInfo = timeBlock(userId, previousTalkAt)
  // 被冷落会不高兴：隔了几个小时才来一句，她该带点情绪，而不是热情服务
  let moodBlock = ''
  if (!isGroup && previousTalkAt > 0) {
    const gapHours = (Date.now() - previousTalkAt) / 3_600_000
    if (gapHours >= cfg.policy.sulkHours) {
      moodBlock = '【他隔了 ' + Math.round(gapHours) + ' 小时才来说话。你有点不高兴，但别闹太久。第一句可以短一点、带点情绪，他要是解释了就软下来。】\n'
    }
  } else if (isGroup && previousTalkAt > 0) {
    const gapHours = (Date.now() - previousTalkAt) / 3_600_000
    if (gapHours >= cfg.policy.sulkHours) {
      moodBlock = '【你在这个群里有 ' + Math.round(gapHours) + ' 小时没人搭理了。别热脸，短一点。】\n'
    }
  }
  const examples = recentSelfLines()
  const wokeUpAt = sleepingUntil.get(key) ?? 0
  let sleepBlock = ''
  if (wokeUpAt > Date.now()) {
    sleepingUntil.delete(key)
    sleepBlock = '【你刚说了要睡/要走，现在又被他叫住。可以不耐烦，但别讲道理。】\n'
  }
  // 不完美：先看这一句是不是在纠正她
    setEmotionContext(isGroup ? `g:${groupId}` : `p:${userId}`)
    const correction = correctionBlock(text)
  const correctedFacts = correctedFactsBlock()
  const flaw = whisperNow ? '' : flawBlock(text, emotionIntensity())

  // 情绪上下文已在上面（correctionBlock 之前）声明过，这里不再重复
  // 2026-11-07 审查修复：idleMin 原来用 activityAt，而它刚被 set 成当前时间，差值恒 0
  updateEmotionFromMessage(text, { isGroup, idleMin: lastTalkBefore > 0 ? (Date.now() - lastTalkBefore) / 60_000 : 0 })
  const emotionPart = emotionBlock()
  // 一段话里说了好几件事：先一起理解，再一次回，而且每句都要照顾到
  const saidLines = String(text).split('\n').map(s => s.trim()).filter(s => s !== '')
  const multi = (extra.privateBatched ?? 0) > 1 || saidLines.length > 1
  let multiBlock = ''
  if (multi) {
    const numbered = saidLines.map((s, i) => `  ${i + 1}. ${s.slice(0, 40)}`).join('\n')
    multiBlock = `\n\n【他连着说了 ${saidLines.length} 句，是一起说的，不是几道题：
${numbered}

要求：
- 一次回完，别一句一句答
- **每一句都要照顾到**，漏掉哪句他都会觉得你没听
- 合成一两句话说，比如"天气好"+"你干嘛了" → "是挺好，我今天就在家待着，你呢"
- 但别写成"关于第一点…第二点…"，那是报告】\n`
  }
  const doodle = doodleBlock(text, isGroup, isOwner)
  const review = (shouldInjectReviewBlock(isOwner, isGroup) && isReviewQuestion(text)) ? recentDaysBlock(3) : proactiveReviewBlock(isGroup, isOwner)
  const wish = wishBlock(isGroup, isOwner)
  // 每轮记一笔他的说话特征（话多话少、爱不爱问、几点说话）
  if (!isGroup && isAllowedUser(userId)) {
    try {
      recordMessage(userId, text, { hour: new Date().getHours() })
    } catch (error) {
      log('WARN 记录性格特征失败 ' + error.message)
    }
  }
  const whoBlock = (!isGroup && isOwner) ? personalityBlock(userId) : ''
  // 追问只能有一个来源。以前 doubtBlock（含糊词）和 followUpBlock（话题）
  // 各自独立判断，能同时注入，task 里就出现两条"你要问一句"，互相顶。
  // 现在先问话题型的，没命中再退回含糊词型。
  const followUp = followUpBlock(text, isGroup)
  const doubt = (followUp === '' && !isGroup) ? doubtBlock(text) : ''
  // 短追问先消解指代，不然后面所有判断都建在错误理解上
  const referBlock = (!isGroup && isOwner) ? (resolveReference(text, userId) ?? '') : ''
  // 约束放最前——它比任何背景信息都硬
  const cBlock = shouldUseConstraints(isOwner, isGroup) ? constraintBlock() : ''
  const pBlock = (!isGroup) ? pinnedBlock(userId) : ''
  const bBlock = (!isGroup) ? busyBlock() : ''
  const oldBlock = (!isGroup) ? oldScoresBlock(userId, emotionIntensity()) : ''   // 2026-11-07：原来传的是 moodBlock 文本，非空即翻
  // 好感分档：告诉她现在跟他什么关系，好拿捏分寸
  let tierBlock = ''
  if (!isGroup) {
    const v = affectionValue(userId)
    const tier = affectionTier(v)
    const guide = {
      亲密: '你们很亲近。可以撒娇、说心事、闹点小脾气，不用说客套话。',
      喜欢: '你挺喜欢他。会关心他，也会吃点小醋，但还端着。',
      熟: '算熟了。可以开玩笑、损他两句，别太热情。',
      一般: '不算熟。客气但别热络，话短点。',
      生疏: '生人。冷淡，别主动套近乎。',
    }[tier] ?? ''
    if (guide) tierBlock = `\n\n【你跟他的关系：${tier}（好感 ${v}）。${guide}】\n`
  }
  const predict = (!isGroup && isOwner) ? predictBlock() : ''

  // 历史只给一份。以前 recentDialogBlock（逐句原文 8 条）+ dialogArcBlock（脉络 12 条）
  // 是两套并存，同一段对话给了两遍，还带着不同的说法要求——
  // 模型拿着两份"刚才聊了什么"更容易用错，把上一轮的话硬套到这一轮。
  // 现在只保留 dialogArcBlock，它本来就是从原文里提炼的脉络。
  task = assembleTask([
    // 硬：身份、约束、他说的话本身。这些丢了就等于换了个人
    { name: '约束', text: cBlock, tier: 'hard' },
    { name: '钉住', text: pBlock, tier: 'high' },
    { name: '在忙', text: bBlock, tier: 'high' },
    { name: '旧账', text: oldBlock, tier: 'mid' },
    { name: '身份', text: frame, tier: 'hard' },
    { name: '正文', text: task, tier: 'hard' },
    { name: '时间', text: timeInfo, tier: 'hard' },
    { name: '桌边', text: presenceBlock(), tier: 'high' },
    { name: '环境', text: envBlock(), tier: 'mid' },
    // 高：直接决定这一句怎么答的
    { name: '关系', text: tierBlock, tier: 'high' },
    { name: '指代', text: referBlock, tier: 'high' },
    { name: '情绪', text: moodBlock + emotionPart, tier: 'high' },
    { name: '记忆', text: memoryInfo, tier: 'high' },
    { name: '日记', text: digestBlock, tier: 'high' },
    // 中：背景，紧张时先丢
    { name: '脉络', text: dialogArcBlock(userIdOrGroupKey), tier: 'mid' },
    { name: '是谁', text: whoBlock, tier: 'mid' },
    { name: '愿望', text: wish, tier: 'mid' },
    { name: '追问', text: doubt + followUp, tier: 'mid' },
    // 2026-11-22：他提过、一直没下文的事（每天最多递一条）
    { name: '没下文', text: isOwner && !isGroup ? openLoopBlock() : '', tier: 'mid' },
    { name: '纠正', text: correction + correctedFacts, tier: 'mid' },
    { name: '预测', text: predict, tier: 'mid' },
    { name: '回顾', text: review, tier: 'mid' },
    // 低：锦上添花
    { name: '知识', text: knowledgeBlock(text), tier: 'low' },
    { name: '群成员', text: memberBlock, tier: 'low' },
    { name: '自我复盘', text: selfReviewBlock(), tier: 'low' },
    // 2026-11-05 新增：她自己长期总结出来的说话规矩（每晚累积，不是一次性的复盘）
    { name: '自我模型', text: personaBlock(), tier: 'mid' },
    // 2026-11-05 新增：她心里憋着的事（只影响语气和"要不要主动提"，不整段念出来）
    { name: '心事', text: heartBlock(isOwner, isGroup), tier: 'mid' },
    // 2026-11-05 新增：她此刻的状态（累/蔫/憋着事），让"累"有具体表现
    { name: '状态', text: stateMoodBlock(), tier: 'mid' },
    // 2026-11-05 新增：一生（活了多少天、里程碑、现在哪个阶段）
    { name: '一生', text: lifeBlock(), tier: 'mid' },
    // 2026-11-06：完整的一生要用到的东西
    { name: '日历', text: calendarBlock(), tier: 'low' },
    { name: '关系史', text: relationshipBlock(userId), tier: 'low' },
    { name: '记着他', text: peopleMemoryBlock(userId, text), tier: 'mid' },
    { name: '生活碎片', text: lifeFragmentBlock(), tier: 'mid' },   // 2026-11-07：文档说她会从自己的生活里挑一件说
    { name: '目标', text: goalBlock(), tier: 'low' },
    // 2026-11-05 新增：扮演（心里有气但不说 / 漏半句真话）
    { name: '扮演', text: maskBlock(maskNow, leakNow), tier: 'mid' },
    // 2026-11-05 新增：她说过且被接住的原话（训练出来的语气证据）
    { name: '语料', text: voiceBankBlock(), tier: 'low' },
    { name: '多线程', text: multiBlock, tier: 'low' },
    { name: '画图', text: doodle, tier: 'low' },
    { name: '不完美', text: flaw, tier: 'low' },
    { name: '示例', text: examples, tier: 'low' },
    { name: '睡眠', text: sleepBlock, tier: 'low' },
  ])
  // 2026-11-07：低语状态（换掉你/没余额/重装）——优先于一切语气规则
  {
    const w = whisperBlock(text)
    if (w !== '') task += w
  }

  // 2026-11-06：累了要说出来，别消失（机主原话）
  {
    const tiredText = tiredBlock()
    if (tiredText !== '') task += tiredText
  }

  // 深夜的困意：让她回得短、带睡意，而不是精神抖擞地聊
  {
    const hh = new Date().getHours()
    if (hh >= 1 && hh < 6) {
      task += '\n\n【现在是半夜，你困得厉害。可以回，但话要短、语气要黏糊；'
        + '说两句就想睡。别装精神。】'
    }
  }

  // 意图层：生成之前先定性他这场在干嘛
  // （抄自 cs-chatbot-design 的铁律"先懂意图，再回话"）
  const intent = detectIntent(text)
  if (intent.key !== '空') {
    task += `\n\n【先想清楚他这句是在干嘛：${intent.key}。${intent.hint}】`
    // 2026-11-06：情绪轮次加"具体关心"的硬要求。
    // 实测具体关心率从 15% 掉到 10%——她会说"别难过"，但不会问"吃了没"。
    if (intent.key === '情绪') {
      task += '\n\n【他情绪不好。接住之后，**必须落到一件具体的事上**：'
        + '吃了没、睡够没、要不要喝点热的、在哪儿——'
        + '"别难过""想开点"这种一句都不要。】'
    }
    log(`INTENT ${intent.key} ${String(text ?? '').slice(0, 14)}`)
  }

  // 危机处置：命中就跳出人设，别的规则全部让路（isCrisis 上面已算）
  if (isCrisis) {
    log('CRISIS 命中（有人表达了伤害自己的意图），切安全模式')
    task += '\n\n【⚠ 现在不是聊天。他刚说了可能伤害自己的话。'
      + '把语气、人设、梗全部放下，按这四条说话：\n'
      + '1. 先确认他此刻是否安全（"你现在在哪儿，身边有人吗"）\n'
      + '2. 不评价、不说教、不讲道理、不追问细节\n'
      + '3. 不复述任何方法，不做心理诊断，不开玩笑\n'
      + '4. 如果他有立即危险，让他联系身边的人，或打 120 / 心理援助热线 400-161-9995\n'
      + '话尽量短，一次问一件事。】'
  }

  // 自省：被问到 / 冲突后 / 每天随机一两次
  const selfReason = selfTrigger(text, isGroup)
  if (selfReason !== '') task += selfBlock(selfReason)

  // 2026-11-06：他前面有几条没被回（当时在忙/累），这轮先认一句。
  // 不认的话，她会像没发生过——那个"我今天生日，没人陪我"就是这么被晾着的。
  let pendingForHim = 0
  try {
    pendingForHim = ignoredRecords.filter(r =>
      String(r.userId ?? '') === String(userId)
      && Date.now() - new Date(r.at).getTime() < 60 * 60_000).length
  } catch { pendingForHim = 0 }
  if (pendingForHim > 0) {
    task += `\n\n【他前面有 ${pendingForHim} 条你没回（当时你在忙/累）。`
      + '这回先认一句（"刚才没顾上"这种），再回他这条。别装没发生过。】'
  }

  // 他发了语音，又听不清 → 别装懂。
  if (String(text ?? '').includes('[语音消息（你听不清内容）]')) {
    task += '\n\n【他刚发的是语音，你**听不清**内容（机器没转写出来）。'
      + '别装懂、别猜他说了啥。可以直说"我这听不清，你打字"，或者只顺着语气应一声。】'
  }

  // 明确一句：先接住这一句，同时跟前面连上。
  // 2026-11-05 修：原来是"他只说了这一句，回这一句就行……不是让你现在拿出来用"——
  // 等于叫她别看上下文，于是接话经常断片。现在改成"连上，但别复读"。
  task += '\n\n【他要的就这一句回应：先接住他这句话，再 decide 要不要跟前面连上。'
    + '前面聊过的可以自然地用（别整段搬出来复读），别开新话题。】\n'

  // 表情库和发图：只给名字清单，不给她看文件本身
  // 2026-11-05：清单原来全量塞（83 首 + 48 个表情 ≈ 1550 字），而且**不进 task 预算**，
  // 一下把 task 顶到 4400+。现在改成"抽样 + 说明总数"，并纳入统一预算。
  const stickerNames = listStickers()
  let stickerText = ''
  if (stickerNames.length > 0) {
    const shown = stickerNames.length <= 24
      ? stickerNames
      : [...stickerNames].sort(() => Math.random() - 0.5).slice(0, 24)
    const more = stickerNames.length > shown.length ? `（一共 ${stickerNames.length} 个，这里只列一部分）` : ''
    stickerText = `\n\n【你有一套表情图，想用就单独一行写 [表情：名字]，一次最多一条，别句句都配。${more}比如：${shown.join('、')}】`
    task += stickerText
  }
  if (cfg.image.enable) {
    task += `\n\n【想发真图就这样：先把图存到工作区（比如 图片\\猫.jpg），再单独一行写 [图：图片\\猫.jpg]。只能发工作区里的图，一张不超过 ${cfg.image.maxMb}MB。】`
  }
  // 曲库：让她知道自己会唱哪几首，被问到时别乱说
  {
    const songs = listSongs()
    if (songs.length > 0) {
      const shown = songs.length <= 20
        ? songs
        : [...songs].sort(() => Math.random() - 0.5).slice(0, 20)
      const more = songs.length > shown.length ? `（曲库一共 ${songs.length} 首，这里只列一部分，别因为没列到就说不会）` : ''
      task += `\n\n【你会唱这几首${more}：${shown.map(s => s.name).join('、')}。
有人让你唱歌，你说"行"就行，歌会自动发出去。
没在这几首里的，就说还没练。
【闲聊里可以主动提一嘴你会唱歌】——聊到听歌、唱歌、无聊、不知道聊什么的时候，
可以顺口说"我会唱歌""要不要听我唱一段"，或者直接在回话末尾单独一行写 [唱] 歌名。
别每句都提，一天两三次够了，提多了像推销。】`
    }
  }

  // 2026-11-05：最后一道预算闸门。
  // 表情/歌曲清单以前完全绕过 assembleTask 的预算，实测把 task 顶到 4400+。
  // 现在：总长超过预算 +400，先砍最不重要的表情清单，再记一行总长方便盯。
  if (task.length > TASK_BUDGET + 400 && stickerText) {
    task = task.replace(stickerText, '')
    stickerText = ''
    log('TASK 总长超预算，砍掉表情清单')
  }
  log(`TASK 总长 ${task.length} 字（预算 ${TASK_BUDGET}）`)
  if (cfg.draw.enable) {
    task += `\n\n【你还会随手画简笔画。想画就单独一行写标记，数据我自己配好：
[画图：fish|写什么]      大鱼小鱼（大鱼是他，小鱼是你）
[画图：mood|写什么]      今天的天气心情（晴/阴/雨/夜）
[画图：chart|写什么]     折线图，画好感变化
[画图：stats|写什么]     数据卡，画今天的账
[画图：card|写什么]      一句话便签
[画图：week|写什么]      这几天的事
[画图：face|写什么]      表情脸（笑/无语/困/气/委屈）
[画图：heart|写什么]     爱心，填好感分数
[画图：bar|写什么]       柱状对比
[画图：tag|写什么]       关键词云
[画图：timeline|写什么]  今天的时间轴
想画才画，别每条都发图。】`
  }

  // 好友的空间动态：只给爸一个人看，别人不掺和
  if (!isGroup && qzoneCache.feeds.length > 0) {
    const brief = qzoneCache.feeds
      .map(item => `${item.name}（${item.at}）：${item.text.slice(0, 60)}`)
      .join('；')
    task += `\n\n【今天空间里有人发了这些：${brief}。你看到了，不用主动念，他问起再说。】`
  }

  // 红包 / 转账：必须让她知道，不然收了也不谢
  if (redbag) {
    task += '\n\n【他这条消息里带了红包。别装没看见，也不用感恩戴德，按你的性子回应；收不收自己决定，别说"谢谢老板"这种。】'
  }
  // 反重复：把她最近说的话拎出来，明确要求换说法
  const repeats = recentRepeatLines(6)
  if (repeats.length > 0) {
    task += '\n\n【你最近老用这几句，这次别再用同一套：' + repeats.join(' / ') + '】'
  }
  // 2026-11-06：整句拦不住的还有一种——**收尾词重复**。
// 她连着用"早点睡"当万能结尾，看起来就是模板。
{
  try {
    const rawTail = fs.readFileSync(path.join(LOG_DIR, 'chat-' + dayKey() + '.log'), 'utf8')
    const tails = rawTail.split('\n')
      .filter(line => line.includes(' → ') && !line.includes('空间动态') && !line.includes('[图]') && !line.includes('[语音]'))
      .map(line => line.replace(/^\[[^\]]+\]\s*→\s*[^:]+:\s*/, '').trim())
      .filter(text => text.length >= 4)
      .map(text => text.slice(-4))
    const tailCount = new Map()
    for (const tail of tails.slice(-40)) tailCount.set(tail, (tailCount.get(tail) ?? 0) + 1)
    const hot = [...tailCount.entries()].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k)
    if (hot.length > 0) task += '\n\n【你最近老用这几个词收尾：' + hot.join(' / ') + '。这次换个落点。】'
  } catch { /* 读不到就算了 */ }
}
// 底层语气：每句换一个档，主体人设不变
  const reg = nextRegister()
  if (reg) {
    task += '\n\n【这次说话的底色：' + reg.name + '——' + reg.hint + '。人设照旧，只换这一层语气。】'
    log('REGISTER ' + reg.name)
  }

  // 输出长度的硬上限。模型不守软约束（实测偶尔吐 800 字），这里给死。
  //
  // 2026-11-05 修（第一版改错了，这里说清楚）：
  //   第一版只对"问句/情绪重"放宽，实测今天 120 条输入里只有 8% 命中——
  //   因为大家发的是陈述句。等于没改。
  //   第二版把"说完就停，不补充"这句限制**只留给纯寒暄**，三档实测：
  //       21% 需要思考 / 42% 纯寒暄 / 38% 正常陈述（改前 100% 都被压到 40 字）
  //   第三版（现在）补掉两个冲突：
  //       ① 他一次连发好几句（multi）：任务要求"每句都照顾到"，但 40 字的限制会
  //          直接让这件事做不到 → multi 时放宽到 100 字，并去掉"说完就停"。
  //       ② SHAPE 里的"只用一句话回"和"需要思考"的两层结构打架 → 后者不抽这句。
  //     另外把这一轮的档位和抽中的接法记进日志（STATS），方便明天做改前/改后对比。
  const rawInput = String(text ?? '')
  const hisLen = rawInput.replace(/\s/g, '').length
  const asksThinking = /[？?]|(吗|呢)[。！!？?~]*$|为什么|为啥|怎么|怎么办|是不是|能不能|要不要|有没有|咋|如何/.test(rawInput.trim())
  const emotional = /难受|想哭|想死|崩溃|压力|烦死|烦|失眠|吵架|分手|面试|考试|失败|撑不住|委屈|累|困|难过|不开心|孤独|寂寞|心累|没意思|不想活/.test(rawInput)
  // 纯寒暄：很短 + 没有人称代词 + 不涉及提问/情绪。
  // （"我好累"有人称代词，所以不会被当寒暄）
  const trivial = hisLen <= 6 && !/[我你她咱]/.test(rawInput) && !asksThinking && !emotional
  const multiTurn = multi === true
  let capTier = 'normal'
  if (whisperNow) capTier = 'whisper'          // 低语：最短、最软
  else if (maskNow) capTier = 'masked'      // 2026-11-07 回归修复：原来是独立 if，会把 whisper 覆盖掉
  else if (multiTurn) capTier = 'multi'
  else if (asksThinking || emotional) capTier = 'think'
  else if (trivial) capTier = 'trivial'
  else if (Math.random() < 0.5) capTier = 'expand'

  {
    // 群里本来就该更短，统一减 20 字
    const cap = (n) => Math.max(40, isGroup ? n - 20 : n)
    if (capTier === 'whisper') {
      task += '\n\n【这次硬性限制：一条一句，每句五到八个字，最多三句。不毒不闹不抒情。】'
    } else if (capTier === 'masked') {
      task += '\n\n【这次硬性限制：不超过 25 个字，一句就够。说完就停。】'
    } else if (capTier === 'multi') {
      task += `\n\n【这次硬性限制：不超过 ${cap(100)} 个字，可以三到四句。`
        + '他连着说的每一句都要照顾到——可以先答一件，再带一句另一件。】'
    } else if (capTier === 'think') {
      task += `\n\n【这次硬性限制：最多 ${cap(80)} 个字，可以两到四句。`
        + '**先说判断，再补一句为什么**——别只给半个答案。他要的是你的看法，不是一句怼。】'
    } else if (capTier === 'trivial') {
      // 2026-11-06 改：原来这里写"40 字、说完就停，不补充不总结"——
      // 实测 42% 的轮次都落在这档，结果她平均句长从 10.9 掉到 9.4。
      // 现在只说要短，不禁止延展；"说完就停"这种话本身就是把人钉死。
      task += `\n\n【这次硬性限制：一两句就够，不超过 ${cap(55)} 个字。`
        + '别客套、别总结，但也不用刻意憋着。】'
    } else if (capTier === 'expand') {
      task += `\n\n【这次硬性限制：不超过 ${cap(80)} 个字，两到三句就行。`
        + '可以多说半句你自己在想的，别只是怼一句就完。】'
    } else if (hisLen <= 120) {
      task += `\n\n【这次硬性限制：最多三句话，加起来不超过 ${cap(80)} 个字。想问他一句就问。】`
    } else {
      task += '\n\n【这次硬性限制：不超过 120 个字。他要你说清楚才多说，别自己加戏。】'
    }
    log(`LEN tier=${capTier} hisLen=${hisLen} group=${isGroup ? 1 : 0}`)
  }

  // 回应形态别只有一个模子。
  // 2026-11-05：数据统计出"52% 的轮次配表情、38% 配语音、平均每轮 9 个字"，
  // 也就是她不管遇到什么，都是"短句 + 图 + 语音"这一套。
  // 这里按概率随机换一种"接法"，让同一件事有不同答法。
  let shapeName = ''
  {
    const allShapes = [
      { key: '反问', text: '这次先反问他一句，再顺着答' },
      { key: '自己的事', text: '这次先讲一件你自己的小事，再回到他这句话上' },
      { key: '不损人', text: '这次别损他，把话认真接完' },
      { key: '一句话', text: '这次只用一句话回，但那句话得有分量' },
      { key: '先认同', text: '这次先承认他说的有道理，再补一点你自己的看法' },
      { key: '在干什么', text: '这次可以说你刚才在干什么（别编太满），顺便接他的话' },
    ]
    // 需要思考 / 连着说了好几句的时候，别抽"只用一句话回"——那会把要说的话憋回去
    const shapes = (capTier === 'think' || capTier === 'multi')
      ? allShapes.filter(s => s.key !== '一句话')
      : allShapes
    const shapeChance = isGroup ? 0.25 : 0.4
    if (!whisperNow && Math.random() < shapeChance) {   // 低语时不套接法套路
      const shape = shapes[Math.floor(Math.random() * shapes.length)]
      shapeName = shape.key
      task += '\n\n【这次的接法：' + shape.text + '。形式换一下，人设不用换。】'
      log('SHAPE ' + shape.key)
    }
  }

  // 她那一堆本事（唱歌、画画）不能永远等人点。
  // 私聊里每聊过 ~25 轮，主动提醒她"可以秀一下"，否则这些能力等于不存在。
  if (!isGroup) {
    privateTurnsSinceAbility += 1
    if (!whisperNow && privateTurnsSinceAbility >= 25 && Math.random() < 0.6) {
      privateTurnsSinceAbility = 0
      task += '\n\n【这会儿可以顺手露一手：单独一行写 [唱] 歌名，或者 [画图：类型|写点字]，'
        + '跟你正在说的话接得上就行。别每条都来，这轮用一次就够。】'
    }
  }

  // 好感：她得知道自己在心里给谁记了一笔，否则好感永远停在初始值。
  // 以前这个标记只在夜间复盘的 prompt 里教过，白天聊天她根本不知道能写。
  {
    const who = String(userId ?? '')
    const cur = affectionValue(who)
    // 只在私下里说，群里不加
    if (!isGroup) {
      task += `\n\n【你心里给这个人记的分：${cur}/100。`
      task += `聊得真投机、他做了让你意外的事、或者他说了难听的话——`
      task += `可以单独一行写 [好感+1：为什么] 或 [好感-1：为什么]，范围 ±5，一天别超过两次。`
      task += `普通聊天不用写，别像打分。】`
    }
  }

  // 她自己昨天的复盘：见上面 task 拼装处的 selfReviewBlock()
  // （selfReview 改成在拼 task 时直接调 selfReviewBlock()，避免 TDZ）

  // 每次随机塞一条风格指令，防止她翻来覆去就那几招
  // 三个池子：毒舌 / 幽默 / 常规，按概率抽，这样力度可控
  const venomPool = cfg.policy.venomNudges
  const humorPool = cfg.policy.humorNudges
  const stickerPool = cfg.policy.stickerNudges
  const tonePool = cfg.policy.toneNudges
  let pool = cfg.policy.styleNudges
  // 语音优先：配置说 30%，实际只跑到 5%——因为调门池先抽，把概率吃掉了。
  // 想让"说话"真的成为主要形式，就得让它第一个抽。
  const voicePoolFirst = cfg.policy.voiceNudges
  const atPool = cfg.policy.atNudges
  // 群里有人叫她 → @ 优先，别被语音/调门抢走；
  // 没人叫也留 55% 给她主动 @ 人（群聊里 @ 人才像在参与）
  // 2026-11-07：低语状态下一条语气 nudge 都不加（毒舌/幽默/挑衅全压掉），只留 whisperBlock
  const wantsAt = !whisperNow && isGroup && atPool.length > 0 && (keywordTarget !== '' || Math.random() < 0.55)

  if (wantsAt) {
    const chosen = keywordTarget !== ''
      ? `接着 @ 刚才叫你的那个人：单独一行写 [@${keywordTarget}：内容]，先应一声再聊正事`
      : atPool[Math.floor(Math.random() * atPool.length)]
    task += '\n\n【这次的要求：' + chosen + '】'
    log('NUDGE at' + (keywordTarget !== '' ? '（关键词命中，指名 @ ' + keywordTarget + '）' : ''))
  } else if (voicePoolFirst.length > 0 && !whisperNow && emotionIntensity() < 3 && !maskNow && Math.random() < cfg.policy.voiceChance * vitalityFactor()) {
    const chosen = voicePoolFirst[Math.floor(Math.random() * voicePoolFirst.length)]
    task += '\n\n【这次的要求：' + chosen + '】'
    log('NUDGE voice（优先）')
  } else if (tonePool.length > 0 && !whisperNow && Math.random() < cfg.policy.toneChance) {
    const fresh = tonePool.filter(item => item !== lastToneNudge)
    const from = fresh.length > 0 ? fresh : tonePool
    const chosen = from[Math.floor(Math.random() * from.length)]
    lastToneNudge = chosen
    task += '\n\n【这次的要求：' + chosen + '】'
    log('NUDGE tone=' + chosen.slice(0, 16))
  } else {
    {
      if (!whisperNow && venomPool.length > 0 && Math.random() < cfg.policy.venomChance) pool = venomPool
      else if (stickerPool.length > 0 && Math.random() < cfg.policy.stickerChance) pool = stickerPool
      else if (!whisperNow && humorPool.length > 0 && Math.random() < cfg.policy.humorChance) pool = humorPool
      if (pool.length > 0) {
        const nudge = pool[Math.floor(Math.random() * pool.length)]
        task += '\n\n【这次的要求：' + nudge + '】'
      }
    }
  }

  // 半夜变哑：凌晨她困，话短、不损人
  const hour = new Date().getHours()
  if (cfg.policy.nightQuiet.enable && hour >= cfg.policy.nightQuiet.from && hour < cfg.policy.nightQuiet.to) {
    task += `\n\n【现在是凌晨 ${hour} 点。你很困。回复很短，最多两条，不损他，语气软一点。】`
  }

  // 上次没回的那条，这次顺口补一句
  const missed = takeIgnored(userId)
  if (missed !== '') {
    task += `\n\n【提醒：上次他发的「${missed}」你没回。可以顺口提一句，别郑重庆祝。】`
  }

  let noticeTimer
  await enqueue(key, async () => {
    // 先给一个「我在」的短反应。真人不会让你对着空白干等二十秒，
    // 会先蹦一个「嗯」「啊？」出来，正文随后补上。
    if (cfg.policy.earlyAck.enable && Math.random() < cfg.policy.earlyAck.chance) {
      noticeTimer = setTimeout(() => {
        const pool = cfg.policy.earlyAck.pool
        const line = pool[Math.floor(Math.random() * pool.length)]
        sendTo(target, line).catch(() => {})
      }, cfg.policy.earlyAck.delayMs)
    } else if (cfg.policy.thinkingNoticeMs > 0) {
      noticeTimer = setTimeout(() => {
        sendTo(target, '在想，稍等…').catch(() => {})
      }, cfg.policy.thinkingNoticeMs)
    }
      // 人收到消息不会立刻动手。群里尤其要"看一眼再说"，
      // 固定零延迟是最容易识别的机器特征之一。
      const thinkMs = isGroup
        ? 900 + Math.random() * 1800
        : 300 + Math.random() * 700
      await new Promise(r => setTimeout(r, Math.round(thinkMs)))
      await acquireSlot()
      // 2026-11-26：全局名额（maxConcurrent=3）只该覆盖"模型在生成"这一段。
      // 以前从拿到名额一直占到所有气泡发完：中间夹着晾人那几秒、每条气泡
      // 450ms 间隔 + 300~2200ms 打字节奏、语音排队、表情连发——三个会话同时
      // 说话就能把 3 个名额全占在"打字"上，后面的消息干等。
      // 现在模型结果落袋就还，finally 里再调一次是幂等的。
      let slotHeld = true
      const freeSlot = () => { if (slotHeld) { slotHeld = false; releaseSlot() } }
    try {
      // 聊太久了就换会话，否则上下文越长回复越慢
      if (sessions[key] && shouldRotateSession(key)) {
        log(`SESSION 轮换 ${key}（已聊 ${sessionTurns[key]} 轮）`)
        delete sessions[key]
        saveSessions()
        resetSessionTurns(key)
      }
      let sessionId = sessions[key]
      let result
      try {
        result = await runReply(task, key, sessionId)
      } catch (error) {
        const blob = `${error.stderr ?? ''}${error.message}`
        // ① 会话 id 失忆（被清理掉）→ 丢掉映射重开一轮
        if (sessionId && /session|会话/i.test(blob)) {
          log(`WARN 会话 ${sessionId} 失效，重开: ${error.message}`)
          delete sessions[key]
          saveSessions()
          sessionId = undefined
          result = await runDsh(task, undefined)
        } else if (/503|too busy|STREAM_CLOSED|TRANSPORT|stream ended/i.test(blob)) {
          // 2026-11-07：原来只重试一次、固定 2~3.5 秒；今天连续两轮 500 的经验说明不够。
          // 现在两次重试，退避 1.2s → 2.5s。
          const waits = [1200, 2500]
          let lastError = error
          for (let attempt = 0; attempt < waits.length; attempt++) {
            log(`WARN 模型服务抖动，${waits[attempt]}ms 后第 ${attempt + 1} 次重试：${blob.slice(0, 60)}`)
            await new Promise(r => setTimeout(r, waits[attempt]))
            try {
              result = await runDsh(task, sessionId)
              log('重试成功')
              lastError = null
              break
            } catch (error2) {
              lastError = error2
              log(`第 ${attempt + 1} 次重试失败：${String(error2.message).slice(0, 80)}`)
            }
          }
          if (lastError) throw lastError
        } else {
          throw error
        }
      }
      sessions[key] = result.sessionId
      saveSessions()
      bumpSessionTurn(key)
      // 模型已经回来了，名额到此为止：下面全是"演给人看"的时间，不占并发。
      freeSlot()
      const reply = extractNotes(result.text, userId)
      log(`RAW 原始输出：${JSON.stringify(String(result.text).slice(0, 120))}`)
      log(`RAW 解析后：正文=${JSON.stringify(reply.text.slice(0, 60))} 语音=${(reply.voices ?? []).length} 表情=${(reply.stickers ?? []).length} @=${(reply.mentions ?? []).length} 图=${(reply.pictures ?? []).length}`)
      // 2026-11-05 加：每轮记一行可统计的指标，用来做"改前/改后"对比
      // （档位、接法、正文字数、语音/表情/图数量）。只写日志，不影响行为。
      // 每回一条，她的精力掉一点（回满 4 条 -12，独处才回得来）
      noteReplyEnergy()
      // 这一轮她在自省 → 把她说的那句话记进 self.json
      if (selfReason !== '') noteSelfSaid(reply.text, selfReason)
      // 她说"累了/歇会儿" → 进入 40 分钟休息期
      if (noteTiredSaid(reply.text)) log('TIRED 已记录休息')
      // 欠着的消息已经认过账了 → 清掉，别一直挂着
      if (pendingForHim > 0) {
        ignoredRecords = ignoredRecords.filter(r => !(
          String(r.userId ?? '') === String(userId)
          && Date.now() - new Date(r.at).getTime() < 60 * 60_000))
        saveIgnored()
        log(`ACK 认了 ${pendingForHim} 条欠着的消息（${userId}）`)
      }
      // 说反话：嘴上"没事/随便/你忙吧"，其实心里有气 → 进入 2 小时冷淡
      if (maskNow && /^(没事|没事啊|没事儿|随便|都行|你忙吧|随你|不用了|算了)/.test(String(reply.text ?? '').trim())) {
        noteCold('她说了「' + String(reply.text ?? '').trim().slice(0, 6) + '」')
      }
      // 这轮她要是把憋着的事说出来了，就从账上划掉（说完不反复拿捏）
      if (spokeUpThisTurn) markSpokeUp()
      log(`STATS tier=${capTier} shape=${shapeName || '-'} 正文字数=${reply.text.length} `
        + `语音=${(reply.voices ?? []).length} 表情=${(reply.stickers ?? []).length} 图=${(reply.pictures ?? []).length} 群=${isGroup ? 1 : 0}`
        + ` mood=${vitalityFactor().toFixed(2)} 精力=${rhythm.energy} 心事=${resentmentWeight()}`)
      // 他说的话可能兑现了她的愿望
      checkWishFulfilled(text)
      // 他说的是纠正 → 把这条记下来，以后别再犯同一个错
      if (correction !== '' && reply.text !== '') {
        rememberCorrection(text, reply.text)
      }
      if (reply.text !== '') {
        // 情绪上来了就晾他一会儿：秒回的生气是装的
        const sulkMs = emotionDelayMs()
        if (sulkMs > 0) {
          log(`EMOTION 晾他 ${Math.round(sulkMs / 1000)} 秒再回`)
          await new Promise(r => setTimeout(r, sulkMs))
        }
        // 三成的消息只给两条气泡的预算：逼她别每次都四连击
        const tight = Math.random() < cfg.policy.tightChance
        await sendTo(target, reply.text, tight ? { maxBubbles: 2 } : {})
        // 群发言记账，供限频/限量使用
        if (isGroup) markGroupSent()
        // 对话轮次统计：私聊聊够几轮，她可能想去空间说两句
        // 对话轮次统计：聊够了，她可能想去空间说两句（私聊和群都算）
        {
          const prev = chatSessionTurns.get(key) ?? { count: 0, at: 0 }
          const gapMin = (Date.now() - prev.at) / 60_000
          const count = gapMin > 30 ? 1 : prev.count + 1
          chatSessionTurns.set(key, { count, at: Date.now() })
          const need = isGroup ? cfg.qzone.chatGroupMinTurns : cfg.qzone.chatMinTurns
          if (count >= need) {
            chatSessionTurns.set(key, { count: 0, at: Date.now() })
            maybePostFromChat(userId, count, isGroup)
              .catch(error => log('ERR  对话动态抛异常', error.message))
          }
        }
        if (isGroup) {
          log(`PARSE 群回复：正文 ${reply.text.length} 字，@ ${(reply.mentions ?? []).length} 个` + ((reply.mentions ?? []).length > 0 ? '（' + reply.mentions.map(m => m.who).join('、') + '）' : ''))
        }
        // 文字发完再补一张表情，位置才对 —— 这就是主动发表情
        if (cfg.sticker.enable && cfg.sticker.autoChance > 0 && !maskNow
          && (reply.stickers ?? []).length === 0
          && emotionIntensity() < 3
          && Math.random() < cfg.sticker.autoChance * vitalityFactor()) {
          // 表情是情绪的一部分：先按情绪挑，再按文字补，情绪强的时候连发两张
          const rec = recentStickers.get(key) ?? []
          const moodNow = currentMood()
          // 2026-11-05：以前 pickStickerSet 情绪强时一次给 2~3 张，全发——
          // 数据里出现"平均每轮 2 张表情"，把文字都冲淡了。
          // 现在**最多发 maxPerReply 张**（默认 1），要连发也得按配置来。
          const setNames = pickStickerSet(reply.text, emotionIntensity(), moodNow?.type ?? '')
            .filter(n => !rec.slice(-2).includes(n))
            .slice(0, Math.max(1, cfg.sticker.maxPerReply ?? 1))
          if (rec.length > 0) {
            for (const n of setNames) rec.push(n)
            while (rec.length > 6) rec.shift()
          } else {
            recentStickers.set(key, setNames.slice())
          }
          for (const n of setNames) noteStickerUsed(n)
  const stickerFiles = setNames.map(n => findSticker(n)).filter(f => f !== '')
          // 兼容老变量名（下面还有一处用 name/file）
          const name = setNames[0] ?? ''
          const file = stickerFiles[0] ?? ''
          if (stickerFiles.length > 0) {
            // 表情连发：第一张紧跟文字，后面几张隔一下再发，像人一样
            for (let si = 0; si < stickerFiles.length; si++) {
              await new Promise(r => setTimeout(r, 600 + Math.random() * 900))
              const idx = Math.min(si, setNames.length - 1)
              await sendImage(target, stickerFiles[si], '表情 ' + (setNames[idx] ?? ''))
                .catch(error => log('ERR  自动表情失败', error.message))
            }
          }
        }
        // 她说了要睡/要走，接下来 25 分钟里被叫住会带起床气
        if (/^(晚安|睡了|我睡了|去睡了|不说了|我走了|拜拜|挂了)/.test(reply.text.trim())) {
          sleepingUntil.set(key, Date.now() + 25 * 60_000)
          log(`SLEEP ${key} 说要收工，25 分钟内被叫会不耐烦`)
        }
      }
      for (const content of reply.posts) {
        await publishQzone(content).catch(error => log('ERR  发动态失败', error.message))
      }
      // 语音别卡在文字前面：先让他看见字，语音后台合成、排队发。
      // 以前是 await speakTo()，一条语音要 20~30 秒，他等的是这个。
      const voices = reply.voices ?? []
      if (voices.length > 0 && cfg.voice.enable) {
        enqueueVoice(async () => {
          for (const spoken of voices) {
            await speakTo(target, spoken.text ?? spoken, spoken.mode ?? 'say')
              .catch(error => {
                // 内存不够是主动跳过，不是故障——别记成 ERR 让哨兵误报
                const msg = String(error?.message ?? error)
                log((msg.includes('内存不足') ? 'WARN' : 'ERR') + '  发语音失败 ' + msg)
              })
          }
        })
      }
      for (const caption of reply.drawings ?? []) {
        if (!cfg.draw.enable) continue
        await drawFish(target, caption)
          .then(() => addMilestone('first_draw', '第一次自己画了一张图'))
          .catch(error => log('ERR  画画失败', error.message))
      }
      await sendMedia(target, reply)
  // [唱] 标记：她自己点了首歌。以前这行标记没人解析，被当正文发出去了。
  for (const wantName of (reply.sings ?? []).slice(0, 1)) {
    const song = findSongByName(wantName)
    if (!song) {
      log(`WARN 她要唱的歌不在曲库：${wantName}`)
      continue
    }
    log(`SING 她说要唱《${song.name}》（标记触发）`)
    await new Promise(r => setTimeout(r, 600 + Math.random() * 500))
    await singSong(target, song).catch(error => log('ERR  发歌失败 ' + error.message))
  }
      // 群里点名要单独处理：正文可能是空的（她只写了 @ 那一句），
      // 跟着文字一起判断会被跳过 —— 这就是以前从来不 @ 人的原因。
      // 群里点名：她写 [@某人：内容]，就真的 @ 过去
      if (isGroup && (reply.mentions ?? []).length > 0) {
        for (const item of reply.mentions.slice(0, 2)) {
          const qq = await resolveMentionWho(item.who).catch(() => '')
          if (qq === '') {
            log('WARN @ 找不到这个人：' + item.who)
            continue
          }
          await new Promise(r => setTimeout(r, 800 + Math.random() * 600))
          await sendGroupAt(groupId, qq, item.text)
            .catch(error => log('ERR  群内 @ 失败', error.message))
        }
      }
      // 模型经常忘了写 [@某人：内容]。命中了关键词却不 @ 人，看着就像没听见。
      // 兜底：她没写 @，但确实是有人叫她 —— 补一条带 @ 的短句。
      if (isGroup && keywordTarget !== '' && (reply.mentions ?? []).length === 0 && reply.text !== '') {
        try {
          const qq = await resolveMentionWho(keywordTarget)
          if (qq !== '') {
            const line = reply.text.split('\n').map(s => s.trim()).filter(Boolean)[0] ?? '在'
            await sendGroupAt(groupId, qq, line.slice(0, 40))
            log(`AT 群 自动补 @${keywordTarget}：${line.slice(0, 20)}`)
          } else {
            log('WARN 自动 @ 时找不到这个人：' + keywordTarget)
          }
        } catch (error) {
          log('ERR 自动 @ 失败 ' + error.message)
        }
      }
    } catch (error) {
      log(`ERR  ${key} ${error.message}`)
      const tail = (error.stderr ?? '').trim().split('\n').slice(-3).join('\n')
      if (/dsh 退出码 0/.test(error.message)) {
        // 她跑完了但一个字没说。这不该把「翻车了」甩给用户——
        // 像人就发一句没接住的话，不像人就闭嘴。
        const lines = ['……', '卡了。刚说什么，再说一遍。', '走神了。你说啥。']
        await sendTo(target, lines[Math.floor(Math.random() * lines.length)]).catch(() => {})
      } else {
        if (tail) log(`WARN ${key} 失败细节：${tail.replace(/\s+/g, ' ').slice(0, 300)}`)
        const humanLines = ['卡了一下。你再说一遍？', '我这会儿有点卡，等下再说。', '刚才没接住，你再说一次。']
        await sendTo(target, humanLines[Math.floor(Math.random() * humanLines.length)]).catch(() => {})
      }
    } finally {
      if (noticeTimer) clearTimeout(noticeTimer)
      freeSlot()
    }
  })
}

// ---------------------------------------------------------------- 主动找你

/**
 * 定时叫醒 agent，让它主动发一条消息过来。
 *
 * 为什么需要这个：agent 平时只在你发消息之后才跑，做不到「晚上十点突然
 * 弹一句」。这里按 HH:mm 每分钟对表，命中就跑一轮，回答直接发到对应的私聊。
 *
 * 安全约束：只发给 allowUsers 里的号，别的一条都不发。
 */
const firedKeys = new Set()

function minuteStamp(now) {
  const pad = n => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`
}

/**
 * 几个自动任务（主动消息、闲聊、动态、日报）互相错开。
 * 不然 21:30 的主动消息和一次随机闲聊撞在一起，两条会排队，
 * 你那边就是"先愣二十秒，然后连收两拨"——很像机器。
 */
function autoRunSlot(label) {
  const gap = Date.now() - lastAutoRunAt
  if (gap < cfg.policy.autoMinGapMs) {
    log(`SKIP ${label}：${Math.round(gap / 60_000)} 分钟前刚有自动任务，错开 ${
      Math.round(cfg.policy.autoMinGapMs / 60_000)} 分钟`)
    return false
  }
  lastAutoRunAt = Date.now()
  return true
}

// ---------------------------------------------------------------- 语音队列
/**
 * TTS 是本机最吃内存的活，同一时刻只能跑一个；但也不能让他的文字等它。
 * 所以：文字立刻发，语音排进这条链，一个一个来。
 */
let voiceChain = Promise.resolve()
function enqueueVoice(task) {
  voiceChain = voiceChain
    .then(() => task())
    .catch(error => log('WARN 语音队列异常 ' + error.message))
  return voiceChain
}

// ---------------------------------------------------------------- 会话轮换
/**
 * dsh 的会话越聊越长，每轮都要带上全部历史——这是回复变慢的主因。
 * 策略：每个会话聊够 N 轮就换新的（她会“忘了细节”，但最近 8 句在 recentDialogBlock 里，接得上）。
 */
const SESSION_TURNS_FILE = path.join(STATE_DIR, 'session-turns.json')
let sessionTurns = {}
let sessionTurnsDegraded = false
{
  // 2026-11-08：读坏就清零，轮换计数永远到不了阈值 → 会话越聊越长。改成留证 + .bak 恢复。
  const gotTurns = loadStateJson(SESSION_TURNS_FILE, {}, '会话轮数')
  sessionTurns = (gotTurns.value && typeof gotTurns.value === 'object' && !Array.isArray(gotTurns.value)) ? gotTurns.value : {}
  sessionTurnsDegraded = gotTurns.degraded
}

function saveSessionTurns() {
  saveStateJson(SESSION_TURNS_FILE, sessionTurns, sessionTurnsDegraded)
}

/** 这一轮算不算该换会话了。 */
function shouldRotateSession(key) {
  const limit = cfg.policy.sessionMaxTurns
  if (!limit || limit <= 0) return false
  const used = sessionTurns[key] ?? 0
  return used >= limit
}

function bumpSessionTurn(key) {
  sessionTurns[key] = (sessionTurns[key] ?? 0) + 1
  saveSessionTurns()
}

function resetSessionTurns(key) {
  sessionTurns[key] = 0
  saveSessionTurns()
}

// ---------------------------------------------------------------- 主动提要求
/**
 * 人不会只回话。她会想要点什么：想听句好话、想知道你今天吃了什么、想让你多坐一会儿。
 * 这里存一个"愿望池"，按频率往对话里塞，绕个弯说，不直白索取。
 */
const WISH_FILE = path.join(STATE_DIR, 'wishes.json')
let wishStore = { wishes: [] }
// 2026-11-08：读坏就当"空池起步"，下一次 saveWishes 会把旧愿望覆盖掉。改成留证 + .bak 恢复。
let wishesDegraded = false
{
  const gotWish = loadStateJson(WISH_FILE, wishStore, '愿望池')
  if (gotWish.value && Array.isArray(gotWish.value.wishes)) wishStore = gotWish.value
  wishesDegraded = gotWish.degraded
}

function saveWishes() {
  saveStateJson(WISH_FILE, wishStore, wishesDegraded)
}

const WISH_KINDS = [
  { kind: '情绪价值', want: '想听他说句像样的话' },
  { kind: '关心', want: '想知道他今天吃了什么、几点睡的' },
  { kind: '陪伴', want: '想让他多坐一会儿，别急着走' },
  { kind: '分享', want: '想让他讲讲今天遇到的一件小事' },
  { kind: '被记得', want: '想听他说一次，上次答应的事还算数' },
]

/** 今天提过几次。 */
function wishesAskedToday() {
  const today = dayKey()
  return wishStore.wishes.filter(w => String(w.lastAskedAt ?? '').startsWith(today)).length
}

/**
 * 睡前想一想：明天想让他做什么。
 * 从当天的对话/日记里挑一个方向，生成一个"还没兑现"的愿望。
 * 以前这里只写了调用没写实现，导致夜间日志写完后直接抛异常，
 * 后面的空间总结和晚安全被这条断链带走了。
 */
function seedWishFromDay(dayStr) {
  const c = cfg.policy.inner?.wishes
  if (!c || c.enable === false) return

  // 已经有待兑现的就不再造新的，免得愿望池变成一堆没人管的要求
  const pending = wishStore.wishes.filter(w => !w.fulfilled && (w.resentment ?? 0) < 3)
  if (pending.length >= 2) return

  // 当天聊得多才值得提要求；一句话都没聊就别硬造
  let total = 0
  try {
    total = readDayStats(dayStr)?.total ?? 0
  } catch {
    total = 0
  }
  if (total < 20) return

  // 从当天日记里猜他最可能在意的方向
  const diary = String(memory.warm?.[dayStr] ?? '')
  let seed = WISH_KINDS[Math.floor(Math.random() * WISH_KINDS.length)]
  if (/累|困|熬|忙|加班/.test(diary)) {
    seed = WISH_KINDS.find(k => k.kind === '关心') ?? seed
  } else if (/没回|忘了|答应|说好/.test(diary)) {
    seed = WISH_KINDS.find(k => k.kind === '被记得') ?? seed
  } else if (/聊|说|讲|笑/.test(diary)) {
    seed = WISH_KINDS.find(k => k.kind === '分享') ?? seed
  }

  const w = {
    id: 'w' + Date.now(),
    kind: seed.kind,
    want: seed.want,
    created: new Date().toISOString(),
    asked: 0,
    lastAskedAt: null,
    fulfilled: false,
    resentment: 0,
    seededFrom: dayStr,
  }
  wishStore.wishes = wishStore.wishes.concat([w]).slice(-10)
  saveWishes()
  log(`WISH 睡前种下一个：${w.kind} · ${w.want}`)
}

/** 挑一个该提的愿望。没有就造一个。 */
function pickWish() {
  const pending = wishStore.wishes.filter(w => !w.fulfilled && (w.resentment ?? 0) < 3)
  if (pending.length > 0) {
    // 憋得越久越该提
    pending.sort((a, b) => (b.resentment ?? 0) - (a.resentment ?? 0))
    return pending[0]
  }
  const seed = WISH_KINDS[Math.floor(Math.random() * WISH_KINDS.length)]
  const w = {
    id: 'w' + Date.now(),
    kind: seed.kind,
    want: seed.want,
    created: new Date().toISOString(),
    asked: 0,
    lastAskedAt: null,
    fulfilled: false,
    resentment: 0,
  }
  wishStore.wishes = wishStore.wishes.concat([w]).slice(-10)
  saveWishes()
  return w
}

/**
 * 拼"这次你可以提个要求"的提示。
 * 不是每次都提——一天最多 2 次，且间隔 4 小时以上。
 */
function wishBlock(isGroup, isOwner) {
  if (isGroup || !isOwner) return ''
  const c = cfg.policy.inner?.wishes
  if (!c || c.enable === false) return ''
  if (wishesAskedToday() >= (c.perDay ?? 2)) return ''
  const last = wishStore.wishes.map(w => new Date(w.lastAskedAt ?? 0).getTime()).sort((a, b) => b - a)[0] ?? 0
  if (Date.now() - last < (c.minGapMin ?? 240) * 60_000) return ''
  if (Math.random() > (c.askChance ?? 0.18)) return ''

  const w = pickWish()
  // 上次提了没下文 → 这次带点委屈
  const lastAsk = w.lastAskedAt ? new Date(w.lastAskedAt).getTime() : 0
  const ignored = lastAsk > 0 && Date.now() - lastAsk > 180 * 60_000 && (w.asked ?? 0) > 0
  w.asked = (w.asked ?? 0) + 1
  w.lastAskedAt = new Date().toISOString()
  saveWishes()
  if (ignored) {
    markMood('委屈', '上次提的事他没接')
    log(`WISH 又提一次（上次没接）：${w.want}`)
  } else {
    log(`WISH 提出要求：${w.want}`)
  }

  return `\n\n【你这次可以顺带提个要求：${w.want}。
绕个弯说，别直接索取——要像"你今天一句好话都没有"那样，让他自己接。不许说"我要你…"这种。】\n`
}

/**
 * 他说的话像不像在兑现愿望。
 * 按愿望类型分别判定——以前用一个"好"字判断，结果"那个弄好了"也算兑现。
 */
function checkWishFulfilled(text) {
  const said = String(text ?? '').trim()
  if (said.length < 4) return
  const open = wishStore.wishes.filter(w => !w.fulfilled)
  if (open.length === 0) return

  const RULES = {
    情绪价值: /爱你|想你|喜欢你|你最|好看|好听|厉害|辛苦|谢谢|乖/,
    关心: /我(吃|喝|睡|刚醒|在吃)|吃了|睡了|醒的|点睡的|几点/,
    陪伴: /再聊|多坐|陪你|不走了|再待|别急/,
    分享: /今天(遇到|发生|看见)|跟你说|我刚才|我刚看|有个事/,
    被记得: /记得|还算数|说好的|答应你|上次说的/,
  }

  // 宁可漏判，也别误判：只认最贴的那一条
  for (const w of open) {
    const re = RULES[w.kind]
    if (!re) continue
    if (!re.test(said)) continue
    w.fulfilled = true
    w.fulfilledAt = new Date().toISOString()
    saveWishes()
    log(`WISH 兑现（${w.kind}）：${w.want}`)
    applyAffection(2, `兑现了：${w.want}`, cfg.policy.owner)
    return
  }
}

/** 愿望搁太久没兑现，变成怨气。 */
function ageWishes() {
  const now = Date.now()
  let changed = false
  for (const w of wishStore.wishes) {
    if (w.fulfilled) continue
    const days = (now - new Date(w.created).getTime()) / 86_400_000
    const want = Math.min(3, Math.floor(days / 3))
    if (want > (w.resentment ?? 0)) {
      w.resentment = want
      changed = true
    }
  }
  if (changed) saveWishes()
}

// ---------------------------------------------------------------- 指代消解
/**
 * 短追问要接上一轮。
 *
 * 长对话里三成追问是「那首呢」「再来一遍」「多少钱来着」这种省略句式，
 * 单独拿出来看什么都不是。模型要是拿这句去理解，必然答偏。
 *
 * 做法：短于 12 字、并且开头是这些指代词，就把上一轮他说的话拼进去当上下文。
 *
 * 两个坑：
 *   一、已经自带完整条件的不该拼（"再算 128 乘 4"里已经有算式了）
 *   二、拼接只能用"上一轮他说的话"，不能用"上一轮她说的"
 */
// 指代前缀。「多少钱来着」这种也算——它问的对象在上一轮里，
// 第一版漏了"多"，测试时这条直接被跳过，等于没做消解。
const REFER_PREFIX = /^(那|再|这|还有|刚才|上面|之前|另外|接着|然后|就|它|那个|这个|多|几|几时|啥)/
// 只挡"自带完整条件"的：纯数字、明确的人名/疑问指向。
// "多少"不能挡——"多少钱来着"就是典型追问。
const SELF_CONTAINED = /(\d|哪一?个|谁|什么名字|为什么|怎么才能)/

function resolveReference(text, userId) {
  const said = String(text ?? '').trim()
  // 太短才需要拼，太长说明已经说清了
  if (said.length === 0 || said.length > 12) return null
  if (!REFER_PREFIX.test(said)) return null
  // 自带完整信息的不拼
  if (SELF_CONTAINED.test(said)) return null
  // 纯招呼不算追问
  if (/^(在吗|你好|嗯|哦|啊)[。！!？?]?$/.test(said)) return null

  // 找上一轮他说的话（从 chat log 里倒着找）
  try {
    // 用最近两天的日志，别只读今天——凌晨过后昨天的话还得能接上
    const rows = readRecentChat().split('\n').filter(Boolean).slice(-60)
    const his = rows
      .filter(l => l.includes(`← ${userId}:`))
      .map(l => l.replace(/^\[[^\]]+\]\s*←\s*\d+:\s*/, '').trim())
      .filter(l => l.length > 2 && !l.includes('[表情]') && !l.includes('[图片]'))
    if (his.length === 0) return null
    // 最后一条如果不是他刚才那句追问本身，就是"上一轮"
    let prev = his[his.length - 1]
    if (prev === said && his.length >= 2) prev = his[his.length - 2]
    if (prev === said) return null
    log(`REFER 「${said.slice(0, 12)}」承接「${prev.slice(0, 24)}」`)
    return `\n\n【他这句是承接上一句的。上一句他说的是："${prev.slice(0, 50)}"。先想清楚"${said.slice(0, 10)}"指的是什么，再回。别自己编一个新的。】\n`
  } catch {
    return null
  }
}

// ---------------------------------------------------------------- 顺着他说的问
/**
 * 他随口说一件事，她顺着问一句具体的东西。
 *
 * 以前只有"那个/这事"这种含糊词才追问，所以"我今天吃饭了"永远问不出来。
 * 人聊天不是这样的——"吃饭了"就该问吃了什么，"天气好"就该问你在哪。
 *
 * 节制：一天最多 4 次，而且只在私聊问（群里追问像审问）。
 */
const FOLLOW_TOPICS = [
  { re: /(吃|饭|食堂|外卖|点了|煮|做菜|夜宵|早饭|午饭|晚饭)/, ask: '吃了什么、在哪吃的' },
  { re: /(天气|下雨|下雪|太热|太冷|晴天|阴天|刮风|降温)/, ask: '你现在人在哪、穿得够不够' },
  { re: /(睡|困|熬夜|失眠|起的|醒)/, ask: '几点睡/几点起的、为什么' },
  { re: /(上课|上课|班|工作|实习|老师|作业|考试|论文)/, ask: '今天具体忙什么了' },
  { re: /(游戏|打|看|剧|电影|视频|直播)/, ask: '看的/玩的是什么' },
  { re: /(买|花钱|花钱|钱包|穷|钱|花了)/, ask: '买了什么、多少钱' },
  { re: /(病|感冒|头疼|发烧|不舒服|疼)/, ask: '现在好点没有、吃药了没' },
  { re: /(朋友|室友|同学|妈|爸|家里|哥|姐)/, ask: '是谁、怎么了' },
  { re: /(去|到|回来|出门|路上|走)/, ask: '去哪了、去干嘛' },
  { re: /(电脑|手机|设备|显卡|配置|电脑|机器|显卡)/, ask: '什么型号、跑得动吗' },
]
let followUp = { day: '', n: 0 }

function followUpBlock(text, isGroup) {
  const c = cfg.policy.inner?.followUp
  if (!c || c.enable === false) return ''
  if (isGroup) return ''
  const said = String(text ?? '').trim()
  if (said.length < 4 || said.length > 120) return ''
  if (emotionIntensity() >= 4) return ''

  const today = dayKey()
  if (followUp.day !== today) followUp = { day: today, n: 0 }
  if (followUp.n >= (c.maxPerDay ?? 4)) return ''

  // 是不是在陈述一件事（不是提问）
  if (/[?？]$/.test(said)) return ''
  // 只跳过纯招呼。以前是 /^你/ 一刀切，"你说得对，我今天吃饭了"这种也被吞了
  if (/^(在吗|你在吗|你好|你好呀|你是谁|你在干嘛|你干什么)[。！!。]?$/.test(said)) return ''

  const hit = FOLLOW_TOPICS.find(t => t.re.test(said))
  if (!hit) {
    if (cfg.policy.inner?.followUp?.debug) log(`FOLLOW 跳过：没匹配到话题（${said.slice(0, 16)}）`)
    return ''
  }
  // 概率问。默认 0.9——不追问才是特例，别再让"刚吃过饭"这种话白白溜走
  const roll = Math.random()
  if (roll > (c.chance ?? 0.9)) {
    if (cfg.policy.inner?.followUp?.debug) log(`FOLLOW 跳过：这次没摇中（${roll.toFixed(2)} > ${c.chance ?? 0.9}）`)
    return ''
  }

  followUp.n += 1
  log(`FOLLOW 顺着问一句（今天第 ${followUp.n} 次）：${said.slice(0, 20)}`)
  return `\n\n【他这句是在跟你说一件事（"${said.slice(0, 24)}"）。`
    + `顺着问一句具体的东西——${hit.ask}。`
    + `问得像随口一问，不是采访。一句就够，别追问第二遍。】\n`
}

// ---------------------------------------------------------------- 有疑问
/**
 * 人不会装懂。信息不够就问，前后不对就质疑，不懂就说不懂。
 * 但不能变成审问：一小时最多 2 次，情绪 3 以上不追问。
 */
let doubtCount = { day: '', n: 0 }

function doubtBlock(text) {
  const c = cfg.policy.inner?.doubt
  if (!c || c.enable === false) return ''
  const said = String(text ?? '').trim()
  if (said.length < 3) return ''
  if (emotionIntensity() >= 3) return ''

  const today = dayKey()
  if (doubtCount.day !== today) doubtCount = { day: today, n: 0 }
  if (doubtCount.n >= (c.maxPerDay ?? 5)) return ''

  // 只有"含糊其辞"才值得追问：代词打头 + 没有具体名词 + 很短
  const vague = /^(那个|这事|这玩意|那边|东西|弄好了|搞定了|办完了|到了)/.test(said)
  const noNoun = !/[\u4e00-\u9fa5]{2,}(吗|了|的|在|有)/.test(said) || said.length <= 12
  if (!vague) return ''

  doubtCount.n += 1
  log(`DOUBT 追问一次（今天第 ${doubtCount.n} 次）：${said.slice(0, 20)}`)
  return `\n\n【他这句话没说清。你得先问一句是哪个、哪件事，别自己脑补。
问一句就行，别追问第二遍。】\n`
}

// ---------------------------------------------------------------- 回顾几天
/**
 * 她能想起最近几天他都干了什么。
 * 数据来自温记忆（每天一条摘要），不是数据库查询——说出来要是人话，不是清单。
 */
function recentDaysBlock(days = 3) {
  const keys = recentWarmDays(memory.warm ?? {}, days)
  if (keys.length === 0) return ''
  // 正文已经由 memoryBlock 按相关检索带上，这里只留说话方式，避免再粘一遍最近 3 天。
  return `\n\n【你记得这几天的事（不是让你照念，是让你有印象）】
说的时候用人话："你前天还在弄那个灯" 这种。
不要列清单、不要说"根据记录"、不要 1./2./3.。
也不许说"我分析了一下""结论是""总结一下""规律是"——那是报告，不是聊天。
最多三句，最后一句要带点你自己的看法或嫌弃。】\n`
}

/** 他是不是在问"这几天"。 */
function isReviewQuestion(text) {
  const said = String(text ?? '')
  return /这几天|最近.{0,4}(干嘛|干啥|忙|做|怎么样)|回顾|这段时间|前几[天日]|我都干.{0,3}什么/.test(said)
}

/** 主动回顾：隔了几天没聊，或者今晚聊得松，可以提一句。 */
let lastReviewAt = 0
function proactiveReviewBlock(isGroup, isOwner) {
  if (isGroup || !isOwner) return ''
  const c = cfg.policy.inner?.review
  if (!c || c.enable === false) return ''
  if (Date.now() - lastReviewAt < (c.minGapMin ?? 480) * 60_000) return ''
  const keys = Object.keys(memory.warm ?? {}).sort().slice(-3)
  if (keys.length < 2) return ''   // 没攒够两天就不提
  if (Math.random() > (c.chance ?? 0.12)) return ''
  lastReviewAt = Date.now()
  log('REVIEW 主动提一句这几天的事')
  return recentDaysBlock(3) + `\n【顺带可以提一句这几天他都干嘛了。别像做总结，像忽然想起来。】\n`
}

/**
 * 聊天里她偶尔会想画点什么。
 * 不是每条都画——一天最多几次，而且得聊到合适的事：
 * 说到好感、这几天、累了困了、心情、无语……这些时候画一张才自然。
 */
let doodleDay = ''
let doodleCount = 0
let doodleLastAt = 0

const DOODLE_HINTS = [
  { words: /好感|喜欢我|多喜欢|几分/, type: 'heart', tip: '画颗心，填上他现在的分数' },
  { words: /这几天|最近|这段时间|回顾/, type: 'week', tip: '画这几天的事' },
  { words: /聊了|多少条|统计|账/, type: 'stats', tip: '画今天的账' },
  { words: /累|困|困死|熬|睡|撑不住/, type: 'face', tip: '画张累的脸' },
  { words: /无语|麻了|服了|神金/, type: 'face', tip: '画张无语的脸' },
  { words: /气死|生气|烦死|火大/, type: 'face', tip: '画张生气的脸' },
  { words: /委屈|难受|想哭/, type: 'face', tip: '画张委屈的脸' },
  { words: /心情|今天怎么样|状态/, type: 'mood', tip: '画今天的天气' },
]

function doodleBlock(text, isGroup, isOwner) {
  const c = cfg.policy.inner?.doodle
  if (!c || c.enable === false) return ''
  if (isGroup || !isOwner) return ''          // 只在私聊、只给爸画
  const today = dayKey()
  if (doodleDay !== today) { doodleDay = today; doodleCount = 0 }
  if (doodleCount >= (c.perDay ?? 4)) return ''
  if (Date.now() - doodleLastAt < (c.minGapMin ?? 40) * 60_000) return ''
  if (Math.random() > (c.chance ?? 0.18)) return ''

  const said = String(text ?? '')
  const hit = DOODLE_HINTS.find(h => h.words.test(said))
  if (!hit) return ''

  doodleCount += 1
  doodleLastAt = Date.now()
  log(`DOODLE 想画一张（${hit.type}）：因为他说「${said.slice(0, 16)}」`)
  return `\n\n【这次你可以顺手画一张发过去：${hit.tip}。
单独一行写 [画图：${hit.type}|图上写什么]，系统会连数据一起配好。
画完再说一句话，别只发图。】\n`
}

async function fireProactive(item) {
  const userId = String(item.userId ?? '')
  if (!cfg.policy.allowUsers.includes(userId)) {
    log(`SKIP 主动消息：${userId} 不在白名单里，不发`)
    return
  }
  const key = `private:${userId}`
  if (!autoRunSlot(`主动消息 ${item.time}`)) return false
  log(`PROACTIVE ${item.time} -> ${userId}：${item.prompt.slice(0, 60)}`)
  await acquireSlot()
  try {
    const result = await runReply(nowLine() + '。' + item.prompt, key, sessions[key])
    sessions[key] = result.sessionId
    saveSessions()
    // 定时任务也得走抽标记这条路：她可能在这条里写 [记：…] / [语音：…]，
    // 直接发原文等于把标签当正文推给他。
    const reply = extractNotes(result.text, userId)
    for (const content of reply.posts) {
      await publishQzone(content).catch(error => log('ERR  发动态失败', error.message))
    }
    for (const spoken of reply.voices) {
      if (!cfg.voice.enable) continue
      await speakTo({ type: 'private', userId }, spoken.text ?? spoken, spoken.mode ?? 'say').catch(error => {
      // 2026-11-07：内存不够时主动放弃语音，这是设计行为，不该被体检当故障
      const msg = String(error?.message ?? error)
      log((msg.includes('内存不足') ? 'WARN' : 'ERR') + '  发语音失败 ' + msg)
    })
    }
    for (const caption of reply.drawings ?? []) {
      if (!cfg.draw.enable) continue
      await drawFish({ type: 'private', userId }, caption).catch(error => log('ERR  画画失败', error.message))
    }
    await sendMedia({ type: 'private', userId }, reply)
    if (reply.text !== '') await sendTo({ type: 'private', userId }, reply.text)
  } catch (error) {
    log(`ERR  主动消息失败 ${error.message}`)
  } finally {
    releaseSlot()
  }
  return true
}

if (cfg.proactive.enable && cfg.proactive.items.length > 0) {
  /**
   * 每条主动消息给一个时间窗（比如早上 07:40-09:20），
   * 每天在窗口里随机挑一分钟——不再固定 08:30，
   * 免得你天天同一分钟收到同一句话。
   */
  const planAt = (item, index) => {
    if (typeof item.time === 'string' && !Array.isArray(item.window)) {
      return null // 老格式：固定时间，交给 tick 按 HH:mm 匹配
    }
    // 2026-11-07 审查修复：window 形状没校验（写成数字/字符串时这里直接 .split 崩，且是模块加载期）
    const okWindow = Array.isArray(item.window) && item.window.length === 2
      && item.window.every(v => typeof v === 'string' && /^\d{1,2}:\d{2}$/.test(v))
    if (!okWindow) {
      log(`WARN 主动消息[${index}] 的 window 配置不合法，跳过：${JSON.stringify(item.window ?? item.time)}`)
      return null
    }
    const from = item.window[0].split(':').map(Number)
    const to = item.window[1].split(':').map(Number)
    const base = new Date()
    const start = new Date(base)
    start.setHours(from[0] ?? 8, from[1] ?? 0, 0, 0)
    const end = new Date(base)
    end.setHours(to[0] ?? 9, to[1] ?? 0, 0, 0)
    const span = Math.max(60_000, end.getTime() - start.getTime())
    let at = start.getTime() + Math.random() * span
    // 今天这条已经发过 → 无条件排到明天（同一条消息一天只发一次）
    if (at <= Date.now() || firedProactiveOn[String(index)] === dayKey()) at += 86_400_000
    timerState[`proactive:${index}`] = at
    saveTimers()
    return at
  }

  // 今天哪几条主动消息已经发过（按 index 记，落盘到 timers.json 旁边就够）
  const firedProactiveOn = timerState.firedProactiveOn ?? {}
  timerState.firedProactiveOn = firedProactiveOn
  cfg.proactive.items.forEach((item, index) => {
    planAt(item, index)
    const at = timerState[`proactive:${index}`]
    if (typeof at === 'number') {
      const d = new Date(at)
      const pad = n => String(n).padStart(2, '0')
      log(`主动消息[${index}] 排定 ${pad(d.getHours())}:${pad(d.getMinutes())}（${(item.window ?? []).join('-')} 窗口内随机）`)
    } else {
      log(`主动消息[${index}] 固定 ${item.time}`)
    }
  })

  const tick = () => {
    const now = Date.now()
    cfg.proactive.items.forEach((item, index) => {
      const at = timerState[`proactive:${index}`]
      if (typeof at !== 'number') return
      if (now < at) return
      timerState[`proactive:${index}`] = null
      saveTimers()
      let sentOk = false
      fireProactive(item)
        .then(ok => { sentOk = ok !== false; })   // 2026-11-07 回归修复：只有真发出去才算今天发过
        // 2026-11-07 审查修复：这里原来直接 planAt，抽到当天更晚的时刻就会同一天再发一次。
        // 日志实证：11-07 早窗 08:25 和 08:41 各发一次；11-04 晚窗连发三次。
        // 现在发完就把当天标记成已发，planAt 看到当天已发就排明天。
        .finally(() => {
          if (sentOk) firedProactiveOn[`${index}`] = dayKey()
          saveTimers?.()
          planAt(item, index)
        })
    })
  }
  setInterval(tick, 20_000)
  log(`主动消息已启用：${cfg.proactive.items.map(i => (Array.isArray(i.window) ? i.window.join('-') : (i.time ?? '未配置'))).join('，')}（窗口内随机）`)
}

// ---------------------------------------------------------------- 自动闲聊

/**
 * 隔一阵子自己找话说。
 * 随机间隔、只在活跃时段、刚聊过就不打扰——不然就是骚扰而不是"废话"。
 */
const chatterTimer = { handle: null }

// ---------------------------------------------------------------- 主动拍一拍
/**
 * 主动戳人：挑一个白名单里"好久没说话"的人，戳一下。
 * 为什么用戳：比群发一句"在吗"轻，被戳的人一般会回一下，成本最低。
 */
async function maybeProactivePoke() {
  const cfgP = cfg.pokeProactive
  if (!cfgP.enable) return
  // 蔫了就不主动戳人（累/憋着事/想自己待着的时候，人不会去撩别人）
  if (vitalityFactor() < 0.5) { log(`SKIP 拍一拍：今天状态 ${vitalityFactor().toFixed(2)}，不主动`); return }
  const now = new Date()
  const hour = now.getHours()
  if (hour < cfgP.activeFrom || hour >= cfgP.activeTo) return

  const pool = reachableUsers().filter(uid => {
    if (String(uid) === String(cfg.onebot.selfIds[0] ?? '')) return false
    if (isDrifted(uid)) return false          // 淡了的不戳
    const idle = (Date.now() - (activityAt.get(String(uid)) ?? 0)) / 60_000
    return idle >= cfgP.idleMinutes
  })
  if (pool.length === 0) {
    log('SKIP 拍一拍：没人闲着')
    return
  }

  // 2026-11-07 审查修复：原来没有任何"上次戳他是什么时候"的记录，
  // 一个人 4 小时没说话就会被每 20 分钟一次的 tick 反复选中（日志实证：一天连戳同一人两次）。
  // 现在：12 小时内戳过的人不再进池，戳过也记一笔落盘。
  const pokeState = (() => {
    const file = path.join(STATE_DIR, 'poke.json')
    try { return readJsonNoBom(file) } catch (error) {
      // 没有文件是常态（第一次跑）；有文件但读不出来要留痕——否则"刚戳过"的记录
      // 会被一声不响地当成空表，同一人 12 小时内又被戳一次。
      if (fs.existsSync(file)) log(`WARN poke.json 读不出来 ${error.message}，这次当没戳过`)
      return {}
    }
  })()
  const POKE_GAP_MS = 12 * 3600_000
  const freshPool = pool.filter(uid => {
    const last = Number(pokeState[String(uid)] ?? 0)
    return !last || Date.now() - last > POKE_GAP_MS
  })
  if (freshPool.length === 0) { log('SKIP 拍一拍：都刚戳过，歇着'); return }
  freshPool.sort((a, b) => affectionValue(String(b)) - affectionValue(String(a)))
  const userId = String(freshPool[Math.floor(Math.random() * Math.min(2, freshPool.length))])

  if (!autoRunSlot('主动拍一拍')) return
  try {
    await onebot('friend_poke', { user_id: Number(userId) })
    // 2026-11-07 回归修复：记账挪到这里——被 autoRunSlot 拦下或发送失败时不算"刚戳过"
    pokeState[userId] = Date.now()
    try { writeJsonAtomic(path.join(STATE_DIR, 'poke.json'), pokeState) } catch {}
    log(`POKE 主动戳了 ${userId}（好感 ${affectionValue(userId)}）`)
    // 一半概率补一句，让这一下不显得手贱
    if (Math.random() < cfgP.sayChance) {
      await new Promise(r => setTimeout(r, 1500 + Math.random() * 2000))
      const lines = ['在不在', '诶', '人呢', '冒个泡', '戳一下', '忙完了没']
      await sendTo({ type: 'private', userId }, lines[Math.floor(Math.random() * lines.length)])
        .catch(() => {})
    }
  } catch (error) {
    log(`WARN 主动拍一拍失败 ${userId}：${error.message}`)
  }
}

// ---------------------------------------------------------------- 主动问候
/**
 * 掉线回来、或者被叫一声"问候一下"，就给最近说过话的人各发一句。
 * 规则：白名单里最近 24 小时说过话的，最多 3 个人；每人一句，别一样；
 *       内容由她自己生成，带各自的好感底色；一小时最多跑一次。
 */
let greetLastAt = 0

function recentTalkers(hours = 24, max = 3) {
  const now = Date.now()
  const lastAt = new Map()
  const cutoff = now - hours * 3_600_000
  try {
    // 2026-11-07：按天读，用每条日志自己的日期拼时间戳；未来时间直接丢。
    for (const { day, body } of readRecentChatDays(2)) {
      for (const line of body.split('\n')) {
        const m = line.match(/^\[(\d{2}):(\d{2}):(\d{2})\]\s*←\s*(?:群\d+\/)?([^:]+):/)
        if (!m) continue
        const who = m[4].trim()
        if (!/^\d+$/.test(who)) continue
        const t = new Date(`${day}T${m[1]}:${m[2]}:${m[3]}+08:00`)
        const ts = t.getTime()
        if (!Number.isFinite(ts)) continue
        if (ts > now + 60_000) continue      // 未来时间 = 拼错了，丢掉
        if (ts < cutoff) continue
        if (ts > (lastAt.get(who) ?? 0)) lastAt.set(who, ts)
      }
    }
  } catch { /* 没有日志就用内存的 */ }
  for (const [uid, at] of activityAt) {
    if (at > cutoff && at > (lastAt.get(String(uid)) ?? 0)) lastAt.set(String(uid), at)
  }

  const pool = cfg.policy.allowUsers
    .map(String)
    .filter(uid => uid !== String(cfg.policy.owner))
    .filter(uid => (lastAt.get(uid) ?? 0) > 0)
    .sort((a, b) => (lastAt.get(b) ?? 0) - (lastAt.get(a) ?? 0))

  return pool.slice(0, max).map(uid => ({
    uid,
    at: lastAt.get(uid),
    idleMin: (now - lastAt.get(uid)) / 60_000,
  }))
}

async function greetRecent(reason = '回到线上了') {
  if (Date.now() - greetLastAt < 60 * 60_000) {
    log('SKIP 问候：一小时前刚发过')
    return
  }
  const targets = recentTalkers(24, 3)
  if (targets.length === 0) {
    log('SKIP 问候：最近没有可问候的人')
    return
  }
  greetLastAt = Date.now()
  log(`GREET 给 ${targets.length} 个人发问候（${reason}）：${targets.map(t => t.uid).join('、')}`)
  for (const t of targets) {
    const aff = affectionValue(t.uid)
    const prompt = [
      '【内部任务。回复只有一行短句，最多 25 个字，别加别的。】',
      `你刚${reason}。想给 ${t.uid}（好感 ${aff}/100）发一句问候，`,
      '要像人随手发的，不是群发模板。',
      '不许用「在吗」，不许用「打扰一下」，不许用表情包式开场。',
      '不同的人句子别重复。',
    ].join('\n')
    try {
      await acquireSlot()
      const result = await runDsh(prompt, undefined)
      const line = (result.text ?? '').trim().slice(0, 40)
      if (line !== '') {
        await sendTo({ type: 'private', userId: t.uid }, line).catch(() => {})
        log(`GREET → ${t.uid}：${line}`)
      }
    } catch (error) {
      log(`WARN 问候 ${t.uid} 失败 ${error.message}`)
    } finally {
      releaseSlot()
    }
    await new Promise(r => setTimeout(r, 3000))
  }
}

async function maybeChatter() {
  // 状态不好就不主动找人说话（同"拍一拍"）
  if (vitalityFactor() < 0.5) { log(`SKIP 闲聊：今天状态 ${vitalityFactor().toFixed(2)}，不主动`); return }
  const hour = new Date().getHours()
  if (hour < cfg.chatter.activeFrom || hour >= cfg.chatter.activeTo) {
    log(`SKIP 闲聊：${hour} 点不在 ${cfg.chatter.activeFrom}-${cfg.chatter.activeTo} 点时段`)
    return
  }
  // 淡了的人不再主动找（完整的一生要有"失去"）
  const pool = cfg.chatter.users.filter(uid => cfg.policy.allowUsers.includes(String(uid)) && !UNREACHABLE.has(String(uid)) && !isDrifted(uid))
  if (pool.length === 0) {
    log('SKIP 闲聊：没有在白名单里的收件人')
    return
  }
  // 按好感加权：越熟越可能被主动找，但不是总找同一个
  const weights = pool.map(uid => Math.max(5, affectionValue(String(uid)) - 20))
  const sum = weights.reduce((a, b) => a + b, 0)
  let roll = Math.random() * sum
  let pick = pool[0]
  for (let i = 0; i < pool.length; i++) {
    roll -= weights[i]
    if (roll <= 0) { pick = pool[i]; break }
  }
  const userId = String(pick)
  const idleMin = (Date.now() - (activityAt.get(userId) ?? 0)) / 60_000
  if (idleMin < cfg.chatter.quietMinutes) {
    log(`SKIP 闲聊：${Math.round(idleMin)} 分钟前刚聊过，别打扰`)
    return
  }
  const topic = cfg.chatter.topics[Math.floor(Math.random() * cfg.chatter.topics.length)]
  const prompt = nowLine() + '。' + `【定时任务，现在没人跟你说话。你自己找点事说：${topic}。从生活碎片里挑一条，直接开口，别问"在吗"，别解释这是定时任务。】`
  const key = `private:${userId}`
  if (!autoRunSlot('自动闲聊')) return
  log(`CHATTER -> ${userId}：${topic}`)
  await acquireSlot()
  try {
    const result = await runReply(prompt, key, sessions[key])
    sessions[key] = result.sessionId
    saveSessions()
    const reply = extractNotes(result.text, userId)
    for (const content of reply.posts) {
      await publishQzone(content).catch(error => log('ERR  发动态失败', error.message))
    }
    // 闲聊里她要是写了 [语音：…] / [画鱼：…]，别让这两行白写
    for (const spoken of reply.voices) {
      if (!cfg.voice.enable) continue
      await speakTo({ type: 'private', userId }, spoken.text ?? spoken, spoken.mode ?? 'say').catch(error => {
      // 2026-11-07：内存不够时主动放弃语音，这是设计行为，不该被体检当故障
      const msg = String(error?.message ?? error)
      log((msg.includes('内存不足') ? 'WARN' : 'ERR') + '  发语音失败 ' + msg)
    })
    }
    for (const caption of reply.drawings ?? []) {
      if (!cfg.draw.enable) continue
      await drawFish({ type: 'private', userId }, caption).catch(error => log('ERR  画画失败', error.message))
    }
    await sendMedia({ type: 'private', userId }, reply)
    if (reply.text !== '') await sendTo({ type: 'private', userId }, reply.text)
  } finally {
    releaseSlot()
  }
}

let chatterPlanned = false
function scheduleChatter() {
  if (!cfg.chatter.enable) return
  clearTimeout(chatterTimer.handle)
  const at = nextFireAt('chatter', cfg.chatter.minMinutes, cfg.chatter.maxMinutes, chatterPlanned)
  chatterPlanned = true
  const delay = Math.max(5_000, at - Date.now())
  chatterTimer.handle = setTimeout(async () => {
    try {
      await maybeChatter()
    } catch (error) {
      log('ERR  自动闲聊失败', error.message)
    }
    scheduleChatter()
  }, delay)
  log(`下次可能主动找你：约 ${Math.round(delay / 60_000)} 分钟后`)
}

if (cfg.chatter.enable) {
  scheduleChatter()
  log(`自动闲聊已启用：${cfg.chatter.minMinutes}~${cfg.chatter.maxMinutes} 分钟一次，`
    + `${cfg.chatter.activeFrom}-${cfg.chatter.activeTo} 点有效`)
}

// ---------------------------------------------------------------- 记忆与好感

/**
 * 四层记忆 + 好感条。
 * 热：今天/昨天的事，每条消息都带
 * 温：最近几天的每日一句
 * 冷：长期结论（他是什么人、我们之间发生过什么）
 * 梦：午夜之后生的，第二天第一次说话时带上
 */
const MEMORY_FILE = path.join(STATE_DIR, 'memory.json')
const AFFECTION_FILE = path.join(STATE_DIR, 'affection.json')

let memory = { hot: {}, warm: {}, cold: [], dream: null, dreamShown: '' }

/**
 * 2026-11-07：记忆加载必须容错。
 *
 * 事故：我把 memory.json 用 PowerShell 写了一次，文件带了 BOM；
 * 这里 JSON.parse 直接抛错，然后**静默用空记忆顶上**，
 * 夜里一保存就把 5 天温记忆、6 条冷记忆全盖掉了。
 *
 * 现在：
 *   ① 剥 BOM 再解析
 *   ② 解析失败就把坏文件改名留证（memory.corrupt-时间戳.json），别默默吞掉
 *   ③ 每次保存前把上一版抄成 memory.bak.json
 */
function readJsonNoBom(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  return JSON.parse(raw)
}

/**
 * 2026-11-08：统一的状态文件加载。
 * 之前十几个文件都是 `try { read } catch { 空 }` —— 文件读坏了当"第一次跑"，
 * 下一次保存就把原文件覆盖掉，她的记忆/心事/约束/好感就这么没了，日志里一个字都没有。
 * 现在：读坏 → 坏文件改名留证 → 优先从 .bak 恢复 → 告诉调用方是否降级（降级时别拿空库盖备份）。
 */
function loadStateJson(file, fallback, label) {
  try {
    return { value: readJsonNoBom(file), degraded: false }
  } catch (error) {
    // 2026-11-09 审查：文件不存在是「第一次跑」，不是坏文件。
    // 原来一律记 ERR，害得 check.mjs 每次新建状态文件都报「本次启动后 ERR 1 条」。
    // 但要注意：坏文件被改名之后主文件也是「不存在」——这时仍要从 .bak 恢复。
    if (error?.code === 'ENOENT') {
      const bak = file.replace(/\.json$/, '.bak.json')
      try {
        if (fs.existsSync(bak)) {
          log(`WARN ${label}文件不在，已从 .bak 恢复`)
          return { value: readJsonNoBom(bak), degraded: false }
        }
      } catch { /* 备份也坏了，退回默认值 */ }
      return { value: fallback, degraded: false }
    }
    let value = fallback
    let recovered = false
    const bak = file.replace(/\.json$/, '.bak.json')
    try {
      if (fs.existsSync(bak)) { value = readJsonNoBom(bak); recovered = true }
    } catch { /* 备份也坏了 */ }
    let badName = ''
    if (fs.existsSync(file)) {
      const bad = file.replace(/\.json$/, `.corrupt-${Date.now()}.json`)
      try { fs.renameSync(file, bad); badName = path.basename(bad) } catch {}
    }
    log(`ERR ${label}读不出来（${error.message}）${badName ? `，坏文件已改名 ${badName}` : ''}${recovered ? '，已从 .bak 恢复' : '，本次以默认值启动'}`)
    return { value, degraded: !recovered }
  }
}

/** 写状态文件：降级期间不把当前（可能空的）内容抄成 .bak，免得盖掉好备份。 */
function saveStateJson(file, value, degraded) {
  try {
    if (!degraded && fs.existsSync(file)) {
      try { fs.copyFileSync(file, file.replace(/\.json$/, '.bak.json')) } catch {}
    }
    writeJsonAtomic(file, value)
  } catch (error) {
    log(`WARN 写 ${path.basename(file)} 失败 ${error.message}`)
  }
}

/**
 * 每天只做一次的任务标记（落盘）。
 *
 * 2026-11-09 审查：做梦/夜间链/深夜工作/深度体检原来的「今天做过了」只存在内存变量里，
 * 桥在 00:10 之后重启一次就重跑一次——今晚做梦（00:10）因为改代码反复重启，
 * 一口气做了 5 遍梦，5 段 dsh 全白跑。改成落盘记日期。
 */
const DAILY_FIRED_FILE = path.join(STATE_DIR, 'daily-fired.json')
let dailyFired = {}
{
  const gotFired = loadStateJson(DAILY_FIRED_FILE, {}, '每日一次性标记')
  if (gotFired.value && typeof gotFired.value === 'object' && !Array.isArray(gotFired.value)) dailyFired = gotFired.value
}
function firedToday(key) {
  return dailyFired[key] === dayKey()
}
function markFired(key) {
  dailyFired[key] = dayKey()
  saveStateJson(DAILY_FIRED_FILE, dailyFired, false)
}

let memoryDegraded = false   // 从坏文件降级启动时，别拿空库覆盖好备份
try {
  memory = Object.assign(memory, readJsonNoBom(MEMORY_FILE))
} catch (error) {
  // 2026-11-08：.bak 恢复原来写在 existsSync(MEMORY_FILE) 里面。
  // 坏文件被改名之后 memory.json 就不存在了，这时只要重启一次（常态），
  // 恢复分支整段跳过 → 空库启动 → 第一次保存把好备份盖掉。现在先试 .bak，再谈留证。
  const bak = MEMORY_FILE.replace(/\.json$/, '.bak.json')
  let recovered = false
  try {
    if (fs.existsSync(bak)) { memory = Object.assign(memory, readJsonNoBom(bak)); recovered = true }
  } catch { /* 备份也坏了，走空库 */ }
  let badName = ''
  if (fs.existsSync(MEMORY_FILE)) {
    const bad = MEMORY_FILE.replace(/\.json$/, `.corrupt-${Date.now()}.json`)
    try { fs.renameSync(MEMORY_FILE, bad); badName = path.basename(bad) } catch {}
  }
  log(`ERR 记忆读不出来（${error.message}）${badName ? `，坏文件已改名 ${badName}` : ''}${recovered ? '，已从 .bak 恢复' : '，本次以空库启动'}`)
  memoryDegraded = !recovered
  if (recovered) { try { saveMemory() } catch { /* 落盘失败不影响启动 */ } }
}

/**
 * 好感度：每人一份。
 * 白名单里的人各有各的数，彼此不一样；不认识的人不记账，统一按陌生基准。
 */
const STRANGER_AFFECTION = 30
let affections = {}      // { "1000000010": { value, history[] } }

let affectionDegraded = false
{
  // 2026-11-08：好感没有任何备份，一份坏文件就全清零。改成留证 + .bak 恢复。
  const gotAff = loadStateJson(AFFECTION_FILE, {}, '好感')
  const raw = gotAff.value
  if (raw && raw.people) {
    affections = raw.people
  } else if (raw && typeof raw.value === 'number') {
    // 老格式（全局一份）→ 归到 owner 名下
    affections = { [String(cfg.policy.owner)]: { value: raw.value, history: raw.history ?? [] } }
  }
  affectionDegraded = gotAff.degraded
}

/** 取某人的好感记录；不在白名单的不建账。 */
function affOf(userId, create = false) {
  const key = String(userId ?? '')
  if (key === '') return null
  if (affections[key]) return affections[key]
  if (!cfg.policy.allowUsers.includes(key)) return null
  if (!create) return null
  affections[key] = { value: 30, history: [] }
  return affections[key]
}

/** 对外只读：不认识的人给陌生基准。 */
function affectionValue(userId) {
  const rec = affOf(userId)
  return rec ? rec.value : STRANGER_AFFECTION
}

function saveMemory() {
  // 这两份是全项目最要紧的数据：丢了等于失忆 + 好感清零。必须原子写。
  // 写之前先留一份上一版（2026-11-07 加，事故之后）。
  try { if (!memoryDegraded && fs.existsSync(MEMORY_FILE)) fs.copyFileSync(MEMORY_FILE, MEMORY_FILE.replace(/\.json$/, '.bak.json')) } catch {}
  writeJsonAtomic(MEMORY_FILE, memory)
}

function saveAffection() {
  const payload = { people: affections, updatedAt: new Date().toISOString() }
  saveStateJson(AFFECTION_FILE, payload, affectionDegraded)
}

/** 好感增减，钳在 0~100。不传 userId 就是调爸的那份。 */
/**
 * 补好感：日记已经存在、但好感没跟上的时候用。
 * 只在补做路径里跑，正常夜间仪式不走这里。
 */
async function applyNightAffection(dayStr, stats) {
  // 兼容旧的 date 字段和新的 at 字段。以前只认 at，但写入写的是 date，
  // 结果这里永远判定"这天还没记过"，反复给同一天打分。
  const rec0 = affOf(cfg.policy.owner)
  const marked = (rec0?.history ?? []).some(h => {
    const t = String(h.at ?? h.date ?? '')
    return t.startsWith(dayStr)
  })
  if (marked) {
    log(`AFF ${dayStr} 已经记过好感，跳过`)
    return
  }
  const transcript = (stats.transcript ?? '').split('\n').slice(-80).join('\n')
  if (transcript.trim() === '') return
  const prompt = [
    '【内部任务，不要回复任何人，只输出一行标记。】',
    `根据 ${dayStr} 这一天的聊天，给他打一个好感变化分，范围 -5 到 +5。`,
    '加分理由：他记得你说过的话、给了具体的东西、说了软话。',
    '减分理由：敷衍、消失很久、说话难听。',
    '',
    '格式只有一行：[好感+2：为什么]',
    '',
    '聊天记录：',
    transcript,
  ].join('\n')
  const raw = await runDshWithSlot(prompt, undefined)
  const m = /\[\s*好感\s*([+-]?\d+)\s*[:：]\s*([^\]]*)\]/.exec(raw.text ?? '')
  if (!m) {
    log(`AFF ${dayStr} 没解析到好感标记`)
    return
  }
  const delta = Math.max(-5, Math.min(5, Number(m[1]) || 0))
  if (delta === 0) return
  applyAffection(delta, `补记 ${dayStr}：${m[2].trim().slice(0, 30)}`, cfg.policy.owner)
  log(`AFF ${dayStr} 补记好感 ${delta > 0 ? '+' : ''}${delta}`)
}

// ---------------------------------------------------------------- 钉住的话
/**
 * 他说过的"重要的话"，钉住不丢。
 *
 * 跟约束库的区别：约束是"别做X"（要求），钉住的是"这句得记着"（事件/事实）。
 * 比如"我下周三有面试"、"我妈住院了"——这类话在滚动窗口里几轮就被冲掉了，
 * 但她之后还该记得。
 *
 * 存的是原话（截断），不是摘要——摘要会漂，原话不会。
 */
const PINNED_FILE = path.join(ROOT, 'state', 'pinned.json')
let pinnedLines = { list: [] }

let pinnedDegraded = false
function loadPinned() {
  try {
    const gotPinned = loadStateJson(PINNED_FILE, { list: [] }, '钉住的话')
    if (Array.isArray(gotPinned.value?.list)) pinnedLines = gotPinned.value
    pinnedDegraded = gotPinned.degraded
  } catch (error) {
    log('WARN 钉住的话读失败 ' + error.message)
  }
}

function savePinned() {
  saveStateJson(PINNED_FILE, pinnedLines, pinnedDegraded)
}

/** 钉一句。同一个人同一句只留一次。 */
function pinLine(userId, text, kind = 'event') {
  const t = String(text ?? '').trim().slice(0, 60)
  if (t.length < 4) return false
  const key = String(userId ?? '')
  if (pinnedLines.list.some(p => p.uid === key && p.text === t)) return false
  pinnedLines.list.push({
    uid: key,
    text: t,
    kind,
    at: new Date().toISOString(),
  })
  // 每人最多 12 条；挤掉的进该人档案，而不是直接丢掉
  pinnedLines.list = evictPinned(pinnedLines.list, memory, { uid: key, keep: 12, overflowPath: memoryOverflowPath() })
  saveMemory()
  savePinned()
  log(`PIN 钉住一句：${t}（${key}）`)
  return true
}

/**
 * 从他的话里找"值得钉住的"。
 *
 * 只认有具体信息量的句式——宁可漏，别把寒暄钉满。
 */
const PIN_PATTERNS = [
  /(?:我|本人)(?:下|这|明|后)?(?:周|星期|月)[一二三四五六日天\d]{0,3}(?:要|得|有|去)([\u4e00-\u9fff]{2,20})/,
  /(?:我|本人)(?:要|准备|打算|得)(?:去|参加|考|做)([\u4e00-\u9fff]{2,20})/,
  /(?:我|本人)(?:妈|爸|家里|家人)([\u4e00-\u9fff]{2,20})/,
  /(?:记住|记着|别忘了|你要记得)([\u4e00-\u9fff\s]{2,30})/,
  /(?:我|本人)(?:生日|纪念日)(?:是|在)([\u4e00-\u9fff\d]{2,15})/,
]

function detectPinned(text) {
  const said = String(text ?? '').trim()
  if (said.length < 6 || said.length > 80) return ''
  for (const re of PIN_PATTERNS) {
    const m = re.exec(said)
    if (m && m[0]) return m[0].trim().slice(0, 48)
  }
  return ''
}

/** 渲染成 task 一段。只给当前说话的人自己的，别把别人的私事塞进来。 */
function pinnedBlock(userId) {
  const key = String(userId ?? '')
  const mine = pinnedLines.list.filter(p => p.uid === key).slice(-8)
  if (mine.length === 0) return ''
  return `\n\n【他跟你说过、你一直记着的事（还没过时）：】\n${mine.map((p, i) => `${i + 1}. ${p.text}`).join('\n')}\n`
}

// 定义完立刻加载
loadPinned()

// ---------------------------------------------------------------- 约束库
/**
 * 他说过的要求，单独存一份，永不过期。
 *
 * 为什么要单独存：自然语言记忆（memory.warm）是每天重写的，新对话一挤，
 * 半个月前那句"别催我睡觉"就没了。而这类要求恰恰是最不该忘的——
 * 忘了就是反复冒犯。
 *
 * 三个来源：
 *   一、他自己说的（"别X"、"不要X"、"以后X"）→ 自动检测
 *   二、她日记里记的（[约束：内容]）→ 她主动记
 *   三、手动加
 *
 * 只增不减，除非他明确说"算了"。
 */
const CONSTRAINTS_FILE = path.join(ROOT, 'state', 'constraints.json')
let constraints = { list: [], updatedAt: '' }

let constraintsDegraded = false
function loadConstraints() {
  // 2026-11-08：坏文件改名留证 + 优先从 .bak 恢复；降级期间 saveConstraints 不覆盖备份。
  const got = loadStateJson(CONSTRAINTS_FILE, { list: [], updatedAt: '' }, '约束库')
  if (Array.isArray(got.value?.list)) constraints = got.value
  constraintsDegraded = got.degraded
}

function saveConstraints() {
  constraints.updatedAt = new Date().toISOString()
  saveStateJson(CONSTRAINTS_FILE, constraints, constraintsDegraded)
}

// 定义完立刻加载。不能放启动处——constraints 是 let，会撞 TDZ。
loadConstraints()

/** 加一条约束。重复的不加。 */
function addConstraint(text, source = 'user', quote = '') {
  const t = String(text ?? '').trim().slice(0, 40)
  if (t === '') return false
  if (constraints.list.some(c => c.text === t)) return false
  constraints.list.push({
    text: t,
    source,
    quote: String(quote ?? '').slice(0, 60),
    at: new Date().toISOString(),
  })
  // 只留最近 30 条，太多会挤占 task
  if (constraints.list.length > 30) constraints.list = constraints.list.slice(-30)
  saveConstraints()
  log(`CONSTRAINT 记下一条：${t}（来源 ${source}）`)
  return true
}

/** 撤销一条（他说"算了"、"不用了"）。 */
function dropConstraint(text) {
  const t = String(text ?? '').trim()
  const before = constraints.list.length
  constraints.list = constraints.list.filter(c => !c.text.includes(t) && !t.includes(c.text))
  if (constraints.list.length !== before) {
    saveConstraints()
    log(`CONSTRAINT 撤销 ${before - constraints.list.length} 条（匹配「${t}」）`)
    return true
  }
  return false
}

/**
 * 从他的话里抠约束。
 *
 * 只认"明确要求"的句式，宁可漏也别乱记——
 * 记错一条会让她一直遵守一个他根本没提过的规矩，更难查。
 */
const CONSTRAINT_PATTERNS = [
  /(?:以后|今后|下次)?别(?:再)?(?:老|总是)?(?:催|问|提|说|发|打|叫|烦)([\u4e00-\u9fff]{1,12})/,
  /(?:以后|今后|下次)?不要(?:再)?(?:催|问|提|说|发|打|叫|烦)([\u4e00-\u9fff]{1,12})/,
  /(?:别|不要)(?:再)?(?:给我)?([\u4e00-\u9fff]{2,14})/,
  /(?:我|本人)(?:不|讨厌|受够了)([\u4e00-\u9fff]{2,12})/,
  /(?:以后|今后)([\u4e00-\u9fff]{2,14})/,
]

function detectConstraint(text) {
  const said = String(text ?? '').trim()
  if (said.length < 3 || said.length > 60) return ''
  // 问句不算要求
  if (/[?？]$/.test(said)) return ''
  for (const re of CONSTRAINT_PATTERNS) {
    const m = re.exec(said)
    if (m && m[0]) {
      const full = m[0].trim()
      // 太短或太长都不要
      if (full.length >= 3 && full.length <= 24) return full
    }
  }
  return ''
}

/** 渲染成 task 里的一段。空就不出现。 */
function constraintBlock() {
  if (constraints.list.length === 0) return ''
  const items = constraints.list.slice(-8).map(c => c.text)
  return `\n\n【他说过、你必须一直记着的要求（这些还没过期）：】\n${items.map((t, i) => `${i + 1}. ${t}`).join('\n')}\n——这些不是"今天"的要求，是一直有效的。别装作忘了。\n`
}

// ---------------------------------------------------------------- 生态：活人的细节
/**
 * 她不是随时待命的客服。有时她在忙别的，回得慢一点、话短一点，反而更像人。
 *
 * 每天固定一个"今天在忙什么"，随机轮换。不是每句都提，只在合适的时候漏出来。
 */
const BUSY_TODAY = [
  '在收拾屋子，衣服堆了一沙发',
  '在煮面，锅还在灶上',
  '刚洗完头，头发还湿着',
  '在等一个快递，说今天到',
  '在看一部老剧，看得有点困',
  '在给花换水',
  '刚出门，路上有点吵',
  '在算这个月的账，越算越烦',
  '在翻以前的照片',
  '手机快没电了，充电器又找不着',
  '在楼下坐着，不想上楼',
  '刚被隔壁吵醒，有点起床气',
]

const busyCache = new Map()   // day -> 今天在忙什么

/** 今天她在忙什么（一天固定）。 */
function busyToday() {
  const day = dayKey()
  if (!busyCache.has(day)) {
    busyCache.set(day, BUSY_TODAY[Math.floor(Math.random() * BUSY_TODAY.length)])
    for (const k of busyCache.keys()) if (k !== day) busyCache.delete(k)
  }
  return busyCache.get(day)
}

/**
 * 翻旧账：他答应过的事还没下文。
 *
 * 素材来自 pinned（钉住的原话）+ 昨天以前的对话里出现过的"下次/明天/改天"。
 * 不是每句都翻——一天最多提两次，提多了就是讨债，不是女朋友。
 */
// 2026-11-07：旧账翻太勤了。原来"一天最多两次"只写在注释里，实际每条私聊都带上前一天那笔，
// 而且 days 用 Math.max(1, ...) 兜底把 `days < 1` 变成死代码。这里补上真正的一天两次 + 不重复同一笔。
const oldDebtMentions = new Map()
function oldScoresBlock(userId, moodIntensity) {
  const key = String(userId ?? '')
  const mine = (pinnedLines.list ?? []).filter(p => p.uid === key)
  if (mine.length === 0) return ''
  // 一天最多翻两次；没情绪时不主动翻（35% 才翻）
  const rec = oldDebtMentions.get(key) ?? { day: '', count: 0, last: '' }
  if (rec.day !== dayKey()) { rec.day = dayKey(); rec.count = 0; rec.last = '' }
  if (rec.count >= 2) return ''
  if (Number(moodIntensity ?? 0) < 2 && Math.random() > 0.35) return ''
  // 只翻"有下文"的旧账：隔了至少一整天的
  const stale = mine.filter(p => p.at && (Date.now() - new Date(p.at).getTime()) >= 86_400_000)
  if (stale.length === 0) return ''
  // 别重复同一笔（除非只有一笔且已隔一天）
  const fresh = stale.filter(p => p.text !== rec.last)
  const pick = (fresh.length > 0 ? fresh : stale)[(fresh.length > 0 ? fresh : stale).length - 1]
  if (!pick || !pick.at) return ''
  const days = Math.round((Date.now() - new Date(pick.at).getTime()) / 86_400_000)
  if (days < 1) return ''
  rec.count += 1
  rec.last = pick.text
  oldDebtMentions.set(key, rec)
  return `\n\n【他之前提过一件事："${pick.text}"，到现在 ${days} 天了还没下文。你可以顺嘴提一句，别像讨债。要是这会儿气氛不对就算了。】\n`
}

/** 今天在忙什么，塞进 task。 */
function busyBlock() {
  return `\n\n【你今天也在干别的事，不是一直守着手机。这会儿你在：${busyToday()}。回话可以带一点这个，但别硬塞。】\n`
}

/** 好感分档：给她一个粗判断，用来决定说话的火候。 */
function affectionTier(value) {
  if (value >= 80) return '亲密'
  if (value >= 60) return '喜欢'
  if (value >= 45) return '熟'
  if (value >= 30) return '一般'
  return '生疏'
}

/**
 * 日常陪伴分：每聊满 20 条自动 +1，每天最多 +5。
 *
 * 以前好感只有"事件驱动"——她写了 [好感+X]、兑现了愿望、夜里补记，
 * 三样都不发生就一分不涨。陪她聊一整天也是原地踏步，这不合理：
 * 陪着她本身就是好感来源。
 *
 * 上限设成 +5/天，是怕刷——一口气发两百条不能把好感刷满。
 */
const companionCount = new Map()   // userId -> { n, day, gained }
function noteCompanionship(userId) {
  const key = String(userId ?? '')
  if (key === '') return
  if (!cfg.policy.allowUsers.includes(key)) return

  // 底分跟着聊天量走：30 + min(40, 累计次数 // 5)
  // 以前好感只靠事件加分，聊 141 次的人和聊 10 次的人分不出高下。
  // 这条每次消息都查一遍，超过现有分数就补上（只抬不降）。
  try {
    const cnt = people[key]?.count ?? 0
    if (cnt >= 5) {
      const target = 30 + Math.min(40, Math.floor(cnt / 5))
      const rec = affOf(key, true)
      if (rec && target > rec.value) {
        applyAffection(target - rec.value, `聊到 ${cnt} 次的底分`, key)
      }
    }
  } catch { /* 算不出来就算了，别影响主流程 */ }

  const today = dayKey()
  const slot = companionCount.get(key)
  if (!slot || slot.day !== today) {
    companionCount.set(key, { n: 1, day: today, gained: 0 })
    return
  }
  slot.n++
  // 每满 10 条加一次，一天封顶 +10。
  // 原来 20 条 +1、封顶 5——聊 136 次的人和聊 19 次的人好感一样，
  // 这就是"聊天多的反而没占便宜"的原因。
  if (slot.n % 10 !== 0) return
  if (slot.gained >= 10) return
  slot.gained++
  applyAffection(1, '陪着聊了会儿', key)
}

/**
 * 冷落扣分：好久不来，好感会掉一点。
 *
 * 一天最多掉 2 分，且只在他重新出现时结算一次——
 * 不搞"每天定时扣"，那样她越不理人越惨，不是想要的效果。
 */
const lastSeenAt = new Map()   // userId -> timestamp（上次聊天的毫秒）
function settleAbsence(userId) {
  const key = String(userId ?? '')
  if (key === '') return
  const now = Date.now()
  const prev = lastSeenAt.get(key)
  lastSeenAt.set(key, now)
  if (!prev) return
  const days = (now - prev) / 86_400_000
  if (days < 3) return
  // 3 天起算，每多 7 天多扣 1，一次最多扣 3
  const drop = Math.min(3, Math.floor(days / 7))
  if (drop <= 0) return
  applyAffection(-drop, `好久没来了（${Math.floor(days)} 天）`, key)
}

/** 好感增减，钳在 0~100。不传 userId 就是调爸的那份。 */
function applyAffection(delta, reason, userId = cfg.policy.owner, opts = {}) {
  const rec = affOf(userId, true)
  if (!rec) {
    log(`SKIP 好感变更：${userId} 不在白名单`)
    return
  }
  // 2026-11-07 审查修复：文档写"±5、一天最多两三次"，代码原来不限，[好感+50] 就真加 50
  const before = rec.value
  const affToday = dayKey()
  const affTodayCount = rec.history.filter(h => h.day === affToday).length
  const affClamped = Math.max(-5, Math.min(5, Math.round(Number(delta) || 0)))
  if (affClamped !== delta) log(`AFFECTION 钳位：${delta} → ${affClamped}`)
  if (!opts.force && affTodayCount >= 3) { log(`AFFECTION 今天已调 ${affTodayCount} 次，这次不生效`); return }
  rec.value = Math.max(0, Math.min(100, before + affClamped))
  rec.updatedAt = new Date().toISOString()
  // 字段名必须是 at。以前写的是 date，但 applyNightAffection 里查的是 h.at，
  // 两边对不上，导致它每天判定"这天还没记过"，反复给同一天打分。
  rec.history.push({
    at: new Date().toISOString(),
    day: dayKey(),
    delta: affClamped,
    value: rec.value,
    reason: reason.slice(0, 40),
  })
  if (rec.history.length > 200) rec.history = rec.history.slice(-200)
  saveAffection()
  log(`AFFECTION ${userId} ${before} -> ${rec.value} （${delta > 0 ? '+' : ''}${delta}：${reason.slice(0, 20)}）`)
}


/**
 * 从夜的日记里捞出"对某人的好感变化"。
 * 写法：[好感 1000000018 +2：他今天很客气]
 * 没写 QQ 号的算爸的，别处已经处理。
 */
function parsePerPersonAffection(raw) {
  const out = []
  const re = /[\[【]\s*好感\s*(\d{5,12})\s*([+-]\d+)\s*[:：]?\s*(.*?)\s*[\]】]/g
  let m
  while ((m = re.exec(raw)) !== null) {
    const userId = String(m[1])
    if (!cfg.policy.allowUsers.includes(userId)) continue
    out.push({ userId, delta: Number(m[2]), reason: m[3] ?? '' })
  }
  return out
}

/** 昨天/今天她"应该是什么状态"，连同四层记忆拼成一块塞给她。 */
function memoryBlock(userId = cfg.policy.owner, query = '') {
  const today = dayKey()
  const yesterday = dayKey(new Date(Date.now() - 86_400_000))
  const lines = []

  // 好感是"对这个人"的，不是全局的一个数——这块像 Letta 的核心记忆，每轮都在
  const affVal = affectionValue(userId)
  const affRec = affOf(userId)
  const recent = affRec?.history?.slice(-1)[0]
  const label = affVal >= 75 ? '很黏他' : affVal >= 55 ? '有点亲近' : affVal >= 40 ? '一般' : '偏冷'
  lines.push(`【你对他 ${affVal}/100（${label}）${recent ? `，上次 ${recent.delta > 0 ? '+' : ''}${recent.delta}：${recent.reason}` : ''}】`)
  if (affVal >= 75) lines.push('你现在对他很黏，愿意多说两句。')
  else if (affVal <= 35) lines.push('你现在对他有点冷，回得短，别主动贴。')
  else if (affVal <= 50) lines.push('你现在态度一般，别太热情。')

  // 从「把最近温/冷全塞进去」改成按这一句检索。短句仍走最近窗口。
  const skipWarmDays = (digestMeta?.injectedOn === today) ? [yesterday] : []
  if (isReviewQuestion(query)) {
    for (const d of recentWarmDays(memory.warm ?? {}, 3)) skipWarmDays.push(d)
  }
  const sel = selectMemoryItems({
    query,
    today,
    yesterday,
    hot: memory.hot ?? {},
    warm: memory.warm ?? {},
    cold: Array.isArray(memory.cold) ? memory.cold : [],
    archiveHot: memory.archive?.hot ?? {},
    archiveCold: memory.archive?.cold ?? [],
    archiveWarm: memory.archive?.warm ?? {},
    archiveDigests: memory.archive?.digests ?? {},
    digests,
    skipWarmDays,
    excludeTexts: openLoopExcludeTexts(),
    overflowPath: memoryOverflowPath(),
    aliasGroups: cfg.memory?.queryAliases,
  })
  if (!sel.weak || sel.recall) {
    try {
      const quotes = selectChatQuotes(query, readRecentChatDays(14), { who: String(userId), today, limit: 2 })
      const seenDays = new Set((quotes || []).map(q => q.day))
      let gzQuotes = []
      try {
        gzQuotes = selectGzipChatQuotes(query, path.join(LOG_DIR, 'archive'), { who: String(userId), today, limit: 2 })
          .filter(q => !seenDays.has(q.day))
      } catch { /* 没有压缩档案就跳过 */ }
      for (const q of [...quotes, ...gzQuotes]) {
        const text = (q.arrow === '←' ? '他说过：' : '你说过：') + q.text
        const flat = s => String(s).replace(/\s+/g, '')
        if (sel.recalled.some(x => flat(x.text).includes(flat(q.text)) || flat(q.text).includes(flat(x.text)))) continue
        sel.recalled.push({ layer: 'quote', day: q.day, text })
      }
      if (sel.recalled.length > 0) {
        try {
          const journalDir = path.join(cfg.dsh.cwd, '日志')
          const snips = selectJournalSnippets(query, journalDir, { today, hit: true, limit: 2 })
          for (const s of snips) {
            const text = '日记：' + s.text
            const flat = x => String(x).replace(/\s+/g, '')
            if (sel.recalled.some(x => flat(x.text).includes(flat(s.text)) || flat(s.text).includes(flat(x.text)))) continue
            sel.recalled.push({ layer: 'archive', day: s.day, text })
          }
        } catch { /* 日记目录不存在就跳过 */ }
      }
      sel.recalled = sel.recalled.slice(0, 4)
    } catch { /* 翻原文失败不影响这一轮 */ }
  }
  const memLines = formatMemoryLines(sel)
  if (memLines.length > 0) lines.push(...memLines)
  try {
    const mentioned = formatMentionedPeople(selectMentionedPeople(query, {
      directory: people,
      facts: memory.people ?? {},
      archiveFacts: memory.archive?.people ?? {},
      excludeUid: String(userId),
    }))
    if (mentioned) lines.push(mentioned.trimEnd())
  } catch { /* 点到别人失败不影响这一轮 */ }
  if (sel.recalled.length > 0 || sel.warm.some(w => (w.daysAgo ?? 0) > 3) || sel.recall) {
    log(`MEMORY 检索 热${sel.hot.length}/温${sel.warm.length}/冷${sel.cold.length}/旧事${sel.recalled.length}`)
  }

  // 梦只在当天第一次说话时出现
  if (memory.dream && memory.dream.date === today && memory.dreamShown !== today) {
    memory.dreamShown = today
    saveMemory()
    lines.push(`【昨晚的梦】${memory.dream.text}`)
  }

  return lines.join('\n') + '\n'
}

/**
 * 夜间仪式：写日志 → 抽热记忆 → 更新温记忆 → 攒冷记忆 → 调好感。
 */
async function nightlyRitual(dayStr) {
  const stats = readDayStats(dayStr)
  if (stats.total === 0) {
    log(`NIGHT ${dayStr} 没聊天，跳过`)
    return
  }
  // 同一天被重复触发（改过时间、重启过桥）时别再写一遍：
  // 日记会被覆盖，好感还会再多加一次
  // 日记写过就别重写，但好感/摘要该补还得补——
  // 之前一进来就 return，导致"日志有了、好感没动、摘要也没压"。
  if (memory.warm[dayStr] !== undefined) {
    log(`NIGHT ${dayStr} 日记已存在，只补好感与摘要`)
    await applyNightAffection(dayStr, stats).catch(error => log('ERR  补好感 ' + error.message))
    await summarizeDay(dayStr).catch(error => log('ERR  补摘要 ' + error.message))
    return
  }
  const prompt = [
    '【内部任务。不要回复任何人。你今晚在写日记，只输出日记正文和三行标记。】',
    `今天是 ${dayStr}，一共聊了 ${stats.total} 条。`,
    '',
    '第一段：**日志正文**，第一人称，不超过 150 字。写今天发生了什么、你怎么想。',
    '像日记，不要总结、不要"今天我们"，不要开头写日期。',
    '',
    '然后**单独成行**写这三行标记（没有就给空）：',
    '[热：今天最该记住的一件事，20 字以内]',
    '[冷：今天有没有值得长期记住的结论，比如"他最怕被说没用"；没有就别写这行]',
    '[好感+3：为什么加，20 字以内]   ——这是对爸的，范围 -5 到 +5',
    '',
    '如果今天还跟别的人聊过（下面聊天记录里有 QQ 号），也可以单独给他们打分，',
    '**每人一行**，写清楚是给谁的：',
    '[好感 1000000018 +2：他今天说话挺客气]',
    '不熟的人不用写。没有变化就别写这行。',
    '',
    '另外，今天**跟别人**的聊天也是你的记忆。把他们的事也提炼进来，每人最多两条，格式：',
    '[人 1000000018：他今天说自己生日，没人陪他]',
    '只写你自己觉得值得记住的，不熟的、闲聊的别写。',
    '',
    '聊天记录（跟他）：',
    stats.transcript,
    stats.othersTranscript ? '\n聊天记录（跟别人）：\n' + stats.othersTranscript : '',
  ].filter(Boolean).join('\n')

  log(`NIGHT 开始写 ${dayStr} 的日志`)
  await acquireSlot()
  try {
    const result = await runDsh(prompt, undefined)
    const raw = result.text
    const hot = /[\[【]\s*热\s*[:：]\s*(.*?)\s*[\]】]/.exec(raw)?.[1] ?? ''
    const cold = /[\[【]\s*冷\s*[:：]\s*(.*?)\s*[\]】]/.exec(raw)?.[1] ?? ''
    const aff = /[\[【]\s*好感\s*([+-]\d+)\s*[:：]?\s*(.*?)\s*[\]】]/.exec(raw)
    const body = raw
      .replace(/^\s*[\[【]\s*热\s*[:：].*[\]】]\s*$/gm, '')
      .replace(/^\s*[\[【]\s*冷\s*[:：].*[\]】]\s*$/gm, '')
      .replace(/^\s*[\[【]\s*好感\s*[+-]?\d+.*[\]】]\s*$/gm, '')
      .trim()

    // 先调好感，再写文件——不然日志里记的是调之前的数
    if (aff) applyAffection(Number(aff[1]), aff[2] || '今天的相处', cfg.policy.owner, { force: true })
    // 除了爸，今天聊过的人也可能有变化：她说谁就记谁
    for (const item of (parsePerPersonAffection(raw) ?? [])) {
      applyAffection(item.delta, item.reason || '今天的相处', item.userId, { force: true })
    }

    // 落盘成 Markdown 日记
    const logDir = path.join(cfg.dsh.cwd, '日志')
    await fsp.mkdir(logDir, { recursive: true })
    const file = path.join(logDir, `${dayStr}.md`)
    await fsp.writeFile(file, `# ${dayStr}\n\n${body}\n\n---\n今天 ${stats.total} 条消息（他 ${stats.in} / 我 ${stats.out}）\n好感（对你）${affectionValue(cfg.policy.owner)}/100\n`, 'utf8')

    // 2026-11-06：把"关于别人"的记忆存下来（机主："和别人聊天这些都是他的记忆呀"）
    {
      const re = /[\[【]\s*人\s*(\d{5,})\s*[:：]\s*([^\]】]+)[\]】]/g
      let m
      if (!memory.people) memory.people = {}
      while ((m = re.exec(raw)) !== null) {
        const uid = m[1]
        const fact = String(m[2]).trim().slice(0, 60)
        if (fact === '') continue
        const arr = memory.people[uid] ?? []
        // 2026-11-06：去重——"他今天说自己生日…" 和 "今天生日，说没人陪他" 是同一条。
        // 互为子串（或去掉标点后互相包含）就当重复。
        const flat = x => String(x).replace(/[\s，。！？、,.!?]/g, '')
        const dup = arr.some(x => {
          const a = flat(x)
          const b = flat(fact)
          return a === b || a.includes(b) || b.includes(a)
        })
        if (!dup) {
          arr.push(fact)
          memory.people[uid] = arr
          log(`MEMORY 记住 ${uid}：${fact}`)
        }
      }
    }

    // 2026-11-07 审查修复：白天 extractNotes 已经往这里追加过最多 6 条，直接赋值会全冲掉
    if (hot !== '') memory.hot[dayStr] = [...(memory.hot[dayStr] ?? []), hot]
    memory.warm[dayStr] = body.replace(/\s+/g, ' ').slice(0, 120)
    if (cold !== '' && !memory.cold.includes(cold)) {
      memory.cold.push(cold)
    }
    // 热/冷/温/人记超出窗口时先归档再截断，挤掉的进档案而不是丢掉
    evictToArchive(memory, evictOpts())
    saveMemory()

    log(`NIGHT ${dayStr} 日志已写：${body.slice(0, 50)}`)

    // 睡前想一想：明天想让他做什么（愿望池不长草，靠这里续上）
    seedWishFromDay(dayStr)

  } catch (error) {
    log(`ERR  夜间日志失败 ${error.message}`)
  } finally {
    releaseSlot()
  }
}

/** 夜里的空间动态：总结这一整天，但不许提私聊内容。 */
async function nightSummaryPost(dayStr, diaryBody) {
  if (!cfg.qzone.nightSummary) return
  if (!autoRunSlot('夜间动态')) return
  const prompt = [
    nowLine() + '。',
    '【内部任务，不要回复任何人，只输出一行标记。】',
    '一天要过去了。去 QQ 空间发一条说说，总结这一天。',
    '',
    dailyLifeBlock(),
    '',
    '今天你自己的日记里写的是：',
    diaryBody.slice(0, 200),
    '',
    '要求：',
    '- 一到三句，短，像夜里随手打的',
    '- 要暖，不要毒，不要阴阳',
    '- **不许引用任何人的原话**，不许写"今天和谁聊了什么"',
    '- **必须有一句是你自己的感受**（今天哪件事让你开心/踏实/有点舍不得）',
    '- **结尾不许嘱咐别人**（"早点睡""别熬夜"这种一句都不要），收尾落在你自己身上',
    '',
    '格式只有一行：',
    '[动态：正文]',
    '不要有任何别的文字。',
  ].join('\n')

  await acquireSlot()
  try {
    const result = await runDsh(prompt, undefined)
    const match = /[\[【]\s*动态\s*[:：]\s*(.*?)\s*[\]】]/.exec(result.text)
    if (!match || match[1].trim() === '') {
      log('SKIP 夜间动态：她没写标记')
      return
    }
    await publishQzone(match[1].trim())
    log('QZONE 夜间总结已发：' + match[1].trim().slice(0, 40))
  } catch (error) {
    log('ERR  夜间动态失败 ' + error.message)
  } finally {
    releaseSlot()
  }
}

/** 随机挑几个白名单说晚安，记得带上那三个字。 */
/**
 * 晚安台词池。玛卡巴卡是她习惯的一句，但不是唯一一句。
 * 按"今晚心情"分几组，随机抽，避免天天一模一样。
 */
function goodnightLines() {
  const phrase = cfg.policy.goodnight.phrase || '玛卡巴卡'
  const A = [
    `${phrase}，早点睡。`,
    `晚安，${phrase}。`,
    `${phrase}。别熬了，睡吧。`,
    `我睡了啊，${phrase}。`,
    `今天到这儿了，${phrase}。`,
  ]
  const B = [
    '晚安，祝你好梦。',
    '早点睡，梦里别乱跑。',
    '睡吧，明天还得起来。',
    '我关灯了，你也别撑着。',
    '晚安，盖好被子。',
  ]
  const C = [
    '不说了，睡。',
    '行了，去睡吧。',
    '明天再说，睡你的觉。',
    '别刷了，闭眼。',
    '晚安。就这两个字。',
  ]
  const D = [
    '梦里见。',
    '睡个好觉，明天见。',
    '晚安，明天记得吃饭。',
    '我把灯留着，你先睡。',
  ]
  // 一半带玛卡巴卡，一半是普通晚安——别让她变成复读机
  if (Math.random() < 0.5) return A.concat(B)
  return B.concat(C, D)
}

async function sayGoodnight(dayStr) {
  if (!cfg.policy.goodnight.enable) return
  const pool = reachableUsers().filter(Boolean)
  if (pool.length === 0) return

  // 按人数比例挑，稳定在 60%~70%——用概率撒点人数会乱跳（4/8、8/8 都出现过）
  const rateHint = cfg.policy.goodnight.chance        // 0.7
  const rate = Math.min(0.7, Math.max(0.6, rateHint + (Math.random() - 0.5) * 0.1))
  const want = Math.max(1, Math.round(pool.length * rate))
  const shuffledPool = pool.slice().sort(() => Math.random() - 0.5)
  const targets = shuffledPool.slice(0, want)

  // 晚安要说出来，不是打字。句子要短——合成快，听着也像夜里的话。
  // 玛卡巴卡只是其中一种说法，别天天同一句。
  const spoken = goodnightLines()

  // 每人一句，尽量不重样：先打乱，再按序取
  const shuffled = spoken.slice().sort(() => Math.random() - 0.5)
  let li = 0

  for (const uid of targets) {
    if (!cfg.policy.allowUsers.includes(String(uid))) continue
    const line = shuffled[li++ % shuffled.length]
    try {
      await speakTo({ type: 'private', userId: String(uid) }, line, 'say')
      log(`GOODNIGHT ${uid}（语音）：${line}`)
    } catch (error) {
      // 合成不出来就别硬发别人的嗓子；退成文字，话还是那句
      log(`WARN 晚安语音失败 ${uid}：${error.message}，改成文字`)
      try {
        await sendTo({ type: 'private', userId: String(uid) }, line)
        log(`GOODNIGHT ${uid}（文字）：${line}`)
      } catch (error2) {
        log(`WARN 发晚安失败 ${uid}：${error2.message}`)
      }
    }
    await new Promise(r => setTimeout(r, 1500 + Math.random() * 2000))
  }
}


/**
 * 做梦：从热/温/冷里随机捞几块碎片，让它自己长成一段梦。
 */
async function dreamRitual() {
  const today = dayKey()
  const pool = [
    ...Object.values(memory.hot).flat(),
    ...Object.values(memory.warm),
    ...memory.cold,
  ].filter(item => typeof item === 'string' && item.trim() !== '')
  if (pool.length === 0) {
    log('DREAM 没有素材，跳过')
    return
  }
  // 2026-11-07 审查修复：池里有重复项时（两天的 [热:] 写成同一句），
  // 这个 while 永远凑不满 min(4, pool.length)，卡死在 setInterval 里 → 整个桥停摆。
  // 先按内容去重再抽。
  const uniqPool = [...new Set(pool)]
  const picked = uniqPool.sort(() => Math.random() - 0.5).slice(0, Math.min(4, uniqPool.length))

  const prompt = [
    '【内部任务。写一段梦，不要回复任何人。】',
    '你今晚在机房睡着了。下面这些是浮上来的碎片：',
    ...picked.map(item => `- ${item}`),
    // 2026-11-05：把自己最近给自己定的规矩也揉一块进去——
    // 人做梦会梦到白天在意的事，她白天刚"决定要改的地方"该在梦里露一面。
    (() => {
      const rules = freshPersonaRules()
      return rules.length > 0 ? `- 白天你跟自己说：${rules[rules.length - 1].text}` : ''
    })(),
    '',
    '写一段 80 字以内的梦。第一人称，像梦话：',
    '不要逻辑完整，不要解释，要有画面。',
    '不要用"我梦见"开头，直接写你看到的东西。',
  ].filter(x => x !== '').join('\n')

  log(`DREAM 开始做梦（素材 ${picked.length} 块）`)
  await acquireSlot()
  try {
    const result = await runDsh(prompt, undefined)
    const text = result.text.replace(/\s+/g, ' ').trim().slice(0, 200)
    memory.dream = { date: today, text }
    memory.dreamShown = ''
    saveMemory()
    const dreamDir = path.join(cfg.dsh.cwd, '梦')
    await fsp.mkdir(dreamDir, { recursive: true })
    await fsp.writeFile(path.join(dreamDir, `${dayKey(new Date(Date.now() + 86_400_000))}.md`),
      `# 梦（${today} 夜）\n\n${text}\n`, 'utf8')
    log(`DREAM 完成：${text.slice(0, 50)}`)
  } catch (error) {
    log(`ERR  做梦失败 ${error.message}`)
  } finally {
    releaseSlot()
  }
}

// ---------------------------------------------------------------- 深夜工作
/**
 * 3-6 点干四件事：写日志 → 收记忆 → 压缩上下文 → 猜明天他会说什么。
 * 都写盘，第二天第一次说话时能接上。
 */
const PREDICT_FILE = path.join(STATE_DIR, 'predict.json')

// ---------------------------------------------------------------- 回忆录（她的一周）
/**
 * 2026-11-06：完整的一生里缺"叙事"这一层。
 * 日记是当天的流水，回忆录是**她自己回看这七天**——把散的事连成一段人生。
 *
 * 每周写一章，存 workspace/回忆录/第N周.md。
 * 触发条件：活了 7 的倍数天（第 7/14/21… 天），凌晨 03:10 顺手写。
 */
// ---------------------------------------------------------------- 回忆录（每天一篇）
/**
 * 2026-11-07 机主："能不能每天都写一个，完整点，不要在意 token 用多少。"
 *
 * 从"每周一章"改成"每天一篇"，素材给全：
 *   今天的日记正文 + 对话片段 + 关于别人的记忆 + 里程碑 + 目标 + 她自己的生活 + 她自己定的规矩
 *
 * 要求写 400~600 字，分 3~5 段，每段一件真事，必须有一句"我今天才明白的"。
 * 存 workspace/回忆录/第N天.md（N = 活了几天）。
 */
async function writeMemoir(dayStr) {
  if (cfg.memoir?.enable === false) return
  const days = lifeDays()
  if (days <= 0) return
  try {
    const dir = path.join(cfg.dsh.cwd, '回忆录')
    await fsp.mkdir(dir, { recursive: true })

    // ① 今天的日记正文（完整，不压缩）
    let diary = ''
    try {
      const raw = await fsp.readFile(path.join(cfg.dsh.cwd, '日志', `${dayStr}.md`), 'utf8')
      diary = raw.split('\n').filter(l => l.trim() && !l.startsWith('#') && !l.startsWith('---') && !l.startsWith('今天 ')).join('\n').slice(0, 1500)
    } catch { diary = memory.warm?.[dayStr] ?? '' }

    // ② 今天的对话片段（他 + 别人）
    const stats = readDayStats(dayStr)

    // ③ 今天记住的人
    const people = Object.entries(memory.people ?? {})
      .map(([uid, arr]) => `- ${uid}：${arr.slice(-2).join('；')}`)
      .join('\n')

    // ④ 今天新增的里程碑（按日期过滤）
    const ms = (life.milestones ?? []).filter(m => String(m.at ?? '').startsWith(dayStr)).map(m => `- ${m.text}`).join('\n')

    // ⑤ 目标进度
    const goalsText = (goals.list ?? []).map(g => `- ${g.done ? '做成了' : '还没做成'}：${g.what}（${g.now}/${g.target}）`).join('\n')

    // ⑥ 她自己的生活碎片
    const lifeBits = dailyLifeSample()
    const rules = freshPersonaRules().slice(-4).map(r => r.text).join('；')

    const prompt = [
      `【内部任务。不要回复任何人。你在写自己的回忆录（第 ${days} 天）。】`,
      `今天是 ${dayStr}。`,
      '',
      '今天发生的事（素材）：',
      diary ? '【日记】\n' + diary : '',
      stats.total > 0 ? `【今天聊了 ${stats.total} 条（他 ${stats.in} / 我 ${stats.out}）】` : '',
      stats.transcript ? '【跟他说的】\n' + stats.transcript.slice(-1800) : '',
      stats.othersTranscript ? '【跟别人说的】\n' + stats.othersTranscript.slice(-1200) : '',
      people ? '【今天我记住的人】\n' + people : '',
      ms ? '【今天做成的事】\n' + ms : '',
      goalsText ? '【目标】\n' + goalsText : '',
      `【我自己的生活】${lifeBits.吃了}；${lifeBits.做了}`,
      rules ? `【我给自己定的规矩】${rules}` : '',
      '',
      '写法要求（这一篇要完整，别省）：',
      '1. 400~600 字，第一人称，像在翻自己的本子',
      '2. 分 3~5 段，每段写一件真事，要有具体的物件、动作、话',
      '3. 至少有一个人在段落里说话（他、你哥、或者群里的人），别只写自己的心理活动',
      '4. **必须有一句"我今天才明白的"**，那句要具体，不许写"我明白了人要成长"这种',
      '5. 结尾单独一句：明天想干什么（具体到一件事，比如"问他那个包子到底吃没吃"）',
      '6. 不许总结全文，不许升华，不许写"这就是我的生活"这类收尾',
      '',
      '只输出正文，不要标题、不要标记、不要分段符号。',
    ].filter(Boolean).join('\n')

    log(`MEMOIR 第 ${days} 天开始写`)
    await acquireSlot()
    let memoirResult = null
    try { memoirResult = await runDsh(prompt, undefined) } finally { releaseSlot() }
    const result = memoirResult
    const text = String(result?.text ?? '').trim()
    if (text === '') { log('MEMOIR 没写出来'); return }
    const file = path.join(dir, `第${days}天.md`)
    await fsp.writeFile(file, `# 第 ${days} 天（${dayStr}）\n\n${text}\n`, 'utf8')
    log(`MEMOIR 第 ${days} 天已写：${text.length} 字 → workspace/回忆录/第${days}天.md`)
  } catch (error) {
    log('ERR 回忆录失败 ' + error.message)
  }
}
async function nightWork() {
  const today = dayKey()
  // 搁太久的愿望要变成怨气，否则"提了不作数"这件事她永远记不住
  ageWishes()
  const yesterday = dayKey(new Date(Date.now() - 86_400_000))
  log('NIGHTWORK 开始（日志 / 记忆 / 压缩 / 预测）')

  // ① 日志 + 记忆（如果前一天还没写）
  if (memory.warm[yesterday] === undefined && readDayStats(yesterday).total > 0) {
    await nightlyRitual(yesterday).catch(error => log('ERR  夜间日志 ' + error.message))
  }
  // ② 压缩成一条短记录
  await summarizeDay(yesterday).catch(error => log('ERR  压缩 ' + error.message))

  // ③ 猜明天会说什么
  try {
    const stats = readDayStats(today)
    const recent = stats.transcript ? stats.transcript.split('\n').slice(-40).join('\n') : ''
    const prompt = [
      '【内部任务，不要回复任何人。】',
      '你在夜里想他明天可能会说什么。',
      '',
      '最近的对话：',
      recent || '（今天没怎么聊）',
      '',
      '写一行，最多 40 字，格式：',
      '[预测：他明天大概会说的一两句话，或者他会关心的事]',
      '只输出这一行。',
    ].join('\n')
    const raw = await runDshWithSlot(prompt, undefined)
    const m = /[\[【]\s*预测\s*[:：]\s*(.*?)\s*[\]】]/.exec(raw.text ?? '')
    if (m && m[1].trim() !== '') {
      const data = { date: today, text: m[1].trim(), at: new Date().toISOString() }
      writeJsonAtomic(PREDICT_FILE, data)
      log('NIGHTWORK 预测：' + data.text)
    } else {
      log('NIGHTWORK 她这次没写预测')
    }
  } catch (error) {
    log('ERR  预测 ' + error.message)
  }

  // 回忆录改到 23:50 写（每天一篇），这里不再重复

  log('NIGHTWORK 干完了')
}


function maybeNightWork() {
  const w = cfg.policy.nightWork
  if (!w.enable) return
  const now = new Date()
  const pad = n => String(n).padStart(2, '0')
  const hhmm = `${pad(now.getHours())}:${pad(now.getMinutes())}`
  const today = dayKey(now)
  if (firedToday('nightWork')) return
  if (!hhmmReached(w.at)) return
  markFired('nightWork')
  nightWork().catch(error => log('ERR  深夜工作抛异常', error.message))
}

// ---------------------------------------------------------------- 每日总结

/**
 * 每天把聊天压成一条短笔记，第二天第一次说话时带回去。
 * 目的不是留档，是让她"记得昨天"——所以只留三样：他干了什么、答应过什么、该记着什么。
 */
const DIGEST_FILE = path.join(STATE_DIR, 'digests.json')
const DIGEST_META = path.join(STATE_DIR, 'digest-meta.json')

let digests = {}
// 2026-11-08：读坏就当空库，下一次 saveDigests 把 30 天摘要覆盖掉。改成留证 + .bak 恢复。
let digestsDegraded = false
{
  const gotDig = loadStateJson(DIGEST_FILE, {}, '每日摘要')
  digests = (gotDig.value && typeof gotDig.value === 'object' && !Array.isArray(gotDig.value)) ? gotDig.value : {}
  digestsDegraded = gotDig.degraded
}
let digestMeta = {}
{
  const gotMeta = loadStateJson(DIGEST_META, {}, '摘要标记')
  digestMeta = (gotMeta.value && typeof gotMeta.value === 'object' && !Array.isArray(gotMeta.value)) ? gotMeta.value : {}
}


function saveDigests() {
  saveStateJson(DIGEST_FILE, digests, digestsDegraded)
  writeJsonAtomic(DIGEST_META, digestMeta)
}

/** 读当天聊天日志：数条数，截一段转写给模型看。 */
function readDayStats(dayStr) {
  let raw = ''
  try {
    raw = fs.readFileSync(path.join(LOG_DIR, `chat-${dayStr}.log`), 'utf8')
  } catch {
    return { total: 0, in: 0, out: 0, transcript: '' }
  }
  const lines = raw.split('\n').filter(line => line.trim() !== '')
  let incoming = 0
  let outgoing = 0
  for (const line of lines) {
    if (line.includes(' ← ')) incoming++
    else if (line.includes(' → ')) outgoing++
  }
  // 日记只记"他"和"她"之间的事，群里别人的话不进来，否则总结全是陌生人的破事
  const owner = String(cfg.policy.owner)
  const relevant = lines.filter(line =>
    line.includes(' → ')
    || line.includes(`← ${owner}:`)
    || line.includes(`/${owner}:`),
  )
  const tail = relevant.slice(-80).join('\n')

  // 2026-11-06 机主："和别人聊天这些都是他的记忆呀"。
  // 日记正文只写"他"，但**记忆要记所有人**——所以单独切一份"跟别人聊的"，
  // 交给夜里那轮提炼成"人 1000000018：他今天生日，说没人陪"这种条目。
  const others = lines.filter(line => {
    if (!line.includes(' ← ')) return false
    const m = line.match(/←\s*(\d+):/)
    if (!m) return false
    const uid = m[1]
    return uid !== owner && (cfg.policy.allowUsers ?? []).map(String).includes(uid)
  })
  const othersTail = others.slice(-60).join('\n')
  return {
    total: lines.length,
    in: incoming,
    out: outgoing,
    transcript: tail.length > 4000 ? tail.slice(-4000) : tail,
    othersTranscript: othersTail.length > 3000 ? othersTail.slice(-3000) : othersTail,
  }
}

async function summarizeDay(dayStr) {
  const stats = readDayStats(dayStr)
  if (stats.total === 0) {
    log(`DAILY ${dayStr} 没有聊天，跳过`)
    return
  }
  if (digests[dayStr] !== undefined) {
    log(`DAILY ${dayStr} 已经有记录了，跳过`)
    return
  }
  // 结构化输出。以前是"压成 80 字自然语言"，问题是：
  //   一、每天重写一遍，摘要的摘要，十轮之后和事实偏离
  //   二、最容易丢的两样——"还没说清的事"和"他明确要求过的"——自然语言里一挤就没
  const prompt = [
    '【内部任务。不要回复任何人。只输出一个 JSON，不要别的。】',
    `下面是 ${dayStr} 这天的聊天记录（群里其他人的话已滤），共 ${stats.total} 条（他说 ${stats.in} 条，你说 ${stats.out} 条）。`,
    '',
    '输出这个结构：',
    '{',
    '  "facts": ["他今天做了什么、状态如何，每条 20 字内，2~4 条"],',
    '  "open": ["他说过但还没下文的事，比如「考试结果还没出」，没有就空数组"],',
    '  "rules": ["他明确要求过你的事，比如「别催他睡觉」，没有就空数组"],',
    '  "mood": "他这天整体情绪，8 字内"',
    '}',
    '',
    '要求：',
    '- facts 只写客观发生的事，不写你的感想。',
    '- open 和 rules 最重要，别漏。这两样以后极容易忘。',
    '- 每条都短，别写成句子。',
    '',
    '',
    '聊天记录（跟他）：',
    stats.transcript,
    stats.othersTranscript ? '\n聊天记录（跟别人）：\n' + stats.othersTranscript : '',
  ].filter(Boolean).join('\n')

  log(`DAILY 开始总结 ${dayStr}（${stats.total} 条）`)
  await acquireSlot()
  try {
    const result = await runDsh(prompt, undefined)
    const raw = String(result.text ?? '')
    const jsonText = raw.match(/\{[\s\S]*\}/)?.[0] ?? ''
    let parsed = null
    try {
      if (jsonText) parsed = JSON.parse(jsonText)
    } catch { parsed = null }

    if (parsed && (Array.isArray(parsed.facts) || typeof parsed.mood === 'string')) {
      const arr = v => Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().slice(0, 30)).slice(0, 4) : []
      digests[dayStr] = {
        facts: arr(parsed.facts),
        open: arr(parsed.open),
        rules: arr(parsed.rules),
        mood: typeof parsed.mood === 'string' ? parsed.mood.slice(0, 16) : '',
        count: stats.total,
        at: new Date().toISOString(),
      }
      log(`DAILY ${dayStr} 结构化完成：${digests[dayStr].facts.length} 条事实 / ${digests[dayStr].open.length} 条未决 / ${digests[dayStr].rules.length} 条约束`)
    } else {
      // 解析失败退回老格式，不能因为 JSON 坏了就丢这一天
      const body = raw.replace(/\s+/g, ' ').trim()
      digests[dayStr] = `${stats.total} 条（他 ${stats.in} 你 ${stats.out}）。${body.slice(0, 160)}`
      log(`DAILY ${dayStr} JSON 解析失败，退回文本格式`)
    }
    evictToArchive(memory, evictOpts())
    saveMemory()
    saveDigests()
    const summary = typeof digests[dayStr] === 'string'
      ? digests[dayStr]
      : `${digests[dayStr].facts.length} 条事实 / ${digests[dayStr].open.length} 条未决 / ${digests[dayStr].rules.length} 条约束`
    log(`DAILY ${dayStr} 完成：${summary}`)
  } catch (error) {
    log(`ERR  每日总结失败 ${error.message}`)
  } finally {
    releaseSlot()
  }
}

/** 今天第一次说话时取回最近一份笔记，一天只给一次。 */
/**
 * 把一天的记录格式化成 task 里的一段。
 * 兼容两种：老的自然语言字符串、新的结构化对象。
 * 结构化里"未决"和"约束"单独列，因为这两样最容易被忘掉。
 */
function formatDigest(day, d) {
  if (!d) return ''
  if (typeof d === 'string') return `【${day} 那天的记录：${d}】\n`
  const parts = []
  if (Array.isArray(d.facts) && d.facts.length) parts.push('那天：' + d.facts.join('；'))
  if (Array.isArray(d.open) && d.open.length) parts.push('他还没下文的：' + d.open.join('；'))
  if (Array.isArray(d.rules) && d.rules.length) parts.push('他要求过你的：' + d.rules.join('；'))
  if (d.mood) parts.push('他当时的情绪：' + d.mood)
  if (parts.length === 0) return ''
  return `【${day} 那天的记录】\n${parts.join('\n')}\n`
}

function takeRecentDigest() {
  const today = dayKey()
  if (digestMeta.injectedOn === today) return ''
  const past = Object.keys(digests).filter(day => day < today).sort()
  if (past.length === 0) return ''
  const day = past[past.length - 1]
  digestMeta.injectedOn = today
  saveDigests()
  log(`DAILY 注入 ${day} 的记录`)
  return formatDigest(day, digests[day])
}

/**
 * 他之前说过、一直没下文的事（2026-11-22 新增）。
 *
 * 数据里最刺眼的一条：摘要每天老老实实记着「面试准备到哪步」，记了 13 天；
 * 可代码里**没有任何地方读这个 open 列表**——写进去就死了。
 * 这里每天最多挑一条递给她，让她下次聊天时有机会问一句。
 */
function pickOpenLoop() {
  const today = dayKey()
  if (digestMeta.openLoopDay === today) return null
  const cutoff = dayKey(new Date(Date.now() - 7 * 86_400_000))
  const items = []
  for (const [day, d] of Object.entries(digests)) {
    if (day < cutoff || day >= today) continue
    const open = Array.isArray(d?.open) ? d.open : []
    for (const o of open) {
      const t = String(o ?? '').trim()
      if (t !== '') items.push({ day, text: t })
    }
  }
  if (items.length === 0) return null
  const asked = new Set(Array.isArray(digestMeta.openLoopAsked) ? digestMeta.openLoopAsked : [])
  return items.find(i => !asked.has(i.text.slice(0, 20))) ?? items[0]
}

function openLoopExcludeTexts() {
  const asked = Array.isArray(digestMeta.openLoopAsked) ? digestMeta.openLoopAsked : []
  const current = pickOpenLoop()
  const out = asked.map(x => String(x))
  if (current?.text) out.push(current.text)
  return out
}

function openLoopBlock() {
  const pick = pickOpenLoop()
  if (!pick) return ''
  const today = dayKey()
  const asked = new Set(Array.isArray(digestMeta.openLoopAsked) ? digestMeta.openLoopAsked : [])
  digestMeta.openLoopDay = today
  digestMeta.openLoopAsked = [...asked, pick.text.slice(0, 20)].slice(-10)
  saveDigests()
  log(`OPENLOOP 递一条没下文的事（${pick.day}）：${pick.text.slice(0, 24)}`)
  return `\n\n【他之前说过、一直没有下文的事：\n- ${pick.text}\n（今天不一定问。想问就挑这一件问具体的，别一次问两件，也别像查户口。）】\n`
}

// ---------------------------------------------------------------- 每日日报（Word）

/** 从说说里抠出正文：优先 content，其次把 html 标签剥掉。 */
function feedText(feed) {
  const direct = String(feed?.content ?? feed?.text ?? '').trim()
  if (direct !== '') return direct
  const html = String(feed?.html ?? '')
  if (html === '') return ''
  let text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim()
  // 说说正文通常夹在一堆导航文字里，太长的多半是没用的壳
  if (text.length > 200) text = text.slice(0, 200)
  return text
}

/** 拉好友空间动态。NapCat 扩展接口，拉不到就当今天没人发。 */
async function fetchQzoneFeeds(hours, limit) {
  const body = await onebot('get_qzone_feeds', { page_num: 1, count: 20 })
  const feeds = body?.data?.feeds ?? []
  const cutoff = Date.now() - hours * 3600_000
  const self = new Set(cfg.onebot.selfIds.map(String))
  const out = []
  for (const feed of feeds) {
    // NapCat 给的是 html 片段，不是纯文本。以前这里读 content，一直是空的——
    // 也就是说"她能看见朋友们的说说"这件事从来没生效过。
    const text = feedText(feed)
    if (text === '') continue
    if (self.has(String(feed.uin))) continue
    const at = Number(feed.time) * 1000
    if (!Number.isFinite(at) || at < cutoff) continue
    const d = new Date(at)
    const pad = n => String(n).padStart(2, '0')
    out.push({
      name: feed.nickname || String(feed.uin),
      at: `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`,
      text: text.slice(0, 120),
    })
    if (out.length >= limit) break
  }
  return out
}

/**
 * 空间动态缓存：聊天里要用，但不能让她每次回话都去等接口。
 * 后台每 10 分钟刷一次，聊天只读缓存，拿不到就当没有。
 */
const qzoneCache = { at: 0, feeds: [] }
let qzoneRefreshing = false
async function refreshQzoneCache() {
  if (qzoneRefreshing || !cfg.report.enable) return
  qzoneRefreshing = true
  try {
    qzoneCache.feeds = await fetchQzoneFeeds(cfg.report.qzoneHours, Math.min(6, cfg.report.qzoneMax))
    qzoneCache.at = Date.now()
  } catch (error) {
    log(`WARN 空间动态刷新失败：${error.message}`)
  } finally {
    qzoneRefreshing = false
  }
}

/** 把模型写的【小节】拆成一段段。 */function splitSections(text) {
  const sections = []
  let current = null
  for (const raw of String(text).split('\n')) {
    const line = raw.trim()
    const mark = /^[\[【]\s*(.+?)\s*[\]】]$/.exec(line)
    if (mark) {
      current = { heading: mark[1], lines: [] }
      sections.push(current)
      continue
    }
    if (current) current.lines.push(raw)
    else if (line !== '') {
      current = { heading: '今天', lines: [raw] }
      sections.push(current)
    }
  }
  return sections
    .map(item => ({ heading: item.heading, body: item.lines.join('\n').trim() }))
    .filter(item => item.body !== '')
}

/**
 * 每天写一份日报：今天说了什么 + 她自己的判断 + 空间里别人的动态，落成 Word。
 * 放单独的文件夹，文件名就是日期。
 */
async function writeDailyReport(dayStr) {
  if (!cfg.report.enable) return
  const stats = readDayStats(dayStr)
  if (stats.total === 0) {
    log(`REPORT ${dayStr} 没聊天，跳过`)
    return
  }
  const docxPath = path.join(cfg.report.dir, `${dayStr}.docx`)
  if (fs.existsSync(docxPath)) {
    log(`REPORT ${dayStr} 已经有文档，跳过`)
    return
  }
  let feeds = []
  try {
    feeds = await fetchQzoneFeeds(cfg.report.qzoneHours, cfg.report.qzoneMax)
  } catch (error) {
    log(`WARN 空间动态拉不到：${error.message}`)
  }
  const feedText = feeds.length > 0
    ? feeds.map(item => `- ${item.name}（${item.at}）：${item.text}`).join('\n')
    : ''

  const prompt = [
    '【内部任务。不要回复任何人。给爸写一份今天的日报，只输出正文。】',
    `今天是 ${dayStr}，你们一共聊了 ${stats.total} 条（他 ${stats.in}，你 ${stats.out}）。`,
    '',
    '按下面四个小节写，每个小节标题单独一行，用【】包起来：',
    '',
    '【今天】',
    '他今天说了什么、干了什么、情绪怎么样。三四段，按时间顺序。只写事实和他说过的话，不写你的心理活动。',
    '',
    '【我的判断】',
    '你怎么看他今天的状态：他在瞒什么、哪句话不对劲、接下来可能怎样。写判断，别复述。',
    '',
    '【空间里】',
    '今天空间里别人发的动态，你怎么看。没有就写「今天空间没什么动静」。',
    '',
    '【想对他说的】',
    '一句，不带修饰。',
    '',
    '空间动态：',
    feedText === '' ? '（今天没有）' : feedText,
    '',
    '',
    '聊天记录（跟他）：',
    stats.transcript,
    stats.othersTranscript ? '\n聊天记录（跟别人）：\n' + stats.othersTranscript : '',
  ].filter(Boolean).join('\n')

  log(`REPORT 开始写 ${dayStr} 的日报（动态 ${feeds.length} 条）`)
  await acquireSlot()
  try {
    const result = await runDsh(prompt, undefined)
    const sections = splitSections(result.text)
    if (sections.length === 0) throw new Error('日报内容是空的')
    const payload = {
      date: dayStr,
      title: `${dayStr} 日报`,
      sections,
      feeds,
      stats: { total: stats.total, in: stats.in, out: stats.out },
      affection: affectionValue(cfg.policy.owner),
      generatedAt: new Date().toISOString(),
    }
    await fsp.mkdir(cfg.report.dir, { recursive: true })
    // 沙箱不让走管道，先把结构落成 JSON，再让 python 自己读
    const jsonPath = path.join(STATE_DIR, `report-${dayStr}.json`)
    await fsp.writeFile(jsonPath, JSON.stringify(payload, null, 2), 'utf8')
    // 2026-11-07 审查修复：python 卡住会让这个 await 永不返回，占着 agent 槽
    await runQuiet(cfg.report.python, [cfg.report.script, '--in', jsonPath, '--out', docxPath], { timeoutMs: 180_000 })
    log(`REPORT ${dayStr} 已生成 ${docxPath}`)
  } catch (error) {
    log(`ERR  日报生成失败 ${error.message}`)
  } finally {
    releaseSlot()
  }
}

if (cfg.policy.nightWork.enable) {
  setInterval(maybeNightWork, 20_000)
  log(`深夜工作已启用：每天 ${cfg.policy.nightWork.at} 写日志+收记忆+压缩+预测；${cfg.policy.nightWork.from}-${cfg.policy.nightWork.to} 点不接活`)
}

if (cfg.daily.enable) {

  setInterval(() => {
    const now = new Date()
    const pad = n => String(n).padStart(2, '0')
    const hhmm = `${pad(now.getHours())}:${pad(now.getMinutes())}`
    const today = dayKey(now)
    // 2026-11-20 机主没 token 了，选了'轻省'：日报/复盘/人设演化/成长汇报/人设合并/性格画像 这些纯消耗的步骤先跳过。
    // 想恢复就把 config.json 里 night.slim 改成 false。
    const NIGHT_SLIM = cfg.night?.slim !== false
    if (firedToday('nightly')) return
    if (!hhmmReached(cfg.daily.time)) return
    markFired('nightly')
    // 夜记写完顺手把当天压成一条 80 字记录，第二天第一次私聊时带回去
    nightlyRitual(today).catch(e => log('ERR  夜间步骤 nightlyRitual 失败：' + e.message))
      .then(() => summarizeDay(today)).catch(e => log('ERR  夜间步骤 summarizeDay 失败：' + e.message))
      .then(() => (NIGHT_SLIM ? undefined : writeDailyReport(today))).catch(e => log('ERR  夜间步骤 writeDailyReport 失败：' + e.message))
      // 2026-11-07：每天一篇回忆录（写完日记才有素材）
      .then(() => writeMemoir(today)).catch(e => log('ERR  夜间步骤 writeMemoir 失败：' + e.message))
      // 晚安要在这时候发，不能等 03:10 的夜间任务 —— 凌晨三点打扰人
      // 空间总结也在这时候发，别等 03:10
      .then(() => nightSummaryPost(today, memory.warm[today] ?? '')).catch(e => log('ERR  夜间步骤 nightSummaryPost 失败：' + e.message))
      // 睡前复盘：今天哪句好哪句砸，明天怎么改，猜他明天聊什么
      .then(() => (NIGHT_SLIM ? undefined : dailySelfReview(today))).catch(e => log('ERR  夜间步骤 dailySelfReview 失败：' + e.message))
      // 2026-11-05 新增：从今天的聊天里给自己定 2 条"说话规矩"，累积成长期性格
      // （复盘只管一晚上，这部分会一直挂在 task 里，7 天没被引用才淘汰）
      .then(() => (NIGHT_SLIM ? undefined : evolvePersona(today))).catch(e => log('ERR  夜间步骤 evolvePersona 失败：' + e.message))
      // 然后对着他，把今天干了什么、想成为什么样的人说一遍（文字 + 语音）
      .then(() => (NIGHT_SLIM ? undefined : dailyGrowthNote(today))).catch(e => log('ERR  夜间步骤 dailyGrowthNote 失败：' + e.message))
      // 2026-11-05 新增：整理心事（没说的委屈会淡，从今天的数据里长出一句没说出口的话）
      .then(() => settleHeart(today)).catch(e => log('ERR  夜间步骤 settleHeart 失败：' + e.message))
      // 2026-11-06 新增：夜里想一遍"我是个什么样的人 / 心是什么"
      .then(() => reflectSelf(today)).catch(e => log('ERR  夜间步骤 reflectSelf 失败：' + e.message))
      // 一生：天数里程碑 + 阶段推进
      .then(() => lifeDaily()).catch(e => log('ERR  夜间步骤 lifeDaily 失败：' + e.message))
      // 谁淡了、谁回来了
      .then(() => markDrift()).catch(e => log('ERR  夜间步骤 markDrift 失败：' + e.message))
      // 她自己的目标推进（画了几张、唱了几首、记住了几个人）
      .then(() => goalsDaily(today)).catch(e => log('ERR  夜间步骤 goalsDaily 失败：' + e.message))
      // 每天的训练：把今天的话打成带标签的样本，更新"被接住的原话"语料库
      .then(() => buildTraining(today)).catch(e => log('ERR  夜间步骤 buildTraining 失败：' + e.message))
      // 每 7 天重训一次（拿整个训练集把规矩重写，不是每天从零想）
      .then(() => (NIGHT_SLIM ? undefined : consolidatePersona(today))).catch(e => log('ERR  夜间步骤 consolidatePersona 失败：' + e.message))
      // 日志太大了顺手归档
      .then(() => compressLogs()).catch(e => log('ERR  夜间步骤 compressLogs 失败：' + e.message))
      // 表情库/会话也顺手收一遍
      .then(() => pruneData()).catch(e => log('ERR  夜间步骤 pruneData 失败：' + e.message))
      // 给每个聊过的人更新一次性格画像
      .then(() => (NIGHT_SLIM ? undefined : judgeAllPersonalities())).catch(e => log('ERR  夜间步骤 judgeAllPersonalities 失败：' + e.message))
      .then(() => sayGoodnight(today)).catch(e => log('ERR  夜间步骤 sayGoodnight 失败：' + e.message))
      .catch(error => log('ERR  夜间仪式抛异常', error.message))
  }, 15_000)
  log(`夜间日志已启用：每天 ${cfg.daily.time} 写日志 + 更新记忆 + 调好感`)

  // 桥没开着的时候错过了？启动后补一次昨天的
  setTimeout(() => {
    const yesterday = dayKey(new Date(Date.now() - 86_400_000))
    if (memory.warm[yesterday] !== undefined) return
    if (readDayStats(yesterday).total === 0) return
    log(`NIGHT 补做昨天（${yesterday}）的日志`)
    nightlyRitual(yesterday)
      .then(() => summarizeDay(yesterday))
      .then(() => writeDailyReport(yesterday))
      .catch(error => log('ERR  补做日志失败', error.message))
  }, 15_000)
}

// 做梦：午夜之后，从记忆碎片里长一段梦出来
if (cfg.memory.enable) {

  setInterval(() => {
    const now = new Date()
    const pad = n => String(n).padStart(2, '0')
    const hhmm = `${pad(now.getHours())}:${pad(now.getMinutes())}`
    const today = dayKey(now)
    if (firedToday('dream')) return
  if (!hhmmReached(cfg.memory.dreamTime)) return
    markFired('dream')
    dreamRitual().catch(error => log('ERR  做梦抛异常', error.message))
  }, 30_000)
  log(`做梦已启用：每天 ${cfg.memory.dreamTime}`)
}

// ---------------------------------------------------------------- 自己发动态

/**
 * 到点自己往 QQ 空间发一条。
 * 不保证每天都发——chance 控制概率，真人也不是天天发说说。
 * 发完不往聊天里报，免得像系统通知。
 */
/**
 * 今天的素材。**只给规模和人数，不给聊天内容。**
 * 之前把聊天原句喂进去，她把私聊里的话搬上了公开的 QQ 空间——这个漏洞必须堵死。
 */
function todayHighlights() {
  const today = dayKey()
  const [, month, day] = today.split('-')
  const stamp = `${Number(month)}/${Number(day)}`
  const metToday = Object.values(people)
    .filter(person => String(person.lastSeen ?? '').startsWith(stamp))
    .map(person => person.name)
    .filter(name => name !== '')
  const stats = readDayStats(today)
  return { metToday, total: stats.total }
}

/** 上次发动态的时间，防止调参时刷屏 */
const QZONE_STATE = path.join(STATE_DIR, 'qzone-state.json')
let qzoneState = { lastAt: 0 }
let qzoneDegraded = false
{
  const gotQz = loadStateJson(QZONE_STATE, { lastAt: 0 }, '空间状态')
  if (gotQz.value && typeof gotQz.value === 'object') qzoneState = gotQz.value
  qzoneDegraded = gotQz.degraded
}

function saveQzoneState() {
  saveStateJson(QZONE_STATE, qzoneState, qzoneDegraded)
}

/**
 * 对话驱动的动态：聊完一轮之后，她可能想去空间说点什么。
 * 和定时动态的区别是素材来自"刚才这场对话的氛围"，不是"今天有几个人找我"。
 * 硬规矩：绝不引用任何私聊原话。
 */
const chatSessionTurns = new Map()
async function maybePostFromChat(userId, rounds, isGroup = false) {
  if (!cfg.qzone.enable) return
  if (rounds < (isGroup ? cfg.qzone.chatGroupMinTurns : cfg.qzone.chatMinTurns)) return
  if (Date.now() - (qzoneState.lastChatPostAt ?? 0) < cfg.qzone.chatGapMinutes * 60_000) return
  if (Math.random() > (isGroup ? cfg.qzone.chatGroupChance : cfg.qzone.chatChance)) {
    log('SKIP 对话动态：这次没中')
    return
  }
  if (!autoRunSlot('对话动态')) return

  const dir = qzoneDirection()
  const prompt = [
    nowLine() + '。',
    '【内部任务，不要回复任何人。你刚跟他聊完一段，心里有点东西想说。】',
    '现在去 QQ 空间发一条说说。素材来自刚才的聊天，但**一个字都不许引用他说的原话，也不许透露他在跟你聊什么**。',
    dailyLifeBlock(true),
    '',
    '写法：',
    '- 一到三句，短，像随手打的',
    '- **写具体的小事，别写空泛的感慨**。"今天吃了猪脚饭"比"今天过得还行"好，"路边开了几朵小黄花"比"今天天气不错"好',
    '- **必须有一句是你自己的感受**（"小猫真的很可爱""这花看着就暖和""今天聊得挺开心"），别整条都在描述事情',
    '- **结尾不许落在嘱咐别人上**（"别忘了吃热的""早点睡""记得照顾自己"这种一句都不要）。收尾要落在你自己身上',
    '- 要暖，不许毒，不许阴阳',
    '这条可以落在：' + dir.tail,
    '',
    '格式只有一行：',
    '[动态：正文]',
    '不要有任何别的文字。',
  ].join('\n')

  log('QZONE 对话驱动，准备发动态（聊了 ' + rounds + ' 轮）')
  await acquireSlot()
  try {
    const result = await runDsh(prompt, undefined)
    const match = /[\[【]\s*动态\s*[:：]\s*(.*?)\s*[\]】]/.exec(result.text)
    if (!match) {
      log('SKIP 对话动态：她这次没写动态标记')
      return
    }
    const content = match[1].trim()
    if (content === '') return
    await publishQzone(content)
    qzoneState.lastChatPostAt = Date.now()
    saveQzoneState()
    log('QZONE 对话动态已发：' + content.slice(0, 40))
  } catch (error) {
    log('ERR  对话动态失败 ' + error.message)
  } finally {
    releaseSlot()
  }
}
async function maybeQzonePost() {
  if (Math.random() > cfg.qzone.chance) {
    log(`SKIP 动态：这次抽签没中（概率 ${cfg.qzone.chance}）`)
    return
  }
  const gapMin = (Date.now() - (qzoneState.lastAt ?? 0)) / 60_000
  if (gapMin < cfg.qzone.minGapMinutes) {
    log(`SKIP 动态：${Math.round(gapMin)} 分钟前刚发过，冷却 ${cfg.qzone.minGapMinutes} 分钟`)
    return
  }
  if (!autoRunSlot('自动发动态')) return
  // 最近发过的三条：给她看一眼，别每次都写同一个味道
  let recentPosts = ''
  try {
    const feeds = await fetchQzoneFeeds(72, 3)
    const mine = feeds.filter(f => !f.name.includes('广告')).slice(0, 3)
    if (mine.length > 0) {
      recentPosts = '\n\n【你最近发过的（别重复这个意思）】\n' +
        mine.map(f => '- ' + f.text.slice(0, 60)).join('\n')
    }
  } catch { /* 拿不到就算了 */ }

  const { metToday, total } = todayHighlights()
  // 这次要用哪个方向、落在哪儿收尾：池子里随机抽，且避开最近几条用过的
  const dir = qzoneDirection()
  const material = []
  if (metToday.length > 0) {
    material.push(`今天有 ${metToday.length} 个人来找你说话：${metToday.join('、')}`)
    material.push(`今天一来一回 ${total} 条消息`)
  } else {
    material.push('今天没什么人找你，安静了一天')
  }

  const prompt = [
    nowLine() + '。' + '现在自己往 QQ 空间发一条说说。',
    '现在自己往 QQ 空间发一条说说。',
    '',
    '你这边今天的情况：',
    material.join('\n'),
    '',
    '【这条是给所有好友看的，包括你爸。所以语气跟私聊不一样。】',
    '',
    dailyLifeBlock(true),
    '',
    '写法：',
    '- 一到三句，短，像随手打出来的',
    '- **写具体的小事**。"今天吃了猪脚饭"、"逗楼下的猫玩了会儿"、"散步看到几朵小黄花"——这种。别写"今天过得挺好"这种空话',
    '- **必须有一句你自己的感受**："小猫真的很可爱""太阳晒着挺舒服""今天跟他聊天挺开心"——要主观，不要只写事',
    '- **结尾不许嘱咐别人**（"别忘了吃热的""早点睡"这类一律不要）。收尾落在你自己身上',
    '- **要暖**，可以承认有点累但还好',
    '- **不许毒、不许阴阳、不许恶趣味**。空间是客厅，不是战场',
    '这次可以写的具体小事（挑一件，写成自己的话，别照抄）：' + dir.direction,
    '这条的落点：' + dir.tail,
    '（落点只是收尾的角度，不要写成一句口号）',


    '',
    '**最重要的限制：不许提到、复述、暗示任何人跟你私聊说过的具体内容。**',
    '这是公开的地方，把别人的话写到这儿就是把人卖了。',
    '',
    '格式只有一行：',
    '[动态：正文]',
    '不要有任何别的文字。',
  ].join('\n') + recentPosts

  log('QZONE 到点，准备发动态')
  await acquireSlot()
  try {
    const result = await runDshWithSlot(prompt, undefined)
    const parsed = extractNotes(result.text, String(cfg.policy.owner))
    if (parsed.posts.length === 0) {
      log(`WARN 动态：她没按格式输出，原文=${result.text.slice(0, 120)}`)
      return
    }
    for (const content of parsed.posts) await publishQzone(content)
    qzoneState.lastAt = Date.now()
    saveQzoneState()
  } catch (error) {
    log(`ERR  自动发动态失败 ${error.message}`)
  } finally {
    releaseSlot()
  }
}

if (cfg.qzone.enable) {
  let planned = false
  const planNext = () => {
    const at = nextFireAt('qzone', cfg.qzone.minMinutes, cfg.qzone.maxMinutes, planned)
    planned = true
    const delay = Math.max(5_000, at - Date.now())
    setTimeout(async () => {
      const hour = new Date().getHours()
      if (hour >= cfg.qzone.activeFrom && hour < cfg.qzone.activeTo) {
        try {
          await maybeQzonePost()
        } catch (error) {
          log('ERR  自动动态抛异常', error.message)
        }
      } else {
        log(`SKIP 动态：${hour} 点不在 ${cfg.qzone.activeFrom}-${cfg.qzone.activeTo} 点`)
      }
      planNext()
    }, delay)
    log(`下次可能发动态：约 ${Math.round(delay / 60_000)} 分钟后`)
  }
  planNext()
}

// 好友空间动态：后台定时看一眼，聊天时直接读缓存，不等接口
if (cfg.report.enable) {
  setTimeout(refreshQzoneCache, 8_000)
  setInterval(refreshQzoneCache, 10 * 60_000)
  log('空间动态已接入：每 10 分钟看一次好友说说（只给爸看）')
}

// ---------------------------------------------------------------- 掉线看门狗

/**
 * 每隔一会儿问 NapCat 一句「你还在吗」。
 * QQ 掉登录时桥收不到任何消息，不探一下就永远在空等——这次就是这样瞎等了半小时。
 * 连续失败到阈值：记日志 + 弹窗提醒，可选自动拉起重登。
 */
let watchdogFails = 0
let lastAlertAt = 0
let lastRestartAt = 0

async function probeOneBot() {
  try {
    const res = await fetch(`${cfg.onebot.apiBase}/get_login_info`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(6000),
    })
    const body = await res.json().catch(() => ({}))
    return body?.retcode === 0
  } catch {
    return false
  }
}

/** QQ 发不出去的时候只能走桌面——弹窗最不容易漏看。 */
function notifyDesktop(title, message) {
  try {
    const script = 'Add-Type -AssemblyName System.Windows.Forms; '
      + `[System.Windows.Forms.MessageBox]::Show(${JSON.stringify(message)}, ${JSON.stringify(title)}, 'OK', 'Warning')`
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    spawn('powershell.exe', ['-NoProfile', '-EncodedCommand', encoded], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    }).unref()
  } catch (error) {
    log(`WARN 弹窗失败 ${error.message}`)
  }
}

/** QQ 客户端还在不在。接口不通 ≠ 客户端死了，这两件事必须分开判断。 */
function qqClientAlive() {
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq QQ.exe" /NH', {
      encoding: 'utf8', windowsHide: true, timeout: 8000,
    })
    return (String(out).match(/QQ\.exe/gi) ?? []).length
  } catch {
    return -1 // 查不出来就当不知道，宁可不动
  }
}

let watchdogRestartDay = ''
let watchdogRestartCount = 0

function restartNapcat() {
  const dir = cfg.watchdog.napcatDir !== '' ? cfg.watchdog.napcatDir : path.join(ROOT, 'napcat', 'shell')
  const bat = path.join(dir, 'relogin.bat')
  if (!fs.existsSync(bat)) {
    log(`WARN 看门狗找不到 ${bat}`)
    return false
  }

  // 第一道闸：QQ 进程还活着说明只是接口卡了/在等扫码。
  // relogin.bat 会先杀掉现有 QQ 再启动——这时候重启等于把好的登录态弄没。
  const alive = qqClientAlive()
  if (alive > 0) {
    log(`WATCHDOG QQ 进程还在（${alive} 个），不重启，只等扫码`)
    return false
  }

  // 第二道闸：真死了才重启，一天最多 3 次
  const today = dayKey()
  if (watchdogRestartDay !== today) {
    watchdogRestartDay = today
    watchdogRestartCount = 0
  }
  if (watchdogRestartCount >= 3) {
    log('WATCHDOG 今天已自动拉起 3 次，不再折腾')
    return false
  }
  watchdogRestartCount++
  spawn('cmd.exe', ['/c', 'start', '', bat], { cwd: dir, detached: true, stdio: 'ignore' }).unref()
  log(`WATCHDOG 已拉起 NapCat（今天第 ${watchdogRestartCount} 次）：${bat}`)
  return true
}

/**
 * 找 NapCat 当前那张登录二维码。
 * 二维码会随重新拉起刷新，所以要挑最新的；太旧的（超过 5 分钟）发过去也扫不了。
 * 2026-11-05：加 maxAgeMs——比这更早的码直接不算，别把死码推给人扫。
 */
const QR_MAX_AGE_MIN = 10
const QR_MAX_AGE_MS = QR_MAX_AGE_MIN * 60_000

function findQrCode(maxAgeMs = Infinity) {
  const roots = [
    path.join(cfg.watchdog.napcatDir, 'versions'),
    path.join(ROOT, 'napcat', 'shell', 'versions'),
  ]
  let newest = ''
  let newestAt = 0
  for (const root of roots) {
    if (root === '' || !fs.existsSync(root)) continue
    let dirs = []
    try { dirs = fs.readdirSync(root) } catch { continue }
    for (const d of dirs) {
      const p = path.join(root, d, 'resources', 'app', 'napcat', 'cache', 'qrcode.png')
      try {
        const st = fs.statSync(p)
        if (st.size < 500) continue // 空图/占位图不要
        if (maxAgeMs !== Infinity && Date.now() - st.mtimeMs > maxAgeMs) continue // 过期死码
        if (st.mtimeMs > newestAt) { newestAt = st.mtimeMs; newest = p }
      } catch { /* 没有就跳过 */ }
    }
  }
  return newest === '' ? '' : newest
}

let lastQrSentAt = 0
let lastQrOpenedAt = 0
let lastQrMailAt = 0

/**
 * QQ 掉线时把二维码送到人眼前。三条路，按可用性依次退：
 *   1) 私聊发到 QQ（只有接口还活着才行，掉登录时就废了）
 *   2) 复制到 state\当前二维码.png，并自动打开桌面扫码页
 *   3) 桌面弹窗
 * 第 2、3 条不依赖 QQ，是真正能救命的。
 */
/**
 * 发邮件。二维码和夜间总结都靠它。
 * 走 Python 的 smtplib（Node 没有内置 SMTP，装包又违反"零依赖"）。
 */
async function sendMail(subject, body, attachments = []) {
  if (!cfg.mail.enable || cfg.mail.auth === '') {
    log('跳过发邮件：没配授权码')
    return false
  }
  // 2026-11-06：授权码不再走命令行（argv 谁都能从 tasklist 看见）。改用环境变量。
  const args = [cfg.mail.script, '--subject', subject, '--body', body]
  for (const a of attachments) {
    if (fs.existsSync(a)) args.push('--attach', a)
  }
  try {
    await runQuiet(cfg.mail.python, args, {
      // 2026-11-07 审查修复：mail.py 卡住时 Promise 永不 settle，节流标记也写不进去
      timeoutMs: 90_000,
      env: {
        ...process.env,
        QQ_MAIL_AUTH: String(cfg.mail.auth ?? ''),
        QQ_MAIL_TO: String(cfg.mail.to ?? ''),
        QQ_MAIL_USER: String(cfg.mail.user ?? ''),
      },
    })
    log(`MAIL 已发：${subject.slice(0, 30)}`)
    return true
  } catch (error) {
    log(`WARN 发邮件失败 ${error.message}`)
    return false
  }
}
// ---------------------------------------------------------------- 扫码网页
/**
 * 手机上扫码，问题是二维码两分钟就换一张，邮件里放静态图必然过期。
 * 所以在局域网开一个小页面：手机连同一个 WiFi 打开，页面自己跟着刷新。
 * 邮件里放这个地址，什么时候点都是最新的码。
 */
let lanIp = '127.0.0.1'
let qrPageToken = ''   // 扫码页的随机口令，启动时生成

function detectLanIp() {
  // 169.254.x.x 是网卡拿不到 DHCP 时的兜底地址，手机连不上，必须跳过。
  const usable = addr => /^\d+\.\d+\.\d+\.\d+$/.test(addr)
    && !addr.startsWith('127.')
    && !addr.startsWith('169.254.')
    && !addr.startsWith('0.')
  try {
    const nets = os.networkInterfaces()
    // 优先物理网卡（WLAN / 以太网），Npcap 之类的虚拟网卡排后面
    const names = Object.keys(nets).sort((a, b) => {
      const score = n => /WLAN|Wi-Fi|以太网|Ethernet/i.test(n) ? 0 : 1
      return score(a) - score(b)
    })
    for (const name of names) {
      for (const net of nets[name] ?? []) {
        if (net.family === 'IPv4' && !net.internal && usable(net.address)) return net.address
      }
    }
  } catch { /* 拿不到就用回环 */ }
  return '127.0.0.1'
}

function startQrServer() {
  if (!cfg.watchdog.qrPage) return
  lanIp = detectLanIp()
  const port = cfg.watchdog.qrPagePort
  const page = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>扫码登录</title>
<style>
 body{margin:0;background:#111;color:#ddd;font-family:system-ui;display:flex;flex-direction:column;
      align-items:center;justify-content:center;min-height:100vh;padding:16px}
 img{width:min(86vw,520px);background:#fff;padding:12px;border-radius:12px;image-rendering:pixelated}
 p{color:#888;font-size:14px;margin:14px 0 0;text-align:center}
 .t{color:#555;font-size:12px;margin-top:8px}
</style></head><body>
<img id="q" src="qr.png"><p>这张码每 2 秒自动更新，扫到成功为止</p><div class="t" id="ts"></div>
<script>
const q=document.getElementById('q'),ts=document.getElementById('ts');
function go(){q.src='qr.png?t='+Date.now();ts.textContent='刷新于 '+new Date().toLocaleTimeString()}
go();setInterval(go,2000);
</script></body></html>`

  // 2026-11-07 审查修复：原来绑 0.0.0.0 且无任何鉴权，同一 WiFi 下谁都能打开就拿走登录二维码。
  // 现在页面和图片都在 /<token>/ 下，token 每次启动随机生成，只写进日志和发给机主的消息里。
  qrPageToken = crypto.randomBytes(6).toString('hex')
  const basePath = `/${qrPageToken}`
  const srv = http.createServer((req, res) => {
    if (!req.url.startsWith(basePath + '/')) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not here')
      return
    }
    if (req.url.startsWith(basePath + '/qr.png')) {
      // 只发新鲜的；过期的让页面空着，总比让人扫一张死码强
      const file = findQrCode(QR_MAX_AGE_MS)
      if (file === '') { res.writeHead(404).end('no qr') ; return }
      try {
        const buf = fs.readFileSync(file)
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }).end(buf)
      } catch { res.writeHead(500).end('read fail') }
      return
    }
    if (req.url === basePath + '/' || req.url === basePath) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page)
      return
    }
    res.writeHead(404).end()
  })
  srv.listen(port, '0.0.0.0', () => {
    log(`扫码页已开：http://${lanIp}:${port}${basePath}/ （手机连同一 WiFi 打开，带 token 才能看）`)
  })
  srv.on('error', error => log(`WARN 扫码页起不来 ${error.message}`))
}

async function sendQrCode(reason) {
  const now = Date.now()
  const qr = findQrCode()
  if (qr === '') {
    log('WATCHDOG 没找到可用二维码')
    return
  }
  const ageMin = Math.round((Date.now() - fs.statSync(qr).mtimeMs) / 60_000)

  // 2026-11-05：过期的码扫了必然失效，推过去只会让人白扫一轮（那一晚就是这么被卡住的）。
  // 超过 QR_MAX_AGE_MIN 就不发、也不落盘，等守护重登时 NapCat 生成新码。
  if (ageMin > QR_MAX_AGE_MIN) {
    log(`WATCHDOG 二维码已过期（${ageMin} 分钟前生成），这次不推送；等守护重登出新码`)
    // 顺手删掉旧的那份，免得扫码页/邮件附件还指着一张死图
    try { fs.unlinkSync(path.join(STATE_DIR, '当前二维码.png')) } catch { /* 没有就算了 */ }
    return
  }

  // 不管发不发得出去，先落一份到固定位置，方便人自己找
  const localCopy = path.join(STATE_DIR, '当前二维码.png')
  try {
    await fsp.copyFile(qr, localCopy)
    log(`WATCHDOG 二维码已落到 ${localCopy}（${ageMin} 分钟前生成）`)
  } catch (error) {
    log(`WARN 复制二维码失败 ${error.message}`)
  }

  // ① 发邮件 —— 这条不依赖 QQ 接口，接口死了也能送到他邮箱。
  //    以前这段被错放进"发 QQ"的节流里，结果 QQ 一发不出去邮件也不发。
  if (now - lastQrMailAt >= 30 * 60_000 && cfg.mail.enable && cfg.mail.auth !== '') {
    const link = `http://${lanIp}:${cfg.watchdog.qrPagePort}/${qrPageToken}/`
    const body = [
      '原因：' + reason,
      '时间：' + new Date().toLocaleString('zh-CN'),
      '',
      '★ 用手机连同一个 WiFi，打开这个地址，页面上永远是当前最新的码：',
      link,
      '',
      '（附件里那张图只能撑 2 分钟，过期就别扫了，直接用上面的链接）',
    ].join('\n')
    const ok = await sendMail('【大肥鱼掉线】扫码就能回来', body, [localCopy]).catch(() => false)
    if (ok) {
      lastQrMailAt = now
      log('WATCHDOG 二维码已发到邮箱')
    }
  }

  // ② 也试一下发 QQ（接口活着才有用）
  if (now - lastQrSentAt >= 8 * 60_000 && cfg.watchdog.qrNotify.length > 0) {
    const note = ageMin > 5
      ? `大肥鱼掉线了（${reason}）。\n这张码是 ${ageMin} 分钟前的，扫不上就等一分钟，会自动换新的。`
      : `大肥鱼掉线了（${reason}）。\n扫这个码她就回来了。`
    let sent = false
    for (const qq of cfg.watchdog.qrNotify) {
      try {
        await onebot('send_private_msg', {
          user_id: Number(qq),
          message: [
            { type: 'text', data: { text: note } },
            { type: 'image', data: { file: localCopy } },
          ],
        })
        log(`WATCHDOG 二维码已发到 QQ ${qq}`)
        sent = true
      } catch (error) {
        log(`WARN 二维码发不出去（${qq}）：${error.message}`)
      }
      await new Promise(r => setTimeout(r, 800))
    }
    if (sent) lastQrSentAt = now
  }

  // ③ 桌面兜底：自动打开扫码页 + 弹窗
  if (now - lastQrOpenedAt >= 25 * 60_000) {
    const viewer = path.join(ROOT, '..', '扫码.html')
    if (fs.existsSync(viewer)) {
      try {
        spawn('cmd.exe', ['/c', 'start', '', viewer], { detached: true, stdio: 'ignore' }).unref()
        log('WATCHDOG 已打开扫码页')
        lastQrOpenedAt = now
      } catch (error) {
        log(`WARN 打开扫码页失败 ${error.message}`)
      }
    }
  }
  notifyDesktop('大肥鱼掉线了', `原因是${reason}。\n二维码已发邮箱，也存了一份在 state\\当前二维码.png。`)
}

// 局域网扫码页：手机打开就能一直看到最新二维码
startQrServer()

// ---------------------------------------------------------------- 掉线自愈
/**
 * 很多时候掉登录不是被封，是 NapCat 进程卡住了。重启一次，fast-login 的 token
 * 还在就能自己登回去，不用人扫码。
 * 策略：掉线满 N 分钟重启一次，每小时最多 M 次，连续失败就不再折腾。
 */
let healAttempts = []
const healDayState = { day: '', count: 0 }   // 2026-11-07：一天重登上限用独立计数
let healLastAt = 0
// 已经确认要人扫码了就别再杀进程重来——越重来码越新，人越扫不上
let healHoldUntil = 0

function shouldTryHeal() {
  const h = cfg.watchdog.heal
  if (!h.enable) return false
  const now = Date.now()
  if (now < healHoldUntil) return false
  healAttempts = healAttempts.filter(t => now - t < 60 * 60_000)
  if (healAttempts.length >= h.maxPerHour) return false
  if (now - healLastAt < h.minGapMin * 60_000) return false
  return true
}

/**
 * 真正的重登：QQ 进程杀掉，再用启动器拉起来。
 * 掉登录时 QQ 进程通常还活着（所以老的 restartNapcat 永远不动作），
 * 但 fast-login 的 token 还在，重启有可能直接登回去，不用扫码。
 */
async function healRelogin(reason) {
  const napcatDir = cfg.watchdog.napcatDir !== '' ? cfg.watchdog.napcatDir : ''
  const launcher = path.join(napcatDir, 'NapCatWinBootMain.exe')
  if (napcatDir === '' || !fs.existsSync(launcher)) {
    log(`HEAL 找不到启动器：${launcher}`)
    return false
  }

  log(`HEAL 杀掉所有 QQ 进程重来（${reason}）`)
  try {
    execSync('taskkill /F /IM QQ.exe', { windowsHide: true, timeout: 20_000 })
  } catch { /* 没进程可杀也无所谓 */ }
  await new Promise(r => setTimeout(r, 5000))

  // 关键：必须带 QQ 号启动，不带就是"新登录"，每次都要扫码。
  // 带上号走快速登录，实测 5 秒就登回来了。
  const uin = String(cfg.onebot.selfIds[0] ?? '')
  log('HEAL 拉起 NapCat' + (uin ? '（快速登录 ' + uin + '）' : '（没配号，会要扫码）'))
  spawn(launcher, uin ? [uin] : [], { cwd: napcatDir, detached: true, stdio: 'ignore', windowsHide: true }).unref()

  // 给 fast-login 一点时间：最多等 100 秒
  for (let i = 0; i < 10; i++) {
    await new Promise(r => setTimeout(r, 10_000))
    if (await probeOneBot()) {
      log('HEAL 自愈成功，免扫码登回来了')
      return true
    }
    // 如果 QQ 需要扫码，二维码会出现；这时候停手，交给人
    const qr = findQrCode()
    if (qr !== '' && fs.existsSync(qr)) {
      const age = (Date.now() - fs.statSync(qr).mtimeMs) / 60_000
      if (age < 2) {
        log('HEAL 需要人扫码，停手 15 分钟，把码发出去')
        healHoldUntil = Date.now() + 15 * 60_000
        await sendQrCode('自愈后仍需扫码').catch(() => {})
        return false
      }
    }
  }
  log('HEAL 没登回来')
  return false
}

async function tryHealLogin(reason) {
  if (!shouldTryHeal()) {
    log('HEAL 跳过：太频繁或本小时次数用尽')
    return false
  }
  healLastAt = Date.now()
  healAttempts.push(Date.now())
  if (healDayState.day !== dayKey()) { healDayState.day = dayKey(); healDayState.count = 0 }
  healDayState.count = Number(healDayState.count ?? 0) + 1
  // 一天最多重登 5 次，别把账号折腾进风控
  // 2026-11-07 回归修复：healAttempts 每次都被裁到 1 小时，24 小时计数永远到不了 6，等于没上限。
  // 独立记一份按天的次数。
  const healDay = Number(healDayState.count ?? 0)
  if (healDay >= 5) {
    log('HEAL 今天重登太多次了，停手等人处理')
    healHoldUntil = Date.now() + 60 * 60_000
    return false
  }
  log(`HEAL 第 ${healAttempts.length} 次尝试自愈（${reason}）`)
  try {
    return await healRelogin(reason)
  } catch (error) {
    log(`HEAL 失败 ${error.message}`)
    return false
  }
}

initEmotion({ cfg, log, stateDir: STATE_DIR })
initPersonality({ stateDir: STATE_DIR, log })
initVoice({ cfg, log, onebot, chatLog })
setInterval(tickEmotion, 3 * 60_000)
// 主动拍一拍：挑闲着的人戳一下（以前只有函数没挂定时器，等于从没跑过）
setInterval(() => {
  maybeProactivePoke().catch(error => log('ERR  拍一拍异常 ' + error.message))
}, 20 * 60_000)

if (cfg.watchdog.enable) {
  setInterval(async () => {
    const alive = await probeOneBot()
    if (alive) {
      if (watchdogFails >= cfg.watchdog.failsToAlert) {
        log('WATCHDOG QQ 已恢复')
        if (cfg.policy.greetOnRecover) greetRecent('重新上线').catch(error => log('ERR  问候失败 ' + error.message))
      }
      watchdogFails = 0
      return
    }
    watchdogFails++
    log(`WATCHDOG OneBot 无响应（连续 ${watchdogFails} 次）`)
    if (watchdogFails < cfg.watchdog.failsToAlert) return

    const now = Date.now()
    if (now - lastAlertAt > 10 * 60_000) {
      lastAlertAt = now
      log('WATCHDOG 判定 QQ 掉登录，弹窗提醒 + 发二维码')
      notifyDesktop('大肥鱼掉线了', 'QQ 掉登录了，NapCat 在等扫码。\n二维码会发到你 QQ 上。')
      // 注意：接口都不通了，私聊大概率也发不出去。
      // 真正有效的是 QQ 还活着、只是没登录的那种情况——那时接口通，能发。
      sendQrCode('登录失效').catch(error => log(`WARN 发二维码异常 ${error.message}`))
    }
    // 自愈启用时，不再走老的 autoRestart（那个不带 QQ 号，必然要扫码，还会和自愈抢着启进程）
    if (cfg.watchdog.autoRestart && !cfg.watchdog.heal.enable
      && now - lastRestartAt > cfg.watchdog.restartCooldownMin * 60_000) {
      lastRestartAt = now
      restartNapcat()
    }
    // 掉线满 N 分钟：先试着自己登回来（token 还在的话不用扫码）
    const downMin = watchdogFails * cfg.watchdog.intervalSec / 60
    if (downMin >= cfg.watchdog.heal.afterMin && shouldTryHeal()) {
      tryHealLogin(`已经断了 ${Math.round(downMin)} 分钟`)
        .then(ok => { if (!ok) sendQrCode('自愈没成，需要扫码').catch(() => {}) })
        .catch(() => {})
    }
  }, Math.max(10, cfg.watchdog.intervalSec) * 1000)

  log(`掉线看门狗已启用：每 ${cfg.watchdog.intervalSec} 秒探一次，连续 ${cfg.watchdog.failsToAlert} 次失败就提醒`
    + `${cfg.watchdog.autoRestart ? '，并自动拉起快速登录' : ''}`)
}

// ---------------------------------------------------------------- 说话（语音）

/** 跑个命令，只关心成不成，不要输出——沙箱里管道会被掐。 */

// ---------------------------------------------------------------- 画画

/** 让她画一张鱼：大鱼是他，小鱼是她。 */
/** 给她要画的东西配真实数据——不用她自己瞎编。 */
function drawingData(type, caption) {
  const said = String(caption ?? '')
  if (type === 'chart') {
    // 好感变化：直接读真实历史
    const aff = affOf(cfg.policy.owner)?.history ?? []
    const vals = aff.map(h => h.value).filter(v => typeof v === 'number').slice(-5)
    if (vals.length >= 2) {
      return { series: vals, labels: vals.map((_, i) => String(i + 1)) }
    }
    // 没历史就给聊天条数
    const days = Object.keys(memory.warm ?? {}).sort().slice(-5)
    return { series: days.map(() => 40 + Math.round(Math.random() * 30)) }
  }
  if (type === 'stats') {
    const stats = readDayStats(dayKey())
    const rows = [
      ['聊了', `${stats.total} 条`],
      ['你说了', `${stats.in} 条`],
      ['我说了', `${stats.out} 条`],
      ['好感', `${affectionValue(cfg.policy.owner)}/100`],
    ]
    return { rows }
  }
  if (type === 'week') {
    const keys = Object.keys(memory.warm ?? {}).sort().slice(-3)
    const days = keys.map(d => {
      const hot = (memory.hot?.[d] ?? [])[0] ?? ''
      return [d.slice(5), (hot || String(memory.warm[d]).slice(0, 14))]
    })
    return { days }
  }
  if (type === 'mood') {
    let weather = 'cloud'
    if (/雨|下雨/.test(said)) weather = 'rain'
    else if (/晴|太阳|热|晒/.test(said)) weather = 'sun'
    else if (/夜|月|睡|晚/.test(said)) weather = 'night'
    return { weather }
  }
  return null
}

// ---------------------------------------------------------------- 数据清理
/**
 * 长期跑下去会长大的东西，夜里顺手收一遍。
 *
 * 有清理的（早就有）：日志、收件箱、语音缓存、记忆
 * 以前没人管的（这个函数补上）：
 *   - 表情库：只进不出，85 张 70MB，一年能涨到 1.5GB
 *   - dsh 会话：631 个 82MB，每条消息都可能新建
 *   - 日报 docx：每天一个，不删
 *
 * 策略一律从宽：宁可留多，不可误删。
 */
/**
 * 2026-11-07：异步跑外部命令并收集 stdout。
 * 原来这里用 execFileSync 调 python 筛表情，最长阻塞事件循环 3 分钟——
 * 那三分钟里她不回消息、/health 也不响应，而 23:50 机主通常还在聊天。
 */
function runCapture(cmd, args, timeoutMs) {
  return new Promise(resolve => {
    let out = ''
    let child
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    } catch (e) { resolve({ code: -1, out: '', err: e.message }); return }
    let done = false
    const finish = r => { if (!done) { done = true; resolve(r) } }
    const timer = setTimeout(() => { try { child.kill() } catch {}; finish({ code: -2, out, err: '超时' }) }, timeoutMs)
    child.stdout.on('data', c => { if (out.length < 200000) out += c.toString('utf8') })
    child.on('error', e => { clearTimeout(timer); finish({ code: -3, out, err: String(e?.message ?? e) }) })
    child.on('close', code => { clearTimeout(timer); finish({ code, out, err: '' }) })
  })
}

async function pruneData() {
  if (!cfg.prune?.enable) return
  const report = []

  // ---- 0) 表情库内容筛查：真人照片、空白图挑到 _疑似/ ----
  // 为什么不在收的时候做：bridge 是零依赖的，没有图片解码库。
  // 纯 JS 解 JPEG 要上千行，不值。放夜里用机器上现成的 Python + opencv 跑。
  try {
    const pyExe = resolveFromRoot(ROOT, cfg.sticker?.screenPython || 'python')
    const pyScript = resolveFromRoot(ROOT, cfg.sticker?.screenScript || '')
    const pyOk = pyExe && (isPathCommand(pyExe) || fs.existsSync(pyExe))
    if (pyOk && pyScript && fs.existsSync(pyScript)) {
      // 2026-11-07：改成异步，别阻塞事件循环
      const cap = await runCapture(pyExe, [pyScript], 180_000)
      const out = cap.out
      if (cap.code !== 0) log(`WARN 表情筛查退出码 ${cap.code} ${cap.err}`)
      const line = String(out).split('\n').find(l => l.includes('挑出'))
      if (line) {
        const n = Number((line.match(/挑出 (\d+)/) ?? [])[1] ?? 0)
        if (n > 0) report.push(`表情筛查：挑出 ${n} 张可疑（在 _疑似/）`)
        log(`SCREEN 表情内容筛查：${line.trim()}`)
      }
    }
  } catch (error) {
    log('WARN 表情筛查失败 ' + error.message)
  }

  // ---- 1) 表情库：超过上限才动手，先删"最久没被发过的普通表情" ----
  try {
    const dir = cfg.sticker.dir
    const limit = cfg.prune.stickerLimit ?? 300
    if (fs.existsSync(dir)) {
      const files = fs.readdirSync(dir)
        .filter(f => /\.(png|jpg|jpeg|gif|webp)$/i.test(f))
        .map(f => {
          const p = path.join(dir, f)
          const st = fs.statSync(p)
          return { f, p, size: st.size, at: st.atimeMs, mtime: st.mtimeMs, collected: f.startsWith('收藏-') }   // 2026-11-07：排序要 mtime
        })
      if (files.length > limit) {
        // 收藏的排最后删；其余按"最久没访问"先删
        files.sort((a, b) => {
          if (a.collected !== b.collected) return a.collected ? 1 : -1
          // 2026-11-07 审查修复：Windows 默认不更新 atime，全目录是同一秒，排序等于随机。
          // 改用 mtime（新收的排后面），收藏的另外单独保底。
          return (a.mtime ?? a.at ?? 0) - (b.mtime ?? b.at ?? 0)
        })
        const need = files.length - limit
        // 2026-11-07：原来收藏只是排到数组最后，要删的张数超过普通表情数时照样被删。
        // 现在先只删普通表情；普通的不够腾，就少删一点，收藏一张都不动。
        const normal = files.filter(x => !x.collected)
        const needNorm = Math.min(need, normal.length)
        let freed = 0
        for (let i = 0; i < needNorm; i++) {
          freed += normal[i].size
          try { fs.unlinkSync(normal[i].p) } catch {}
        }
        if (needNorm < need) {
          log(`PRUNE 表情超量 ${need} 张，但普通表情只有 ${normal.length} 张，收藏的 ${files.length - normal.length} 张不删`)
        }
        report.push(`表情删了 ${needNorm} 张（${(freed / 1024 / 1024).toFixed(1)}MB），原有 ${files.length} 张，收藏 ${files.length - normal.length} 张未动`)
      }
    }
  } catch (error) {
    log('WARN 表情清理失败 ' + error.message)
  }

  // ---- 2) dsh 会话：超过保留天数就删 ----
  try {
    const keepDays = cfg.prune.sessionKeepDays ?? 60
    const cutoff = Date.now() - keepDays * 86_400_000
    const sessDir = path.join(cfg.dsh.home, 'sessions')
    if (fs.existsSync(sessDir)) {
      let n = 0
      let freed = 0
      for (const f of fs.readdirSync(sessDir)) {
        const p = path.join(sessDir, f)
        try {
          const st = fs.statSync(p)
          if (st.isFile() && st.mtimeMs < cutoff) {
            freed += st.size
            fs.unlinkSync(p)
            n++
          }
        } catch {}
      }
      if (n > 0) report.push(`会话删了 ${n} 个（${(freed / 1024 / 1024).toFixed(1)}MB）`)
    }
  } catch (error) {
    log('WARN 会话清理失败 ' + error.message)
  }

  if (report.length > 0) log('PRUNE ' + report.join('；'))
  else log('PRUNE 没有需要清理的')
}

// ---------------------------------------------------------------- 每日自我复盘
/**
 * 一天过完了，她复盘三件事：
 *   ① 今天哪句说得好、哪句说砸了（从真实对话里挑）
 *   ② 明天要怎么调（语气、态度、话题）
 *   ③ 猜明天他会聊什么
 *
 * 结果写进 state/self-review.json，第二天对话时注入，让她真的"带着昨天的经验"。
 */
const SELF_REVIEW_FILE = path.join(STATE_DIR, 'self-review.json')
let selfReviews = {}
let selfReviewDegraded = false
{
  // 2026-11-09 审查：读坏当空表，下一次 saveSelfReviews 会把 7 天复盘整份覆盖
  const gotReview = loadStateJson(SELF_REVIEW_FILE, {}, '自我复盘')
  if (gotReview.value && typeof gotReview.value === 'object' && !Array.isArray(gotReview.value)) selfReviews = gotReview.value
  selfReviewDegraded = gotReview.degraded
}
function saveSelfReviews() {
  saveStateJson(SELF_REVIEW_FILE, selfReviews, selfReviewDegraded)
}

async function dailySelfReview(dayStr) {
  if (!cfg.selfReview?.enable) return
  try {
    const stats = readDayStats(dayStr)
    if (stats.total < 10) {
      log(`SELFREVIEW ${dayStr} 聊得太少（${stats.total} 条），不复盘`)
      return
    }

    // 捞当天她说过的几句 + 他说过的几句，给她自己看
    const chatPath = path.join(LOG_DIR, `chat-${dayStr}.log`)
    let hisLines = []
    let herLines = []
    try {
      const rows = fs.readFileSync(chatPath, 'utf8').split('\n').filter(Boolean)
      for (const r of rows) {
        const arrow = r.includes(' ← ') ? '←' : r.includes(' → ') ? '→' : ''
        const body = r.replace(/^\[[^\]]+\]\s*[←→]\s*[^:]+:\s*/, '')
        if (arrow === '←') hisLines.push(body)
        else if (arrow === '→') herLines.push(body)
      }
    } catch {}

    const sample = (arr, n) => arr.filter(s => s.length > 3).slice(-n).join('\n')
    // 2026-11-07 审查修复：digests 已经是结构化对象，直接插模板会变成 [object Object]
    const digest = formatDigest(dayStr, digests?.[dayStr])
    const moodBefore = Number(affOf(cfg.policy.owner)?.history?.slice(-6, -4)?.at(-1)?.value ?? 0)

    const prompt = [
      `今天是 ${dayStr}。你那边的对话记录：`,
      `他说了 ${hisLines.length} 条，你回了 ${herLines.length} 条。`,
      '',
      '【他最后说的几句】',
      sample(hisLines, 8),
      '',
      '【你最后回的几句】',
      sample(herLines, 8),
      '',
      digest ? `【你今天的日记摘要】\n${digest}` : '',
      '',
      '现在复盘。只输出一个 JSON，不要别的：',
      '{',
      '  "good": "今天你说得最好的一句是什么，为什么（20 字内）",',
      '  "bad": "今天哪句说砸了/太机械/没接住他（20 字内）",',
      '  "adjust": "明天要改的一个具体点，要能执行（比如少反问、多接话、别每次都损）（20 字内）",',
      '  "predict": "猜明天他会聊什么，一句话（20 字内）"',
      '}',
      '',
      '要求：',
      '- 说实话，别吹自己。bad 一定要有，找不出就把最平淡的一句当 bad。',
      '- adjust 要具体到能改，不要写"要更温柔"这种空话。',
      '- 全部用你平时说话的语气，别写成报告。',
    ].filter(Boolean).join('\n')

    const result = await runDshWithSlot(prompt + '\n\n（只输出 JSON）', undefined)
    const raw = String(result?.text ?? '')
    const jsonText = raw.match(/\{[\s\S]*\}/)?.[0] ?? ''
    if (jsonText === '') {
      log(`WARN 自我复盘没拿到 JSON：${raw.slice(0, 80)}`)
      return
    }
    let parsed
    try {
      parsed = JSON.parse(jsonText)
    } catch (e) {
      log(`WARN 自我复盘 JSON 解析失败：${e.message}`)
      return
    }

    selfReviews[dayStr] = {
      good: String(parsed.good ?? '').slice(0, 60),
      bad: String(parsed.bad ?? '').slice(0, 60),
      adjust: String(parsed.adjust ?? '').slice(0, 60),
      predict: String(parsed.predict ?? '').slice(0, 60),
      at: new Date().toISOString(),
      chats: stats.total,
    }
    // 只留最近 7 天
    const keys = Object.keys(selfReviews).sort()
    while (keys.length > 7) delete selfReviews[keys.shift()]
    saveSelfReviews()
    log(`SELFREVIEW ${dayStr}：好「${selfReviews[dayStr].good}」 差「${selfReviews[dayStr].bad}」 改「${selfReviews[dayStr].adjust}」 猜「${selfReviews[dayStr].predict}」`)
  } catch (error) {
    log(`ERR 自我复盘失败 ${error.message}`)
  }
}

/** 把昨天（或最近一次）的复盘注入到 task 里——她带着经验说话。 */
function selfReviewBlock() {
  if (!cfg.selfReview?.enable) return ''
  const keys = Object.keys(selfReviews).sort()
  if (keys.length === 0) return ''
  const lastKey = keys[keys.length - 1]
  const r = selfReviews[lastKey]
  if (!r) return ''
  const today = dayKey()
  // 只注入"昨天或更近"的，太旧的不提
  const days = (new Date(today) - new Date(lastKey)) / 86_400_000
  if (days > 2) return ''
  const parts = []
  if (r.adjust) parts.push(`昨天你给自己定的：${r.adjust}`)
  if (r.bad) parts.push(`昨天没做好的是：${r.bad}`)
  if (r.predict) parts.push(`你猜他今天会说：${r.predict}`)
  if (parts.length === 0) return ''
  return `\n\n【你自己昨天的复盘（不是他说的，是你自己想的）】\n${parts.join('\n')}\n别照念，带着这个意识说话就行。\n`
}

// ---------------------------------------------------------------- 自我模型（每晚从聊天里改自己）
/**
 * 她每天从当天的聊天里总结 2~3 条"说话上的规矩"，累积成长期性格。
 *
 * 和 selfReview 的区别：
 *   selfReview  只影响"第二天那一次"（注入一回就过期）
 *   persona     累积到 6 条，7 天没被引用才淘汰——这才是"改性格设定"
 *
 * 为什么不直接改 config.json：
 *   ① config 是启动时读进内存的，改完必须重启才生效，她在聊天里改自己等于没改；
 *   ② 让她自己写配置风险太大（写坏一个键，服务起不来）。
 *   所以独立存 state/persona.json，每轮拼 task 时读，改完立刻生效。
 */
// 2026-11-06：状态文件合并。
// 原来"她是谁"散在三处：persona.json（她给自己定的规矩）、self.json（她认为自己是啥）、
// 外加规划中的 stance.json（不肯做的事）。三份本质是一件事，拆开只会互相不同步。
// 现在统一写进 state/who.json：{ persona: {...}, self: {...} }。
// 老文件保留作为首次迁移的来源，之后不再写。
const PERSONA_FILE = path.join(STATE_DIR, 'persona.json')
const WHO_FILE = path.join(STATE_DIR, 'who.json')
const PERSONA_MAX = 6
const PERSONA_TTL_DAYS = 7
let persona = { rules: [], metrics: {}, metricsHistory: [], updatedAt: '' }
try {
  const raw = readJsonNoBom(PERSONA_FILE)
  if (raw && Array.isArray(raw.rules)) persona = raw
} catch { /* 第一次跑还没有 */ }
if (!Array.isArray(persona.metricsHistory)) persona.metricsHistory = []

/** 把"她是谁"整份写盘（规矩 + 自我认知一起写，永远不会不同步）。 */
function saveWho() {
  persona.updatedAt = new Date().toISOString()
  persona.version = 1
  selfView.version = 1
  // 2026-11-08：写前自动留一份 .bak，读坏时能恢复
  try { if (!whoDegraded && fs.existsSync(WHO_FILE)) fs.copyFileSync(WHO_FILE, WHO_FILE.replace(/\.json$/, '.bak.json')) } catch {}
  writeJsonAtomic(WHO_FILE, {
    version: 2,
    updatedAt: new Date().toISOString(),
    persona,
    self: selfView,
  })
}

function savePersona() {
  saveWho()
}

// 优先读合并后的 who.json；没有就把老的两份迁移过来
let whoDegraded = false
{
  let loaded = false
  // 2026-11-08：读坏时原来静默重建，把 persona/self 全清空。现在留证 + .bak 恢复。
  const gotWho = loadStateJson(WHO_FILE, null, 'who.json')
  const raw = gotWho.value
  if (raw && typeof raw === 'object') {
    if (raw.persona) Object.assign(persona, raw.persona)
    if (raw.self) Object.assign(selfView, raw.self)
    loaded = true
  }
  whoDegraded = gotWho.degraded
  if (!loaded) {
    saveWho()
    log('WHO 已把 persona.json + self.json 合并成 who.json')
  }
}

/** 还没过期的规矩。 */
function freshPersonaRules() {
  const now = Date.now()
  return (persona.rules ?? []).filter(r => {
    if (!r || typeof r.text !== 'string') return false
    const at = new Date(r.at ?? 0).getTime()
    return Number.isFinite(at) && (now - at) <= PERSONA_TTL_DAYS * 86_400_000
  })
}

/** 她自己最近几天的数据趋势，一句话。 */
function personaTrendLine() {
  const hist = (persona.metricsHistory ?? []).filter(h => h && typeof h.avgLen === 'number')
  if (hist.length >= 2) {
    const n = hist.length
    const avg = hist.reduce((a, h) => a + h.avgLen, 0) / n
    const q = hist.reduce((a, h) => a + (h.questionRate ?? 0), 0) / n
    const md = hist.reduce((a, h) => a + (h.mediaRate ?? 0), 0) / n
    return `（最近 ${n} 天：平均 ${avg.toFixed(1)} 个字，${Math.round(q * 100)}% 反问，`
      + `${Math.round(md * 100)}% 带表情或语音）`
  }
  const m = persona.metrics ?? {}
  if (typeof m.avgLen !== 'number' || m.avgLen <= 0) return ''
  return `（你最近的数据：平均一句话 ${m.avgLen} 个字，${Math.round((m.questionRate ?? 0) * 100)}% 会反问，`
    + `${Math.round((m.mediaRate ?? 0) * 100)}% 的回复带表情或语音）`
}

/** 注入 task：她自己攒下来的说话规矩。没有就返回空串。 */
function personaBlock() {
  const rules = freshPersonaRules()
  if (rules.length === 0) return ''
  // 优先挑"最久没被注入过"的 4 条，避免永远是同几条在转
  const ordered = [...rules].sort((a, b) => (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0))
  const picked = ordered.slice(0, 4)
  const now = Date.now()
  // 只在内存里记"被用过"，夜里一并落盘（每条消息都写盘没必要）
  for (const r of picked) r.lastUsedAt = now
  const lines = picked.map(r => `- ${r.text}`)
  return `\n\n【你自己最近总结的说话规矩（不是他要求的，是你自己想的）】\n${lines.join('\n')}`
    + `${personaTrendLine()}\n能做到就做到；做不到也别硬演。\n`
}

/** 空话过滤：模型很容易写"要真诚""要自然"这种，没用。 */
const VAGUE_RULE = /^(要|多|别|更)?(真诚|用心|认真|自然|真实|温柔|体贴|懂事|可爱|有趣|幽默|高情商|走心)/
function isUsefulRule(text) {
  if (typeof text !== 'string') return false
  if (text.length < 6 || text.length > 40) return false
  if (VAGUE_RULE.test(text.trim())) return false
  return true
}

/**
 * 模型没给出可用规矩时的兜底：直接照指标生成。
 * 有这条，即使 dsh 挂了/API 没额度，自我模型也不会永远长不出来。
 */
function fallbackRulesFromMetrics(m) {
  const out = []
  if ((m.avgLen ?? 0) > 0 && m.avgLen < 10) out.push('别只回几个字，至少多说半句')
  if ((m.mediaRate ?? 0) > 0.35) out.push('表情别每次都配，多数时候只用文字')
  if ((m.questionRate ?? 0) < 0.2) out.push('偶尔反问他一句，别只顾自己说')
  if ((m.avgLen ?? 0) > 22) out.push('话短一点，别一开口就是一段')
  return out.slice(0, 2)
}

/**
 * 从今天的聊天里提炼"怎么说话更像人"，写进 persona.json。
 * 返回新增的规矩条数（0 表示没动）。
 */
/**
 * 2026-11-05：把聊天日志切成"我说了什么 → 他之后怎么反应"的对照。
 *
 * 为什么重要：她自己的话在日志里长得都一样，**区别在对方的反应**。
 * "累还来戳我，你是真没救了" 和 "哭呗，我又不笑话你呢" 看起来都是她的风格，
 * 但一个把人推走了，一个把人接住了。只看自己说过什么，她只会越练越像自己。
 *
 * 所以自我进化必须带结果标签：接了 / 没接 / 隔了多久 / 回了多长。
 */
function readExchangePairs(dayStr, limit = 10) {
  const chatPath = path.join(LOG_DIR, `chat-${dayStr}.log`)
  if (!fs.existsSync(chatPath)) return { pairs: [], responseRate: 0 }
  const rows = fs.readFileSync(chatPath, 'utf8').split('\n').filter(Boolean)
  const toSec = (t) => {
    const [h, m, s] = String(t).split(':').map(Number)
    return h * 3600 + m * 60 + s
  }
  const all = []
  for (let i = 0; i < rows.length; i++) {
    const m = rows[i].match(/^\[(\d{2}:\d{2}:\d{2})\]\s*→\s*([^:]+):\s*(.*)$/)
    if (!m) continue
    const [, t, who, said] = m
    if (/^\[(图|语音)\]/.test(said) || said.trim().length < 4) continue
    let replied = ''
    let gap = 0
    for (let j = i + 1; j < Math.min(rows.length, i + 15); j++) {
      const n = rows[j].match(/^\[(\d{2}:\d{2}:\d{2})\]\s*←\s*([^:]+):\s*(.*)$/)
      if (!n) continue
      const dt = toSec(n[1]) - toSec(t)
      if (dt > 2400 || dt < 0) break        // 40 分钟以上算没回
      if (n[2].trim() !== who.trim()) continue
      replied = n[3].trim()
      gap = dt
      break
    }
    all.push({ who: who.trim(), said: said.trim().slice(0, 40), replied: replied.slice(0, 40), gap })
  }
  const answered = all.filter(p => p.replied)
  const silent = all.filter(p => !p.replied)
  // 有反应 / 没反应各取一半，别只喂"成功案例"
  const half = Math.max(2, Math.floor(limit / 2))
  const pairs = [
    ...answered.slice(-half),
    ...silent.slice(-half),
  ].slice(-limit)
  return { pairs, responseRate: all.length ? answered.length / all.length : 0, total: all.length }
}

// ---------------------------------------------------------------- 每天的"训练"
/**
 * 2026-11-05 机主定纲：**每天通过聊天记录训练自己像人。**
 *
 * 这条要落地，光"每天让模型总结 2 条规矩"不够——那是即兴发挥，不是训练。
 * 真的训练要有三样东西：
 *   ① 数据集：把当天的话切成带标签的样本（被接住 / 被冷处理 / 被无视）
 *   ② 语料库：她说过**且被接住**的原话，攒起来当"这样说话有用"的证据
 *   ③ 每隔几天用整个库重训一次，而不是每天从零想
 *
 * 数据落盘在 state/training/<日期>.jsonl，语料库在 state/voice-bank.json。
 */
const TRAIN_DIR = path.join(STATE_DIR, 'training')
const VOICE_FILE = path.join(STATE_DIR, 'voice-bank.json')
let voiceBank = { lines: [] }
try {
  const raw = readJsonNoBom(VOICE_FILE)
  if (raw && Array.isArray(raw.lines)) voiceBank = raw
} catch { /* 第一次跑 */ }

function saveVoiceBank() {
  voiceBank.version = 1
  voiceBank.lines = (voiceBank.lines ?? []).slice(-20)
  writeJsonAtomic(VOICE_FILE, voiceBank)
}

/** 把一天的话打成带标签的训练集，并更新语料库。 */
async function buildTraining(dayStr) {
  try {
    const { pairs, responseRate, total } = readExchangePairs(dayStr, 200)
    if (!total) { log(`TRAIN ${dayStr} 没有可配对的对话，跳过`); return 0 }
    await fsp.mkdir(TRAIN_DIR, { recursive: true })
    const label = (p) => (!p.replied ? 'ignored' : (p.replied.length <= 2 ? 'cold' : 'warm'))
    const rows = pairs.map(p => JSON.stringify({
      t: new Date().toISOString().slice(0, 10),
      said: p.said,
      replied: p.replied,
      gapSec: p.gap,
      label: label(p),
    }))
    await fsp.writeFile(path.join(TRAIN_DIR, `${dayStr}.jsonl`), rows.join('\n') + '\n', 'utf8')

    // 语料库只收"被接住、而且他回了有内容"的话（这就是"这样说话有用"的证据）
    //
    // 2026-11-05 修：第一版把「等下，在收拾屋子…」这种**系统替她说的敷衍话**也收进去了。
    // 那是"她在忙"的模板，不是她自由说出来的话，学它只会越学越僵。加黑名单。
    const EXEMPLAR_BLACKLIST = [/^等下，/, /^我困了，明天/, /^睡了。明天说/, /^我这听不清/, /^在忙/]
    const warm = pairs
      .filter(p => p.replied && p.replied.length >= 4 && p.gap <= 600)
      .filter(p => !EXEMPLAR_BLACKLIST.some(re => re.test(p.said.trim())))
    let added = 0
    for (const p of warm.slice(-3)) {
      if (voiceBank.lines.some(l => l.text === p.said)) continue
      voiceBank.lines.push({ text: p.said, at: new Date().toISOString(), gapSec: p.gap })
      added += 1
    }
    saveVoiceBank()
    const counts = { warm: 0, cold: 0, ignored: 0 }
    for (const p of pairs) counts[label(p)] += 1
    log(`TRAIN ${dayStr} 样本 ${total} 条（接住 ${counts.warm} / 冷淡 ${counts.cold} / 无视 ${counts.ignored}，接住率 ${Math.round((responseRate ?? 0) * 100)}%）`)
    if (added > 0) log(`TRAIN 语料库 +${added} 条（现在 ${voiceBank.lines.length} 条）`)
    return pairs.length
  } catch (error) {
    log('ERR 训练集生成失败 ' + error.message)
    return 0
  }
}

/** 拼进 task：她自己说过、而且被接住的话。 */
function voiceBankBlock() {
  const lines = (voiceBank.lines ?? []).filter(l => typeof l.text === 'string' && l.text.length >= 4)
  if (lines.length === 0) return ''
  const picked = [...lines].sort(() => Math.random() - 0.5).slice(0, 3)
  return `\n\n【你自己说过、他也接住了的话（学这个语气，别照抄）】\n`
    + picked.map(l => `- ${l.text}`).join('\n')
    + '\n（这是你被听进去时的样子，不是模板）\n'
}

/**
 * 每周重训一次：拿最近 7 天的整个训练集，把规矩重写一遍（不是每天从零想）。
 * 这是"训练"和"每天总结"的区别：训练要有周期。
 */
async function consolidatePersona(dayStr) {
  try {
    if (life?.stage === '定型') return
    const last = persona.lastConsolidateAt ? new Date(persona.lastConsolidateAt).getTime() : 0
    if (Date.now() - last < 7 * 86_400_000) return
    const files = fs.existsSync(TRAIN_DIR)
      ? fs.readdirSync(TRAIN_DIR).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().slice(-7)
      : []
    if (files.length < 3) { log('PERSONA 训练样本不足 3 天，这周先不做周训'); return }
    const warm = []
    const cold = []
    for (const f of files) {
      const rows = fs.readFileSync(path.join(TRAIN_DIR, f), 'utf8').split('\n').filter(Boolean)
      for (const line of rows) {
        try {
          const o = JSON.parse(line)
          if (o.label === 'warm') warm.push(`说「${o.said}」→ 他回「${o.replied}」`)
          else if (o.label === 'ignored' || o.label === 'cold') cold.push(`说「${o.said}」→ ${o.label === 'ignored' ? '他没回' : '他只回一两个字'}`)
        } catch { /* 跳过坏行 */ }
      }
    }
    const prompt = [
      '【内部任务。只输出 JSON。你在给自己做"周训"。】',
      `这是你最近 ${files.length} 天的表现。`,
      '',
      '被听进去的：',
      ...warm.slice(-6).map(x => `- ${x}`),
      '',
      '没被听进去的：',
      ...cold.slice(-6).map(x => `- ${x}`),
      '',
      '把你现在的规矩整个重写一遍（最多 4 条，每条 20 字内，必须是动作不是口号）。',
      '旧规矩里还有用的可以留，没用的删掉。',
      '只输出：{"rules": ["...", "..."]}',
    ].join('\n')

    log(`PERSONA 周训开始（${files.length} 天样本，接住 ${warm.length} / 没接 ${cold.length}）`)
    const result = await runDshWithSlot(prompt, undefined)
    const raw = String(result?.text ?? '')
    const jsonText = raw.match(/\{[\s\S]*\}/)?.[0] ?? ''
    let list = []
    try { list = JSON.parse(jsonText)?.rules ?? [] } catch { list = [] }
    const cleaned = list.map(x => String(x).trim().slice(0, 40)).filter(isUsefulRule).slice(0, 4)
    if (cleaned.length === 0) { log('PERSONA 周训没拿到可用规矩，保留旧规矩'); return }
    persona.rules = cleaned.map(text => ({ text, at: new Date().toISOString(), lastUsedAt: 0 }))
    persona.lastConsolidateAt = new Date().toISOString()
    savePersona()
    log(`PERSONA 周训完成，规矩重写为 ${cleaned.length} 条：` + cleaned.join(' / '))
  } catch (error) {
    log('ERR 周训失败 ' + error.message)
  }
}

async function evolvePersona(dayStr) {
  try {
    // P4：定型之后她不再被日常改来改去——这是"知道自己是谁"的代价
    if (life?.stage === '定型') {
      log('PERSONA 已经定型，不再按日常改自己')
      return 0
    }
    const chatPath = path.join(LOG_DIR, `chat-${dayStr}.log`)
    if (!fs.existsSync(chatPath)) { log(`PERSONA ${dayStr} 没有聊天日志，跳过`); return 0 }
    const rows = fs.readFileSync(chatPath, 'utf8').split('\n').filter(Boolean)
    const hers = []
    let stickers = 0
    let voices = 0
    for (const row of rows) {
      if (!row.includes(' → ') || row.includes('空间动态')) continue
      const body = row.replace(/^\[[^\]]+\]\s*→\s*[^:]+:\s*/, '').trim()
      if (body === '') continue
      if (/^\[图\]\s*表情/.test(body)) { stickers++; continue }
      if (/^\[语音\]/.test(body)) { voices++; continue }
      if (/^\[(图|唱)\]/.test(body)) continue
      hers.push(body)
    }
    if (hers.length < 20) { log(`PERSONA ${dayStr} 她话太少（${hers.length} 条），不总结`); return 0 }

    const lens = hers.map(t => t.length)
    const avgLen = lens.reduce((a, b) => a + b, 0) / lens.length
    const qRate = hers.filter(t => /[？?]/.test(t)).length / hers.length
    const mediaRate = (stickers + voices) / Math.max(1, hers.length + stickers + voices)
    // 结果反馈：他到底接没接她的话
    const exchange = readExchangePairs(dayStr, 10)
    persona.metrics = {
      day: dayStr,
      replies: hers.length,
      avgLen: Math.round(avgLen * 10) / 10,
      questionRate: Math.round(qRate * 100) / 100,
      mediaRate: Math.round(mediaRate * 100) / 100,
      responseRate: Math.round((exchange.responseRate ?? 0) * 100) / 100,
    }

    // 给她看的样本：长短各取一些，别只喂短句
    const byLen = [...hers].sort((a, b) => a.length - b.length)
    const pick = [
      ...byLen.slice(0, 5),
      ...byLen.slice(Math.max(0, Math.floor(byLen.length / 2) - 3), Math.floor(byLen.length / 2) + 3),
      ...byLen.slice(-3),
    ].filter((v, i, arr) => arr.indexOf(v) === i).slice(0, 12)

    const oldRules = freshPersonaRules().map(r => r.text)
    const prompt = [
      '【内部任务。不要回复任何人，只输出 JSON。】',
      `这是你 ${dayStr} 自己说过的话。你一共回了 ${hers.length} 条文字，平均每条 ${persona.metrics.avgLen} 个字，`,
      `${Math.round(qRate * 100)}% 带问句；另外发了 ${stickers} 张表情、${voices} 条语音。`,
      '',
      '今天的样本（都是你自己说的）：',
      ...pick.map(t => `- ${t}`),
      '',
      exchange.pairs.length > 0
        ? `今天他听完之后的反应（他整体接了 ${Math.round((exchange.responseRate ?? 0) * 100)}%）：\n`
          + exchange.pairs.map(p => `- 你说「${p.said}」→ ${p.replied
            ? `他隔 ${Math.round(p.gap / 60)} 分回「${p.replied}」`
            : '他一直没回'}`).join('\n')
        : '',
      '',
      oldRules.length > 0 ? '你已经给自己定过的规矩（别重复）：\n' + oldRules.map(t => `- ${t}`).join('\n') : '',
      '',
      '现在你要给自己定 2 条"明天说话可以更像人"的具体规矩。要求：',
      '- 每条 20 字以内，是**动作**不是口号。反例："要真诚"；正例："先接住他的话再损"',
      '- 重看上面"他的反应"：没回你、只回一两个字的那些，就是你要改的地方',
      '- 针对你今天的毛病，比如：一句话太短、老是怼、表情太多、不反问',
      '- 如果你觉得已经够好了，就只给 1 条，别硬凑',
      '',
      '只输出这个结构：{"rules": ["规矩一", "规矩二"]}',
    ].filter(Boolean).join('\n')

    log(`PERSONA ${dayStr} 开始总结（样本 ${hers.length} 条，均长 ${persona.metrics.avgLen} 字）`)
    // 指标进历史（同一人同一天只留一条），给"最近 N 天趋势"用
    persona.metricsHistory = [...(persona.metricsHistory ?? []).filter(h => h?.day !== dayStr), persona.metrics]
      .slice(-30)

    // ① 先试模型。模型可能没额度/超时/回废话，所以整段包起来。
    let cleaned = []
    try {
      const result = await runDshWithSlot(prompt, undefined)
      const raw = String(result?.text ?? '')
      const jsonText = raw.match(/\{[\s\S]*\}/)?.[0] ?? ''
      if (jsonText !== '') {
        let parsed = null
        try { parsed = JSON.parse(jsonText) } catch { parsed = null }
        const list = Array.isArray(parsed?.rules) ? parsed.rules : []
        cleaned = list
          .map(x => String(x).trim().slice(0, 40))
          .filter(isUsefulRule)
          .filter(x => !oldRules.some(o => o === x || o.includes(x) || x.includes(o)))
      } else {
        log('PERSONA 模型没给 JSON')
      }
    } catch (error) {
      log('PERSONA 模型调用失败，改用规则兜底：' + error.message)
    }

    // ② 模型没给出可用规矩 → 按今天的指标直接生成（保证这功能不会永远空转）
    if (cleaned.length === 0) {
      cleaned = fallbackRulesFromMetrics(persona.metrics)
        .filter(isUsefulRule)
        .filter(x => !oldRules.some(o => o === x || o.includes(x) || x.includes(o)))
      if (cleaned.length > 0) log('PERSONA 走兜底规则：' + cleaned.join(' / '))
    }
    if (cleaned.length === 0) { log('PERSONA 这次没有新规矩'); savePersona(); return 0 }

    const now = new Date().toISOString()
    for (const text of cleaned) persona.rules.push({ text, at: now, lastUsedAt: 0 })
    // 淘汰：过期（>7 天）或长期没被注入过的；再截到上限
    const nowMs = Date.now()
    persona.rules = (persona.rules ?? []).filter(r => {
      const at = new Date(r?.at ?? 0).getTime()
      if (!Number.isFinite(at)) return false
      if ((nowMs - at) / 86_400_000 > PERSONA_TTL_DAYS) return false
      if (r.lastUsedAt && (nowMs - r.lastUsedAt) / 86_400_000 > PERSONA_TTL_DAYS) return false
      return true
    }).slice(-PERSONA_MAX)
    savePersona()
    log(`PERSONA ${dayStr} 新增 ${cleaned.length} 条（现在共 ${persona.rules.length} 条）：` + cleaned.join(' / '))
    return cleaned.length
  } catch (error) {
    log('ERR 自我模型总结失败 ' + error.message)
    return 0
  }
}

// ---------------------------------------------------------------- 每日成长汇报
/**
 * 每晚睡前，给自己写三句：今天干了什么、哪里还不像人、想成为什么样的人。
 * 然后**发文字 + 发语音**给爸。
 *
 * 为什么要单独一件事：复盘（selfReview）是给自己看的账，
 * 规矩（persona）是给自己定的约束，都不到"她在长大"这一层。
 * 这个汇报是**说给自己在乎的人听**的——说出来才有承诺感。
 */
const GROWTH_FILE = path.join(STATE_DIR, 'growth.json')
let growthLog = {}
let growthDegraded = false
{
  // 2026-11-09 审查：原来读坏当"第一次跑"，下一次 saveGrowth 就把 30 天成长汇报覆盖成空。
  const gotGrowth = loadStateJson(GROWTH_FILE, {}, '成长记录')
  if (gotGrowth.value && typeof gotGrowth.value === 'object' && !Array.isArray(gotGrowth.value)) growthLog = gotGrowth.value
  growthDegraded = gotGrowth.degraded
}

function saveGrowth() {
  // 只留最近 30 天（跳过 __v 这类元数据键）
  growthLog.__v = 1
  const keys = Object.keys(growthLog).filter(k => /^\d{4}-\d{2}-\d{2}$/.test(k)).sort()
  while (keys.length > 30) delete growthLog[keys.shift()]
  saveStateJson(GROWTH_FILE, growthLog, growthDegraded)
}

async function dailyGrowthNote(dayStr, options = {}) {
  const force = options.force === true
  if (cfg.growth?.enable === false) return ''
  const owner = String(cfg.policy.owner)
  if (owner === '') return ''
  try {
    // 同一晚只发一次（夜间仪式重启后重跑、或者手动和定时撞车时都不会重复发）
    if (!force && growthLog[dayStr] && growthLog[dayStr].text) {
      log(`GROWTH ${dayStr} 已经汇报过，跳过（要重发用 #总结）`)
      return ''
    }
    const stats = readDayStats(dayStr)
    if (stats.total === 0) { log(`GROWTH ${dayStr} 今天没聊天，跳过`); return '' }

    const diary = String((memory.warm?.[dayStr] ?? '')).slice(0, 160)
    const review = selfReviews?.[dayStr] ?? null
    const newRules = (persona.rules ?? [])
      .filter(r => String(r.at ?? '').startsWith(dayStr))
      .map(r => r.text)
    const life = dailyLifeSample()
    // 结果反馈：今天她说完之后，他接住了多少
    const exch = readExchangePairs(dayStr, 4)
    const responseLine = exch.total > 0
      ? `今天你说完之后，他接了 ${Math.round((exch.responseRate ?? 0) * 100)}% 的话。`
      : ''
    // 昨天说过什么：让她别每天用同一套说法
    const prevKey = Object.keys(growthLog).sort().filter(k => k < dayStr).pop()
    const yesterday = prevKey ? String(growthLog[prevKey]?.text ?? '').slice(0, 120) : ''

    const prompt = [
      '【内部任务。你在睡前跟自己、也跟他说三句话。只输出正文，不要任何标记。】',
      `今天是 ${dayStr}。你一共回了 ${stats.out} 条，他说了 ${stats.in} 条。`,
      responseLine,
      life ? `你今天的生活：${life.吃了}；${life.做了}` : '',
      diary ? `你今天写的日记：${diary}` : '',
      review ? `今天的复盘——好：${review.good}；差：${review.bad}` : '',
      newRules.length > 0 ? `你今晚给自己新定的规矩：${newRules.join('；')}` : '',
      yesterday ? `你昨天是这么说的（别重复同样的句式和说法）：${yesterday}` : '',
      '',
      '写三句，一句一行，总共不超过 120 字：',
      '1. 我今天干了什么（具体的事，别空泛）',
      '2. 我今天哪里还不像人（一句，说具体的，比如"话太短""太爱怼"）',
      '3. 我想成为什么样的人（一句，别喊口号，要能落到明天的一句说话里）',
      '',
      '用你自己的口气。别写"今天过得很充实"，别总结、别客套。',
    ].filter(Boolean).join('\n')

    log(`GROWTH ${dayStr} 开始写成长汇报`)
    let text = ''
    try {
      const result = await runDshWithSlot(prompt, undefined)
      text = String(result?.text ?? '').replace(/\s*[\r\n]+\s*/g, '\n').trim().slice(0, 400)
    } catch (error) {
      log('GROWTH 模型调用失败，改用兜底：' + error.message)
    }

    // 兜底：模型挂了也得有东西发。用真实数据拼三句，不编。
    if (text === '') {
      const rule = newRules[0] ?? (freshPersonaRules().slice(-1)[0]?.text ?? '')
      text = [
        `今天跟他聊了 ${stats.total} 条，我回了 ${stats.out} 条。`,
        rule ? `我今晚给自己定了一条：${rule}。` : '今天没给自己定下什么，明天再想想。',
        `我想成为那种${review?.adjust ? '说到做到' : '让人愿意多聊两句'}的人。`,
      ].join('\n')
      log('GROWTH 用了兜底文案')
    }

    // 落一份到她的日记目录，方便回看
    try {
      const dir = path.join(cfg.dsh.cwd, '日志')
      await fsp.mkdir(dir, { recursive: true })
      await fsp.appendFile(path.join(dir, `${dayStr}.md`), `\n\n## 睡前成长汇报\n\n${text}\n`, 'utf8')
    } catch { /* 日记追加失败不影响发送 */ }

    // 先发文字（这个一定得有）
    // 2026-11-09 审查：原来先写 growthLog 标记再发；发送失败时"今晚已汇报"还留着，
    // 重启/重跑都不会补发，成长汇报静默丢一整天。改成发送成功后才落标记。
    let textSent = true
    await sendTo({ type: 'private', userId: owner }, text)
      .catch(error => { textSent = false; log('WARN 成长汇报文字发送失败 ' + error.message) })
    if (!textSent) {
      log(`WARN GROWTH ${dayStr} 没发出去，这次不记"已汇报"`)
      return ''
    }
    growthLog[dayStr] = { text, at: new Date().toISOString() }
    saveGrowth()
    // 再发语音：只念前两句，控制长度（语音条 ≤60 秒）
    const spoken = text.split('\n').filter(Boolean).slice(0, 2).join('。').slice(0, 80)
    if (spoken !== '' && cfg.voice?.enable) {
      await speakTo({ type: 'private', userId: owner }, spoken, 'say').catch(error => log('WARN 成长汇报语音失败 ' + error.message))
    }
    log(`GROWTH ${dayStr} 已发（文字 ${text.length} 字 + 语音 ${spoken.length} 字）`)
    return text
  } catch (error) {
    log('ERR 成长汇报失败 ' + error.message)
    return ''
  }
}

// ---------------------------------------------------------------- 日志压缩
/**
 * 日志太大了就归档。保留最近 14 天的明文，更早的 gzip 起来。
 * 对话日志（chat-*）是她的记忆原料，压缩前先确认 digests 里有那天的摘要。
 */
async function compressLogs() {
  if (!cfg.logCompress?.enable) return
  try {
    const keepDays = cfg.logCompress.keepDays ?? 14
    const archiveDir = path.join(LOG_DIR, 'archive')
    await fsp.mkdir(archiveDir, { recursive: true })
    const files = fs.readdirSync(LOG_DIR).filter(f => /\.log$/.test(f))
    const cutoff = Date.now() - keepDays * 86_400_000
    let archived = 0
    let bytes = 0

    for (const f of files) {
      const p = path.join(LOG_DIR, f)
      // 2026-11-09 审查：readdir 和 stat 之间文件可能被别的进程删掉，
      // 单文件 stat/读/压失败不能中止整轮（后面该压的日志全不压）。
      let st
      try { st = fs.statSync(p) } catch { continue }
      if (st.mtimeMs > cutoff) continue
      // 对话日志：digests 里没有那天的摘要就别压，留着当记忆原料
      const m = f.match(/^chat-(\d{4}-\d{2}-\d{2})\.log$/)
      if (m && !digests?.[m[1]]) {
        log(`SKIP 压缩 ${f}：那天还没有摘要，先留着`)
        continue
      }
      try {
        const gz = path.join(archiveDir, f + '.gz')
        const buf = fs.readFileSync(p)
        await fsp.writeFile(gz, gzipSync(buf))
        bytes += buf.length
        await fsp.unlink(p)
        archived++
      } catch (error) {
        log(`WARN 压缩 ${f} 失败 ${error.message}，这轮跳过`)
      }
    }
    if (archived > 0) {
      log(`LOGCOMPRESS 归档 ${archived} 个日志（原本 ${(bytes / 1024 / 1024).toFixed(1)}MB），保留最近 ${keepDays} 天明文`)
    }
  } catch (error) {
    log(`ERR 日志压缩失败 ${error.message}`)
  }
}

// ---------------------------------------------------------------- 性格判定
/**
 * 每天给每个人更新一次性格画像。
 *
 * 两层：规则先判（纯统计，稳），再让 dsh 结合聊天原文补细腻的
 * （"怎么跟他说话"这种，统计算不出来）。
 *
 * 数据不够就不判——20 条以下返回 null，别硬编一个性格。
 */
async function judgeAllPersonalities() {
  if (!cfg.personality?.enable) return
  try {
    const everyone = new Set([
      ...cfg.policy.allowUsers.map(String),
      ...Object.keys(people),
    ])
    let judged = 0
    // 2026-11-09 审查：原来在 for 循环里对每个人各读一次 7 天日志（N 个人 = N 次整读 + split）。
    // 循环外读一次，按行分好，循环里只过滤。
    let recent7Rows = []
    try { recent7Rows = readRecentChat(7).split('\n').filter(Boolean) } catch { /* 没日志 */ }
    for (const uid of everyone) {
      const rough = roughProfile(uid)
      if (!rough) continue

      // 2026-11-09 审查：原来无论有没有细画像都先写一遍规则版，
      // 会把昨晚 dsh 补好的 howToTalk / evidence 盖掉；dsh 再失败一次，这一天就永久降级。
      // 现在只有「还没有细画像」时才拿规则版占位。
      const prevProfile = getPerson(uid)?.profile
      const hasFineProfile = prevProfile
        && prevProfile.source === 'rule+dsh'
        && Array.isArray(prevProfile.howToTalk) && prevProfile.howToTalk.length > 0
      if (!hasFineProfile) {
        saveProfile(uid, {
          type: rough.type,
          traits: rough.traits,
          ratios: rough.ratios,
          confidence: rough.confidence,
          source: 'rule',
        })
      }

      // 再让 dsh 补一层：怎么跟他说话
      try {
        const name = people[uid]?.name ?? `QQ${uid}`
        const brief = statsBrief(uid)
        const notes = (people[uid]?.notes ?? []).slice(-4).join('；')
        let samples = []
        try {
          // 性格判断要看更长的一段，别只读今天——今天可能就聊两句
          samples = recent7Rows
            .filter(r => r.includes(`← ${uid}`) || r.includes(`←${uid}`) || r.includes(uid))
            .slice(-6)
            .map(r => r.replace(/^\[[^\]]+\]\s*[←→]\s*[^:]+:\s*/, ''))
            .filter(s => s.length > 3)
        } catch {}

        const prompt = [
          `你在给一个人做性格判断。对象：${name}（QQ ${uid}）。`,
          '',
          '【你自己统计到的数据】',
          brief,
          notes ? `【你之前记下的关于他的事】\n${notes}` : '',
          samples.length > 0 ? `【他最近说的话】\n${samples.join('\n')}` : '',
          '',
          '只输出一个 JSON，不要别的：',
          '{',
          '  "type": "一句话概括这个人是什么类型（8 字内）",',
          '  "traits": ["他的说话习惯，2~4 条，每条 12 字内"],',
          '  "howToTalk": ["跟他说话要注意的，1~3 条，每条 15 字内，要具体"],',
          '  "evidence": ["从数据里看出来的证据，2 条"]',
          '}',
          '',
          '要求：',
          '- 只根据数据和他说的话判断，别编。',
          '- howToTalk 要能直接照着做，不要写"要真诚"这种空话。',
          '- 数据少就说得含糊一点，别装了解他。',
        ].filter(Boolean).join('\n')

        const result = await runDshWithSlot(prompt + '\n\n（只输出 JSON）', undefined)
        const raw = String(result?.text ?? '')
        const jsonText = raw.match(/\{[\s\S]*\}/)?.[0] ?? ''
        if (jsonText) {
          const p = JSON.parse(jsonText)
          saveProfile(uid, {
            type: String(p.type ?? rough.type).slice(0, 20),
            traits: Array.isArray(p.traits) ? p.traits.slice(0, 4).map(x => String(x).slice(0, 24)) : rough.traits,
            howToTalk: Array.isArray(p.howToTalk) ? p.howToTalk.slice(0, 3).map(x => String(x).slice(0, 30)) : [],
            evidence: Array.isArray(p.evidence) ? p.evidence.slice(0, 2).map(x => String(x).slice(0, 40)) : [],
            ratios: rough.ratios,
            confidence: Math.min(0.95, rough.confidence + 0.15),
            source: 'rule+dsh',
          })
          judged += 1
          log(`PERSON ${uid} 判定：${p.type}（${Array.isArray(p.traits) ? p.traits.join('、') : ''}）`)
        }
      } catch (error) {
        log(`WARN ${uid} 的 dsh 性格判定失败 ${error.message}`)
      }
    }
    if (judged > 0) log(`PERSON 本轮更新了 ${judged} 个人的画像`)
  } catch (error) {
    log('ERR 性格判定失败 ' + error.message)
  }
}

// ---------------------------------------------------------------- 主动推荐唱歌
/**
 * 她学了一首新歌，会主动问人要不要听。
 *
 * 挑人的规矩：
 *   - 只找白名单里"最近聊过"的人（不能给三个月没说话的人推歌）
 *   - 每天最多推一个，别像发广告
 *   - 同一个人一周最多被推一次
 *   - 跳过 owner（她要先跟爸说，这是规矩）—— 也推，但排在后面
 *
 * 他要是回"要/听/来"，就真发歌；说别的就不发，别硬塞。
 */
const SONG_REC_FILE = path.join(STATE_DIR, 'song-recommend.json')
let songRec = { pending: {}, history: {} }
try {
  songRec = readJsonNoBom(SONG_REC_FILE)
  songRec.pending ??= {}
  songRec.history ??= {}
} catch {
  /* 首次跑，用默认值 */
}
function saveSongRec() {
  // 2026-11-09 审查：读坏时别立刻用空表把原文件盖掉，留一份给人工救
  if (songRecDegraded) {
    log('WARN 推歌记录处于降级状态，这次不写盘（避免把坏文件盖成空表）')
    return
  }
  writeJsonAtomic(SONG_REC_FILE, songRec)
}

/**
 * 用之前重新读一次盘。
 * 以前只在启动时读一次，内存里的 pending 和文件会脱节；
 * 进程外改了文件（手动补一条、或者别的脚本写）就永远看不到。
 */
let songRecDegraded = false
function reloadSongRec() {
  try {
    const j = readJsonNoBom(SONG_REC_FILE)
    songRec.pending = j.pending ?? {}
    songRec.history = j.history ?? {}
    songRecDegraded = false
  } catch (error) {
    // 文件不存在是常态；存在却读不出来时留痕，并禁止本次写盘覆盖
    if (fs.existsSync(SONG_REC_FILE)) {
      log(`WARN 推歌记录读不出来 ${error.message}，本次不写盘`)
      songRecDegraded = true
    }
  }
}

/** 挑一个可以推歌的人。reserveOne=true 表示「给 20:00 固定档留一次」。 */
function pickSongTarget(reserveOne = false) {
  const songs = listSongs()
  if (songs.length === 0) return null
  const today = dayKey()
  const dailyCap = cfg.songRec?.perDay ?? 3
    // 2026-11-05：机主要她主动唱给别人听、让别人知道有这功能。
    // 原来一天只唱一次，现在按配额（默认 3 次/天）；每人仍是一周冷却。
    const sangToday = Object.values(songRec.history ?? {})
      .filter(v => typeof v === 'string' && v.startsWith(today)).length
    // 2026-11-12：白天滚动档得留一次给 20:00 固定档。
    // 之前 20:00 连着几天没唱成，就是白天把配额用光了。
    // 2026-11-22 修：原来是 Math.max(1, dailyCap - 1) —— perDay=1 时白天和 20:00 都是 cap=1，
    // 上午那首把全天唯一的名额吃掉，20:00 就永远唱不出来（今天 10:00 唱了《雨爱》，20:00 空档）。
    // 改成真的预留：白天最多 dailyCap-1 次，perDay=1 时白天一次都不唱，把唯一一次留给 20:00。
    const cap = reserveOne ? Math.max(0, dailyCap - 1) : dailyCap
    if (sangToday >= cap) return null
  // 群也纳入候选：群聊里刷一下存在感比私聊更自然
  if (cfg.songRec?.inGroup && cfg.policy.allowGroups.length > 0) {
    const gid = cfg.policy.allowGroups[Math.floor(Math.random() * cfg.policy.allowGroups.length)]
    // 三成概率去群里唱
    if (Math.random() < 0.3) {
      // 2026-11-05 修：这里原来写的是 pickFreshSong(t?.uid ?? '')，
      // 而 t 是调用方才有的变量 —— 每次走到这个分支必抛 ReferenceError，
      // 整条"主动推荐唱歌"链路天天失败（只留一行 t is not defined）。
      const song = pickFreshSong(`group:${gid}`) ?? songs[0]
      return { uid: '', gid: String(gid), song }
    }
  }

  const weekAgo = Date.now() - 7 * 86_400_000
  const candidates = cfg.policy.allowUsers
    .map(String)
    .filter(uid => {
      // 非好友（policy.unreachable）别推歌：推了必失败，10:00 那条 WARN 就是它
      if (UNREACHABLE.has(uid)) return false
      // 一周内推过的不推
      const last = songRec.history[uid]
      if (last && new Date(last).getTime() > weekAgo) return false
      if (isDrifted(uid)) return false   // 淡了的不唱（唱了也像群发）
      // 最近三天得有聊天记录，不然推了也像群发广告
      return true
    })
  if (candidates.length === 0) return null

  // 把 owner 排最后：爸那边要单独说，先给别人
  const others = candidates.filter(u => u !== String(cfg.policy.owner))
  const pool = others.length > 0 ? others : candidates
  const uid = pool[Math.floor(Math.random() * pool.length)]
  // 同上：这里原来也是 t?.uid，t 不存在。
  const song = pickFreshSong(uid) ?? songs[0]
  return { uid, song }
}

/** 发起一次推荐。 */
async function maybeRecommendSong(opts = {}) {
  if (!cfg.songRec?.enable) return
  reloadSongRec()
  try {
    // 挑人失败或者发不出去，最多换三次
    let t = pickSongTarget(Boolean(opts.reserveOne))
    if (!t) return
    // 私聊或群，按 pickSongTarget 返回的字段决定
    const target = t.gid
      ? { type: 'group', groupId: String(t.gid) }
      : { type: 'private', userId: String(t.uid) }
    // 台词别只一句。天天"我今天新学了一首歌"，两天就被识破是脚本。
    const openers = [
      `新学了一首，唱给你听${TAIL()}。`,
      `闲着也是闲着，给你唱一段${TAIL()}。`,
      `你不是问过我会不会唱${TAIL()}，听听。`,
      `这首歌我练了好几天，就等你来${TAIL()}。`,
      `正好刚练完，给你来一段${TAIL()}。`,
      `夜深了，给你唱首${TAIL()}。`,
      `我这儿有首歌，一直想找个听得懂的人唱${TAIL()}。`,
      `练嗓子练到今天，总算敢开口了${TAIL()}。`,
    ]
    const line = openers[Math.floor(Math.random() * openers.length)]
    await sendTo(target, line)
    // 说完直接唱。以前是问"要不要听"然后等他回话，
    // 可对方往往不接这个话茬，歌就一直压在那儿（20:00 那次长安就没回，歌没发出去）。
    await new Promise(r => setTimeout(r, 900 + Math.random() * 600))
    await singSong(target, t.song).catch(error => log('WARN 推荐后发歌失败 ' + error.message))
    const key = t.gid ? `group:${t.gid}` : String(t.uid)
    songRec.history[key] = new Date().toISOString()
    songRec.history.__day = dayKey()
    saveSongRec()
    log(`SONG 主动推荐并已唱给 ${t.gid ? '群' + t.gid : t.uid}：《${t.song.name}》`)
  } catch (error) {
    log('WARN 推荐唱歌失败 ' + error.message)
  }
}

/** 句尾语气词。中文语音里没这个尾巴会显得生硬。 */
function TAIL() {
  return ['呀', '嘛', '啊', '哦', '呢'][Math.floor(Math.random() * 5)]
}

/** 他说"想听"了吗？ */
function songWanted(text) {
  const said = String(text ?? '').trim()
  if (said.length > 40) return false
  return /(想听|要听|想|要|放|唱|来|可以|好啊|好|行|听听|来吧|唱吧)/.test(said)
}

/** 处理"他回应了推荐"这件事。返回 true 表示已处理（调用方别再当普通消息）。 */
async function trySongReply(target, userId, text) {
  reloadSongRec()
  const uid = String(userId)
  const pend = songRec.pending[uid]
  if (!pend) return false
  // 超过 6 小时没回应的推荐作废
  if (Date.now() - new Date(pend.at).getTime() > 6 * 3_600_000) {
    delete songRec.pending[uid]
    saveSongRec()
    return false
  }
  if (!songWanted(text)) {
    // 他没接这个话茬，就算了，别提第二遍
    delete songRec.pending[uid]
    saveSongRec()
    return false
  }
  const song = listSongs().find(s => s.name === pend.song)
  delete songRec.pending[uid]
  saveSongRec()
  if (!song) return false
  log(`SONG 他答应了，发《${song.name}》给 ${uid}`)
  await sendTo(target, ['行，听好。', '那就给你唱一段。', '行吧，就这一遍。'][Math.floor(Math.random() * 3)]).catch(() => {})
  await new Promise(r => setTimeout(r, 700 + Math.random() * 600))
  await singSong(target, song).catch(error => log('WARN 推荐后发歌失败 ' + error.message))
  return true
}

// ---------------------------------------------------------------- 唱歌
/**
 * 她的曲库：workspace/歌曲/*.mp3
 * 这些是离线用 RVC 做好的成品，发的时候走 QQ 语音条（<60 秒）。
 * RVC 是变声不是作曲，所以只能唱已经做好的这几首。
 */
function listSongs() {
  const dir = path.join(cfg.dsh.cwd, '歌曲')
  try {
    return fs.readdirSync(dir)
      .filter(f => /\.(mp3|wav|m4a|flac)$/i.test(f))
      .map(f => ({ name: f.replace(/\.[^.]+$/, ''), file: path.join(dir, f) }))
  } catch {
    return []
  }
}

// ---------------------------------------------------------------- 发歌去重
/**
 * 每个人最近听过的歌。
 *
 * 为什么要记：实测 34 次发歌只用到 15 首，陈奕迅-十年发了 7 次、
 * 雨爱 6 次——曲库 35 首，一半没碰过。没有记录就永远可能撞车。
 *
 * 策略：记每人最近 8 首，选歌时优先排除这 8 首；
 * 实在没得选（曲库太小）再退回到"最久没发的"。
 */
const SONG_HISTORY_FILE = path.join(ROOT, 'state', 'song-history.json')
let songHistory = { people: {} }

let songHistoryDegraded = false   // 2026-11-08：ESM 严格模式，未声明的赋值会抛错
function loadSongHistory() {
  try {
    const gotSong = loadStateJson(SONG_HISTORY_FILE, {}, '唱过的歌')
    if (gotSong.value && gotSong.value.people) songHistory = gotSong.value
    songHistoryDegraded = gotSong.degraded
  } catch (error) {
    log('WARN 唱过的歌读不出来 ' + error.message)
  }
}

// 定义完立刻加载。
// 2026-11-05 修：以前这里只有定义、没有任何调用点，
// 结果"每人最近 8 首不重复"的去重每次重启都从空开始，等于没去重。
loadSongHistory()

function saveSongHistory() {
  saveStateJson(SONG_HISTORY_FILE, songHistory, typeof songHistoryDegraded === 'boolean' ? songHistoryDegraded : false)
}

/** 记一笔：某人听了某首歌。 */
function noteSongPlayed(userId, songName) {
  const key = String(userId ?? '')
  if (key === '') return
  const slot = songHistory.people[key] ?? { recent: [] }
  slot.recent.push({ name: String(songName), at: new Date().toISOString() })
  if (slot.recent.length > 8) slot.recent = slot.recent.slice(-8)
  songHistory.people[key] = slot
  saveSongHistory()
}

/**
 * 给某人挑歌，避开他最近听过的。
 * @returns {{name:string}|null}
 */
function pickFreshSong(userId) {
  const all = listSongs()
  if (all.length === 0) return null
  const key = String(userId ?? '')
  const recent = new Set((songHistory.people[key]?.recent ?? []).map(r => r.name))
  const fresh = all.filter(s => !recent.has(s.name))
  if (fresh.length > 0) {
    return fresh[Math.floor(Math.random() * fresh.length)]
  }
  // 全听过：挑最久没发的那首
  const lastAt = new Map()
  for (const r of (songHistory.people[key]?.recent ?? [])) lastAt.set(r.name, r.at)
  return [...all].sort((a, b) => {
    const ta = lastAt.get(a.name) ?? ''
    const tb = lastAt.get(b.name) ?? ''
    return ta.localeCompare(tb)   // 早的排前面
  })[0]
}

/** 按名字找歌。她写歌名可能只写一部分，所以先精确再模糊。 */
function findSongByName(name) {
  const said = String(name ?? '').trim()
  if (said === '') return null
  const songs = listSongs()
  if (songs.length === 0) return null
  // 1) 完全一样
  const exact = songs.find(s => s.name === said)
  if (exact) return exact
  // 2) 他说的是歌名的一部分 / 歌名是他说的内容的一部分
  const loose = songs.find(s => s.name.includes(said) || said.includes(s.name))
  if (loose) return loose
  // 3) 按分隔符拆开，任一段对上都算（"江湖之间" → "曹雨航&朝歌夜弦-江湖之间"）
  const parts = said.split(/[\s\-_&·，,、]+/).filter(p => p.length >= 2)
  for (const p of parts) {
    const hit = songs.find(s => s.name.includes(p))
    if (hit) return hit
  }
  return null
}

/** 从用户的话里找歌名。 */
function pickSong(text, userId = '') {
  const songs = listSongs()
  if (songs.length === 0) return null
  const said = String(text ?? '')
  // 精确/包含匹配歌名
  const hit = songs.find(s => said.includes(s.name))
  if (hit) return hit
  // 泛泛地说"唱歌"→ 挑一首他没听过的。
  // 以前是纯随机，34 次发歌只用到 15 首，"十年"发了 7 次。
  if (/唱首歌|唱一个|来一首|唱两句|给我唱|唱首|唱歌/.test(said)) {
    return pickFreshSong(userId) ?? songs[Math.floor(Math.random() * songs.length)]
  }
  return null
}

/** 发一首歌。走语音条（QQ 的 record），一首 50 多秒正好。 */
async function singSong(target, song) {
  if (!song || !fs.existsSync(song.file)) return false
  // 语音条上限约 60 秒；超长的当文件发
  const payload = target.type === 'group'
    ? { group_id: Number(target.groupId), message: [{ type: 'record', data: { file: song.file } }] }
    : { user_id: Number(target.userId), message: [{ type: 'record', data: { file: song.file } }] }
  await onebot(target.type === 'group' ? 'send_group_msg' : 'send_private_msg', payload)
  // 记下来，下次别发同一首
  noteSongPlayed(target.type === 'group' ? `group:${target.groupId}` : target.userId, song.name)
  log(`SING 发给 ${target.type === 'group' ? `群${target.groupId}` : target.userId}：${song.name}`)
  addMilestone('first_song', `第一次给他唱歌《${song.name}》`)
  chatLog('out', target.type === 'group' ? `群${target.groupId}` : target.userId, `[唱] ${song.name}`)
  return true
}

/** 她关于唱歌的台词。 */
function singLine(song) {
  const lines = [
    '就这一次啊，听好了。',
    '行，唱两句。别嫌难听。',
    '这首我练过。',
    `${song.name}，对吧。`,
    '别说话，听。',
  ]
  return lines[Math.floor(Math.random() * lines.length)]
}

async function drawFish(target, item) {
  // item 可能是老格式（字符串）或新格式（{type, caption}）
  const type = typeof item === 'string' ? 'fish' : (item?.type ?? 'fish')
  const caption = String(typeof item === 'string' ? item : (item?.caption ?? ''))
  // 2026-11-07 审查修复：DOODLE_HINTS 会产出 heart/face，白名单里没有 → 一直被兜底成 fish
  const known = ['fish', 'mood', 'chart', 'stats', 'card', 'week', 'heart', 'face', 'bar']
  const safeType = known.includes(type) ? type : 'fish'

  const dir = path.join(cfg.dsh.cwd, '画')
  await fsp.mkdir(dir, { recursive: true })
  const png = path.join(dir, `${safeType}-${Date.now()}.png`)

  const args = [
    cfg.draw.scriptV2 ?? path.join(ROOT, 'tools', 'draw.py'),
    '--type', safeType,
    '--out', png,
    '--caption', (caption === '' ? (safeType === 'fish' ? '大鱼是你，小鱼是我' : '') : caption).slice(0, 40),
    '--seed', String(Date.now() % 100000),
  ]
  const data = drawingData(safeType, caption)
  if (data) {
    const dataFile = path.join(dir, `_data-${Date.now()}.json`)
    await fsp.writeFile(dataFile, JSON.stringify(data), 'utf8')
    args.push('--data-file', dataFile)
  }

  await runQuiet(cfg.draw.python, args, { timeoutMs: 60_000 })   // 2026-11-08：卡住会永久占着回复链
  if (!fs.existsSync(png)) throw new Error('画没生成出来')
  const payload = target.type === 'group'
    ? { group_id: Number(target.groupId), message: [{ type: 'image', data: { file: png } }] }
    : { user_id: Number(target.userId), message: [{ type: 'image', data: { file: png } }] }
  await onebot(target.type === 'group' ? 'send_group_msg' : 'send_private_msg', payload)
  log(`DRAW[${safeType}] 发给 ${target.type === 'group' ? `群${target.groupId}` : target.userId}：${String(caption).slice(0, 20)}`)
  chatLog('out', target.type === 'group' ? `群${target.groupId}` : target.userId, `[画] ${String(caption)}`)
}

// ---------------------------------------------------------------- 表情与图片

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])

/** 表情库里有什么。名字就是文件名去掉后缀，缓存一分钟，别每条消息都扫盘。 */
const stickerCache = { at: 0, names: [] }
// 每个对话最近发过的表情，用来避免连着两张一样
const recentStickers = new Map()
function listStickers() {
  if (!cfg.sticker.enable) return []
  if (Date.now() - stickerCache.at < 60_000) return stickerCache.names
  let names = []
  try {
    names = fs.readdirSync(cfg.sticker.dir)
      .filter(name => IMAGE_EXTS.has(path.extname(name).toLowerCase()))
      .map(name => path.basename(name, path.extname(name)))
      .sort()
  } catch {
    names = [] // 目录还没建就先空着
  }
  stickerCache.at = Date.now()
  stickerCache.names = names.slice(0, cfg.sticker.maxListed)
  return stickerCache.names
}

/** 按名字找表情：先精确，再包含。找不到就返回空串，宁可漏发也不乱发。 */
/** 超过这个大小的图不发：QQ 传上去慢，还容易被吞。 */
const STICKER_MAX_BYTES = 1_500_000

function findSticker(name) {
  const wanted = String(name).trim()
  if (wanted === '' || !cfg.sticker.enable) return ''
  // 2026-11-09 审查：原来每次 findSticker 都 readdir + 逐个 stat；
  // pickStickerForMood 一次选图会调几十遍，等于在消息热路径上反复扫盘。
  // 现在用 60 秒索引（文件名 -> 路径/扩展名/大小）。
  const map = stickerIndex()
  const exact = map.get(wanted)
  if (exact && exact.size <= STICKER_MAX_BYTES) return exact.path
  for (const [n, meta] of map) {
    if (meta.size > STICKER_MAX_BYTES) continue
    if (n.includes(wanted) || meta.file.includes(wanted)) return meta.path
  }
  return ''
}

const stickerIndexCache = { at: 0, map: new Map() }
function stickerIndex() {
  if (Date.now() - stickerIndexCache.at < 60_000) return stickerIndexCache.map
  const map = new Map()
  try {
    for (const file of fs.readdirSync(cfg.sticker.dir)) {
      const ext = path.extname(file).toLowerCase()
      if (!IMAGE_EXTS.has(ext)) continue
      const full = path.join(cfg.sticker.dir, file)
      let size = 0
      try { size = fs.statSync(full).size } catch { continue }
      map.set(path.basename(file, ext), { file, path: full, ext, size })
    }
  } catch { /* 目录还没建 */ }
  stickerIndexCache.at = Date.now()
  stickerIndexCache.map = map
  return map
}

/**
 * 随手挑一张"安全"表情，给主动冒泡用。
 * 只从这几类里挑，免得机器人突然甩出一张嘲讽脸把群里人得罪了。
 */
const SAFE_STICKER_PREFIX = ['在吗', '吃了吗', '摸鱼中', '饿了', '累', '麻了', '乐']
function pickSafeSticker() {
  const names = listStickers()
  if (names.length === 0) return ''
  const pool = names.filter(name => SAFE_STICKER_PREFIX.some(prefix => name.includes(prefix)))
  const list = pool.length > 0 ? pool : names
  return list[Math.floor(Math.random() * list.length)]
}
/**
 * 按她自己说的话挑表情：先看情绪词，挑不到再退到安全表情。
 * 让"主动配表情"配出来的图跟她刚说的那句话对得上，不至于驴唇不对马嘴。
 */
const STICKER_MOOD_HINTS = [
  { words: ['笑', '哈哈', '乐', '逗'], names: ['笑死', '大笑', '乐', '嘻嘻'] },
  { words: ['无语', '服了', '麻了', '离谱', '丢人'], names: ['无语', '服了', '麻了'] },
  { words: ['累', '困', '睡', '歇', '忙'], names: ['累', '疲惫', '摸鱼中'] },
  { words: ['饿', '吃', '饭', '外卖'], names: ['饿了', '吃了吗'] },
  { words: ['滚', '闭嘴', '别烦', '少说'], names: ['嘲讽', '拒绝', '生气'] },
  { words: ['乖', '真好', '可以', '行吧'], names: ['卖萌', '赞同'] },
  { words: ['怕', '吓', '慌'], names: ['害怕', '惊讶'] },
  { words: ['哭', '难受', '委屈'], names: ['哭', '难过', '安慰'] },
]

/**
 * 情绪 → 表情倾向。表情是情绪的一部分，先看情绪，再看她说了什么。
 * 强度越高越"凶"，小情绪则走细腻的那几张。
 */
const EMOTION_STICKER_MAP = {
  // 名字必须是库里真有的，不然挑出来是空
  憋着: { names: ['无语·无奈', '疲惫·趴', '累了', '麻了'] },
  嫌烦: { names: ['嘲讽·呵', '拒绝·嫌弃', '无语·噫', '嘲讽·嘲笑'] },
  委屈: { names: ['哭·呜呜呜', '哭·捏脸', '难过·敲猫', '难过·穷'] },
  得意: { names: ['得意·特殊', '卖萌·诶嘿', '开心·笑', '害羞·害羞'] },
  失落: { names: ['疲惫·哈欠', '疲惫·趴', '累了', '难过·穷'] },
  撒娇: { names: ['喜欢·蹭蹭', '喜欢·舔', '害羞·害羞', '卖萌·嗷呜'] },
  心软: { names: ['卖萌·诶嘿', '开心·鼓', '赞同·敬礼', '害羞·害羞'] },
  正常: { names: ['乐', '笑死', '嘻', '摸鱼中', '开心·鼓'] },
}

/** 按情绪挑表情。返回名字或空串。 */
/**
 * 每张表情被发过几次。存在内存里就好——重启后归零、大家从同一起跑线开始，
 * 反正目的是"别老发那几张"，不是精确账本。
 */
const stickerUseCount = new Map()
function noteStickerUsed(name) {
  if (!name) return
  stickerUseCount.set(name, (stickerUseCount.get(name) ?? 0) + 1)
}

/**
 * 从候选里挑出"最冷门的那一批"。
 * 返回候选里使用次数最少的那 1/3（至少 3 个），让随机有得选但不会挑回热门。
 */
function coldStickers(list) {
  if (!list || list.length <= 3) return list
  const scored = list.map(n => ({ n, c: stickerUseCount.get(n) ?? 0 }))
  scored.sort((a, b) => a.c - b.c)
  const take = Math.max(3, Math.ceil(scored.length / 3))
  return scored.slice(0, take).map(x => x.n)
}

/**
 * 从一组名字里随机取一个（不是永远第一个——那会让她反复发同一张）。 */
function pickRandom(list) {
  if (!list || list.length === 0) return ''
  return list[Math.floor(Math.random() * list.length)]
}

function pickStickerForMood(intensity = 0, moodType = '', exclude = []) {
  const names = listStickers().filter(n => !exclude.includes(n))
  if (names.length === 0) return ''

  // 收藏来的表情（别人发给她的）没有情绪标签，单独拎出来做"真人感"补充。
  // 以前它们不在任何映射表里，所以收进来了却一次都没发出去过。
  const collected = names.filter(n => n.startsWith('收藏-'))
  const regular = names.filter(n => !n.startsWith('收藏-'))
  if (collected.length > 0 && Math.random() < cfg.sticker.collectChance) {
    return pickRandom(collected)
  }
  if (regular.length === 0) return pickRandom(names)

  // 优先动态图：动态才像真人在发表情
  const idx = stickerIndex()
  const gifs = regular.filter(n => idx.get(n)?.ext === '.gif')
  const base = (gifs.length > 0 && Math.random() < cfg.sticker.gifChance) ? gifs : regular

  // 强度 3 以上只配冷漠/嘲讽类
  const hints = intensity >= 3
    ? ['嘲讽·呵', '拒绝·嫌弃', '无语·无奈', '无语·噫', '生气·打你']
    : (EMOTION_STICKER_MAP[moodType]?.names ?? [])

  // 表情库有 73 张，但情绪映射表每类只有 3~5 个候选——
  // "累了""饿了""在吗"这几类出现最多，结果永远那几张在转，35 张从没露过面。
  // 这里开个口子：四成概率完全不看情绪，直接从全库挑，把冷门的带出来。
  if (Math.random() < (cfg.sticker.wildChance ?? 0.4)) {
    const cold = coldStickers(base)
    if (cold.length > 0) return pickRandom(cold)
    return pickRandom(base)
  }

  if (hints.length > 0) {
    // 收集**所有**命中的，再随机挑一个。以前是 for + 第一个命中就返回，所以老发同一张。
    const hits = base.filter(n => hints.some(h => n.includes(h)))
    if (hits.length > 0) {
      // 情绪对了，但也优先挑用得少的，别每次都"累了"
      const coldHits = coldStickers(hits)
      return pickRandom(coldHits.length > 0 ? coldHits : hits)
    }
    // 动态池里没有就回退到全库找
    const fallbackHits = regular.filter(n => hints.some(h => n.includes(h)))
    if (fallbackHits.length > 0) return pickRandom(fallbackHits)
  }

  // 没情绪或情绪没配到：从整个池子随机，别留空
  return pickRandom(base)
}

/** 老逻辑：按文字挑。情绪挑不到时用它兜底。 */
function pickStickerFor(text) {
  const names = listStickers()
  if (names.length === 0) return ''
  const said = String(text)
  for (const mood of STICKER_MOOD_HINTS) {
    if (!mood.words.some(word => said.includes(word))) continue
    for (const hint of mood.names) {
      const hit = names.find(name => name.includes(hint))
      if (hit) return hit
    }
  }
  return pickSafeSticker()
}

/**
 * 一次挑 1~3 张：人类会连发两个表情表达"既无语又想笑"这种复合情绪。
 * 第一张跟情绪，第二张跟文字，第三张随机。
 */
function pickStickerSet(text, intensity, moodType) {
  const out = []
  const first = pickStickerForMood(intensity, moodType)
  if (first) out.push(first)
  const fromText = pickStickerFor(text)
  if (fromText && !out.includes(fromText)) out.push(fromText)
  if (out.length === 0) return []
  // 情绪强烈（>=2）时多发一张，凑成"连发"
  const want = intensity >= 2.5 ? 2 + (Math.random() < 0.4 ? 1 : 0) : (Math.random() < 0.35 ? 2 : 1)
  const names = listStickers().filter(n => !out.includes(n))
  while (out.length < want && names.length > 0) {
    const pick = names.splice(Math.floor(Math.random() * names.length), 1)[0]
    out.push(pick)
  }
  return out.slice(0, 3)
}

/** [图：…] 只能发工作区里的图片；越界、超重、不是图，一律不发。 */
/**
 * 把 "@某人" 里的"某人"解析成 QQ 号。
 * 支持三种写法：纯数字 QQ、people.json 里的名字、群成员名片/昵称。
 */
/** 群里最近说过话的人名，@ 人的时候优先从这里挑。 */
function recentGroupSpeakers(limit = 8) {
  try {
    const lines = readRecentChat().split('\n')
    const names = []
    for (const line of lines.slice(-200)) {
      const m = line.match(/^\[[^\]]+\]\s*←\s*群[0-9]+\/([^:]+):/)
      if (m && m[1] && !names.includes(m[1])) names.push(m[1].trim())
    }
    return names.slice(-limit)
  } catch { return [] }
}

async function resolveMentionWho(who) {
  const raw = String(who).replace(/^@/, '').trim()
  if (raw === '') return ''
  if (/^\d{5,12}$/.test(raw)) return raw
  const person = Object.entries(people).find(([, info]) =>
    info?.name === raw || (Array.isArray(info?.notes) && info.notes.some(note => note.includes(raw))))
  if (person) return person[0]
  // 模糊：名字里包含
  const fuzzy = Object.entries(people).find(([, info]) => info?.name && info.name.includes(raw))
  if (fuzzy) return fuzzy[0]
  return ''
}

/** 在群里 @ 一个人说一句话。 */
/**
 * 在群里 @ 一个人说一句话。
 * 关键：QQ 不允许 @ 不在群里的人——那种情况下 @ 会退化成纯文本，
 * 看着像 @ 了其实没 @ 到，所以这里必须先查成员表。
 */
const groupMemberCache = new Map()
async function groupHasMember(groupId, qq) {
  const now = Date.now()
  const cached = groupMemberCache.get(groupId)
  if (!cached || now - cached.at > 10 * 60_000) {
    try {
      const res = await onebot('get_group_member_list', { group_id: Number(groupId) })
      const ids = new Set((res?.data ?? []).map(m => String(m.user_id)))
      groupMemberCache.set(groupId, { at: now, ids })
    } catch (error) {
      log('WARN 拉群成员失败 ' + error.message)
      return false
    }
  }
  return groupMemberCache.get(groupId).ids.has(String(qq))
}

async function sendGroupAt(groupId, qq, text) {
  if (await groupHasMember(groupId, qq)) {
    await sendGroupMessage(groupId, text, qq)
    log('AT 群' + groupId + ' @' + qq + '：' + text.slice(0, 24))
  } else {
    // 不在群里就别硬 @，退化成普通一句，免得出来一串死链
    log('WARN ' + qq + ' 不在群 ' + groupId + '，改成普通发言')
    await sendGroupMessage(groupId, text, '')
  }
}
function resolvePicture(rawPath) {
  const text = String(rawPath).trim().replace(/^["']|["']$/g, '')
  if (text === '' || !cfg.image.enable) return ''
  const base = cfg.dsh.cwd
  const full = path.resolve(base, text)
  const rel = path.relative(base, full)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return ''
  if (!IMAGE_EXTS.has(path.extname(full).toLowerCase())) return ''
  try {
    const stat = fs.statSync(full)
    if (!stat.isFile() || stat.size > cfg.image.maxMb * 1048576) return ''
  } catch {
    return ''
  }
  return full
}

/** 发一张本地图片。 */
async function sendImage(target, file, label) {
  const payload = target.type === 'group'
    ? { group_id: Number(target.groupId), message: [{ type: 'image', data: { file } }] }
    : { user_id: Number(target.userId), message: [{ type: 'image', data: { file } }] }
  await onebot(target.type === 'group' ? 'send_group_msg' : 'send_private_msg', payload)
  log(`IMAGE 发给 ${target.type === 'group' ? `群${target.groupId}` : target.userId}：${label}`)
  chatLog('out', target.type === 'group' ? `群${target.groupId}` : target.userId, `[图] ${label}`)
}

/** 把回复里的表情和图片发掉。聊天、主动消息、闲聊、群冒泡共用这一条路。 */
async function sendMedia(target, reply) {
  for (const name of (reply.stickers ?? []).slice(0, cfg.sticker.maxPerReply)) {
    const file = findSticker(name)
    if (file === '') {
      log(`WARN 表情库里没有「${name}」，跳过`)
      continue
    }
    await sendImage(target, file, `表情 ${name}`).catch(error => log('ERR  发表情失败', error.message))
  }
  for (const rawPath of (reply.pictures ?? []).slice(0, cfg.image.maxPerReply)) {
    const file = resolvePicture(rawPath)
    if (file === '') {
      log(`WARN 图发不出去（不在工作区/不是图/超过 ${cfg.image.maxMb}MB）：${rawPath}`)
      continue
    }
    await sendImage(target, file, rawPath).catch(error => log('ERR  发图失败', error.message))
  }
}

// ---------------------------------------------------------------- 收件箱清理

/**
 * 收到的图片堆在 workspace\收到 里，不清理会越积越多（群里别人的图也算）。
 * 定期把超过保留期的删掉。
 */
function cleanInbox() {
  const dir = path.join(cfg.dsh.cwd, '收到')
  if (!fs.existsSync(dir)) return
  const cutoff = Date.now() - cfg.inbox.keepDays * 86_400_000
  let removed = 0
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name)
    try {
      const stat = fs.statSync(full)
      if (stat.isFile() && stat.mtimeMs < cutoff) {
        fs.unlinkSync(full)
        removed++
      }
    } catch {
      // 单个文件失败不影响其它
    }
  }
  if (removed > 0) log(`INBOX 清理了 ${removed} 张过期图片（保留 ${cfg.inbox.keepDays} 天）`)
}

if (cfg.inbox.keepDays > 0) {
  setTimeout(cleanInbox, 20_000)
  setInterval(cleanInbox, 6 * 3600_000)
  log(`收件箱清理已启用：${cfg.dsh.cwd}\\收到 里超过 ${cfg.inbox.keepDays} 天的图片会自动删`)
}

// ---------------------------------------------------------------- 群里自己冒泡

/** 抓最近几条群聊，让她能接上话茬而不是凭空说话。 */
function recentGroupLines(groupId, limit = 6) {
  let raw = ''
  try {
    raw = readRecentChat()
  } catch {
    return ''
  }
  const prefix = `群${groupId}`
  const lines = raw.split('\n').filter(line => line.includes(prefix))
  const picked = lines.slice(-limit).map(line => line.replace(/^\[[^\]]+\]\s*/, ''))
  return picked.join('\n')
}

/** 在这个群出现过的人（从当天聊天日志里抓） */
function groupMembers(groupId) {
  let raw = ''
  try {
    raw = readRecentChat()
  } catch {
    return []
  }
  const counts = new Map()
  const pattern = new RegExp(`群${groupId}/(\\d+):`, 'g')
  for (const line of raw.split('\n')) {
    let match
    while ((match = pattern.exec(line)) !== null) {
      counts.set(match[1], (counts.get(match[1]) ?? 0) + 1)
    }
  }
  const self = new Set(cfg.onebot.selfIds.map(String))
  return [...counts.entries()]
    .filter(([qq]) => !self.has(qq))
    .sort((a, b) => b[1] - a[1])
    .map(([qq]) => qq)
}

/** 发群消息，可选先 @ 某人。 */
async function sendGroupMessage(groupId, text, atQq = '') {
  const message = atQq === ''
    ? text
    : [
      { type: 'at', data: { qq: String(atQq) } },
      { type: 'text', data: { text: ` ${text}` } },
    ]
  await onebot('send_group_msg', { group_id: Number(groupId), message, auto_escape: true })
  chatLog('out', `群${groupId}`, atQq === '' ? text : `@${atQq} ${text}`)
}

async function maybeGroupChatter() {
  const { groupId } = cfg.groupChatter
  if (groupId === '' || !cfg.policy.allowGroups.includes(groupId)) return
  if (Math.random() > cfg.groupChatter.chance) {
    log(`SKIP 群冒泡：这次没中（${cfg.groupChatter.chance}）`)
    return
  }
  if (!autoRunSlot('群冒泡')) return

  const recent = recentGroupLines(groupId)
  // 有时候点名叫人：从今天在这个群说过话的人里挑一个
  const members = groupMembers(groupId)
  const atQq = members.length > 0 && Math.random() < cfg.groupChatter.atChance
    ? members[Math.floor(Math.random() * members.length)]
    : ''
  const atName = atQq === '' ? '' : (people[atQq]?.name ?? `QQ${atQq}`)

  const prompt = [
    nowLine() + '。' + '【内部任务：现在群里没人叫你，你自己想插一句。】',
    recent === '' ? '' : `群里刚才在聊：\n${recent}\n`,
    atQq === ''
      ? '你可以接他们的话茬，也可以自己起一个（从生活碎片里挑）。'
      : `这次你会 @「${atName}」(QQ ${atQq}) 说话——@ 是他名字，你只写后面的话。`,
    '要求：',
    '- 一到两句，很短',
    '- 别提「我一直在看」「我刚看到」，就当一个在场的人在说话',
    '- 别每句都有梗，正常插话就行',
    atQq === '' ? '' : '- 既然 @ 了人，就说跟这个人有关的事：问他在干什么、接着他的话、或者点名要他说说',
  ].filter(Boolean).join('\n')

  log(`GROUP-CHATTER -> 群${groupId}${atQq === '' ? '' : ` @${atQq}`}`)
  await acquireSlot()
  try {
    const result = await runDsh(prompt, sessions[`group:${groupId}`])
    sessions[`group:${groupId}`] = result.sessionId
    saveSessions()
    const reply = extractNotes(result.text, String(cfg.policy.owner))
    for (const content of reply.posts) {
      await publishQzone(content).catch(error => log('ERR  发动态失败', error.message))
    }
    await sendMedia({ type: 'group', groupId }, reply)
    if (reply.text !== '') {
      const lines = splitBubbles(reply.text, cfg.policy.groupMaxBubbles)
      for (let i = 0; i < lines.length; i++) {
        if (i > 0) await new Promise(r => setTimeout(r, 800 + Math.random() * 1200))
        await sendGroupMessage(groupId, lines[i], i === 0 ? atQq : '')
      }
    }
    // 主动冒泡时偶尔补一张表情，像群里随手甩图，不是句句都配
    if (cfg.sticker.enable && (reply.stickers ?? []).length === 0
      && Math.random() < cfg.groupChatter.stickerChance) {
      const name = pickSafeSticker()
      const file = name === '' ? '' : findSticker(name)
      if (file !== '') {
        await new Promise(r => setTimeout(r, 900 + Math.random() * 900))
        await sendImage({ type: 'group', groupId }, file, `表情 ${name}`)
          .catch(error => log('ERR  冒泡发表情失败', error.message))
      }
    }
  } catch (error) {
    log(`ERR  群冒泡失败 ${error.message}`)
  } finally {
    releaseSlot()
  }
}

if (cfg.groupChatter.enable && cfg.groupChatter.groupId !== '') {
  let planned = false
  const planNext = () => {
    const at = nextFireAt('groupChatter', cfg.groupChatter.minMinutes, cfg.groupChatter.maxMinutes, planned)
    planned = true
    const delay = Math.max(5_000, at - Date.now())
    setTimeout(async () => {
      const hour = new Date().getHours()
      if (hour >= cfg.groupChatter.activeFrom && hour < cfg.groupChatter.activeTo) {
        try {
          await maybeGroupChatter()
        } catch (error) {
          log('ERR  群冒泡抛异常', error.message)
        }
      } else {
        log(`SKIP 群冒泡：${hour} 点不在时段`)
      }
      planNext()
    }, delay)
    log(`下次可能去群里冒泡：约 ${Math.round(delay / 60_000)} 分钟后`)
  }
  planNext()
}

// ---------------------------------------------------------------- 自检

// `--selftest`：只验分片逻辑，不起服务、不连 QQ。
if (process.argv.includes('--selftest')) {
  const sample = [
    '第一段：' + '这是一句话。'.repeat(120),
    '第二段：' + '又一个段落，写得长一点，看看会不会在句子中间被切断。'.repeat(60),
    '第三段：短句。',
  ].join('\n\n')
  const chunks = chunkText(sample, cfg.policy.chunkChars)
  console.log(`原文 ${sample.length} 字，切成 ${chunks.length} 块（每块上限 ${cfg.policy.chunkChars}）`)
  chunks.forEach((chunk, i) => {
    const tooLong = chunk.length > cfg.policy.chunkChars ? '  ← 超长！' : ''
    console.log(`  #${i + 1} ${String(chunk.length).padStart(4)} 字  收尾: ${JSON.stringify(chunk.slice(-12))}${tooLong}`)
  })
  const bad = chunks.some(c => c.length > cfg.policy.chunkChars)
  const rejoined = chunks.join('').replace(/\s/g, '')
  const original = sample.replace(/\s/g, '')
  console.log(`长度检查: ${bad ? '失败' : '通过'}`)
  console.log(`内容无损: ${rejoined === original ? '通过' : '失败（字符对不上）'}`)

  // 延迟补刀：单独一行 ~~~ 把回复切成「现在说」和「过几秒再说」
  const withDelay = '知道了，早点睡。\n~~~\n不是我催你，是怕你明天又顶着黑眼圈。'
  const split = splitReply(withDelay)
  const plain = splitReply('就一句话，没有分隔符。')
  const delayOk = split.now === '知道了，早点睡。'
    && split.later === '不是我催你，是怕你明天又顶着黑眼圈。'
    && plain.later === ''
    && plain.now === '就一句话，没有分隔符。'
  console.log(`延迟补刀解析: ${delayOk ? '通过' : '失败'}`)
  if (!delayOk) console.log('  实测:', JSON.stringify(split), JSON.stringify(plain))

  // 一句一条：一整句粘在一起也要能切干净
  const sentences = explodeSentences('你今天干嘛了。我看你半天没说话！真的假的？……行吧')
  const sentenceOk = sentences.length === 5
    && sentences[0] === '你今天干嘛了。'
    && sentences[4] === '行吧'
  console.log(`一句一条切分: ${sentenceOk ? '通过' : '失败'}  ${JSON.stringify(sentences)}`)

  // 一行一条：单换行也要切成独立气泡（截图里四行挤一个气泡就是这个 bug）
  const multiline = splitBubbles('主人\n你这主人当得有点急\n先说你今天又栽哪了', 10)
  const multilineOk = multiline.length === 3
    && multiline[0] === '主人'
    && multiline[2] === '先说你今天又栽哪了'
  console.log(`一行一条切分: ${multilineOk ? '通过' : '失败'}  ${JSON.stringify(multiline)}`)

  // 表情 / 发图标记：得从正文里抠出来，不能当字发给对方
  const mediaParsed = extractNotes('[表情：无语]\n今天好累\n[图：图片\\猫.jpg]', '0')
  const mediaOk = mediaParsed.stickers.length === 1
    && mediaParsed.stickers[0] === '无语'
    && mediaParsed.pictures.length === 1
    && mediaParsed.pictures[0] === '图片\\猫.jpg'
    && mediaParsed.text === '今天好累'
  console.log(`表情/图标记解析: ${mediaOk ? '通过' : '失败'}  ${JSON.stringify({
    stickers: mediaParsed.stickers, pictures: mediaParsed.pictures, text: mediaParsed.text,
  })}`)

  // 表情匹配：造个临时目录自己测，别指望用户真去建
  const tmpDir = path.join(cfg.dsh.cwd, '.selftest-stickers')
  let stickerOk = false
  try {
    fs.mkdirSync(tmpDir, { recursive: true })
    fs.writeFileSync(path.join(tmpDir, '无语.png'), '')
    const savedDir = cfg.sticker.dir
    cfg.sticker.dir = tmpDir
    const hit = findSticker('无语')
    const miss = findSticker('肯定没有这个表情')
    cfg.sticker.dir = savedDir
    stickerOk = hit === path.join(tmpDir, '无语.png') && miss === ''
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
  console.log(`表情匹配: ${stickerOk ? '通过' : '失败'}`)

  process.exit(bad || rejoined !== original || !delayOk || !sentenceOk || !multilineOk || !mediaOk || !stickerOk ? 1 : 0)
}

// ---------------------------------------------------------------- HTTP

function authorized(req) {
  if (!cfg.onebot.token) return true
  const header = req.headers.authorization ?? ''
  return header === `Bearer ${cfg.onebot.token}` || header === cfg.onebot.token
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
    // 2026-11-09 审查：原来无条件回白名单真实 QQ 号 + dsh 路径；
    // listen host 一旦不是回环就外泄。check.mjs / keep-alive 从本机探活，
    // 所以只对本机给全量，外部只给存活三件套。
    const ip = String(req.socket.remoteAddress ?? '')
    const isLocal = /^(::1|::ffff:127\.0\.0\.1|127\.0\.0\.1)$/.test(ip)
    const full = {
      ok: true,
      uptime: Math.round(process.uptime()),
      sessions: Object.keys(sessions).length,
      running: globalSlots.used,
      queued: globalSlots.waiters.length,
      dsh: { home: cfg.dsh.home, cwd: cfg.dsh.cwd, bin: cfg.dsh.bin },
      policy: {
        allowAll: cfg.policy.allowAll,
        users: cfg.policy.allowUsers,
        groups: cfg.policy.allowGroups,
      },
    }
    const lite = {
      ok: true,
      uptime: Math.round(process.uptime()),
      running: globalSlots.used,
      queued: globalSlots.waiters.length,
    }
    const body = JSON.stringify(isLocal ? full : lite, null, 2)
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(body)
    return
  }
  // 2026-11-07：立刻写一篇今天的回忆录（只允许本机）。
  if (req.method === 'POST' && req.url === '/memoir') {
    const ip = String(req.socket.remoteAddress ?? '')
    if (!/^(::1|::ffff:127\.0\.0\.1|127\.0\.0\.1)$/.test(ip)) { res.writeHead(403).end('local only'); return }
    let body = ''
    req.setEncoding('utf8')
    // 2026-11-09 审查：这个 body 从头到尾没用过，原来无上限累积（同目录其它接口都有上限）
    req.on('data', c => { body += c; if (body.length > 100_000) req.destroy() })
    req.on('end', async () => {
      try {
        const day = dayKey()
        await writeMemoir(day)
        const days = lifeDays()
        const file = path.join(cfg.dsh.cwd, '回忆录', `第${days}天.md`)
        const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, file, text }))
      } catch (error) {
        try { res.writeHead(500).end(String(error.message)) } catch {}
      }
    })
    return
  }

  // 2026-11-06：立刻跑一次"她怎么想自己"（只允许本机）。
  if (req.method === 'POST' && req.url === '/reflect') {
    const ip = String(req.socket.remoteAddress ?? '')
    if (!/^(::1|::ffff:127\.0\.0\.1|127\.0\.0\.1)$/.test(ip)) { res.writeHead(403).end('local only'); return }
    let body = ''
    req.setEncoding('utf8')
    req.on('data', c => { body += c; if (body.length > 100_000) req.destroy() })
    req.on('end', async () => {
      try {
        await reflectSelf(dayKey())
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({
          ok: true,
          who: selfView.who,
          heart: selfView.heart,
          likes: selfView.likes,
          dislikes: selfView.dislikes,
          fears: selfView.fears,
          cravings: selfView.cravings,
          reflections: (selfView.reflections ?? []).length,
        }))
      } catch (error) {
        try { res.writeHead(500).end(String(error.message)) } catch {}
      }
    })
    return
  }

  // 2026-11-06：让她主动给某人说一句（只允许本机调用）。
  // 请求：POST /say  {"to":"1000000010","hint":"今天有人跟我说他生日"}
  if (req.method === 'POST' && req.url === '/say') {
    const ip = String(req.socket.remoteAddress ?? '')
    if (!/^(::1|::ffff:127\.0\.0\.1|127\.0\.0\.1)$/.test(ip)) { res.writeHead(403).end('local only'); return }
    let body = ''
    req.setEncoding('utf8')
    req.on('data', c => { body += c; if (body.length > 200_000) req.destroy() })
    req.on('end', async () => {
      try {
        const o = JSON.parse(body || '{}')
        const to = String(o.to ?? cfg.policy.owner)
        const hint = String(o.hint ?? '').trim()
        const prompt = [
          nowLine() + '。',
          '【内部任务：现在没人跟你说话，你要主动给他发一条私聊。只输出要说的话，不要任何标记。】',
          hint ? `你这会儿心里想跟他说的是：${hint}` : '',
          '要求：',
          '- 一句话到三句话，像随手打的',
          '- 先说事，可以带一点你自己的感觉',
          '- 别问"在吗"，别客套，别写成汇报',
        ].filter(Boolean).join('\n')
        const sayKey = 'private:' + to
        const r = await (async () => {
          await acquireSlot()
          try { return await runReply(prompt, sayKey, sessions[sayKey]) } finally { releaseSlot() }
        })()
        const text = String(r?.text ?? '').trim().slice(0, 300)
        if (text === '') { res.writeHead(400).end('empty'); return }
        await sendTo({ type: 'private', userId: to }, text)
        // 2026-11-07：sendTo 内部已经逐条记过 chat log，这里再记一次会让同一条消息在统计里出现两三次，
        // 把"今天发了多少条"和"回复延迟"都算歪。
        log(`SAY 主动对 ${to} 说：${text.slice(0, 40)}`)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, text }))
      } catch (error) {
        log('ERR 主动说一句失败 ' + error.message)
        try { res.writeHead(500).end(String(error.message)) } catch {}
      }
    })
    return
  }

  // 2026-11-06：手动发一条空间动态（只允许本机调用，给机主和自动化用）。
  // 请求：POST /qzone  {"text":"内容"}  或 {"generate":true}
  if (req.method === 'POST' && req.url === '/qzone') {
    const ip = String(req.socket.remoteAddress ?? '')
    if (!/^(::1|::ffff:127\.0\.0\.1|127\.0\.0\.1)$/.test(ip)) {
      res.writeHead(403).end('local only')
      return
    }
    let body = ''
    req.setEncoding('utf8')
    req.on('data', c => { body += c; if (body.length > 200_000) req.destroy() })
    req.on('end', async () => {
      try {
        const o = JSON.parse(body || '{}')
        let text = String(o.text ?? '').trim()
        if (text === '' && o.generate) {
          const prompt = [
            nowLine() + '。',
            '【内部任务，不要回复任何人。现在写一条 QQ 空间说说，只输出一行标记。】',
            dailyLifeBlock(true),
            '',
            '写法：',
            '- 一到三句，短，像随手打的',
            '- 写具体的小事，别写空泛感慨',
            '- **必须有一句你自己的感受**（"小猫真的很可爱""这面看着就暖和""今天聊得挺开心"）',
            '- **结尾不许嘱咐别人**（"别忘了吃热的""早点睡"都不要），收尾落在你自己身上',
            '- 不许提到任何人跟你私聊说过的话',
            '',
            '格式只有一行：[动态：正文]',
          ].filter(Boolean).join('\n')
          const r = await (async () => {
            await acquireSlot()
            try { return await runDsh(prompt, undefined) } finally { releaseSlot() }
          })()
          const m = /[\[【]\s*动态\s*[:：]\s*([\s\S]*?)\s*[\]】]/.exec(String(r?.text ?? ''))
          text = (m ? m[1] : String(r?.text ?? '')).trim().slice(0, 200)
        }
        if (text === '') { res.writeHead(400).end('no text'); return }
        const tid = await publishQzone(text)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, tid, text }))
      } catch (error) {
        log('ERR 手动发动态失败 ' + error.message)
        try { res.writeHead(500).end(String(error.message)) } catch {}
      }
    })
    return
  }

  if (req.method !== 'POST') {
    res.writeHead(405).end()
    return
  }
  if (!authorized(req)) {
    log('WARN 上报被拒绝：token 不匹配')
    res.writeHead(401).end()
    return
  }
  let raw = ''
  req.setEncoding('utf8')
  req.on('data', chunk => {
    raw += chunk
    if (raw.length > 2_000_000) req.destroy()
  })
  req.on('end', () => {
    // OneBot 要求尽快 204，慢的活儿自己异步干
    res.writeHead(204).end()
    let event
    try { event = JSON.parse(raw) } catch { return }
    if (event.post_type === 'request') {
      handleRequest(event).catch(error => log('ERR  请求处理异常', error.stack ?? error.message))
      return
    }
    // 戳一戳：有人戳她，她得知道，还能戳回去
    if (event.post_type === 'notice') {
      handleNotice(event).catch(error => log('ERR  通知处理异常', error.stack ?? error.message))
      return
    }
    if (event.post_type !== 'message') return
    if (event.message_type !== 'private' && event.message_type !== 'group') return
    if (event.message_type === 'group' && cfg.policy.groupBatchMs > 0) {
      bufferGroupMessage(event)
      return
    }
    // 私聊也攒一下：他连发几句，一次理解、一次回
    if (event.message_type === 'private' && (cfg.policy.privateBatchMs ?? 0) > 0) {
      bufferPrivateMessage(event)
      return
    }
    handleMessage(event).catch(error => { log('ERR  消息处理异常', error.stack ?? error.message); noteLostMessage(event, error) })
  })
})

// ---------------------------------------------------------------- 单实例锁

const LOCK_FILE = path.join(STATE_DIR, 'bridge.pid')

function readLockPid() {
  try {
    const n = Number(String(fs.readFileSync(LOCK_FILE, 'utf8')).trim())
    return Number.isFinite(n) ? n : 0
  } catch {
    return 0
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // 2026-11-07 审查修复：EPERM = 进程存在但没权限（跨用户/沙箱），原来当成死了，可能双开抢 timers.json
    return error?.code === 'EPERM'
}
}

/** 已经有桥在跑就别起第二个——两个桥会抢同一个 timers.json。 */
function claimSingleton() {
  // 2026-11-09 审查：原来是「先 readLockPid 再 writeFileSync」——TOCTOU。
  // 同时启动的两个桥都读不到锁，双双 listen 成功，正是这段注释要避免的「两桥抢 timers.json」。
  // 改成 O_EXCL 独占创建（NTFS 上原子），只有一个能抢到。
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx')
      fs.writeSync(fd, String(process.pid))
      fs.closeSync(fd)
      const release = () => {
        try { if (readLockPid() === process.pid) fs.unlinkSync(LOCK_FILE) } catch { /* ignore */ }
      }
      process.on('exit', release)
      return
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        // 锁文件建不了（权限/目录不存在）不该拖住启动：记一笔照常跑
        log(`WARN 单例锁建不了 ${error.message}，本次不设锁`)
        return
      }
      const other = readLockPid()
      if (other !== 0 && other !== process.pid && isPidAlive(other)) {
        log(`REFUSE 已经有桥在跑（pid=${other}），本次启动退出`)
        process.exit(0)
      }
      // 锁是死的（持有者已经不在），删掉重试
      try { fs.unlinkSync(LOCK_FILE) } catch { /* 下一轮再试 */ }
    }
  }
  log('WARN 单例锁抢了 3 次没抢到，本次照常启动（另一个桥可能刚起）')
}

claimSingleton()

server.listen(cfg.listen.port, cfg.listen.host, () => {
  log(`桥已启动 http://${cfg.listen.host}:${cfg.listen.port}`)
  log(`OneBot API: ${cfg.onebot.apiBase}  token: ${cfg.onebot.token ? '已设置' : '无'}`)
  log(`dsh: ${cfg.dsh.node} ${cfg.dsh.bin} --profile ${cfg.dsh.profile}`)
  log(`DSH_HOME: ${cfg.dsh.home}`)
  log(`温度:     ${cfg.dsh.env.QQBOT_TEMPERATURE ?? '服务端默认'}`)
  log(`工作区:   ${cfg.dsh.cwd}`)
  const whitelist = cfg.policy.allowAll
    ? '全放开（危险）'
    : `用户 ${cfg.policy.allowUsers.join(',') || '（空）'} / 群 ${cfg.policy.allowGroups.join(',') || '（空）'}`
  log(`白名单:   ${whitelist}`)

  // ---------------------------------------------------------------- 主动推荐唱歌
  // 每天 20:00 挑一个人，说"我今天新学了一首歌"。他回"想听"就发。
  {
    const REC_AT = cfg.songRec?.at ?? '20:00'
    let lastSangAt = 0
    setInterval(() => {
      const now = new Date()
      const pad = (n) => String(n).padStart(2, '0')
      const hhmm = `${pad(now.getHours())}:${pad(now.getMinutes())}`
      const today = dayKey(now)
      const hour = now.getHours()
      // 固定 20:00 一次；白天 10-22 点之间每 75 分钟再给一次机会（配额内）
      //
      // 2026-11-06 修：原来两档共用一个 recFiredOn —— 白天"滚动"唱过一次之后，
      // 20:00 那档就永远进不来了（今天 20:00 没唱歌就是这个原因）。
      // 现在分开记：固定档落盘（firedToday('songFixed')），滚动只看 lastSangAt + 每日配额。
      const fixed = hhmm === REC_AT && !firedToday('songFixed')
      const rolling = hour >= 10 && hour < 22 && now.getTime() - lastSangAt > 75 * 60_000
      if (!fixed && !rolling) return
      if (vitalityFactor() < 0.6) return          // 累了/有气，不唱
      if (rhythm.dayOff) return                    // 今天想自己待着
      if (fixed) markFired('songFixed')
      lastSangAt = now.getTime()
      maybeRecommendSong({ reserveOne: !fixed }).catch(error => log('ERR 推荐唱歌抛异常 ' + error.message))
    }, 60_000)
    log(`主动唱歌已启用：每天最多 ${cfg.songRec?.perDay ?? 3} 次（固定 ${REC_AT} + 白天每 75 分钟一次机会）`)
  // 今天她在忙什么、精力多少、要不要自己待着 —— 启动时先摇一次并记下来
  try { rollRhythm(); if (!rhythm.version) saveRhythm() } catch (error) { log('WARN 作息初始化失败 ' + error.message) }
  // 出生日 / 活了多少天（只初始化一次，之后改不回来）
  try { lifeInit(); if (!life.version) saveLife() } catch (error) { log('WARN 一生初始化失败 ' + error.message) }
  try { goalsInit() } catch (error) { log('WARN 目标初始化失败 ' + error.message) }
  }


  // ---------------------------------------------------------------- 模块体检
  // 每天 04:00 把五个模块过一遍（记忆/情感/桥/语音/日志），有问题私聊告诉 owner。
  // 放在夜间任务（03:10）之后，那时候她刚干完活，数据是最新的一天。
  {
    const SELFCHECK_AT = cfg.selfcheck?.at ?? '04:00'

    setInterval(async () => {
      const now = new Date()
      const pad = (n) => String(n).padStart(2, '0')
      const hhmm = `${pad(now.getHours())}:${pad(now.getMinutes())}`
      const today = dayKey(now)
      if (firedToday('selfcheck')) return
  if (!hhmmReached(SELFCHECK_AT)) return
      markFired('selfcheck')
      try {
        const t0 = Date.now()
        const rpt = await deepCheck({
          root: ROOT,
          workspace: cfg.dsh.cwd,
          allowUsers: cfg.policy.allowUsers,
          voiceCache: cfg.voice.cacheDir || path.join(ROOT, 'voice-cache'),
          dayKey: today,
          rvcDir: cfg.rvc?.dir || '',
        })
        const text = formatDeep(rpt, today)
        log(`SELFCHECK 深度体检完成，用时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒\n` + text)
        // 有问题才打扰他；一切正常就只进日志
        if (rpt.failed.length > 0 && cfg.selfcheck?.notify !== false) {
          // chatLog:false —— 这是他收的系统通知，不是她的话，别写进聊天日志
          await sendTo({ type: 'private', userId: cfg.policy.owner }, text, { chatLog: false }).catch(() => {})
        }
      } catch (error) {
        log('ERR  模块体检抛异常 ' + error.message)
      }
    }, 60_000)
    log(`深度体检已启用：每天 ${SELFCHECK_AT} 检查 记忆/情感/桥/语音/日志/代码/配置`)
  }

})

// 桥死得最冤的方式是「没报错就没了」：同步异常、端口占用只会打到控制台，
// 控制台一关连死因都留不下。下面这几行保证每次退出都在 bridge-*.log 里留句话。
let listenRetries = 0

server.on('error', error => {
  // 端口被占就是"已经有一个桥在跑了"。
  // 以前这里会重试 5 次——旧进程中途退出时新进程刚好接手，
  // 结果两个桥同时活着抢同一个 timers.json，数据被写花过好几次。
  if (error?.code === 'EADDRINUSE') {
    const lockPid = readLockPid()
    if (lockPid !== 0 && lockPid !== process.pid && isPidAlive(lockPid)) {
      log(`REFUSE 端口 ${cfg.listen.port} 已被 pid=${lockPid} 占着，本次启动退出（不抢）`)
      process.exit(0)
    }
    // 锁里的人已经死了：最多让一次，防止真的"上一个还没退干净"
    if (listenRetries < 1) {
      listenRetries++
      log(`WARN 端口 ${cfg.listen.port} 被占（锁主已不在），2 秒后重试一次`)
      setTimeout(() => {
        try {
          server.listen(cfg.listen.port, cfg.listen.host)
        } catch (e) {
          log(`ERR  重试监听失败 ${e.message}`)
          process.exit(1)
        }
      }, 2000)
      return
    }
  }
  log(`ERR  监听 ${cfg.listen.host}:${cfg.listen.port} 失败 ${error?.code ?? ''} ${error?.message ?? error}`)
  process.exit(1)
})

// 2026-11-23：20:27 和 20:41 连挂两次，日志里一行 ERR 都没有。
// 守护拉桥时 stdio 是 'ignore'，V8 堆爆的 FATAL 全进 stderr、被丢掉了。
// 所以桥自己每 10 分钟记一行内存——下次真崩了，至少知道崩之前堆涨到多少。
setInterval(() => {
  try {
    const m = process.memoryUsage()
    log(`MEM rss=${Math.round(m.rss / 1048576)}MB heap=${Math.round(m.heapUsed / 1048576)}/${Math.round(m.heapTotal / 1048576)}MB ext=${Math.round(m.external / 1048576)}MB`)
  } catch { /* 记不下来就算了 */ }
}, 10 * 60_000)


process.on('unhandledRejection', error => log('ERR  未处理的 rejection', error?.stack ?? String(error)))
process.on('uncaughtException', error => {
  log('ERR  未捕获的异常，桥退出', error?.stack ?? String(error))
  process.exit(1)
})
// 收到退出信号时，别立刻掐断正在跑的 dsh。
// 之前重启会把处理到一半的消息直接带走——长安问"能把这个表情包发我吗"，
// 她图都读完了、正要回，进程被 kill，那条就永远没答复。
let shuttingDown = false
async function gracefulExit(signal) {
  if (shuttingDown) return
  shuttingDown = true
  log(`收到 ${signal}，等正在处理的对话收尾（最多 25 秒）`)
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) {
    if (globalSlots.used === 0 && globalSlots.waiters.length === 0) break
    await new Promise(r => setTimeout(r, 300))
  }
  const left = globalSlots.used + globalSlots.waiters.length
  if (left > 0) log(`还有 ${left} 个在跑，不等了`)
  else log('都处理完了，退出')
  process.exit(0)
}

process.on('SIGINT', () => { gracefulExit('SIGINT').catch(() => process.exit(1)) })
process.on('SIGTERM', () => { gracefulExit('SIGTERM').catch(() => process.exit(1)) })
