# dsh-on-top

DeepSeek Harness 桌面版的**窗口置顶**插件：标题栏最右、最小化按钮左边多一个图钉，点一下让整个窗口固定在其他窗口之上，再点一下取消。

图钉亮成白色（带圆角底色块）表示当前已置顶，灰色表示未置顶。

![标题栏置顶按钮](preview.png)

## 装法

1. 把本仓库放进任意目录（不要放进 DSH 安装目录，升级会被覆盖）。
2. DSH 里打开 **插件 → 添加插件**，选这个目录。
3. 生效后会话页标题栏就多出图钉，不需要重启。

版本要求：DSH Desktop `0.2.3-alpha.2` 实测通过；`dsh web`（浏览器）也能装，但没有可置顶的窗口，点击会提示需要桌面应用。

## 用在哪

按钮挂在 `shell.overlay`（整框浮动层），自己定位进 Windows 的标题栏带（caption row）——也就是最小化/最大化/关闭那一行，靠右、贴着最小化按钮左侧。置顶作用于**整个窗口**，不是某一个会话，所以切会话、切页面时状态不变。

## 窗口铺满屏幕时自动让位

窗口占满屏幕时置顶没有意义，所以：

- **窗口最大化**（右上角 □，Windows 上 DSH 只有这一种"全屏"）→ 自动取消置顶；
- **真正的全屏**（`<html data-fullscreen>`，桌面 preload 镜像的 Electron 全屏状态，若将来出现）→ 同样取消；
- 退出后**按进入前的状态恢复**：进入前是置顶的就重新置顶，本来没置顶就不动。进入那一刻的状态由 Host 记着，页面不参与判断。

页面看不到窗口是否最大化，所以常驻的 PowerShell 辅助进程每 400ms 用 `IsZoomed` 看一眼，状态一变就发一行 `{"event":"zoom","zoomed":…}` 给 Host；只要窗口还置顶，这个进程就不会因为闲置而退出，否则会漏掉"置顶 → 最大化"这一步。

## 怎么实现

- 浏览器半边（`client.js`）只负责画按钮和上报全屏状态，HTTP 路由由 Host 半边提供：
  - `GET /window-pin/state` 读当前是否置顶
  - `POST /window-pin/toggle` 反转置顶
  - `POST /window-pin/fullscreen?active=1|0` 上报页面是否全屏
  三个路由都要求 owner 身份（和内置插件一致），页面关闭、插件卸载时常驻进程跟着结束。
- 窗口层级属于 Windows 自己，Node 进程里没有这个 API，所以真正的调用在 `pin-window.ps1` 里：`GetWindowLong(GWL_EXSTYLE)` 读 `WS_EX_TOPMOST`，`SetWindowPos(HWND_TOPMOST / HWND_NOTOPMOST)` 改，`IsZoomed` 读最大化。目标窗口按进程名 `DeepSeek Harness` 的主窗口句柄找，也就是桌面版自己的窗口。
- PowerShell 启动一次要一秒左右，所以 Host 起一个常驻的辅助进程（`-Action serve`，stdin 行协议 + 400ms 的窗口状态轮询），一次点击约 10–90ms。没置顶且闲置 5 分钟就自动退出，下次点击再起来；它死了或卡住时 Host 会杀掉并重启。

### 标题栏那一行是怎么占住的

DSH 的桌面窗口是隐藏原生标题栏 + `titleBarOverlay` 的无边框窗口，网页自己用 40px 高的一条带子（`--dsh-windows-titlebar-height`）给原生按钮让位，并用 `-webkit-app-region: drag` 把它设成拖拽区。插件把按钮放进这条带子，同时声明 `-webkit-app-region: no-drag`：Chromium 会把这块矩形从拖拽区里减掉，于是按钮能收到点击，标题栏其他地方照旧可以拖动窗口（用 `WM_NCHITTEST` 核对过：按钮位置返回 `HTCLIENT`，标题栏其他位置仍是 `HTCAPTION`）。

`right: 146px` = 原生三个按钮 138px（每个 46px，Windows 11）+ 8px 间距。

## 限制

- **只在 Windows 桌面版成立**。浏览器或 macOS 没有这条标题栏带子，按钮回落成页面右上角的浮动按钮。
- **全屏时不显示按钮**：全屏下标题栏带子消失，浮在页头会压住会话标题栏的按钮；此时置顶也已自动取消。
- **重启 DSH 后回到未置顶**：置顶是窗口自身的属性，新建的窗口没有这个标记。
- 置顶的是窗口，不写任何配置，换台机器不会同步。
- 按钮首屏读一次状态，之后在窗口获得焦点或尺寸变化（最大化/还原）时重读；从别的程序改了置顶状态、又没切过窗口时，要等下次点击或刷新页面才跟上。
- 最大化时的"自动恢复"依赖那个辅助进程：它要是被外部杀掉，下一次最大化不会自动取消置顶，点一下按钮会把它重新拉起来。

## 文件

```
index.js          Host 半边：三条路由 + 常驻 PowerShell 辅助进程 + 全屏状态机
client.js         浏览器半边：图钉按钮与状态、全屏上报
pin-window.ps1    Win32 读写窗口置顶/最大化（也支持一次性 -Action state|toggle|pin|unpin|zoom）
package.json      bundle 清单与 dsh.client 声明
cordis.patch.yml  插入 window-pin 这一行
locale/           插件页显示的名字和描述（zh / en）
preview.png       上图
```

License: MIT
