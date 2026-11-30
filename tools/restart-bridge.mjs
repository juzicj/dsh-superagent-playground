#!/usr/bin/env node
/**
 * tools/restart-bridge.mjs —— 安全重启（2026-11-07）
 *
 * 自动修代码要落地就必须重启，而重启最容易出事：
 *   · 正在回复时硬杀 → 那条回复无声消失
 *   · 杀完没人拉起 → 她彻底没声
 *   · 起来但坏了 → 用户看到"断了"
 *
 * 这条命令把这些顺序固定死，自动化任务只许调它，不许自己 Stop-Process：
 *   1. 等 /health 的 running 归零（最多等 30 秒）
 *   2. 杀旧进程
 *   3. 等新进程（守护会拉起，最多 60 秒）
 *   4. 验 /health ok
 *   5. 失败 → 直接报错退出（退出码 1），由调用方决定回滚
 *
 * 用法：node tools/restart-bridge.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const PID_FILE = path.join(ROOT, 'state', 'bridge.pid')
const NODE = process.execPath

const sleep = ms => new Promise(r => setTimeout(r, ms))

function health() {
  return new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port: 15500, path: '/health', timeout: 3000 }, res => {
      let body = ''
      res.on('data', c => { body += c })
      res.on('end', () => { try { resolve(JSON.parse(body)) } catch { resolve(null) } })
    })
    req.on('error', () => resolve(null))
    req.on('timeout', () => { req.destroy(); resolve(null) })
    req.end()
  })
}

function readPid() {
  try { return Number(fs.readFileSync(PID_FILE, 'utf8').trim()) } catch { return 0 }
}

function alive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch (e) {
    // 2026-11-07：EPERM = 进程存在但没权限（沙箱），不能当成死了
    return e?.code === 'EPERM'
  }
}

async function main() {
  // 2026-11-07：手动静默重启和守护抢着拉起，今天出现 3 个 bridge 并存、一天重启 28 次。
  // 动手前放一把锁，守护看到就这一轮不动手。
  const LOCK = path.join(ROOT, 'state', 'restarting.lock')
  try { fs.writeFileSync(LOCK, String(Date.now())) } catch {}
  const clearLock = () => { try { fs.unlinkSync(LOCK) } catch {} }
  const oldPid = readPid()
  console.log(`旧桥 pid=${oldPid || '(无)'}`)

  // 1) 等空闲
  for (let i = 0; i < 15; i++) {
    const h = await health()
    if (!h || h.running === 0) break
    console.log(`  还有 ${h.running} 个在跑，等 2 秒…`)
    await sleep(2000)
  }

  // 2) 杀
  if (alive(oldPid)) {
    try { process.kill(oldPid, 'SIGKILL') } catch (e) { console.log('  杀进程失败：' + e.message) }
    for (let i = 0; i < 20 && alive(oldPid); i++) await sleep(500)
  }
  console.log('  旧进程已退出')

  // 3) 等守护拉起（它每 30 秒 tick 一次）
  let newPid = 0
  let h = null
  for (let i = 0; i < 40; i++) {
    await sleep(1500)
    const pid = readPid()
    if (pid && pid !== oldPid && alive(pid)) { newPid = pid }
    h = await health()
    if (h?.ok && newPid) break
  }

  // 守护没拉起就自己拉（不让桥永远死着）
  if (!h?.ok) {
    console.log('  守护没拉起，自己启动…')
    const child = spawn(NODE, [path.join(ROOT, 'bridge.mjs')], {
      cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true,
    })
    // 2026-11-14：spawn 失败是异步 'error'，不挂就永远看不见（这是"守护也死了"的兜底路径）
    child.on('error', e => console.log('  桥启动失败：' + e.message))
    child.unref()
    for (let i = 0; i < 40; i++) {
      await sleep(1500)
      const pid = readPid()
      if (pid && alive(pid)) newPid = pid
      h = await health()
      if (h?.ok) break
    }
  }

  if (h?.ok) {
    clearLock()   // 2026-11-07：成功也要清锁（原来只在失败分支清）
    console.log(`√ 重启成功 pid=${newPid || readPid()} uptime=${h.uptime}s`)
    process.exit(0)
  }
  clearLock()
  console.log('✘ 重启后 /health 不通')
  process.exit(1)
}

main().catch(e => {
  try { fs.unlinkSync(path.join(ROOT, 'state', 'restarting.lock')) } catch {}
  console.log('✘ 重启异常：' + e.message)
  process.exit(1)
})
