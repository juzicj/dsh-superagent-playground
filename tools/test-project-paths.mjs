// 合成测试：路径解析与 setup.mjs（只用临时目录，不碰真实 config.json / state/）
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isAbsolutePath, isPathCommand, resolveFromRoot, rootFromModule } from '../lib/project-paths.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.dirname(HERE)
let failed = 0

function check(name, fn) {
  try {
    fn()
    console.log(`ok  ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL ${name}: ${e.message}`)
  }
}

check('rootFromModule(tools) 是项目根', () => {
  assert.equal(rootFromModule(import.meta.url, 1), REPO)
})

check('Windows 盘符视为绝对路径', () => {
  assert.equal(isAbsolutePath('C:\\\\Users\\\\a\\\\qqbot'), true)
  assert.equal(isAbsolutePath('C:/Users/a/qqbot'), true)
  assert.equal(isAbsolutePath('D:/napcat-onekey/NapCat.52230.Shell'), true)
  assert.equal(isAbsolutePath('\\\\server\\share'), true)
})

check('PATH 命令名不是文件路径，绝对路径不是命令名', () => {
  assert.equal(isPathCommand('python'), true)
  assert.equal(isPathCommand('python.exe'), true)
  assert.equal(isPathCommand('C:\\Python311\\python.exe'), false)
  assert.equal(isPathCommand('D:/rvc-cpu/tools/python.exe'), false)
  assert.equal(isPathCommand('/usr/bin/python'), false)
  assert.equal(isPathCommand(''), false)
  assert.equal(isPathCommand('workspace'), false)
})

check('相对路径按根目录解析，PATH 命令保持原样，空串保持空串', () => {
  const root = path.join(os.tmpdir(), 'qqbot-root-fake')
  assert.equal(resolveFromRoot(root, 'workspace'), path.resolve(root, 'workspace'))
  assert.equal(resolveFromRoot(root, 'dsh-home'), path.resolve(root, 'dsh-home'))
  assert.equal(resolveFromRoot(root, 'voice-cache'), path.resolve(root, 'voice-cache'))
  assert.equal(resolveFromRoot(root, 'tools/draw.py'), path.resolve(root, 'tools/draw.py'))
  assert.equal(resolveFromRoot(root, 'python'), 'python')
  assert.equal(resolveFromRoot(root, 'ffmpeg'), 'ffmpeg')
  assert.equal(resolveFromRoot(root, ''), '')
  assert.equal(resolveFromRoot(root, null), null)
})

check('绝对路径原样返回（含 Windows 盘符）', () => {
  const root = path.join(os.tmpdir(), 'qqbot-root-fake')
  const win = 'D:/dprz/breeze-tts2/voice-cache'
  assert.equal(resolveFromRoot(root, win), win)
  const win2 = 'C:\\\\Users\\\\YOUR_USER\\\\Desktop\\\\qqbot\\\\workspace'
  assert.equal(resolveFromRoot(root, win2), win2)
  if (path.isAbsolute('/abs/posix')) {
    assert.equal(resolveFromRoot(root, '/abs/posix'), '/abs/posix')
  }
})

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-setup-'))
try {
  fs.copyFileSync(path.join(REPO, 'config.example.json'), path.join(tmp, 'config.example.json'))
  fs.mkdirSync(path.join(tmp, 'lib'))
  fs.mkdirSync(path.join(tmp, 'tools'))
  fs.copyFileSync(path.join(REPO, 'lib/project-paths.mjs'), path.join(tmp, 'lib/project-paths.mjs'))
  fs.copyFileSync(path.join(REPO, 'tools/setup.mjs'), path.join(tmp, 'tools/setup.mjs'))

  check('setup 在没有 config.json 时复制模板且不带 BOM', () => {
    const r = spawnSync(process.execPath, ['tools/setup.mjs'], { cwd: tmp, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr || r.stdout)
    const dest = path.join(tmp, 'config.json')
    assert.equal(fs.existsSync(dest), true)
    const buf = fs.readFileSync(dest)
    assert.notEqual(buf[0], 0xEF, '不应写出 UTF-8 BOM')
    assert.match(r.stdout, /已从 config\.example\.json 复制/)
    assert.match(r.stdout, /policy\.owner/)
    assert.match(r.stdout, /onebot\.selfIds/)
    assert.match(r.stdout, /mail\.auth|YOUR_SMTP|密钥/)
    assert.match(r.stdout, /DeepSeek API Key/)
    assert.doesNotMatch(r.stdout, /YOUR_SMTP_AUTH_CODE/) // 不打印具体密钥占位内容，只列路径
  })

  check('setup 不会覆盖已有 config.json', () => {
    const dest = path.join(tmp, 'config.json')
    const marker = '{"policy":{"owner":"keep-me"}}\n'
    fs.writeFileSync(dest, marker, 'utf8')
    const r = spawnSync(process.execPath, ['tools/setup.mjs'], { cwd: tmp, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr || r.stdout)
    assert.equal(fs.readFileSync(dest, 'utf8'), marker)
    assert.match(r.stdout, /已有.*不会覆盖/)
  })
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

if (failed) {
  console.error(`\n${failed} failed`)
  process.exit(1)
}
console.log('\nall passed')
