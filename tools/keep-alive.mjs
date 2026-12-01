// 大肥鱼守护 v3：桥/NapCat 掉了自动拉起，并且自己会报警。
//
// v2 的毛病（2026-11-05 09:37 那次掉线暴露的）：
//   ① 杀掉 QQ 重启后只等 20 秒就判"没救回来"——QQ 冷启动要 30~60 秒，根本没等到
//   ② 判断"要不要停手"看的是 qrcode.png 新不新，而不是 3000 端口起没起来
//   ③ 连续 3 次失败就永久停手，之后再没人管（那次卡了两个半小时）
//   ④ taskkill 只杀 QQ 主进程，多进程残骸可能留着，新实例起不来
//
// v3 改法：
//   - 重启后最多等 6 分钟，按 "3000 端口 + get_login_info 能返回" 判活，不看二维码文件
//   - 杀进程用完整路径 + 杀完轮询确认全退干净（退不掉就按 PID 强杀）
//   - 永远不永久停手：失败后退避重试（5 → 10 → 15… 封顶 30 分钟）
//   - 连续 3 次失败才发邮件提醒"可能真要扫码了"，但仍然继续重试
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import http from 'node:http'
import { spawn, execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { resolveFromRoot } from '../lib/project-paths.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let NAPCAT = ''
const LOG = ROOT + '/logs/keepalive.log'
const PID = ROOT + '/state/keepalive.pid'
const NODE = process.execPath
const PY = process.env.QQBOT_PYTHON || process.env.PYTHON || 'python'
const MAIL = ROOT + '/tools/mail.py'
// 2026-11-06：授权码不再硬编码，也不再放进命令行（argv 会被 tasklist 看到）。
// 从 config.json 的 mail 段读，用环境变量传给 mail.py。
let MAIL_CFG = { auth: '', to: '', user: '' }
// 快速登录必须带 QQ 号；不带就是"新登录"，每次都要扫码
let UIN = process.env.QQBOT_UIN || ''
try {
  const cfgRaw = JSON.parse(fs.readFileSync(ROOT + '/config.json', 'utf8').replace(/^\uFEFF/, ''))
  if (cfgRaw?.mail) {
    MAIL_CFG = {
      auth: String(cfgRaw.mail.auth ?? ''),
      to: String(cfgRaw.mail.to ?? MAIL_CFG.to),
      user: String(cfgRaw.mail.user ?? MAIL_CFG.user),
    }
  }
  const selfIds = cfgRaw?.onebot?.selfIds
  if (!UIN && Array.isArray(selfIds) && selfIds[0]) UIN = String(selfIds[0])
  else if (!UIN && selfIds) UIN = String(selfIds)
  NAPCAT = resolveFromRoot(ROOT, cfgRaw?.watchdog?.napcatDir || '')
} catch { /* 读不到配置时，报警邮件会失败，快速登录也不可用（首次需扫码） */ }
if (!NAPCAT) {
  const fallback = path.join(ROOT, 'napcat')
  if (fs.existsSync(fallback)) NAPCAT = fallback
}

const TO = MAIL_CFG.to
const AUTH = MAIL_CFG.auth
// 重启后最长等多久（毫秒）。QQ 冷启动实测 30~60 秒，留一倍余量
const HEAL_WAIT_MS = 360_000
// 杀进程后等它真退干净的时限
const KILL_WAIT_MS = 15_000
// 2026-11-08：8 秒提到 12 秒，并且第一次失败不再动手。
// 今天 6 次自愈里有 4 次是「一次 8 秒探测超时就杀掉整个 QQ/NapCat」——
// 这台机器只剩 0.3GB 空闲内存，NapCat 偶尔十几秒不回话，一杀反而变成真断线。
const PROBE_TIMEOUT_MS = 12_000
const HEAL_AFTER_FAILS = 3   // 连续失败 3 轮（约 90 秒）才清进程重登
const TASKKILL = 'C:\\Windows\\System32\\taskkill.exe'
const TASKLIST = 'C:\\Windows\\System32\\tasklist.exe'

let lastFastRelogin = 0
let healFails = 0          // 连续自愈失败次数
let healNextAt = 0         // 下一次允许自愈的时间（退避用）
let scanWaitLogged = false // 2026-11-23：已经在等扫码，别重复刷日志

/**
 * NapCat 回退到「扫码登录」时，qrcode.png 会持续刷新（每 2 秒一张）。
 * 2026-11-23 事故：10:43 断线后连杀 5 次 QQ，每次都换一张新码，
 * 机主来不及扫 → 断了 94 分钟。**这时候杀进程只会让码作废。**
 * 判定方式：qrcode.png 在 2 分钟内更新过 = 它正在等人扫。
 */
const QR_ROOTS = [
  NAPCAT ? path.join(NAPCAT, 'versions') : '',
  path.join(ROOT, 'napcat', 'shell', 'versions'),
].filter(Boolean)
function qrFreshMs() {
  let newest = 0
  for (const root of QR_ROOTS) {
    if (!fs.existsSync(root)) continue
    let dirs = []
    try { dirs = fs.readdirSync(root) } catch { continue }
    for (const d of dirs) {
      const p = root + '/' + d + '/resources/app/napcat/cache/qrcode.png'
      try {
        const st = fs.statSync(p)
        if (st.size < 500) continue
        if (st.mtimeMs > newest) newest = st.mtimeMs
      } catch { /* 没有就跳过 */ }
    }
  }
  return newest === 0 ? Infinity : Date.now() - newest
}

function log(msg) {
  const t = new Date().toLocaleString('zh-CN', { hour12: false })
  try { fs.appendFileSync(LOG, '[' + t + '] ' + msg + '\n', 'utf8') } catch {}
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

function lanIp() {
  const nets = os.networkInterfaces()
  for (const name of Object.keys(nets)) {
    for (const n of nets[name] ?? []) {
      if (n.family === 'IPv4' && !n.internal && !n.address.startsWith('169.254.')) return n.address
    }
  }
  return '127.0.0.1'
}

function portOpen(port, timeoutMs = 1500) {
  return new Promise(resolve => {
    const s = new net.Socket()
    let done = false
    const finish = ok => { if (!done) { done = true; try { s.destroy() } catch {}; resolve(ok) } }
    s.setTimeout(timeoutMs)
    s.once('connect', () => finish(true))
    s.once('timeout', () => finish(false))
    s.once('error', () => finish(false))
    s.connect(port, '127.0.0.1')
  })
}

// OneBot 是不是**真活着**，而不是"端口开着"。
// 2026-11-04 23:59 就是端口通、API 全超时（NapCat 假死），只探端口会一直判定健康。
// 2026-11-05 09:37 又一次同样症状。
// v3：超时从 3 秒提到 8 秒（CPU 满载时 NapCat 回得慢），并且真正解析 JSON。
function onebotOk() {
  return new Promise(resolve => {
    let done = false
    const finish = ok => { if (!done) { done = true; resolve(ok) } }
    const req = http.get({ host: '127.0.0.1', port: 3000, path: '/get_login_info', timeout: PROBE_TIMEOUT_MS }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { if (body.length < 8192) body += chunk })
      res.on('end', () => {
        try {
          const j = JSON.parse(body)
          finish(res.statusCode === 200 && (j.retcode === 0 || j.retcode === undefined))
        } catch {
          // 不是 JSON：退回老判断，但只认明确的 ok
          finish(res.statusCode === 200 && /"status"\s*:\s*"ok"/.test(body))
        }
      })
      res.on('error', () => finish(false))
    })
    req.on('timeout', () => { try { req.destroy() } catch {}; finish(false) })
    req.on('error', () => finish(false))
  })
}

/**
 * 列出某个 exe 的 PID（tasklist 走完整路径，不依赖 PATH）。
 * 返回 null = **不知道**（tasklist 自己超时/起不来）。
 * 2026-11-08：以前失败也返回 []，于是「查进程超时」会被当成「QQ 没了」→ 再拉一个 QQ 登录同一个号
 * → 服务器踢掉前一个 → OneBot 接口死 → 又触发自愈。查不清的时候宁可当它还活着。
 */
function pidsOf(imageName) {
  try {
    const out = execSync(`${TASKLIST} /FI "IMAGENAME eq ${imageName}" /FO CSV /NH`, {
      encoding: 'utf8', windowsHide: true, timeout: 8000,
    })
    const pids = []
    for (const line of String(out).split('\n')) {
      const m = line.match(new RegExp(`^"${imageName}","(\\d+)"`, 'i'))
      if (m) pids.push(Number(m[1]))
    }
    return pids
  } catch (e) {
    // tasklist 没匹配到会以 1 退出，那是「确实没有进程」
    if (e?.status === 1) return []
    return null
  }
}

/** QQ/NapCat 的进程数。null = 查不出来（不是零）。 */
function qqCount() {
  const qq = pidsOf('QQ.exe')
  const boot = pidsOf('NapCatWinBootMain.exe')
  if (qq === null || boot === null) return null
  return qq.length + boot.length
}

function qqAlive() {
  const n = qqCount()
  return n === null ? true : n > 0
}

/** 杀掉 QQ / NapCat 的所有进程，并等到真的退干净。返回是否清空。 */
async function killAllQq() {
  for (const image of ['QQ.exe', 'NapCatWinBootMain.exe']) {
    try { execSync(`${TASKKILL} /F /T /IM ${image}`, { windowsHide: true, timeout: 20_000 }) } catch {}
  }
  const deadline = Date.now() + KILL_WAIT_MS
  while (Date.now() < deadline) {
    const left = qqCount()
    if (left === 0) return true
    await sleep(1000)
  }
  // 还剩：按 PID 强杀（查不出来的就跳过，别拿 null 当列表用）
  const leftovers = [...(pidsOf('QQ.exe') ?? []), ...(pidsOf('NapCatWinBootMain.exe') ?? [])]
  for (const pid of leftovers) {
    try { execSync(`${TASKKILL} /F /PID ${pid}`, { windowsHide: true, timeout: 10_000 }) } catch {}
  }
  await sleep(1500)
  const left = qqCount()
  if (left === null) { log('HEAL 警告：查进程超时，没法确认是否清干净'); return false }
  if (left > 0) log(`HEAL 警告：还有 ${left} 个进程没杀掉`)
  return left === 0
}

/**
 * 拉起 NapCat（快速登录）。
 * 2026-11-08：以前 stdout/stderr 全丢（stdio: 'ignore'），掉线了根本查不到 NapCat 说没说原因。
 * 现在落到 logs/napcat-shell.log。
 */
const NAPCAT_OUT = ROOT + '/logs/napcat-shell.log'
function spawnNapcat(tag) {
  if (!NAPCAT) {
    log(tag + '（未配置 watchdog.napcatDir，也没有项目根下的 napcat/，跳过）')
    return
  }
  let fd = 'ignore'
  try { fd = fs.openSync(NAPCAT_OUT, 'a') } catch {}
  try {
    const child = spawn(NAPCAT + '/NapCatWinBootMain.exe', [UIN], {
      cwd: NAPCAT, detached: true, stdio: ['ignore', fd, fd], windowsHide: true,
    })
    // 2026-11-14：spawn 的失败是异步 'error' 事件，原来那个 try/catch 抓不到，
    // 启动失败时日志里只有一句"拉起 NapCat"，看着像成功了。
    child.on('error', e => log(tag + '（启动失败：' + e.message + '）'))
    child.unref()
    log(tag + '（pid=' + child.pid + '）')
  } catch (e) {
    log(tag + '（启动失败：' + e.message + '）')
  } finally {
    if (typeof fd === 'number') { try { fs.closeSync(fd) } catch {} }
  }
}

/** 轮询 OneBot 直到可用或超时。 */async function waitOnebot(maxMs) {
  const deadline = Date.now() + maxMs
  let tries = 0
  while (Date.now() < deadline) {
    tries++
    if (await onebotOk()) return { ok: true, waitedMs: maxMs - (deadline - Date.now()), tries }
    await sleep(3000)
  }
  return { ok: false, waitedMs: maxMs, tries }
}

let qrMailAt = 0
function sendQrMail(reason) {
  if (Date.now() - qrMailAt < 30 * 60_000) return
  qrMailAt = Date.now()
  const link = 'http://' + lanIp() + ':8899/'
  const body = '守护发现 OneBot 没了：' + reason + '\n\n'
    + '手机连同一个 WiFi，打开这个地址能看到实时二维码（每 2 秒刷新）：\n'
    + link + '\n\n'
    + '或者直接在这台电脑上打开同一个地址，看着屏幕扫。'
  try {
    // 命令行只传主题和正文；账号授权码走环境变量
    const p = spawn(PY, [MAIL, '--subject=大肥鱼掉线了-守护报警', '--body=' + body], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, QQ_MAIL_AUTH: AUTH, QQ_MAIL_TO: TO, QQ_MAIL_USER: MAIL_CFG.user },
    })
    // 2026-11-14：原来 spawn 完立刻打"已发报警邮件"，根本不看结果。
    // 掉线时最需要可信的就是这句，改成按真实退出码记。
    p.on('error', e => log('发邮件失败（' + reason + '）：' + e.message))
    p.on('exit', code => log(code === 0
      ? '报警邮件已发出（' + reason + '）'
      : '报警邮件发送失败，退出码 ' + code + '（' + reason + '）'))
    p.unref()
    log('正在发报警邮件（' + reason + '）')
  } catch (e) { log('发邮件失败 ' + e.message) }
}

// 单实例。
//
// 2026-11-06 改：原来"读 pid 文件 → kill(pid,0) 探活 → 写自己"是**有竞态的**——
// 两个实例同时启动时，双方都读到空/旧 pid，于是都活了下来，两个守护各拉一个桥，
// 越杀越多（00:36 那一幕）。
//
// 现在用**排他创建**做锁：O_EXCL 在 NTFS 上是原子的，只有一个能建成功。
// 锁里放着持有者的 pid；持有者死了就删锁重试。
const LOCK = ROOT + '/state/keepalive.lock'
// 新落地时可能还没有 logs/、state/。不先建目录的话，写锁失败会静默 exit 0，看起来像守护没拉起。
for (const dir of [ROOT + '/logs', ROOT + '/state']) {
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
}


function holderAlive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch (e) {
    // 2026-11-07：EPERM = 进程存在但没权限（沙箱），不能当成死了
    return e?.code === 'EPERM'
  }
}

function acquireLock() {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(LOCK, 'wx')     // 原子：文件已存在就抛错
      fs.writeSync(fd, String(process.pid))
      fs.closeSync(fd)
      return true
    } catch {
      let holder = 0
      try { holder = Number(fs.readFileSync(LOCK, 'utf8')) } catch {}
      if (holderAlive(holder) && holder !== process.pid) return false
      // 持有者没了（或锁是空的）→ 删掉重试
      try { fs.unlinkSync(LOCK) } catch {}
    }
  }
  return false
}

if (!acquireLock()) {
  // 重复启动：静默退出（退出码 0）—— 这条约定别改
  process.exit(0)
}
process.on('exit', () => { try { fs.unlinkSync(LOCK) } catch {} })
for (const sig of ['SIGINT', 'SIGTERM']) {
  try { process.on(sig, () => { try { fs.unlinkSync(LOCK) } catch {}; process.exit(0) }) } catch {}
}
// 兼容：老脚本还在读 pid 文件
try { fs.writeFileSync(PID, String(process.pid)) } catch {}

log('守护 v3 启动 pid=' + process.pid + '，间隔 30 秒（重启后等 6 分钟再判定）')

let lastBeat = ''
let downSince = 0      // 只管"上次报警之后过了多久"这个闸门，发完邮件就重置
// 2026-11-26：以前 downSince 干两份活——既当报警闸门又当断线起点。每发一封
// 「已经断了 10 分钟」的邮件就把它清零，于是同一个数字永远报 10 分钟，
// 恢复时也只会说「断了约 7 分钟」（11-26 那次实际断了 65 分钟）。
// 现在起点单独放 downStartedAt，谁都不许动它，只有真恢复才清。
let downStartedAt = 0
let probeFails = 0     // 连续探测失败轮数：够 HEAL_AFTER_FAILS 才动手

/**
 * 一轮检查。这里的 return 只结束这一轮，下一轮的调度由 tick 负责。
 * 2026-11-04 19:06：原来是写在 tick 的 try 里，一次「快速登录救回来了」→ return → 整个循环当场死掉，
 * 之后桥在 23:23 挂了没人管，4 个半小时无声无息。别再把这层 try 拆回去。
 */
async function once() {
  const bridgeUp = await portOpen(15500)
  // 2026-11-07：有人正在手动重启（restarting.lock）就别跟着抢，否则会同时拉起两个桥。
  let restarting = false
  try {
    const lock = ROOT + '/state/restarting.lock'
    if (fs.existsSync(lock) && Date.now() - fs.statSync(lock).mtimeMs < 120_000) restarting = true
  } catch {}
  if (!bridgeUp && restarting) {
    log('桥没在听，但有人正在重启，这一轮不动手')
  } else if (!bridgeUp) {
    log('桥没在听，拉起')
    // 2026-11-23：原来 stdio:'ignore'——桥如果是被 V8 堆爆/原生崩溃带走的，
    // Node 的 FATAL 信息全进 stderr，被丢进虚空，日志里只剩"桥没在听"。
    // 今天 20:27 和 20:41 连挂两次，一行证据都没有，就是这个原因。
    // 现在把 stderr 落盘到 logs/bridge-stderr.log，下次崩了能看到真话。
    let errFd = -1
    try { errFd = fs.openSync(ROOT + '/logs/bridge-stderr.log', 'a') } catch { errFd = -1 }
    const bridgeChild = spawn(NODE, [ROOT + '/bridge.mjs'], {
      cwd: ROOT,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'ignore', errFd >= 0 ? errFd : 'ignore'],
    })
    if (errFd >= 0) { try { fs.closeSync(errFd) } catch { /* 子进程已经拿到句柄 */ } }
    // 2026-11-14：spawn 失败是异步 'error'，不挂就永远看不见（桥起不来还以为拉起来了）
    bridgeChild.on('error', e => log('ERR 桥启动失败：' + e.message))
    log('桥进程已拉起 pid=' + bridgeChild.pid)
    bridgeChild.unref()
    await sleep(8000)
  }

  // QQ 进程完全没了：直接带号拉起（这条路径通常很快）
  if (!qqAlive()) {
    spawnNapcat('QQ 没了，带号快速登录拉起 NapCat')
    await sleep(15000)
  }

  // 真调一次 API：端口通不等于服务活（NapCat 会假死）
  const onebotUp = await onebotOk()
  if (onebotUp) {
    if (downStartedAt !== 0) log('OneBot 恢复（断了约 ' + Math.round((Date.now() - downStartedAt) / 60_000) + ' 分钟）')
    downStartedAt = 0
    downSince = 0
    probeFails = 0
    healFails = 0
    healNextAt = 0
    scanWaitLogged = false
  } else {
    probeFails++
    const nowMs = Date.now()
    if (downStartedAt === 0) downStartedAt = nowMs
    if (downSince === 0) downSince = nowMs
    const downMin = Math.round((nowMs - downStartedAt) / 60_000)   // 这次断线累计多久
    // 前两轮只记不动手：NapCat 偶尔十几秒不回话，杀整个 QQ 才是真断线
    if (probeFails < HEAL_AFTER_FAILS) {
      log(`探测失败 ${probeFails}/${HEAL_AFTER_FAILS}（先不动手，下一轮再确认）`)
    }

    // 只要 QQ 进程活着，就是"接口不通/掉登录"，唯一有效的办法是清干净重登。
    // v3：不再因为连续失败就永久停手，改成退避重试。
    // 2026-11-08：连续失败 HEAL_AFTER_FAILS 轮（约 90 秒）才清进程，单次超时不再动手。
    //
    // 2026-11-23：但如果它正在等扫码（qrcode.png 刚刷新过），**别杀**——
    // 杀了只是换一张新码，机主永远扫不上，今天就是这么断了 94 分钟。
    const qrAge = qrFreshMs()
    const waitingScan = qrAge < 120_000
    if (waitingScan) {
      if (!scanWaitLogged) {
        scanWaitLogged = true
        log(`HEAL 暂停：NapCat 正在等扫码（二维码 ${Math.round(qrAge / 1000)} 秒前刷新过），不杀进程——杀了码就作废，等人扫`)
      }
    } else if (scanWaitLogged) {
      scanWaitLogged = false
      log('HEAL 恢复自愈：二维码不再刷新，判定不是在等扫码')
    }

    if (!waitingScan && probeFails >= HEAL_AFTER_FAILS && qqAlive() && nowMs >= healNextAt && nowMs - lastFastRelogin > 60_000) {
      lastFastRelogin = nowMs
      log(`HEAL 第 ${healFails + 1} 次自愈：清进程 → 带号重启 → 最多等 6 分钟（已断 ${downMin} 分钟）`)
      const cleaned = await killAllQq()
      if (!cleaned) log('HEAL 进程没清干净，仍然尝试启动（可能失败）')
      await sleep(3000)

      spawnNapcat('HEAL 拉起 NapCat（快速登录 ' + UIN + '）')

      const res = await waitOnebot(HEAL_WAIT_MS)
      if (res.ok) {
        log(`HEAL 自愈成功（等了 ${Math.round(res.waitedMs / 1000)} 秒，轮询 ${res.tries} 次）`)
        fastFailsReset()
        downStartedAt = 0
        downSince = 0
        probeFails = 0
        healNextAt = 0
        return
      }
      healFails++
      const backoffMin = Math.min(30, 5 * healFails)
      healNextAt = Date.now() + backoffMin * 60_000
      log(`HEAL 没起来：等了 6 分钟 3000 仍未就绪（连续第 ${healFails} 次），${backoffMin} 分钟后再试——不会永久停手`)
      if (healFails === 3) {
        sendQrMail('连续 3 次自愈失败，可能确实需要扫码')
        log('HEAL 连续 3 次失败，已发邮件提醒；仍会继续每 30 分钟重试')
      }
    }

    // 每 10 分钟报一次（downSince 是闸门），但报出来的数字是这次断线累计多久
    if (nowMs - downSince >= 10 * 60_000) {
      sendQrMail('已经断了 ' + downMin + ' 分钟')
      downSince = Date.now()
    }
  }

  const now = new Date()
  const half = now.toISOString().slice(0, 13) + '_' + Math.floor(now.getMinutes() / 30)
  if (half !== lastBeat) {
    lastBeat = half
    log('心跳 桥=' + (bridgeUp ? '在' : '掉') + ' OneBot=' + (onebotUp ? '在' : '掉')
      + (onebotUp ? '' : '（自愈已失败 ' + healFails + ' 次）'))
  }
}

// 兼容：老代码里用 fastFails 计数，v3 用 healFails；这里留个空实现避免漏改
function fastFailsReset() { healFails = 0 }

async function tick() {
  try {
    await once()
  } catch (e) {
    log('循环异常 ' + e.message)
  }
  setTimeout(tick, 30_000)
}

tick()
