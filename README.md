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

按钮挂在 `shell.overlay`（整框浮动层），自己定位进 Windows 的标题栏带（caption row）——也就是最小化/最大化/关闭那一行，靠右、贴着最小化按钮左侧。置顶作用于**整个窗口**，不是某一个会话，所以切会话、切页面时状态不变；窗口重新获得焦点时按钮会重读一次状态。

## 怎么实现

- 浏览器半边（`client.js`）只负责画按钮，两个 HTTP 路由由 Host 半边提供：
  - `GET /window-pin/state` 读当前是否置顶
  - `POST /window-pin/toggle` 反转置顶
  两个路由都要求 owner 身份（和内置插件一致），页面关闭、插件卸载时常驻进程跟着结束。
- 窗口层级属于 Windows 自己，Node 进程里没有这个 API，所以真正的调用在 `pin-window.ps1` 里：`GetWindowLong(GWL_EXSTYLE)` 读 `WS_EX_TOPMOST`，`SetWindowPos(HWND_TOPMOST / HWND_NOTOPMOST)` 改。目标窗口按进程名 `DeepSeek Harness` 的主窗口句柄找，也就是桌面版自己的窗口。
- PowerShell 启动一次要一秒左右，所以 Host 起一个常驻的辅助进程（`-Action serve`，stdin 行协议），一次点击约 10–90ms。闲置 5 分钟自动退出，下次点击再起来；它死了或卡住时 Host 会杀掉并重启。

### 标题栏那一行是怎么占住的

DSH 的桌面窗口是隐藏原生标题栏 + `titleBarOverlay` 的无边框窗口，网页自己用 40px 高的一条带子（`--dsh-windows-titlebar-height`）给原生按钮让位，并用 `-webkit-app-region: drag` 把它设成拖拽区。插件把按钮放进这条带子，同时声明 `-webkit-app-region: no-drag`：Chromium 会把这块矩形从拖拽区里减掉，于是按钮能收到点击，标题栏其他地方照旧可以拖动窗口（用 `WM_NCHITTEST` 核对过：按钮位置返回 `HTCLIENT`，标题栏其他位置仍是 `HTCAPTION`）。

`right: 146px` = 原生三个按钮 138px（每个 46px，Windows 11）+ 8px 间距。

## 限制

- **只在 Windows 桌面版成立**。浏览器或 macOS 没有这条标题栏带子，按钮回落成页面右上角的浮动按钮。
- **全屏时不显示**：全屏下标题栏带子消失，浮在页头会压住会话标题栏的按钮。
- **重启 DSH 后回到未置顶**：置顶是窗口自身的属性，新建的窗口没有这个标记。
- 置顶的是窗口，不写任何配置，换台机器不会同步。
- 按钮首屏读一次状态，之后靠窗口焦点变化刷新；从别的程序改了置顶状态、又没切过窗口时，要等下次点击或刷新页面才跟上。

## 文件

```
index.js          Host 半边：注册两条路由 + 常驻 PowerShell 辅助进程
client.js         浏览器半边：图钉按钮与状态
pin-window.ps1    Win32 读写窗口置顶（也支持一次性 -Action state|toggle）
package.json      bundle 清单与 dsh.client 声明
cordis.patch.yml  插入 window-pin 这一行
locale/           插件页显示的名字和描述（zh / en）
preview.png       上图
```

License: MIT
