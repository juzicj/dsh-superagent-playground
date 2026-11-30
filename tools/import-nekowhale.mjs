// 把「大肥鱼」官方表情包导入 workspace\表情\
//   node tools\import-nekowhale.mjs [--per-emotion 2] [--all]
//
// 来源：kiriyuki.com 的公开表情包知识库（dsh-nekowhale-stickers）
// 版权：CC BY-NC 4.0，作者 B站「可以叫我云大人」/ kiriyuki.com，仅自用别拿去卖
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)
const OUT = path.join(ROOT, 'workspace', '表情')
const SITE = 'https://kiriyuki.com'
const PACK = '大肥鱼'

const perEmotion = (() => {
  const i = process.argv.indexOf('--per-emotion')
  return i > 0 ? Number(process.argv[i + 1]) || 2 : 2
})()
const takeAll = process.argv.includes('--all')

fs.mkdirSync(OUT, { recursive: true })

const meta = await (await fetch(`${SITE}/meme/kit/nekowhale.json`)).json()
const all = meta.stickers.filter(item => item.id.startsWith(`${PACK}/`))

// 按情绪分组，每组挑前几张（名字短的优先，别都是长句）
const byEmotion = new Map()
for (const item of all) {
  const emotion = item.emotion || '其他'
  if (!byEmotion.has(emotion)) byEmotion.set(emotion, [])
  byEmotion.get(emotion).push(item)
}
const picked = []
for (const [emotion, items] of byEmotion) {
  items.sort((a, b) => a.id.length - b.id.length)
  picked.push(...(takeAll ? items : items.slice(0, perEmotion)))
}

let saved = 0
let skipped = 0
for (const item of picked) {
  const stem = item.id.slice(PACK.length + 1)               // 10N01_猫猫搓手
  const code = stem.split('_')[0]
  const name = stem.slice(code.length + 1) || stem
  const safeName = `${item.emotion || '其他'}·${name}`.replace(/[\\/:*?"<>|]/g, '_')
  const target = path.join(OUT, `${safeName}.gif`)
  if (fs.existsSync(target)) { skipped++; continue }
  const url = `${SITE}/media/gif/${encodeURIComponent(PACK)}/${encodeURIComponent(stem)}.gif${item.hash ? `?h=${item.hash}` : ''}`
  try {
    const res = await fetch(url, { headers: { 'user-agent': 'nekowhale-stickers (+local import)' } })
    if (!res.ok) { console.log(`跳过 ${name}: HTTP ${res.status}`); continue }
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length < 2000) continue
    fs.writeFileSync(target, buf)
    saved++
    console.log(`${safeName}  ${(buf.length / 1024).toFixed(0)}KB`)
  } catch (error) {
    console.log(`下载失败 ${name}: ${error.message}`)
  }
}

const notice = [
  '这些表情来自 kiriyuki.com 的「大肥鱼」表情包（作者：B站 可以叫我云大人 / kiriyuki.com）。',
  '许可：CC BY-NC 4.0 —— 只能自用，别商用、别转卖，转发请保留作者和出处链接。',
  '项目：https://github.com/Loping151/dsh-nekowhale-stickers',
].join('\n')
fs.writeFileSync(path.join(OUT, '作者与许可.txt'), `${notice}\n`, 'utf8')

console.log(`\n完成：新增 ${saved} 张，已存在 ${skipped} 张，共挑了 ${picked.length} 张（情绪 ${byEmotion.size} 种）`)
