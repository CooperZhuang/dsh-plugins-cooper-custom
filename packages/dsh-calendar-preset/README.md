# dsh-calendar-preset

DSH 的「日程」模式：只用来创建日历日程。输入可以是文字、截图或图片路径，也可以是链接。

## 组成

- `persona`：只保留 calendar-event 技能的创建路径与输出约定，信息齐全就直接调用脚本，不确认、不加载整篇技能。
- `time-context`：提供当前日期、时间与时区，用来换算「明天下午三点」这类相对时间。
- `tool-bash` / `tool-pwsh`：直接运行 `~/.agents/skills/calendar-event/scripts/calendar_event.mjs create`。
- `tool-fs`：只开 `read_image`，用于用户只给图片路径的情况。
- `tool-web`：只开 `web_fetch`，用于链接输入。
- `tool-registry-native`：用 `allow` 只暴露 `bash` / `pwsh` / `read_image` / `web_fetch`，连桌面端默认注入的 `cua_run_code` 也挡在工具表之外。

不挂 skill 目录与 `skill` 工具、不挂搜索、文件读写、子代理、任务树、目标或 compaction。典型文字请求只需 1 次工具调用；链接或图片路径需要先读取，再多 1 次。

Windows 上自动使用 `tool-pwsh`，macOS 上使用 `tool-bash`。

## 安装

发布到 npm 后在 DSH 插件页安装，或：

```sh
dsh plugin --profile desktop add dsh-calendar-preset@0.1.1
```

还没发 npm 时从本仓库直接链接（DSH 桌面端 profile 用 `pnpm`）：

```sh
pnpm --dir ~/.dsh/profiles/desktop add --ignore-scripts \
  "link:$PWD/packages/dsh-calendar-preset"
```

然后把 `dsh-calendar-preset` 加进 profile `package.json` 的 `dsh.profile.bundles`。

安装后新建会话，在模式里选择「日程」。已有会话沿用创建时的模式；切换模式请新建会话。

## 依赖

- DSH `^0.4.0-alpha.1`（`@deepseek-ai/dsh-tool-pwsh`、`tool-web` 的 fetch 配置与 persona 的 `complete`）。
- 已安装 `calendar-event` skill 及其凭据；本包不含凭据，也不复制脚本。

## 实测

`2026-12-16`，DSH `0.3.0-rc.3`、`deepseek-account/deepseek-flash`：模式下暴露 3 个工具（`bash`、`read_image`、`web_fetch`），工具 schema 2,692 B，系统提示 1,292 字符。纯文字请求实测 2 次模型调用、1 次 bash、合计 3,586 tokens（含缓存读取）。文字、图片、链接各实测写入成功并删除测试事件：文字一次工具调用，图片和链接各两次（先读取、再写入）；信息不足时只回一个问题、不调用工具。
