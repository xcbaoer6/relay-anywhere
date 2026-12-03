# relay-anywhere

[English](README.md) | 简体中文

**在任何地方控制一台桌面——只要有浏览器，它就能当控制器。**

relay-anywhere 基于 Vercel Labs 的 [screen-relay](https://github.com/vercel-labs/screen-relay)
协议构建。screen-relay 把一台桌面（一台 Linux 虚拟机、沙盒或容器，或者一台
已登录的 Mac 或 Windows 电脑的桌面）以 H.264 流的形式送进浏览器，让人类和
AI 智能体都能观看、点击、打字和截图。

这意味着控制端从来不绑定某个平台：手机、平板或另一台电脑，打开的都是同一个
查看器页面，驱动的都是同一个会话。relay-anywhere 就是这个通用接入层的家——
一个浏览器入口，不需要为每个平台各做一个客户端应用。

## 状态

**v0.1.0 已发布**——首个公开发布版本。它交付了已验证的端到端链路：

1. 一台主机桌面上运行着的 screen-relay 会话。
2. 从手机或电脑浏览器打开门户和查看器。
3. 观看、接管、操作桌面、释放控制——外加限时授权链接，被吊销或到期即终止。

完整链路在发布时对着一台真实的 screen-relay 引擎、经一个公网隧道地址实测过；
包含什么、已知限制是什么，见
[v0.1.0 发布说明](https://github.com/xcbaoer6/relay-anywhere/releases/tag/v0.1.0)，
都写得明明白白。后续平台工作随范围确定，记在仓库的 issues 里。

## 快速上手——大约 10 分钟跑通

你需要三样东西：一台**主机**（它的桌面将被控制；可以是 Linux 虚拟机、沙盒
或容器，也可以是 Mac/Windows 电脑）、主机上的
[screen-relay](https://github.com/vercel-labs/screen-relay) 引擎，以及控制端的
**任意浏览器**。不用装客户端应用，不用注册账号。

1. **在主机上启动桌面会话。** 按 screen-relay 自己的指南安装它，然后启动。
   先就这样简单地启动——第 3 步会用它的公网地址重启它：

   ```sh
   screen-relay up -d
   screen-relay status --show-token   # note the session token
   ```

2. **构建门户**（在主机上，或在任何地方构建后把 `dist/` 拷到主机）。
   使用当前的 Node.js LTS：

   ```sh
   npm ci
   npm run build
   ```

3. **用一个地址同时提供门户和引擎。** 这是最关键的一步：门户页面和引擎必须
   共用同一个 HTTPS 源（origin），否则浏览器不会让页面完整地与引擎通信
   （可能能看，但控制和分享链接不行）。下面
   [同源部署（形态 A）](#同源部署形态-a)里的 Caddy 配置做的正是这件事。
   用那个地址重启引擎：

   ```sh
   screen-relay down
   screen-relay up -d --public https://example.com
   ```

4. **打开门户并添加会话。** 把第 1 步的令牌以片段（fragment）形式拼到你的
   地址后面——`https://example.com/#token=<token>`——然后打开它：门户会
   自动把这个源的引擎登记为它的本机会话，之后在那个浏览器里用裸地址也能
   照常打开。（等价做法：打开裸地址，选**添加会话**（Add session），引擎
   地址留空（同源），手动粘贴令牌。）连接——你应该能看到实时桌面；点进去
   即可接管。

5. **想让别人进来？** 打开会话详情，签发一条临时授权链接，而不是分享你的
   令牌。查看授权让对方只能观看；控制授权还允许对方接管。授权会自行到期，
   也可随时吊销。

主机没有公网地址，或者你想从自己的网络之外访问它？从下面两个
[远程访问配方](#远程访问配方)里选一个——它们只改变第 3 步那个地址如何被
访问，其余一概不变。

## 同源部署（形态 A）

门户、查看器和引擎共用一个 HTTPS 源。这是完整会话访问和临时链接的主要
部署形态。在与引擎相同的主机上运行 Caddy，并把你的 HTTPS 主机名指向 Caddy。

1. 用[当前的 Node.js LTS 版本](https://nodejs.org/en/download)构建静态包。

   ```sh
   npm ci
   npm run build
   ```

2. 启动引擎。把 `https://example.com` 换成你门户的确切 HTTPS 源。引擎可以
   保持它的默认回环地址，因为 Caddy 就在同一台主机上。

   ```sh
   screen-relay up -d --public https://example.com
   ```

   引擎接受为浏览器请求配置的源。见
   [screen-relay 的远程访问指南](https://screen-relay.dev/docs/remote-access)。

### Caddyfile

把 `example.com` 换成同一个主机名，把
`/absolute/path/to/relay-anywhere/dist` 换成构建目录的绝对路径。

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

在重新加载 Caddy 之前，先用 `caddy validate --config Caddyfile --adapter caddyfile`
验证 Caddyfile。在 Caddy 前面再加任何代理时，要保留浏览器带来的 `Origin`、
`Authorization` 和 WebSocket 子协议头。

打开门户时，把会话令牌以片段形式拼在后面——
`https://<your-origin>/#token=<token>`，令牌由
`screen-relay status --show-token` 显示——门户会自动把同机引擎登记为它的
本机会话。（选**添加会话**（Add session）、引擎地址留空、手动输入令牌，
效果相同。）门户把令牌存在当前浏览器配置文件里。分享访问时，用会话详情
里的临时授权。拿到查看授权的人能看到桌面。拿到控制授权的人还可以申请接管。

## 跨源门户（形态 B）

当门户使用不同的源时，添加会话时要设置引擎地址。引擎必须允许门户源发起
会话令牌 WebSocket。浏览器对引擎 HTTP 端点的访问受引擎的 CORS 策略约束。
当 HTTP 探测不可用时，门户仍可打开查看器，尝试建立 WebSocket 连接。临时
链接请通过同源部署签发。

## 远程访问配方

relay-anywhere 只跟引擎**地址**打交道——它不关心这个地址是怎么变得可达的。
如果主机在 NAT 后面、或在你控制不了的网络里，用下面两个隧道之一。两者都
保留上面完整的同源配置；它们只改变承载流量的方式，所以哪种方式都不会降级。

| 路线 | 何时选它 | 谁能打开这个地址 | 现成配置 |
| --- | --- | --- | --- |
| Cloudflare Tunnel | 你想要一条稳定的公网链接，可以收藏、也可以发给别人 | 任何拿到链接的人（桌面仍由令牌和授权把守） | [`deploy/examples/cloudflare-tunnel/`](deploy/examples/cloudflare-tunnel/) |
| Tailscale | 只有你和你自己的设备应该能到达这台桌面 | 登录了你的 tailnet 的设备——不对公网互联网暴露任何东西 | [`deploy/examples/tailscale/`](deploy/examples/tailscale/) |

- **Cloudflare Tunnel**——主机上的 `cloudflared` 向外连到 Cloudflare，
  把你的主机名映射到本地的门户+引擎源。没有入站端口，地址保持不变，
  授权链接照常工作。还有免账号的快速隧道可供一次性试用。步骤和配置：
  见上面文件夹里的 README。
- **Tailscale**——主机加入你的私有 tailnet，Tailscale Serve 以 HTTPS
  把同一个源发布在主机的 tailnet 名字下。最安全的选项，但每台观看设备
  （包括你把授权链接发给的任何人）都必须运行 Tailscale 并已登录——从
  公网互联网打开的门户到不了 tailnet 地址。完整的步骤、配置和这条警告：
  见上面文件夹里的 README。

## 与 screen-relay 的关系

relay-anywhere 是一个独立的配套项目。它复用 screen-relay 协议，与上游
screen-relay 互通；上游由 Vercel Labs 以 Apache-2.0 许可发布。本项目与
Vercel 无隶属关系，也未获其背书。

## 许可证——AGPLv3 + 双授权

relay-anywhere 版权所有 (C) 2026 Sift Bao (xcbaoer6)。

它是自由软件，依 **GNU Affero 通用公共许可证 v3.0**（见 [LICENSE](LICENSE)）
发布。说白了：

- 你可以使用、研究、修改和再分发它。
- 如果你修改它——包括把修改版作为网络服务运行给他人使用——你**必须**
  同样以 AGPLv3 发布你的修改。本代码不存在闭源分叉。

**商业使用需要单独的许可。** 如果你想在不受 AGPL 义务约束的情况下商业
使用 relay-anywhere（例如放进闭源或付费的产品或服务里），必须事先取得
版权人的书面授权。经 GitHub 联系：[@xcbaoer6](https://github.com/xcbaoer6)。

---

中文说明：本项目按 AGPLv3 开源，任何改动（包括拿去架设网络服务）都必须同样开源；
商业使用须事先获得版权人书面授权，详见上文。
