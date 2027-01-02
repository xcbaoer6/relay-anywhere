# relay-anywhere

[![relay-anywhere on Product Hunt](https://api.producthunt.com/widgets/embed-image/v1/featured.svg?post_id=1356858&theme=neutral)](https://www.producthunt.com/products/relay-anywhere?embed=true&utm_source=badge-featured&utm_medium=badge&utm_campaign=badge-relay-anywhere)

[English](README.md) | 简体中文

**把你的服务器变成一台电视——你和你的 agent，坐在同一张沙发上看。**

你的 agent 在服务器上干活的时候，你在干嘛？多半是盯着一行行日志猜它在干什么，
猜它卡在哪儿，猜它到底弄好没有。

relay-anywhere 把这件事变了个样：服务器的桌面变成一路直播画面，
你打开一个链接就能看。agent 点了什么、打了什么字、打开了哪个窗口，
你全程看得见——就像看它直播干活。想搭把手？点一下画面，
鼠标键盘就到你手里了；你一接手，它立刻停手，不跟你抢。
它干完活，还得当场截一张图交卷，不许空口说「弄好了」。

不需要装客户端。不需要注册账号。**一个链接，有浏览器，就够了。**
手机、平板、另一台电脑，打开的都是同一块屏。

## 三件它最拿手的事

### 一起看电视

你和 agent 看的是同一块桌面、同一幅画面。它操作，你看着；
你操作，它看着。谁在动手，另一方都看得清清楚楚。
这跟把电脑屏幕投到客厅电视上是一个道理——只是这台「电视」
可以摆在任何地方：云服务器、家里的小主机、公司角落里那台旧机器。

### 看 agent 直播操作服务器

给 agent 一句话，它就上岗干活：开浏览器、填表单、装软件、查问题。
你在旁边像看直播一样盯着，进度一目了然。它要是走偏了，
你不用等它交一份失败报告——当场接管，鼠标一动就把方向掰回来。
干完它调一次 `task_done`，附上结果截图，你验收的是实物，不是承诺。

### 一个链接就够了

观看端什么都不用装。链接发给谁，谁就能在浏览器里看。
想让人只能看不能动？发一张「只看」的临时访客证；
想让人也能上手？发一张「能操作」的。访客证到点自动作废，
你想提前收回也随时可以——不用改密码，不用踢人下线。

## 还能干嘛

- **切换长按操作**。接管后打开「更多 → 长按操作」。默认长按移动本地画面。
  选「长按右键」，按住半秒发送一次右键。选「按住左键并拖动」，按下就立即按住
  远程左键，可以持续按住游戏按钮、选字或拖动，松手即释放。双指操作时也会先松开左键。
- **传文件**：你和被控机之间双向传，不用再开网盘中转。
- **剪贴板图片**：这边复制一张图，那边直接粘贴。
- **听见声音**：被控机的桌面音频能传到你耳朵里。
- **只看一个窗口**：不想暴露整个桌面，就只串流那一个窗口。
- **中文打字可靠**：长串粘贴、快速连打，逐字落屏，不丢字不变形。
- **多台机器一屏看**：门户里一排机器，哪台在线一眼看到，点哪台看哪台。
- **十种语言**：界面中英日韩德法西葡俄繁，随切随换。
- **看得见 agent 的指针**：它指哪儿你看得见，指针形状也跟着变——
  悬停文本框变 I 形，不再永远一个箭头。
- **弱网也跟手**：网络差的时候画面自己变轻、操作不卡；
  网络好了自己变清晰，不用你管。
- **画面不糊**：滚动长页面、播视频，不再突然糊成一团。
- **机器更省电**：桌面静止时几乎不干活，不跟 agent 抢力气。
- **iPhone 上也能看**：Safari 打开链接就能看直播，不再卡在连接中。

## 怎么开始

在要被看的那台 Linux 机器上，拉下这个仓库，跑一句：

```sh
./install.sh
```

就这一句。它会把引擎和 agent 的桥装好、拉起来、自检一遍，
最后打印出三样东西：**观看链接**（你打开就能看）、
**agent 的连接配置**（粘贴进你的 agent 就算接上）、
和一把**钥匙**（令牌，见下文）。从跑命令到坐在沙发上看电视，
大约十分钟。

agent 接上之后能干的活，跟你用鼠标键盘能干的差不多：
看窗口、读界面、点按钮、打字、滚动、开应用；界面读不懂的地方
（游戏画面、自绘的界面），它还能截图看、按坐标点。
工具清单在下面「给 agent 的工具箱」里。

## 让人安心的几条规矩

- **遥控器只有一把。** 同一时间只有一个主人：要么是 agent，
  要么是浏览器前的你。它绝不跟你抢鼠标——你一接管，
  它的操作立刻停，并明说一句「真人在控制」。
- **钥匙只露一次面。** agent 进门用的令牌，签发时只显示一次，
  系统里只存它的指纹（哈希）。钥匙丢了或者不想给了，
  一句命令吊销，立刻生效，连正连着的也一起断——相当于换锁。
- **更新先敲门。** 有新版时，agent 会先转告你、问你要不要更新，
  不会半夜偷偷把自己换掉。你点头，一条命令更新，失败自动回滚。
  嫌问着烦可以开自动更新，但它也只在没人用桌面的时候动手，
  绝不打断你正在看的直播。
- **访客证有期限。** 分享给别人的永远是临时链接，不是你的钥匙。
  到期作废，随时收回。

钥匙随时在主机上管理：

```sh
node /opt/relay-anywhere/mcp-bridge/dist/server.js token issue --name <名字>
node /opt/relay-anywhere/mcp-bridge/dist/server.js token list
node /opt/relay-anywhere/mcp-bridge/dist/server.js token revoke <id 或名字>
```

一句要紧的：令牌是 agent 入口唯一的钥匙，拿到它的人就能指挥
agent 操作这块桌面。端口只放在你信得过的网络里，
或者藏到隧道、反向代理后面去。

## 给 agent 的工具箱

agent 连上之后，手里是这一整套工具：

- **看**：`list_windows`、`snapshot`、`find_element`、`get_element`
  读界面结构；`screenshot` 直接看屏幕本身。
- **按元素动手**：`click`、`type_text`、`set_value`、`press_key`、
  `scroll`、`launch_app`、`close_app`、`focus_window`。
- **按坐标动手**：`pointer_click`、`pointer_move`、`pointer_drag`、
  `pointer_type`、`pointer_key`、`pointer_scroll`，专治界面读不懂的表面。
  按键和鼠标键都能按住不放（`hold_ms`），游戏里走路、蓄力按钮用得上。
- **守规矩**：`control_request` / `control_release` /
  `control_status` 管遥控器归谁；`task_done` 收尾交活，
  自带一张结果截图。

连上时服务会先给 agent 发一份操作守则：先看再动手、每步做完复核、
收尾带图交卷。规矩不是写给人看的摆设，是写进它工作流程里的。

小提醒：Linux 上的 Chromium 系浏览器有个脾气，桌面不开无障碍开关，
它就不肯交出界面结构。`install.sh` 会替你打开；没开的话，
浏览器窗口在 agent 眼里是隐形的（截图和坐标工具照样能用）。

目前这套在 Linux 主机上完整验通；Mac / Windows 主机先用浏览器
观看那条路，agent 操作的验证还没轮到它们。

## 进阶：自己摆这台电视

上面的一条命令是给大多数人的。如果你想自己掌控部署，
或者主机躲在 NAT 后面、外网够不着，看这里。

### 同源部署（形态 A）

门户、查看器、引擎共用同一个 HTTPS 地址。想完整地用会话和临时链接，
就用这个形态。在引擎所在的主机上跑 Caddy，把你的 HTTPS 主机名指过去。

1. 用[现在的 Node.js LTS 版本](https://nodejs.org/en/download)把静态包构建出来。

   ```sh
   npm ci
   npm run build
   ```

2. 启动引擎。把 `https://example.com` 换成你门户实际用的 HTTPS 地址。

   ```sh
   screen-relay up -d --audio-output off --mic off --public https://example.com
   ```

#### Caddyfile

把 `example.com` 换成你的主机名，把
`/absolute/path/to/relay-anywhere/dist` 换成构建目录的实际绝对路径。

```caddy
example.com {
	@engine path /capabilities /metrics /screenshot.png /input /clipboard /grants/* /stream /control
	handle @engine {
		reverse_proxy 127.0.0.1:8080
	}
	handle {
		root * /absolute/path/to/relay-anywhere/dist
		file_server
	}
}
```

改完先验一遍再重载 Caddy：`caddy validate --config Caddyfile --adapter caddyfile`。
如果 Caddy 前面还套了别的代理，记得把浏览器带来的 `Origin`、`Authorization`
和 WebSocket 子协议头原样透传过去，缺了哪个都可能出问题。

打开门户的时候，把会话令牌拼在地址后面
——`https://<your-origin>/#token=<token>`，令牌用
`screen-relay status --show-token` 能看到——门户会自动把同机引擎登记为它的
本机会话。令牌存在你当前这个浏览器里。要分享给别人，
用会话详情里的临时访客证：只看的只能看桌面，能操作的还能申请接管。

### 跨源门户（形态 B）

门户和引擎不在同一个地址，也不是不行，只是要多留个心。添加会话时把引擎
地址填上；引擎那边得允许门户这个源发起带会话令牌的 WebSocket 连接；
浏览器访问引擎的 HTTP 接口，还得过引擎 CORS 策略这一关。要是 HTTP 探测
过不去，门户照样能打开查看器、试着建 WebSocket 连接。临时链接请通过
同源部署签发。

### 主机在内网怎么办

relay-anywhere 只认引擎的**地址**。这个地址是怎么变得能访问的，它不管。
主机要是躲在 NAT 后面，或者在你说了不算的网络里，就从下面两个隧道里
挑一个。两个都不会动上面的同源配置，只是换了个方式把流量送过去，
所以功能上不会缩水。

| 路线 | 何时选它 | 谁能打开这个地址 | 现成配置 |
| --- | --- | --- | --- |
| Cloudflare Tunnel | 想要一条稳定的公网链接，能收藏、能发给别人 | 任何拿到链接的人（桌面还有令牌和访客证守着） | [`deploy/examples/cloudflare-tunnel/`](deploy/examples/cloudflare-tunnel/) |
| Tailscale | 只想让自己和自己的设备够得着这台桌面 | 登录了你的 tailnet 的设备——公网上什么都不暴露 | [`deploy/examples/tailscale/`](deploy/examples/tailscale/) |

- **Cloudflare Tunnel**——主机上的 `cloudflared` 主动往外连 Cloudflare，
  把你的主机名映射回本地的门户+引擎。不用开入站端口，地址固定不变，
  访客证照样能用。想先随手试一次，还有免账号的快速隧道。具体步骤
  和配置在上面那个文件夹的 README 里。
- **Tailscale**——主机加入你的私有 tailnet，Tailscale Serve 用 HTTPS
  把同一个源发布在主机的 tailnet 名字下。这是最稳妥的一条路，代价是：
  每台想看桌面的设备——包括你发访客证给的那个人——都得装 Tailscale
  并且登录。人在公网上直接打开门户，是够不到 tailnet 地址的。完整的
  步骤、配置和这条提醒，都在上面文件夹的 README 里。

### 把画面嵌进自己的网页

想把桌面放进自己网页的一角或一个小窗里？可以直接嵌入查看器，
也可以自己画画面，但别忘了把键盘也接上。两种做法都在
[`deploy/examples/embed/`](deploy/examples/embed/) 里。

## 状态

**v1.3.1 已发布。** 连拍达到采样时限时，已拍好的图片会随实际拍摄数量一起返回。高像素密度的手机模拟视口现在可直接按目标尺寸截图。

新增只读 MCP 工具 `screenshot_burst`，适合查看元素列表无法呈现的短动画。传入 `{"reason":"检查画布过渡效果","count":6,"interval_ms":250,"max_edge":960}`，从调用时开始连拍，按顺序返回图片和相对请求时间。截图较慢时实际间隔会延长。
[v1.3.1 发布说明](https://github.com/xcbaoer6/relay-anywhere/releases/tag/v1.3.1)。

## 与 screen-relay 的关系

relay-anywhere 是个独立的配套项目，用的是 screen-relay 的协议，跟上游
互通。上游归 Vercel Labs，以 Apache-2.0 发布。这个项目和 Vercel 没有
隶属关系，人家也没给它背书。

## 许可证——AGPLv3 + 双授权

relay-anywhere 版权所有 (C) 2026 Sift Bao (xcbaoer6)。

它是自由软件，按 **GNU Affero 通用公共许可证 v3.0**（见 [LICENSE](LICENSE)）
发布。说白了：

- 你可以拿去用、去研究、去改、去再分发。
- 但你只要改了——哪怕只是把改过的版本架成网络服务给别人用——你的修改
  也**必须**按 AGPLv3 开源。想闭源分叉？没有这条路。

**商用要单独拿许可。** 如果你想绕开 AGPL 的义务商用 relay-anywhere
（比如塞进闭源或者收费的产品、服务里），先找版权人拿到书面授权再说。
GitHub 上联系：[@xcbaoer6](https://github.com/xcbaoer6)。

使用本软件须遵守随附的使用条款，见仓库根目录的 TERMS.md 文件。

---

中文说明：本项目按 AGPLv3 开源，任何改动（包括拿去架设网络服务）都必须同样开源；
商业使用须事先获得版权人书面授权，详见上文。
