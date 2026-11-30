// lib/log.mjs —— 日志模块
// 职责：桥的运行日志（console + 按天落盘）+ 日期键。
import fs from 'node:fs'
import path from 'node:path'

let LOG_DIR = ''

export function initLog({ logDir }) {
  LOG_DIR = logDir
}

// ---------------------------------------------------------------- 日志

export function log(...args) {
  const now = new Date()
  const line = `[${now.toISOString()}] ${args.join(' ')}`
  console.log(line)
  // 文件名必须用本地日期。以前这里是 toISOString().slice(0,10)，那是 UTC：
  // 北京时间凌晨 0~8 点会被算成"昨天"，日志全写进上一天的文件，
  // 体检按今天找日志就找不到，还会误报"跨零点没切文件"。
  const day = dayKey(now)
  try {
    fs.appendFileSync(path.join(LOG_DIR, `bridge-${day}.log`), line + '\n')
  } catch {
    // 日志写不进去不该把桥带崩
  }
}

export function dayKey(date = new Date()) {
  const pad = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}
