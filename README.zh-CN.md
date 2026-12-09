# relay-anywhere

[English](README.md) | 简体中文

**有浏览器就能控制一台桌面，不管你人在哪儿。**

relay-anywhere 站在 Vercel Labs 的 [screen-relay](https://github.com/vercel-labs/screen-relay)
协议上做事。screen-relay 干的活很直接：把一台桌面——Linux 虚拟机、沙盒、容器都行，
你日常用的 Mac 或 Windows 电脑也行——变成一路 H.264 视频流送进浏览器。人也好，
AI 智能体也好，都能看、能点、能打字、能截图。

所以控制端根本不用挑设备。手机、平板、另一台电脑，打开的都是同一个查看器页面，
操作的都是同一个会话。relay-anywhere 就是给这层通用接入做的门户：一个浏览器入口，
省得每个平台单独写一个客户端。

## 状态

**v0.3.1 已经发布**，这一版是手机查看器布局更新：更紧凑的竖屏操作区、竖横两个方向都修好的画面装框、操作时收成可拖拽小球的顶栏。它在 v0.3.0_2 的基础上发布；下面介绍的 MCP 桥保持不变。
v0.2.0 的主角是 agent：relay-anywhere 自带一个
MCP 服务：你自己的 AI agent 连上它，就能操作你在浏览器里看着的同一块
桌面——你怎么用鼠标，它就怎么用工具。

- **一个 MCP，两种操作方式。** 能读懂界面的走语义路线：经
  [agent-desktop](https://github.com/vercel-labs/agent-desktop) 适配器
  读无障碍树、按元素点击和打字；界面树看不见的地方（canvas、游戏、
  自绘界面），走 relay 自己的画面通道截图、按坐标点按，两条路兜底。
- **控制权永远只有一个主人。** agent、浏览器前的人、主机上的命令行，
  共用引擎那一个控制会话。真人一旦接管，agent 的写操作立刻停手，
  回一句明确的 `HUMAN_HAS_CONTROL`，不跟人抢鼠标。
- **交活要带证据，不许空口汇报。** 服务连上时先给 agent 发一份操作
  守则：先看再动手、每步做完复核、收尾必须调 `task_done`——它会当场
  截一张结果图，附在完成报告里。
- **令牌进门。** MCP 入口用令牌鉴权：只存哈希、签发时只露一次面、
  随时可吊销，而且吊销立即生效，连已经连着的客户端也一起断。
- **一条命令装齐。** `./install.sh` 在 Linux 主机上把引擎、语义适配器、
  MCP 桥一次装好、全部拉起来、自检一遍，最后把观看链接、MCP 地址、
  令牌和一份能直接粘贴的 agent 配置打印出来。
- **更新自己找上门。** 桥每天最多查一次有没有新版。查到后，
  `session_info` 会带上更新通知，操作守则要求连着的 agent 在开工前
  转告你、问你要不要更新——不许静默把自己换掉。你点头，跑一条
  `./install.sh --update` 就行：重建、重启、验活，失败自动回滚旧版。
  嫌问着烦？`./install.sh --auto-update` 装的时候顺手注册一个每
  10 分钟一轮的定时器，之后全自动更新——但只在桌面空闲时才装，
  绝不打断正在进行的操作，agent 也能转告你它在等空闲。更新只
  重启桥，你在浏览器里看桌面不受影响。

现在验通的链路是四条：

1. 主机上跑着一个 screen-relay 会话；
2. 拿手机或电脑的浏览器打开门户和查看器；
3. 看桌面、接管、操作、完事释放——还能发限时授权链接，对方用完、你吊销、
   或者时间一到，链接自己就废了；
4. agent 走 MCP 连进来，在同一条「单一主人」规矩下操作同一块桌面，
   干完活带图交卷。

发布之前，两条链路都对着一台真的 screen-relay 引擎、走公网隧道地址，
从头到尾实测过。这一版到底包含什么、哪些地方还有限制，
[v0.3.1 发布说明](https://github.com/xcbaoer6/relay-anywhere/releases/tag/v0.3.1)
里都写清楚了，不藏着。

## 快速上手——大约 10 分钟跑通

先备齐三样东西：一台**主机**，就是桌面要被控制的那台（Linux 虚拟机、沙盒、
容器，或者 Mac/Windows 电脑）；主机上装好
[screen-relay](https://github.com/vercel-labs/screen-relay) 引擎；再加上你手边
随便一个浏览器。客户端不用装，账号不用注册。

1. **在主机上把桌面会话跑起来。** 照 screen-relay 的指南安装 0.2.0 或更高版本。
   启动时关闭桌面音频和麦克风。第 3 步会加上公网地址再启动：

   ```sh
   screen-relay up -d --audio-output off --mic off
   ```

2. **把门户构建出来**（在主机上构建，或者在哪儿构建好把 `dist/` 拷过去都行）。
   Node.js 用现在的 LTS 版：

   ```sh
   npm ci
   npm run build
   ```

3. **让门户和引擎共用一个地址。** 这一步最要紧：门户页面和引擎必须挂在
   同一个 HTTPS 源（origin）下面，不然浏览器只让页面跟引擎说一半话——画面
   可能看得见，但控制和分享链接都用不了。下面
   [同源部署（形态 A）](#同源部署形态-a)里的 Caddy 配置就是干这个的。
   拿这个地址把引擎重启：

   ```sh
   screen-relay down
   screen-relay up -d --audio-output off --mic off --public https://example.com
   screen-relay status --show-token   # 记下会话令牌
   ```

4. **打开门户，把会话加上。** 把第 3 步拿到的令牌拼在地址后面
   ——`https://example.com/#token=<token>`——打开它：门户会自动把这个源
   下面的引擎登记成它的本机会话。登记过一次，之后在同一个浏览器里直接开
   裸地址就行。（也可以打开裸地址，点**添加会话**（Add session），引擎
   地址留空，手动粘贴令牌，效果一样。）连上之后你会看到实时桌面，
   点进去就能接管。

5. **想拉别人进来？** 别直接把你的令牌发出去。打开会话详情，签发一条
   临时授权链接：查看授权只能看，控制授权还能接管。授权到点自己过期，
   你想提前收回也可以随时吊销。

主机没有公网地址？或者你想从外网访问家里、公司里的主机？下面两个
[远程访问配方](#远程访问配方)挑一个就行——它们只改第 3 步那个地址怎么
被够到，其他步骤一个字都不用动。

## 让 agent 来操作——MCP

MCP 桥跑在主机上、贴着桌面会话，给 agent 的是一整套操作桌面的工具：

- **看**：`list_windows`、`snapshot`、`find_element`、`get_element`
  读无障碍树；`screenshot` 直接看屏幕本身。
- **按元素动手**：`click`、`type_text`、`set_value`、`press_key`、
  `scroll`、`launch_app`、`close_app`、`focus_window`。
- **按坐标动手**：`pointer_click`、`pointer_move`、`pointer_type`、
  `pointer_key`、`pointer_scroll`，走 relay 的控制会话，专治界面树
  看不见的表面。
- **守规矩**：`control_request` / `control_release` / `control_status`
  管控制权归谁；`task_done` 收尾交活，自带一张结果截图。

**安装（Linux）**：把这个仓库拉到主机上，跑一句：

```sh
./install.sh
```

脚本会装好 Node.js 22（缺了才装）、锁定版本的 `screen-relay` 和
`agent-desktop`，把 `mcp/` 里的桥构建好、注册成 systemd 服务，
拉起桌面会话，自检，最后打印你需要的一切：观看链接、MCP 地址
（默认 `http://127.0.0.1:8090/mcp`）、令牌，以及两种 agent 配置——
支持 HTTP MCP 的 agent 用远程版，只认 stdio 的用仓库自带的垫片
（`mcp/dist/shim.js`）。把配置粘进你的 agent，就算接上了。

令牌随时在主机上管理：

```sh
node /opt/relay-anywhere/mcp-bridge/dist/server.js token issue --name <名字>
node /opt/relay-anywhere/mcp-bridge/dist/server.js token list
node /opt/relay-anywhere/mcp-bridge/dist/server.js token revoke <id 或名字>
```

几句要紧的：

- 令牌是 MCP 入口唯一的钥匙，拿到它的人就能指挥 agent 操作这块
  桌面。端口只放在你信得过的网络里，或者跟门户一样，藏到隧道 /
  反向代理后面去。
- Linux 上的 Chromium 系浏览器有个脾气：桌面不开无障碍开关，它就
  不肯交出界面树。`install.sh` 会替你打开；没开的话，浏览器窗口在
  语义工具眼里是隐形的（截图和坐标工具照样能用）。
- 这套 MCP 融合目前在 Linux 主机上验通；Mac / Windows 主机先用
  浏览器那条路，MCP 的验证还没轮到它们。

## 同源部署（形态 A）

门户、查看器、引擎共用同一个 HTTPS 源。想完整地用会话和临时链接，就用
这个形态。在引擎所在的主机上跑 Caddy，把你的 HTTPS 主机名指过去。

1. 用[现在的 Node.js LTS 版本](https://nodejs.org/en/download)把静态包构建出来。

   ```sh
   npm ci
   npm run build
   ```

2. 启动引擎。把 `https://example.com` 换成你门户实际用的 HTTPS 源。引擎的
   监听地址保持默认的回环就行，Caddy 在同一台主机上，够得着。

   ```sh
   screen-relay up -d --audio-output off --mic off --public https://example.com
   ```

   引擎会认你为浏览器请求配的那个源。细节看
   [screen-relay 的远程访问指南](https://screen-relay.dev/docs/remote-access)。

### Caddyfile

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
本机会话。（点**添加会话**（Add session）、引擎地址留空、手动填令牌，
也一样。）令牌存在你当前这个浏览器里。要分享给别人，用会话详情里的
临时授权：查看授权只能看桌面，控制授权还能申请接管。

## 跨源门户（形态 B）

门户和引擎不在同一个源，也不是不行，只是要多留个心。添加会话时把引擎
地址填上；引擎那边得允许门户这个源发起带会话令牌的 WebSocket 连接；
浏览器访问引擎的 HTTP 接口，还得过引擎 CORS 策略这一关。要是 HTTP 探测
过不去，门户照样能打开查看器、试着建 WebSocket 连接。临时链接请通过
同源部署签发。

## 远程访问配方

relay-anywhere 只认引擎的**地址**。这个地址是怎么变得能访问的，它不管。
主机要是躲在 NAT 后面，或者在你说了不算的网络里，就从下面两个隧道里
挑一个。两个都不会动上面的同源配置，只是换了个方式把流量送过去，
所以功能上不会缩水。

| 路线 | 何时选它 | 谁能打开这个地址 | 现成配置 |
| --- | --- | --- | --- |
| Cloudflare Tunnel | 想要一条稳定的公网链接，能收藏、能发给别人 | 任何拿到链接的人（桌面还有令牌和授权守着） | [`deploy/examples/cloudflare-tunnel/`](deploy/examples/cloudflare-tunnel/) |
| Tailscale | 只想让自己和自己的设备够得着这台桌面 | 登录了你的 tailnet 的设备——公网上什么都不暴露 | [`deploy/examples/tailscale/`](deploy/examples/tailscale/) |

- **Cloudflare Tunnel**——主机上的 `cloudflared` 主动往外连 Cloudflare，
  把你的主机名映射回本地的门户+引擎。不用开入站端口，地址固定不变，
  授权链接照样能用。想先随手试一次，还有免账号的快速隧道。具体步骤
  和配置在上面那个文件夹的 README 里。
- **Tailscale**——主机加入你的私有 tailnet，Tailscale Serve 用 HTTPS
  把同一个源发布在主机的 tailnet 名字下。这是最稳妥的一条路，代价是：
  每台想看桌面的设备——包括你发授权链接给的那个人——都得装 Tailscale
  并且登录。人在公网上直接打开门户，是够不到 tailnet 地址的。完整的
  步骤、配置和这条提醒，都在上面文件夹的 README 里。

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
