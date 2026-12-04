# dafeiyu-context：大肥鱼知道你在用什么

跟着 DSH 一起跑的小插件（宿主插件，不算会话、不占上下文）：看当前前台窗口是什么软件、什么网页，
分两件事做。

- **第一层 · 知情**：把「老大现在在用 Edge（浏览器），标题『…』，已经一小会儿了」写进提示词，
  屋里那个 AI 随时知道你在干嘛，聊到相关的事能自然接上。只在窗口变了、或者停留时间跨档时才变，
  不会每分钟刷一次把上下文缓存打掉。
- **第二层 · 主动开口**：场景站稳之后她自己搭一句。换场景等 30 秒再说；办公/写代码/画图这种，
  连坐 2～5 分钟才说；两次之间至少隔 7 分钟，一天最多 40 句；她在说话、在全屏里藏着、在番茄钟里、
  半夜都不说。

只读：窗口标题 + 进程名。不截图、不读文件内容。
**注意：会联网一次**——要生成台词时，窗口标题（已洗过、私密窗口不含）和软件名会发给你在 DSH 里用的模型（默认 deepseek-flash）；
其余都只走本机桌宠接口。不想让某个软件的标题发出去，就把它加进私密名单，或在「标题里出现这些词就不说」里加词。
聊天、社交、支付类窗口只记「在用私密窗口」，标题不记、不说。

**列表默认是「只看名单」**：只有 `apps` 里列出来的软件才会被看见、才会搭话；
名单外的软件连标题都不读。想放开就把 `requireList` 改成 false。

## 怎么装（DSH 宿主插件）

它不在 `setup.ps1` 的安装范围里，是 DSH 的插件包，和其他 `hooks/dsh/*` 一样手动装：

1. 把这个文件夹拷到 `%USERPROFILE%\.dsh\plugins\dafeiyu-context\`。
2. 打开 `cordis.patch.yml`，把 `<插件完整路径>` 换成桌宠目录（`api.json` 所在的那一层，比如 `C:\Users\你\大肥鱼插件`）。
3. 在 DSH 的 `profiles\desktop\package.json` 里：`dependencies` 加 `"@local/dafeiyu-context": "link:C:/Users/你/.dsh/plugins/dafeiyu-context"`，`dsh.profile.bundles` 里加 `"@local/dafeiyu-context"`；再让 `profiles\desktop\node_modules\@local\dafeiyu-context` 指向插件目录（junction，或跑一次 `pnpm install`）。改完重开 DSH。
4. 桌宠起来后，插件会在桌宠目录写 `context_chat.json` 指路，托盘「更多设置 → 识别当前窗口并说话」就能读到设置、也能点「现在试一句」。
5. 验证：`context.log` 里出现「第一层（知情）已经挂到提示词上」和「观察器起来了 pid=…」，`status.json` 里 `watching` 为 `true`。

## 文件

| 文件 | 干什么的 |
|---|---|
| `index.js` | 插件本体：分类、名单、节奏、提示词、调模型、让她开口 |
| `watch.ps1` | 前台窗口观察器，每 0.4 秒一行 JSON（标题走 base64，避开控制台编码） |
| `settings.json` | 全部可调参数，改完 4 秒内自己生效，**不用重启 DSH** |
| `status.json` | 插件每 5 秒写一次：她现在看到谁、今天几句、下次最早几点、为什么没说（托盘读这个） |
| `trigger.json` | 托盘「现在试一句」写这个，插件 1 秒内接住，立刻说一句 |
| `context_chat.json` | 放在桌宠目录里，告诉托盘插件在哪（插件启动时自己写） |
| `context.log` | 最近干了什么：场景、模型、说了什么、为什么没说 |
| `said.json` | 最近说过的话，重启后也不会重复 |

## 怎么调：托盘「更多设置 → 识别当前窗口并说话 → 设置…」

那个小窗口直接改这个 `settings.json`，改完自动保存，插件 4 秒内重新读。

## settings.json 里每一项

| 项 | 默认 | 说明 |
|---|---|---|
| `enabled` | true | 总开关。关掉连观察器一起停 |
| `injectContext` | true | 第一层：要不要把「你在用什么」写进提示词 |
| `proactive` | true | 第二层：要不要自己开口 |
| `speech` | true | 要不要出声：让模型同时写一句日文口播稿，走实时语音念出来。关掉就只打字 |
| `requireList` | true | 只看名单：true 时只有 `apps` 里标 speak 的软件才搭话 |
| `apps` | 见下 | 软件名单：`[{ "proc": "msedge", "mode": "speak" }]`，mode = `speak` 说话 / `watch` 只看不说 / `ignore` 完全不看 |
| `privateApps` | [] | 额外当作私密的进程名（标题都不读） |
| `titleBlockWords` | [] | 标题里出现这些词就不说、不记 |
| `stylePrompt` | 空 | 说话风格，接在默认人设后面（托盘里有毒舌/温柔/元气/高冷/黏人模板） |
| `maxLines` | 2 | 一次最多几行台词 |
| `maxLineChars` | 28 | 每行最多几个字 |
| `withActions` | true | 台词前带〔表情动作〕 |
| `askQuestion` | false | 最后一句顺口问你一句 |
| `sceneDelayMs` | 30000 | 换场景后等多久开口 |
| `officeDelayMinMs` / `officeDelayMaxMs` | 120000 / 300000 | 办公、写代码、画图：坐住 2～5 分钟（区间内随机）才说 |
| `otherDelayMs` | 420000 | 不认识的软件待多久才说 |
| `minGapMs` | 420000 | 两次主动开口至少隔多久 |
| `sceneDedupeMs` | 7200000 | 同一个窗口内容多久内不重复说 |
| `dailyMax` | 40 | 一天最多主动说几句（0 = 不主动说话） |
| `quietFrom` / `quietTo` | 0 / 8 | 安静时段，只在主动开口上生效。「从」比「到」大就是跨午夜（23 / 7 = 晚 11 点到早 7 点）；两个一样 = 不设安静时段 |
| `provider` / `model` | 空 | 留空就跟 DSH 的默认模型走 |
| `blockedApps` | [] | 额外屏蔽的进程名，比如 `["mybank"]` |
| `blockedTitleWords` | [] | 标题里出现这些词就当私密窗口处理 |

`apps` 的出厂默认是空的（只看名单模式下就是谁也不说），要自己在托盘设置窗口里加；
没写进名单、又把 `requireList` 关掉时，才按类别判断能不能说话。
名单里设成「说话」、实际说不了的软件（私密软件、系统界面、被 `blockedApps` 屏蔽的、没开 `debugDsh` 的 DeepSeek Harness），托盘会在那一行旁边标出 ⚠ 和原因。

## 她按什么分类

浏览器（Edge/Chrome/…）、办公（Word/WPS/PDF/笔记）、写代码（VS Code/终端/IDE）、
画图剪辑（Photoshop/Premiere/Figma…）、影音（播放器/音乐）、游戏（不说话）、
私密（微信/QQ/钉钉/Telegram/支付宝/密码管理器，不记标题不说话）。

分类只影响说话的口气和等待时间；**能不能说话由名单说了算**。

## 排错

- 看 `context.log`：`场景 … 安排在 Ns 后` 说明认得窗口；`说了（…）` 说明真开口了；
  没说的原因也会写（`离上一次太近`、`她收着`、`这个场景说过了`、`不在名单里` 等）。
- 托盘那个小窗口的「她为什么没说」就是这些原因的摘要。
- 桌宠没开着：插件不会报错，只是 `/say` 失败，日志里能看到。
- 想彻底暂停：托盘那个总开关，或者 `enabled: false`，4 秒后生效。
