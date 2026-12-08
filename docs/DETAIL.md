# GitHub recent projects

## What the panel does

The plugin adds a **GitHub recent projects** entry to the DSH sidebar. Its main
panel is a filters-first discovery view: it opens by automatically listing
GitHub repositories created within the selected time range (1 / 7 / 30 days,
default 7) with at least the selected star count (0 / 10 / 20 / 50 / 100,
default 20), sorted by stars (or forks / recently updated, ascending or
descending). A keyword is optional — type one to narrow the results, or leave
it empty to browse. The list refreshes automatically about 300 ms after any
filter change; pressing Enter in the keyword field, or the Refresh button,
searches immediately. Reopening the panel shows the previous results for the
same filters immediately from an in-memory cache (the cached-at time is shown
next to the total); automatic re-fetch happens at most once every 24 hours,
while the Refresh button always reloads.

Each result row shows the owner avatar, full name, stars, forks, primary
language with a colored dot, and a relative "updated" time. Selecting a row
opens the detail pane: repository summary, topics, an **Open in GitHub**
external link, a favorite toggle, and the repository's README rendered from a
GitHub-Flavored-Markdown subset (headings, emphasis, inline and fenced code,
links, images, lists, quotes, rules, tables). Result pages are navigated with
the Previous / Next footer plus a jump-to-page box (type a number and press
Enter; out-of-range values snap to the nearest valid page). Switching pages or
refreshing always returns the list to its top. Leaving the panel for another
dsh sidebar tab and coming back resumes the browsing position — the same view,
filters, keyword, page and selected repository are restored, and
an already-fetched page renders on the very first frame straight from cache;
only the README translation
switch resets to the original text. If filters are so strict that nothing
matches, the panel offers a one-click **Relax filters** action. When GitHub
reports the
total as incomplete, a notice says so.

## README translation

The README section has a 中文/原文 toggle. Turning it on machine-translates
the README to Chinese and renders the result through the same renderer.
Translation uses the free anonymous MyMemory service and works
English → Chinese only: non-English READMEs may translate poorly. Long
READMEs are truncated to the first 12,000 characters before translating
(a note says so). The service has a daily quota — when it is exhausted the
panel shows a note and keeps the original text. Translated state is kept
per repository for the current panel session only and is never stored.

## Token setup

GitHub's anonymous API limits are low. Open **Token settings** in the panel
header and paste a GitHub personal access token to raise them. The token is
stored in the DSH credentials store on this device and is sent only to
`api.github.com` by the plugin's host half; it is never displayed back in the
panel. **Clear token** removes it. The status line shows whether a token is
saved and where it came from. When the rate limit is hit anyway, the error
banner shows the wait time in seconds.

## Favorites

The star on any repository row (or in the detail pane) adds it to **My
favorites**; choosing the star again removes it. Favorites are stored in a
local DSH storage domain on this device and survive restarts — they are not
synced to your GitHub stars. The favorites tab lists saved repositories with
a relative "added" time and opens the same detail pane.

## Tools and commands

The plugin also exposes the same operations to the agent:

- Tool `gh_recent_search` — discover recently created repositories (optional
  keyword, page, sort, order, language, days, min stars); empty keyword means
  the same discover mode as the panel.
- Tool `gh_recent_read` — fetch one repository's summary plus its README
  (truncated).
- Command `/gh-recent-search [keyword]` and command `/gh-recent-read
  <owner/name>` — the same two operations from the chat input.

---

# GitHub 项目浏览（中文）

## 面板功能

插件在 DSH 侧栏新增 **GitHub 近期项目** 入口。主面板是“筛选优先”的发现视图：
打开即自动列出在所选时间范围内（1 / 7 / 30 天，默认 7 天）新建、星标数不低于所选
下限（0 / 10 / 20 / 50 / 100，默认 20）的 GitHub 仓库，按星标（或分叉数 / 更新时间，
升序或降序）排序。关键词是可选项——填写可缩小结果，留空则纯浏览。任一筛选变化约
300 毫秒后自动刷新；在关键词输入框回车或点“刷新”立即查询。重新打开面板时，相同筛选
条件的结果直接从内存缓存展示（分页栏标注缓存时间）；自动重新拉取最多每 24 小时一次，
“刷新”按钮则始终强制重新查询。

每个结果行显示 owner 头像、全名、星标、分叉、带彩色圆点的语言标记与相对更新
时间。点击行打开右侧详情：仓库摘要、标签、“在 GitHub 打开”外链、收藏开关，以及
按 GFM 子集渲染的 README（标题、强调、行内与围栏代码、链接、图片、列表、引用、
分隔线、表格）。底部按钮翻页，另有跳页输入框（输入页码后回车，越界值就近取合法
页）。切页或刷新后列表立即回到顶部。切换 dsh 左侧标签再回到本面板时，离开时的
视图、筛选、关键词、页码与选中仓库会立即恢复，已看过的页在挂载首帧即由缓存直接
渲染；仅 README 翻译开关会重置回原文。若筛选过严导致没有结果，面板提供一键“放宽筛选”。
GitHub 提示结果数不完整时会显示相应说明。

## README 翻译

README 区提供「中文 / 原文」开关：开启后把 README 机器翻译为中文，并用同一渲染器
展示。翻译走免费匿名的 MyMemory 服务，仅支持英文→中文：非英文 README 的翻译
效果可能不佳。较长的 README 只翻译前 12,000 字符（面板会提示）。该服务有每日
配额，用尽后显示提示并保持原文。翻译状态仅按仓库保存在当前面板会话中，不会
写入存储。

## 设置 Token

GitHub 匿名 API 的限额较低。在面板头部的 **Token 设置** 中粘贴一个 GitHub 个人
访问令牌即可提升限额。Token 保存在本机的 DSH 凭据存储中，仅由插件 Host 侧发送给
`api.github.com`，面板不会回显已保存的值。“清除 token”可移除。状态行会显示是否
已保存 token 及其来源。触发速率限制时，错误横幅会给出需要等待的秒数。

## 收藏

任意仓库行（或详情面板）上的星标可将其加入 **我的收藏**，再次点击即移除。收藏
保存在本机的 DSH 存储 domain 中，重启后仍在——它与你的 GitHub star 不同步。
收藏页列出已保存的仓库与相对收藏时间，详情面板与主列表相同。

## 工具与命令

插件同时向 agent 暴露相同能力：

- 工具 `gh_recent_search`——发现近期新建仓库（可选关键词、页码、排序、顺序、语言、
  天数、最低星标）；关键词为空即与面板相同的发现模式。
- 工具 `gh_recent_read`——读取单个仓库的摘要与 README（截断）。
- 命令 `/gh-recent-search [keyword]` 与 `/gh-recent-read <owner/name>`——聊天输入
  框里的同样两个操作。
