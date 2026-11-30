// 本机落地：没有 config.json 才从模板复制，绝不覆盖已有文件，并列出还要填的 QQ 号和密钥。
// 用法：在项目根目录执行  node tools/setup.mjs
import fs from 'node:fs'
import path from 'node:path'
import { rootFromModule } from '../lib/project-paths.mjs'

const ROOT = rootFromModule(import.meta.url, 1)
const EXAMPLE = path.join(ROOT, 'config.example.json')
const DEST = path.join(ROOT, 'config.json')

const PLACEHOLDER_QQ = /^(?:10000000\d{2}|3000000001)$/
const PLACEHOLDER_TEXT = /YOUR_[A-Z0-9_]+/i

function loadJson(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  return JSON.parse(raw)
}

function walk(value, prefix, out) {
  if (value == null) return
  if (Array.isArray(value)) {
    value.forEach((item, i) => walk(item, `${prefix}[${i}]`, out))
    return
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      walk(v, prefix ? `${prefix}.${k}` : k, out)
    }
    return
  }
  if (typeof value === 'string') {
    if (PLACEHOLDER_QQ.test(value) || PLACEHOLDER_TEXT.test(value)) {
      out.push({ path: prefix, value })
    }
  }
}

function optionalEmpties(cfg, out) {
  const token = cfg.onebot?.token
  if (token === '' || token == null) {
    out.push({ path: 'onebot.token', value: '', note: '可选：仅在 NapCat 启用了 token 时填写' })
  }
}

function main() {
  if (!fs.existsSync(EXAMPLE)) {
    console.error(`找不到模板：${EXAMPLE}`)
    process.exit(1)
  }
  let created = false
  if (fs.existsSync(DEST)) {
    console.log(`已有 ${path.relative(ROOT, DEST) || 'config.json'}，不会覆盖。`)
  } else {
    const text = fs.readFileSync(EXAMPLE, 'utf8').replace(/^\uFEFF/, '')
    fs.writeFileSync(DEST, text, { encoding: 'utf8', flag: 'wx' })
    created = true
    console.log(`已从 config.example.json 复制为 config.json（UTF-8 无 BOM）。`)
  }

  const cfg = loadJson(DEST)
  const found = []
  walk(cfg, '', found)
  optionalEmpties(cfg, found)

  const qq = found.filter(x => PLACEHOLDER_QQ.test(String(x.value)))
  const secrets = found.filter(x => PLACEHOLDER_TEXT.test(String(x.value)))
  const optional = found.filter(x => x.note)

  console.log('')
  console.log('还要填写：')
  if (qq.length) {
    console.log('  QQ 号（模板占位符，请改成真实号码）：')
    for (const item of qq) console.log(`    - ${item.path} = ${item.value}`)
  } else {
    console.log('  QQ 号：配置里没有检测到模板占位符。')
  }
  if (secrets.length) {
    console.log('  密钥 / 账号占位符：')
    for (const item of secrets) console.log(`    - ${item.path}`)
  } else {
    console.log('  密钥占位符：没有检测到 YOUR_* 占位符。')
  }
  for (const item of optional) {
    console.log(`  - ${item.path}（${item.note}）`)
  }
  console.log('  DeepSeek API Key：按你使用的通道配置（directApi / dsh 凭证），不要写进仓库。')
  console.log('')
  console.log('路径约定：相对路径按项目根目录解析，绝对路径仍可用。python 默认走 PATH。')
  console.log('不要提交 config.json。改完配置后需要重启桥才会生效。')
  process.exitCode = 0
  return created
}

main()
