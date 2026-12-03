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

**v0.1.1 已经发布**，这一版只动了文档：这份中文版 README 是新加的
（中英文两版顶部都能切换语言），中英文两版还都多了一节
「法律声明与使用条款」。代码一行没改，功能、行为和已知限制跟
v0.1.0 一模一样。该跑通的链路都跑通了：

1. 主机上跑着一个 screen-relay 会话；
2. 拿手机或电脑的浏览器打开门户和查看器；
3. 看桌面、接管、操作、完事释放——还能发限时授权链接，对方用完、你吊销、
   或者时间一到，链接自己就废了。

发布之前，这条链路对着一台真的 screen-relay 引擎、走一个公网隧道地址，
从头到尾实测过。这一版到底包含什么、哪些地方还有限制，
[v0.1.1 发布说明](https://github.com/xcbaoer6/relay-anywhere/releases/tag/v0.1.1)
里都写清楚了，不藏着。后面还要做的平台工作，范围定了就记在仓库的 issues 里。

## 快速上手——大约 10 分钟跑通

先备齐三样东西：一台**主机**，就是桌面要被控制的那台（Linux 虚拟机、沙盒、
容器，或者 Mac/Windows 电脑）；主机上装好
[screen-relay](https://github.com/vercel-labs/screen-relay) 引擎；再加上你手边
随便一个浏览器。客户端不用装，账号不用注册。

1. **在主机上把桌面会话跑起来。** 照 screen-relay 自己的指南装好、启动。
   先就这么起着——第 3 步会让它换个公网地址再重启一次：

   ```sh
   screen-relay up -d
   screen-relay status --show-token   # note the session token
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
   screen-relay up -d --public https://example.com
   ```

4. **打开门户，把会话加上。** 把第 1 步拿到的令牌拼在地址后面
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
   screen-relay up -d --public https://example.com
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

## 法律声明与使用条款

1. **用途限制**：本软件仅供个人为家人提供远程协助，以及个人学习、研究使用。除此之外的一切用途，包括但不限于商业用途、向公众或不特定第三方提供服务，均在禁止之列。
2. **商业限制**：未经版权人（Sift Bao）事先书面授权，禁止将本软件或其衍生作品用于任何商业目的。
3. **地域限制**：本软件不向中国大陆地区提供；中国大陆境内的任何个人或组织不得下载、安装、复制或使用本软件。
4. **无担保**：本软件按「现状」提供，版权人不作任何明示或默示的担保，包括但不限于适销性、特定用途适用性及不侵权担保。
5. **责任限制**：使用人自行承担使用本软件的全部风险与后果。因使用或无法使用本软件引起的任何损失或责任，包括但不限于数据丢失、设备损坏、经济损失，以及任何直接、间接、附带、特别或衍生损害，均与版权人及贡献者无关，版权人不承担任何责任。
6. **授权终止**：违反上述任一条款的，本软件的全部授权自动终止，使用人应立即停止使用，并销毁其持有的全部副本。

下载、安装或使用本软件，即视为已阅读并同意上述全部条款。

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

---

中文说明：本项目按 AGPLv3 开源，任何改动（包括拿去架设网络服务）都必须同样开源；
商业使用须事先获得版权人书面授权，详见上文。
