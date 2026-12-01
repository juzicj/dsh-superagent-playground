# 大肥鱼 · QQ 人格机器人

本地运行的 QQ 人格机器人：经 NapCat（OneBot）接入，由 `bridge.mjs` 调用 DeepSeek 回复，带记忆、情绪和夜间仪式。可选接入 ESP32 语音板。

当前主要面向 **本机 Windows + NapCat**，还不是可以直接丢到云端的服务。源码在本仓库的 `qqbot` 分支（`main` 是另一个项目，不要用它）。仓库只包含源码、文档和配置模板，不含密钥、真实记忆或运行时数据。

```
QQ 用户 ──▶ NapCat(:3000) ──HTTP POST──▶ bridge.mjs(:15500) ──▶ DeepSeek API / dsh CLI
   ▲                                              │
   └──────── OneBot API（发回私聊/群）◀───────────┘
```

## 依赖

- Windows（路径和守护脚本按 Windows 编写）
- [Node.js](https://nodejs.org/)（建议 18+；桥本身是零 npm 依赖的 ESM）
- [NapCat](https://github.com/NapNeko/NapCatQQ) 或其他 OneBot 实现，HTTP API 默认 `http://127.0.0.1:3000`
- DeepSeek API Key（直连 `directApi`，或使用本机 dsh CLI 作为回退）
- 可选：Python 3.11+（画图、OCR、邮件、语音转写）
- 可选：ESP32 语音栈（见 `_esp32server/README_语音接入.md`）

大体积运行时不要放进本仓库，需在本机自行安装或拷贝：

- `napcat/`：NapCat
- `dsh/`、`dsh-home/`：dsh CLI 及其家目录
- `cache/`：Whisper / OCR 等模型

## 配置

1. 复制 `config.example.json` 为 `config.json`（必须是 **UTF-8 无 BOM**）。
2. 按本机环境填写路径、端口和白名单。示例里的 QQ 号都是占位符：
   - `1000000001`：机主
   - `1000000002`：机器人自己
   - `1000000003` 起：其他私聊白名单
   - `3000000001`：群白名单
3. 填入密钥，**不要提交 `config.json`**：
   - `mail.auth`：邮箱 SMTP 授权码（可同时用环境变量 `QQ_MAIL_AUTH`）
   - `onebot.token`：若 NapCat 启用了 token
   - DeepSeek / SiliconFlow 等 API Key 按你使用的通道配置；语音 TTS 另见 `_esp32server/llm_proxy/sf_tts.example.json`（复制为 `sf_tts.json`）
4. 默认 `policy.allowAll` 为 `false`。不要对公网或任意好友打开它。
5. 改完 `config.json` 必须重启桥：配置在启动时读入内存。

人设在 `workspace/AGENTS.md`。记忆检索逻辑在 `lib/memory-retrieve.mjs`。


## 本机落地

这一步是在本机把源码跑起来，还不是把正在运行的机器人部署到云服务器。

1. 只克隆 `qqbot` 分支（不要用 `main`）：

```powershell
git clone -b qqbot --single-branch https://github.com/juzicj/dsh-superagent-playground.git qqbot
cd qqbot
```

2. 在项目根目录运行 `node tools/setup.mjs`。没有 `config.json` 时才会从 `config.example.json` 复制，已有文件不会覆盖。脚本会列出还要填的 QQ 号和密钥。
3. 按提示编辑 `config.json`（必须是 **UTF-8 无 BOM**）：把占位 QQ 号改成真实号码，填入 DeepSeek API Key（按你使用的通道），邮件授权码和 OneBot token 按需填写。模板里的路径按项目根目录解析，也可以继续写绝对路径。`python` 默认走 PATH。`ffmpeg`、breeze、asr、`watchdog.napcatDir`、`dsh.node`、表情筛查脚本 `sticker.screenScript`、唱歌体检用的 `rvc.dir` 等本机依赖先留空，装好后再填相对或绝对路径。若要用 dsh 作为回退，把 `dsh.node` 写成 PATH 上的 `node`，或填写 node.exe 的绝对路径。不要把 `config.json` 提交进 git。
4. 自行安装 [NapCat](https://github.com/NapNeko/NapCatQQ)，并把事件上报到桥地址（默认 `http://127.0.0.1:15500`）。如果要用 dsh 作为回退，再自行放置 `dsh/` 和 `dsh-home/`。把 NapCat 安装目录填进 `watchdog.napcatDir`（相对项目根或绝对路径均可）。
5. 在项目根目录启动：`node tools/keep-alive.mjs`（只跑桥则用 `node bridge.mjs`）。
6. 打开 `http://127.0.0.1:15500/health` 确认正常后，用白名单账号私聊试一句，再用 `node tools/patrol.mjs` 看状态。

## 运行

在项目根目录：

```powershell
# 推荐：守护进程（拉起桥；若已配置 NapCat 路径，也会照看 QQ 客户端）
node tools/keep-alive.mjs

# 只启动桥
node bridge.mjs
```

`start-all.ps1` 和 `tools/启动守护.bat` 也是转到 `keep-alive.mjs`。起来后本机可访问 `http://127.0.0.1:15500/health`（默认端口以配置为准）。不要调用已经不存在的 `keep-alive.vbs`，也不要只等计划任务「大肥鱼守护」自动补活（该任务若把 Duration 写成和 Interval 一样长，到期后就不会再触发）。仓库不会改你电脑上已有的计划任务。

常用命令：

```powershell
node tools/patrol.mjs                 # 一行状态
node tools/check.mjs                  # 全量体检
node tools/restart-bridge.mjs         # 安全重启（等空闲再切）
node tools/test-memory-retrieve.mjs   # 记忆检索合成测试
node tools/demo-memory-retrieve.mjs   # 记忆检索对照演示（合成数据）
```

## 目录

| 路径 | 说明 |
|---|---|
| `bridge.mjs` | 桥本体（Node，零 npm 依赖） |
| `config.example.json` | 配置模板，无密钥 |
| `lib/` | 记忆检索、情绪、语音、自检等模块 |
| `tools/` | 守护、巡检、测试、画图、邮件等脚本 |
| `skills/dafeiyu-memory/` | 记忆系统说明 |
| `docs/` | 项目地图、补强路线、语音说明等 |
| `workspace/` | 人设（`AGENTS.md`）与运行时产出目录 |
| `_esp32server/` | 语音栈说明与 C3 固件源码（不含安装包和密钥） |

不在本仓库中的本机目录：`state/`（记忆与会话）、`logs/`、`cache/`、`napcat/`、`dsh/`。

## 三条注意

1. 项目路径不要改成含中文或空格的目录名：NapCat 启动器在非 ASCII 路径下可能截断参数。
2. `config.json` 必须是 UTF-8 无 BOM；部分 PowerShell 脚本（如 `start-voice-stack.ps1`）则需要带 BOM，否则 Windows PowerShell 5.1 可能乱码。
3. 不要把真实记忆、聊天日志、授权码或 API Key 提交进 git。

## 文档

先看 `docs/项目地图-2026-11-22.md` 和 `_改之前先看这个.md`。ESP32 语音与 C3 副屏见 `_esp32server/README_语音接入.md` 和 `_esp32server/C3开发指南.md`。C3 固件复制 `firmware/c3/config.example.py` 为 `config.py` 后填写本机 WiFi，不要把密码提交进仓库。
