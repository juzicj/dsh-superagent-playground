// 手动跑一次深度体检（04:00 的定时任务之外，收尾时用）。
// 结果写 state/_deepcheck.txt——沙箱里抓不到子进程 stdout，只能落盘。
// 用法：node tools/deepcheck-now.mjs
import fs from 'node:fs'
import path from 'node:path'
import { deepCheck, formatDeep } from '../lib/deepcheck.mjs'
import { resolveFromRoot, rootFromModule } from '../lib/project-paths.mjs'

const ROOT = rootFromModule(import.meta.url, 1)
let cfg = {}
try {
  cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''))
} catch (e) {
  // 2026-11-08：配置读不出来时不要裸崩，让体检自己去报"配置"区
  console.error('config.json 读不出来：' + e.message)
}
const pad = n => String(n).padStart(2, '0')
const now = new Date()
const dayKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
const t0 = Date.now()
const rpt = await deepCheck({
  root: ROOT,
  workspace: cfg.dsh?.cwd,
  allowUsers: cfg.policy?.allowUsers ?? [],
  voiceCache: resolveFromRoot(ROOT, cfg.voice?.cacheDir || 'voice-cache'),
  dayKey,
  rvcDir: resolveFromRoot(ROOT, cfg.rvc?.dir || ''),
})
const text = formatDeep(rpt, `${dayKey} ${pad(now.getHours())}:${pad(now.getMinutes())}`)
  + '\n\n【机器可读】' + JSON.stringify({
    failed: rpt.failed,
    notes: rpt.notes,
    zones: rpt.zones.map(z => ({ name: z.name, ok: z.ok })),
  })
  + `\n用时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒\n`
fs.writeFileSync(path.join(ROOT, 'state/_deepcheck.txt'), text, 'utf8')
