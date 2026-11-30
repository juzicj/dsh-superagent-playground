# 大肥鱼 ESP32 语音接入

## 架构

```text
ESP32-S3 麦克风
  -> 小智主服务 8989
  -> ASR 适配层 10096（本地 SenseVoice）
  -> qqbot 记忆代理 10097（读取 qqbot 的 state 和最近私聊）
  -> DeepSeek
  -> EdgeTTS
  -> ESP32-S3 喇叭
```

qqbot、NapCat、OneBot 都保持原样，不修改、不重启。语音侧只读 `state/memory.json`、`state/who.json` 和 `logs/chat-*.log`，把大肥鱼的记忆注入语音对话。

## 启动

```powershell
cd C:\Users\YOUR_USER\Desktop\qqbot\_esp32server
.\start-voice-stack.ps1 -OpenDashboard
```

停止：

```powershell
.\stop-voice-stack.ps1
```

## 地址

- 管理后台：`http://127.0.0.1:8081/`
- 设备 OTA：`http://<电脑2.4G网卡IP>:8989/xiaozhi/ota/`
- 设备 WebSocket：`ws://<电脑2.4G网卡IP>:8989/xiaozhi/v1/`

当前电脑 IP 是 `YOUR_PC_LAN_IP`，对应 OTA 为 `http://YOUR_PC_LAN_IP:8989/xiaozhi/ota/`。IP 只是示例，换网后会变；启动脚本会在启动小智服务前自动同步 `main_config.yaml` 里的 WebSocket 和视觉地址。若小智服务已在运行，更新后需要重启才会生效。

手动换 IP：

```powershell
.\update-ota-address.ps1 -Ip YOUR_PC_LAN_IP
```

然后重启语音服务。

## WiFi 前提

ESP32-S3 只支持 2.4GHz WiFi，必须和电脑在同一个局域网。当前电脑连接的是 2.4GHz 的 `YOUR_WIFI_SSID`（信道 11），IP 为 `YOUR_PC_LAN_IP`。

路由器当前使用 WPA3-Personal H2E。部分 ESP32 固件不支持 WPA3 或 H2E，表现为配网后一直连不上。遇到这种情况，把路由器的安全模式改为 WPA2-Personal，或 WPA2/WPA3 混合模式，再让 ESP32 重新配网。

也可以改用电脑的 2.4GHz 移动热点；热点模式下电脑常见地址是 `192.168.137.1`，要重新运行 `update-ota-address.ps1` 同步地址。

## ESP32 配网

1. 首次开机连 ESP32 自己发出的配网热点（通常 `192.168.4.1`）。
2. 填 2.4GHz WiFi 名称和密码。
3. 在自定义 OTA 地址填：`http://<电脑2.4G网卡IP>:8989/xiaozhi/ota/`。
4. 保存并重启，唤醒词说“小智”。

如果真实设备要在管理端登记，再进“设备管理”激活；测试设备即使未登记也能使用默认的“大肥鱼”角色。

注意：未登记设备虽然能聊天，但管理端历史消息保存会返回 400（缺少 agent_id）。当前已在 `manager.json` 中关闭 `history.enabled`，避免每次对话重复报 400；qqbot 记忆代理不受影响。以后如果要在管理端保存/恢复小智历史，需要先创建智能体并绑定设备，再重新打开 `history.enabled`。

## 防火墙

2026-11-08 尝试添加时当前进程不是管理员，系统拒绝了规则创建。请用管理员 PowerShell 执行一次：

```powershell
New-NetFirewallRule -DisplayName "Xiaozhi ESP32 Voice TCP 8989" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8989 -Profile Any
```

只放行 8989；不要把管理端 8081、声纹服务 9000、ASR 适配层 10096 一并暴露到局域网。三者默认只应在本机使用。

## 日志与密钥

- 小智日志级别已设为 `info`；不要改回 `debug`，否则请求头里的 API Key 可能被写进日志。
- 旧版 `run*.out.log` 中的明文 DeepSeek Key 已替换为 `sk-REDACTED`。
- `main_config.yaml` 里仍有本地运行所需的真实 Key；`aio/` 和日志已在 `.gitignore` 中排除，不要把配置或日志发到公开仓库。

## 自测

文字链路：

```powershell
cd C:\Users\YOUR_USER\Desktop\qqbot\_esp32server\test_client
python test_ws_chat.py --device-id 00:00:00:00:00:00 --text "你还记得我昨天跟我说什么吗？"
```

音频链路：

```powershell
python test_ws_asr.py --wav C:\Users\YOUR_USER\AppData\Local\Temp\asr_memory.wav --device-id 00:00:00:00:00:00
```

## 当前边界

- 语音侧已经共享 qqbot 的人设、热/温/冷记忆、最近的本人私聊。
- 语音里说的话暂时不会写回 qqbot 的聊天日志和记忆；这是下一步“双向同步”才做的事。
- QQ 聊天的实时收发仍走原来的 qqbot、NapCat 和 OneBot，不受语音服务影响。
- 语音记忆会随请求发送给 DeepSeek；TTS 文本会发送给 EdgeTTS；ASR 使用本机 SenseVoice。涉及隐私的聊天内容不要在不信任的网络或未授权的情况下使用。

## 接线（2026-11-10 实测可用）

引脚以固件源码为准，已核对 `xiaozhi-esp32` **v2.2.4** 的 `main/boards/bread-compact-wifi/config.h`：

| 模块 | 引脚 | 开发板 |
|---|---|---|
| INMP441 麦克风 | `SCK` / `WS` / `SD` | GPIO5 / GPIO4 / GPIO6 |
| | `VDD` | 3V3（只能 3.3V） |
| | `GND`、`L/R` | GND（`L/R` 必须接，悬空等于没声音） |
| MAX98357A 功放 | `DIN` / `BCLK` / `LRC` | **GPIO7 / GPIO15 / GPIO16** |
| | `Vin` | 3V3（想更响可换 5V） |
| | `SD` | **3V3**（必须接，和 Vin 短接即可） |
| | `GAIN` | **GND**（降低增益就接到 3V3） |
| 小喇叭 | 红 / 黑 | 功放绿色端子 `+` / `−` |

**数针方法**：这块 DevKitC-1 的排针丝印顺序是 `3V3 3 4 5 6 7 15 16`，从 `3V3` 往左数：第 5 根是 GPIO6、第 6 根是 GPIO7、第 7 根是 15、第 8 根是 16。`DIN` 接错一格到 GPIO6 上，症状是**喇叭持续电流声**（GPIO6 是麦克风输入脚，等于给功放接了根悬空线）。

## 面包板排错（踩过的坑）

面包板每行分左右两半，**同行同半才导通**。接线差一行就是断路，肉眼很难看出来。判断顺序：

1. **只接供电**（`Vin`→3V3、`GND`→GND、`SD`→3V3、`GAIN`→GND，不接三根信号）：应完全安静。有噪声 = 功放坏或电源脏。
2. **加接 `BCLK`/`LRC`**（不接 `DIN`）：应仍然安静。有噪声 = 时钟接到了别的针。
3. **最后接 `DIN`**：应出人声。还出噪声 = 那根线本身断/插错。

`SD` 和 `GAIN` 两根短接线别省：`SD` 悬空时功放不工作或乱响；`GAIN` 悬空是 +9dB、接 GND 是 **+15dB 最大增益**，小喇叭会被推到削顶，听起来完全像“电流声”（2026-11-10 就是卡在这：DIN/BCLK/LRC 全对，但 GAIN 接 GND 导致声音被削爆，换了喇叭也没用）。

增益表（MAX98357A）：

| `GAIN` 接法 | 增益 | 备注 |
|---|---|---|
| 3V3 / Vin | **0dB** | 最干净，音量靠固件数字音量补 |
| 悬空 | +9dB | 可用但不受控，不推荐 |
| 串 100kΩ 到 GND | 约 +9dB | 想要的中间档 |
| GND | **+15dB** | 会削顶，别用在小喇叭上 |


## 配置文件的编码坑（2026-11-10 已修）

`update-ota-address.ps1` 原来用 `Get-Content -Raw` / `Set-Content` 的默认编码读写 `main_config.yaml`。该文件是 **UTF-8 无 BOM**，PowerShell 5.1 会按 GBK 解码：中文注释变乱码，而且 GBK 双字节会吃掉行尾换行字节，把多行键值粘成一行，整份 YAML 结构散掉，小智服务端起不来（8989 不监听，日志停在路由注册）。

已改为：

```powershell
$text = [System.IO.File]::ReadAllText($config, [System.Text.Encoding]::UTF8)
[System.IO.File]::WriteAllText($config, $newText, [System.Text.UTF8Encoding]::new($false))
```

并在写之前自动留 `.bak`。**以后再改这个 YAML，一律用显式 UTF-8，别用 `Set-Content`。**

## 克隆音色（CosyVoice2，2026-11-10 接入）

ESP32 不再用 EdgeTTS 晓伊，改成和 QQ 同一副“她”的嗓子：用硅基流动 CosyVoice2 + 参考音频零样本克隆。

```text
小智 TTS(openai 提供方)
  -> 本机代理 10098（llm_proxy/sf_tts_proxy.py）
  -> https://api.siliconflow.cn/v1/audio/speech
  -> 克隆音色 uri
```

### 文件

- `llm_proxy/sf_tts_proxy.py`：本地 OpenAI 兼容 TTS 代理，固定 `sample_rate=32000`、`response_format=mp3`
- `llm_proxy/sf_tts.json`：`api_key` + 音色 uri + 端口（**不要提交到公开仓库**）
- `start-voice-stack.ps1` / `stop-voice-stack.ps1`：已带 10098 的启停

### 三处必须同时对上，少一处就还是晓伊

1. **管理库 `configs` 表**：`type='tts' AND config_id='openai_voice'`，`provider='openai'`，
   `json_data` 用**扁平结构**（和 llm 一样，不要嵌在 `openai:` 下面）：
   ```json
   {"api_key":"local","api_url":"http://127.0.0.1:10098/v1/audio/speech","model":"FunAudioLLM/CosyVoice2-0.5B","voice":"speech:...","response_format":"mp3","speed":1.0,"stream":false}
   ```
2. **`roles` 表 id=1（默认角色“大肥鱼”）**：`tts_config_id='openai_voice'`、`voice=<同一个 uri>`。
   设备没在管理端登记时，小智走的就是这里的配置——只改 `configs` 不生效，2026-11-10 卡了半小时。
3. **`main_config.yaml` 的 `tts.provider` 要是 `openai`**（作为 manager 关掉时的兜底）。

数据库在 `aio/.../data/xiaozhi.db`，改完必须重启小智服务才生效（配置只在启动时读）。

### 坑

- **`sample_rate` 只能 32000 或 44100**，填 24000 硅基流动直接 400：`sample rate of mp3 should be 32000hz or 44100hz`
- **代理里不能用系统代理**：这台机器配过 `127.0.0.1:7890`，代理软件一关，`urllib`/`requests` 都会 `Connection refused`。已在代理里 `session.trust_env = False`
- 上传参考音频时 `text` 必须和音频内容**逐字一致**，否则克隆出来会跑调
- 云端克隆是“像”，不是“等于”Breeze 那个本地模型；要 100% 一致只能本地跑 Breeze，但它要 2.19GB 连续内存，这台机器基本腾不出来
- **语速别用上游的 `speed` 参数**：实测 1.1 才有效（3.40s→3.08s），填 1.2/1.3 反而更长。想真提速只能用本地 ffmpeg `atempo`（`sf_tts.json` 的 `speed_scale`），但它每句多花约 1 秒 CPU，而且 mp3 二次编码会有点发闷——2026-11-11 默认设成 1.0（关闭）
- **延迟拆解**（实测）：第一声 = LLM 首句 1.3s + TTS 首帧（命中预热几乎为 0）≈ 1.5s；后面每句 1.6–5s，抖动来自硅基流动

## OLED 表情（2026-11-11 接入）

固件本来就支持表情，只是小智服务端从来不发。做法是在设备和服务端之间加一层 WebSocket 注入代理：

```text
ESP32 → :8989（llm_proxy/emoji_ws_proxy.mjs） → :8990（小智主服务）
```

- 设备 OTA 里存的还是 `ws://<IP>:8989/...`，**板子不需要改任何配置**
- 代理把 HTTP（OTA）转发到 8990，并把返回 JSON 里的 websocket 地址改回 8989
- 每次服务端下发 `tts/sentence_start`，代理先给设备补一帧 `{"type":"llm","emotion":"<表情>"}`

设备端认的表情名（来自 `emoji_collection.cc` / `font_awesome`）：

`neutral happy laughing funny sad angry crying loving embarrassed surprised shocked thinking winking cool relaxed delicious kissy confident sleepy silly confused`

关键词判定在 `emoji_ws_proxy.mjs` 的 `RULES` 里，没命中就看句式兜底（问号→thinking、感叹号→happy、长句→relaxed），短应答（“嗯，”）沿用上一句。

**调试**：往 `state/emoji_force.txt` 写一个表情名，代理会强制用它；删掉就恢复关键词判定。

### 两个必须记住的坑

1. **透传时必须保留帧类型**：device→server 的 JSON 是文本帧、音频是二进制帧。一律按 Buffer 发会被服务端当成 binary 直接忽略（表现为连上但没回应）。
2. **二进制帧不能先 `toString()` 再发**：音频字节会被改成坏数据，设备放出来是“炸”的噪音。必须原样转发 Buffer。

端口变化：小智主服务从 8989 挪到 **8990**，8989 归表情代理；`start-voice-stack.ps1` / `stop-voice-stack.ps1` 都已带上代理。

## 语音 → QQ 记忆回写（2026-11-11 接入）

板子上说的话，会按 QQ 聊天日志的原格式追加进 `logs/chat-YYYY-MM-DD.log`，桥的日总结 / 记忆提取 / 夜间仪式会自动吃进去——**不用改 bridge.mjs 一行代码**。

```text
[21:39:51] ← 1000000010: 你可以讲英文吗？
[21:39:51] → 1000000010: 可以，但听起来会有点怪。
```

- 实现在 `llm_proxy/qqbot_llm_proxy.py`：请求里取最后一条 user，响应里（流式 SSE 或非流式）攒出 assistant 正文，再落盘
- 开关：`llm_proxy/voice_sync.json`，`"enabled": false` 立即停
- 防线：只写 owner、每日上限（默认 200 条）、内容 hash 去重
- 验收：板子上说一句 → 当天日志立刻多出两行；第二天 QQ 里问「昨天在板子上跟我说什么了」应该答得上

## 情绪联动（2026-11-11 试过，声音那条走不通）

- **屏幕表情**：能跟着回复内容变（见上一节）
- **声音带情绪**：试了 CosyVoice2 的自然语言指令写法
  `你在生气，语气冲一点<|endofprompt|>正文`——**这个克隆音色会把指令当正文念出来**：

  ```
  无指令：2.30 秒
  带指令：6.06 秒（把「你在生气…」念了一遍）
  ```

  已关闭（`sf_tts.json` 的 `emotion_voice: false`）。
- 想靠本地 ffmpeg 二次编码做变调/变速也可以，但 mp3 再编码会发闷、而且每句多 1 秒，实测听感变差，**不建议**
- 结论：情绪目前只体现在**用词**（记忆代理的 prompt）和**屏幕表情**上，声音本身不变

## 语音记事 + 联网查（2026-11-11 接入）

实现在 `llm_proxy/voice_tools.py`，由记忆代理在每次对话前调用。

**记事**：听到「记一下…」「记住…」「提醒我…」就落一条到 `state/voice-notes.json`，
之后每次注入记忆都会带上最近 5 条（30 天内），她会自己想起来。

```text
你：记一下，周五晚上七点交作业
她：哦，周五七点交作业，记着了。
（隔一会儿）
你：我让你记的那事是什么
她：周五晚上七点交作业。
```

**联网查**：只有命中关键词才走网络，普通闲聊不查，不拖慢对话。

- 天气：`open-meteo`（真实数据，今天/明天/后天 + 降水概率），城市自动识别，识别不到默认北京
- 时间日期：本地时钟直接答
- 其他（新闻/汇率/比分/最新…）：Bing 搜索结果前两条摘要
- 结果 24 小时内才用缓存，避免越聊越慢

**坑**：这台机器有系统代理，`requests` 必须 `trust_env = False`；Bing 能通，DuckDuckGo 不通。

## 端口一览（2026-11-11 之后）

| 端口 | 用途 |
|---|---|
| 8081 | 小智管理后台 |
| **8989** | **表情注入代理**（设备连这里） |
| **8990** | 小智主服务（WS + OTA + 视觉） |
| 9000 | 声纹服务 |
| 10096 | ASR 适配层（SenseVoice） |
| 10097 | qqbot 记忆代理（+ 语音回写） |
| 10098 | 克隆音色 TTS 代理（+ 缓存 + 唱歌） |


