// 按项目根解析相对路径；绝对路径原样返回；python / ffmpeg 这类 PATH 命令名保持原样。
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PATH_COMMANDS = new Set([
  'python', 'python3', 'py', 'python.exe', 'python3.exe',
  'node', 'nodejs', 'node.exe',
  'ffmpeg', 'ffprobe', 'ffmpeg.exe', 'ffprobe.exe',
  'powershell', 'pwsh', 'powershell.exe', 'pwsh.exe',
])

export function rootFromModule(moduleUrl, levelsUp = 1) {
  let dir = path.dirname(fileURLToPath(moduleUrl))
  for (let i = 0; i < levelsUp; i++) dir = path.dirname(dir)
  return dir
}

export function isAbsolutePath(p) {
  if (typeof p !== 'string' || !p) return false
  if (path.isAbsolute(p)) return true
  // 在 POSIX 上，Windows 盘符路径不能靠 path.isAbsolute 判断
  if (/^[A-Za-z]:[\\/]/.test(p)) return true
  if (p.startsWith('\\\\')) return true
  return false
}

export function isPathCommand(p) {
  if (typeof p !== 'string') return false
  const s = p.trim()
  if (!s || isAbsolutePath(s) || /[\\/]/.test(s)) return false
  return PATH_COMMANDS.has(s.toLowerCase())
}

export function resolveFromRoot(root, p) {
  if (p == null) return p
  const s = String(p).trim()
  if (!s) return s
  if (isAbsolutePath(s)) return s
  if (isPathCommand(s)) return s
  return path.resolve(root, s)
}
