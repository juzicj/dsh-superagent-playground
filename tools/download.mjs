// 用 node 的 fetch 下文件，绕开 PowerShell 那套 TLS 老毛病
import fs from 'node:fs'
import path from 'node:path'

const [url, out] = process.argv.slice(2)
if (!url || !out) {
  console.error('用法: node download.mjs <url> <输出路径>')
  process.exit(2)
}

fs.mkdirSync(path.dirname(out), { recursive: true })
console.log(`下载 ${url}`)
const started = Date.now()
const res = await fetch(url, { redirect: 'follow' })
if (!res.ok) {
  console.error(`HTTP ${res.status} ${res.statusText}`)
  process.exit(1)
}
const total = Number(res.headers.get('content-length') ?? 0)
const chunks = []
let got = 0
let lastPct = -1
for await (const chunk of res.body) {
  chunks.push(chunk)
  got += chunk.length
  if (total > 0) {
    const pct = Math.floor((got / total) * 100)
    if (pct !== lastPct && pct % 10 === 0) {
      lastPct = pct
      console.log(`  ${pct}%  ${(got / 1048576).toFixed(1)}/${(total / 1048576).toFixed(1)} MB`)
    }
  }
}
const buffer = Buffer.concat(chunks)
fs.writeFileSync(out, buffer)
console.log(`完成 ${(buffer.length / 1048576).toFixed(1)} MB，用时 ${Math.round((Date.now() - started) / 1000)}s -> ${out}`)
