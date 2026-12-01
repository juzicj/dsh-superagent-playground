// tools/voice-keeper.mjs —— 语音栈守护
//
// 两种跑法：
//   node tools/voice-keeper.mjs          常驻，每 60 秒巡检
//   node tools/voice-keeper.mjs --once   只巡检一次，全部就绪退出码 0，否则 1
//                                        （计划任务用这个，退出码才是可信的）
//
// 2026-11-15 修：原来计划任务里套了一层 cmd + powershell + start，
// 任务永远返回 0，服务其实早就没了也照样报"成功"。现在 --once 会真去验证端口。
import { spawn } from 'node:child_process'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveFromRoot, rootFromModule } from '../lib/project-paths.mjs'

const ROOT = rootFromModule(import.meta.url, 1)
const LOG = path.join(ROOT, 'logs', 'voice-keeper.log')
const LOCK = path.join(ROOT, 'state', 'voice-keeper.lock')
function readCfg() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return {}
  }
}
const _cfg = readCfg()
const PYTHON = resolveFromRoot(ROOT,
  process.env.QQBOT_PYTHON || _cfg.voice?.python || _cfg.draw?.python || 'python')
const NODE = process.execPath
// 2026-11-17：8989 要接局域网里的板子，Windows 防火墙是按"程序路径"放行的。
// dshbox 那份 node.exe 没有入站规则，板子连 8989 会被挡（code 0x76）。
// 若本机装着官方 nodejs 且文件存在，优先用它（通常已有 Public 入站放行）；
// 找不到就退回当前进程的 node / PATH，不要因为缺那个绝对路径就起不来。
const NODE_OFFICIAL = path.join(process.env.ProgramFiles || 'C:/Program Files', 'nodejs', 'node.exe')
const NODE_LAN = fs.existsSync(NODE_OFFICIAL) ? NODE_OFFICIAL : (NODE || 'node')
const ONCE = process.argv.includes('--once')

function log(line) {
  const text = `${new Date().toISOString()} ${line}\n`
  try {
    fs.appendFileSync(LOG, text, 'utf8')
  } catch {}
  if (!ONCE) process.stdout.write(text)
}

function listening(port) {
  return new Promise(resolve => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => {
      sock.destroy()
      resolve(true)
    })
    sock.on('error', () => resolve(false))
    sock.setTimeout(1500, () => {
      sock.destroy()
      resolve(false)
    })
  })
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function launch(name, cmd, args, cwd) {
  try {
    const child = spawn(cmd, args, {
      cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        // 计划任务里的 PATH 很干净，python 和 node 得自己补上
        PATH: [path.dirname(PYTHON), path.dirname(NODE), process.env.PATH || '',
          'C:\\Windows\\System32;C:\\Windows'].filter(s => s && s !== '.').join(';'),
        USERPROFILE: process.env.USERPROFILE || os.homedir(),
      },
    })
    child.on('error', error => log(`${name} 启动失败：${error.message}`))
    child.unref()
    log(`${name} 已拉起 pid=${child.pid}`)
    return true
  } catch (error) {
    log(`${name} 启动异常：${error.message}`)
    return false
  }
}

const PY_DIR = path.join(ROOT, '_esp32server', 'llm_proxy')
// 2026-11-23 修：ASR 适配层不在 llm_proxy 里，它在 asr_adapter。以前拿 PY_DIR 当 cwd，
// python 找不到 funasr_sensevoice_server.py，秒退；巡检 7 秒后报「拉起后仍缺」，
// 每晚 ASR 一挂就再也起不来（11-20、11-23 各出现过）。cwd 必须指到脚本真正所在的目录。
const ASR_DIR = path.join(ROOT, '_esp32server', 'asr_adapter')
const SERVER_DIR = path.join(ROOT, '_esp32server', 'aio',
  'xiaozhi_server-windows-amd64-v0.6.5', 'xiaozhi-server-windows-amd64')

const SERVICES = [
  { port: 8081, name: '小智管理后台',
    start: () => launch('小智管理后台', path.join(SERVER_DIR, 'xiaozhi_server.exe'),
      ['-c', 'main_config.yaml', '-asr-enable', '--asr-config', 'asr_server.json',
        '--manager-enable', '--manager-config', 'manager.json'], SERVER_DIR) },
  { port: 8989, name: '表情代理',
    start: () => launch('表情代理', NODE_LAN, [path.join(PY_DIR, 'emoji_ws_proxy.mjs'), '8989', '8990'], ROOT) },
  // 2026-11-22：按键面板（C3 副屏的接收端）以前不在守护名单里，所以每次开机都得手动
  // `node tools\panel.mjs`。它也要接局域网里的板子，所以同样用 NODE_LAN 起，
  // 蹭 nodejs 那份 node.exe 已有的防火墙入站放行（跟 8989 一个道理）。
  { port: 15510, name: '按键面板',
    start: () => launch('按键面板', NODE_LAN, [path.join(ROOT, 'tools', 'panel.mjs')], ROOT) },
  { port: 10097, name: '记忆代理',
    start: () => launch('记忆代理', PYTHON, ['qqbot_llm_proxy.py', '--port', '10097'], PY_DIR) },
  { port: 10098, name: 'TTS 代理',
    start: () => launch('TTS 代理', PYTHON, ['sf_tts_proxy.py'], PY_DIR) },
  { port: 10096, name: 'ASR 适配层',
    start: () => launch('ASR 适配层', PYTHON, ['funasr_sensevoice_server.py', '--host', '127.0.0.1', '--port', '10096'], ASR_DIR) },
]

/** 巡检一轮，返回所有端口的就绪情况 */
async function tick(quiet = false) {
  const down = []
  for (const svc of SERVICES) {
    const up = await listening(svc.port)
    if (!up) {
      down.push(svc)
      if (!quiet) log(`${svc.name} (${svc.port}) 不在`)
    }
  }
  // 主服务 8990 和 8081 是同一个进程，8081 起来了 8990 基本也在
  if (!(await listening(8990)) && !down.some(s => s.port === 8081)) {
    down.push({ port: 8990, name: '小智主服务' })
    if (!quiet) log('小智主服务 (8990) 不在')
  }
  return down
}

async function healRound(label) {
  const down = await tick()
  if (down.length === 0) {
    log(`${label} 全部就绪（${SERVICES.length + 1} 个端口）`)
    return true
  }
  log(`${label} 缺 ${down.map(d => d.name).join('、')}，开始拉起`)
  const seen = new Set()
  for (const svc of down) {
    if (svc.start && !seen.has(svc.name)) {
      seen.add(svc.name)
      svc.start()
    }
    await new Promise(r => setTimeout(r, 1500))
  }
  return false
}

async function main() {
  if (ONCE) {
    await healRound('巡检')
    await new Promise(r => setTimeout(r, 6000))
    const still = await tick(true)
    if (still.length === 0) {
      // 2026-11-15：spawn 出去的子进程在 Windows 上会把句柄挂住，
      // Node 自己不退，计划任务就会一直卡在 Running。这里强制退出。
      process.exit(0)
    }
    log('拉起后仍缺：' + still.map(s => s.name + '(' + s.port + ')').join('、'))
    process.exit(1)
  }

  // 常驻模式：单实例
  try {
    if (fs.existsSync(LOCK)) {
      const pid = Number(String(fs.readFileSync(LOCK, 'utf8')).trim())
      if (pid && alive(pid) && pid !== process.pid) {
        process.stdout.write('已有语音栈守护在跑（pid=' + pid + '），退出\n')
        process.exit(0)
      }
    }
    fs.writeFileSync(LOCK, String(process.pid), 'utf8')
  } catch {}

  log('语音栈守护已启动（每 60 秒巡检一次）')
  await healRound('首轮')
  const timer = setInterval(() => healRound('巡检').catch(e => log('巡检异常：' + e.message)), 60_000)
  // 2026-11-20 修：原来这里调了 timer.unref()，事件循环里没有其他活动句柄时
  // Node 会把这个循环当成"没事干了"，守护看着还活着，其实巡检早停了
  // （11-19 09:00 语音栈 0/6、守护日志停在 11-17，就是这毛病）。
  // 常驻守护就是要一直活着，不能再 unref。
  timer.ref?.()
}

main().catch(e => {
  log('守护异常：' + e.message)
  process.exitCode = 1
})
