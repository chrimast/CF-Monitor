# CF-Monitor

已整合上游 2.8.7：自动发现建号、D1 批处理、站点/外观备份、多语言及通知语言、TCP/UDP 告警、上报尺寸保护和小组件更新。Docker/SQLite 与 Workers/D1 共用接口。完整提交覆盖、认证差异及本地验证见 [整合记录](docs/upstream-integration-2.8.7.md)。上游后续的 App 口令跳过验证和静态 UA Cookie 放行方案未采用，客户端继续走现有登录与 Turnstile 流程。

基于 [huilang-me/CF-Server-Monitor](https://github.com/huilang-me/CF-Server-Monitor) 的自用分支。

新增：**管理员反向终端**（方案 B）。探针主动连上 Worker，浏览器通过 xterm 使用本机 PTY。不依赖公网 22。

- 面板：https://github.com/chrimast/CF-Monitor
- Agent：https://github.com/chrimast/cfm-agent
- Worker 名：`cf-monitor`
- D1 名：`cf-monitor-db`
- 绑定名：`DB`（代码读取这个名字，不要改成 `db`）

不要复用现有 CF-Server-Monitor 的 Worker / D1 名称，避免撞库。

## 安全

终端默认关闭。后台点 **TERM** 会临时打开该机终端并进入工作台；关掉终端窗口后自动关闭。探针只有收到 `terminal_enabled=1` 才会连 `/agent/term`。拿到 `API_SECRET` 的人可以打开该机当前 Agent 用户的壳。这与原版「单向探针、无主控通道」不同，只适合自用。

Windows 终端本 MVP 未实现。

## 后台视觉

管理后台参考 [EdgeSSH](https://github.com/aozorae/EdgeSSH) 的工作台：近黑背景 `#080b10`、橙色强调 `#f4511e`、系统字体 + Cascadia/Consolas 等宽。Apache-2.0 布局灵感见 `NOTICE`。

## 部署前准备

需要：Cloudflare 账号、GitHub 账号、一条强随机 `API_SECRET`（探针上报密钥，也是后台初始密码）。

Cloudflare API Token 建议权限：

- Account Settings：Read
- Workers Scripts：Edit
- D1：Edit

Token 只放在 GitHub Secrets 或本机环境变量，不要提交进仓库，也不要发到聊天。

## 方式一：GitHub Actions（推荐）

仓库已有 `.github/workflows/deploy.yml`。推送 `main` 或在 Actions 里手动跑 `Deploy to Cloudflare Workers`。

1. 打开 [Cloudflare Dashboard → D1](https://dash.cloudflare.com/?to=/:account/workers/d1)，新建数据库，名称必须是 `cf-monitor-db`。记下 UUID（`database_id`）。
2. 复制 Cloudflare Account ID（Workers 概览页右侧）。
3. 按上面权限创建 API Token。
4. 打开 https://github.com/chrimast/CF-Monitor/settings/secrets/actions ，添加：

| Secret | 必填 | 说明 |
| --- | --- | --- |
| `CF_API_TOKEN` | 是 | Cloudflare API Token |
| `CF_ACCOUNT_ID` | 是 | Cloudflare Account ID |
| `D1_DATABASE_ID` | 是 | `cf-monitor-db` 的 UUID |
| `API_SECRET` | 是 | 探针密钥 + 后台初始密码 |

5. 推送 `main`，或 Actions → `Deploy to Cloudflare Workers` → Run workflow。
6. 当前线上地址：

```text
https://cf-monitor.chrimast.workers.dev
后台：https://cf-monitor.chrimast.workers.dev/admin#/admin
```

工作流会在 CI 里生成带真实 `database_id` 的 `wrangler.toml` 再 `wrangler deploy`，并写入 Worker Secret `API_SECRET`。仓库里的 `wrangler.toml` 没有真实 D1 UUID，只给本地测试用。

Workers 免费套餐全账号最多 5 条 Cron。当前部署只挂 **1 条**每分钟触发器；离线检测、资源告警、到期提醒、优选 IP 的实际执行间隔在后台「设置」里用下拉选择（例如每 5 分钟 / 每 6 小时）。默认：离线/告警每分钟，到期/优选每小时。

探针全天监控走 HTTP `POST /update`，历史图表、离线检测和告警不依赖 WSS。只有打开面板（约 2 分钟内）才允许 Agent WSS，避免 Durable Objects 时长被 24 小时长连接占满。Worker 和 Docker 共用这一逻辑。

未配置 `CF_ACCOUNT_ID` 时，push 不会部署（工作流 `check` 会跳过），避免空跑失败。

## 方式二：Cloudflare Dashboard 连接 GitHub

1. Cloudflare Dashboard → Workers & Pages → Create → 导入本仓库。
2. 构建命令：`npm run build:frontend`
3. 部署命令：`npx wrangler deploy`
4. 先创建 D1 `cf-monitor-db`，绑定名必须是 `DB`。
5. 在 Worker 的 Variables and Secrets 里添加 `API_SECRET`。
6. 确认 `wrangler.toml` 的 `name = "cf-monitor"`，不要和已有 `cf-server-monitor` 撞名。

## 方式三：一键 Deploy 按钮

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/chrimast/CF-Monitor)

向导里如果提示名称冲突，把 Worker / D1 改成 `cf-monitor` / `cf-monitor-db`。部署后立刻把默认 `API_SECRET` 换成强随机值，并登录后台改管理员密码。

长期使用仍建议方式一或方式二。

## 方式四：Docker Compose（自托管面板）

面板也可以跑在本机 Docker 里，数据用 SQLite 卷，不走 Cloudflare D1 / Durable Objects。探针 `cf-probe`、WAF Agent 仍装在被监控机器上，不要塞进这个面板容器。

```bash
git clone https://github.com/chrimast/CF-Monitor.git
cd CF-Monitor
export API_SECRET='换成足够长的随机值'
docker compose up -d --build
```

- 面板：`http://<主机>:8787`
- 后台：`http://<主机>:8787/admin#/admin`
- 健康检查：`GET /health`，应返回 `{"ok":true,"runtime":"docker"}`
- 数据：Compose 卷 `cf-monitor-data` → 容器 `/data/cf-monitor.sqlite`
- 环境变量：`API_SECRET`（必填，探针密钥 + 后台初始密码）、`API_USER_NAME`（默认 `admin`）

探针安装命令里的上报地址改成 `http://<主机>:8787`（或你的反代域名），路径仍是 `/update`。用户名默认 `admin`，初始密码等于 `API_SECRET`。

当前 Docker 部署覆盖：登录、添加服务器、探针 HTTP `/update`、探针 WSS `/update`（仅面板在看时）、服务器列表、SQLite 持久化、实时 WebSocket、反向终端、每分钟定时任务、SMTP、静态前端资源、DNSHub 账号和 WAF 节点。无人看面板时探针自动改 HTTP 上报，全天监控不受影响。

启动前必须设置强随机 `API_SECRET`。使用 SBX 时，通过 HTTPS 反向代理提供面板，并让 Agent 上报到完整的 `https://你的域名/update` 地址。

## SBX 远程订阅源

在 Docker Compose 的 `.env` 或 Worker 的环境变量中设置 `SBX_SOURCE_ORIGINS`，填入你信任的 HTTPS 站点，以英文逗号分隔，例如 `https://feed.example.com,https://backup.example.com:8443`。只填站点，包含实际端口，具体订阅地址在后台 **SBX → 远程订阅源** 添加。未配置允许名单时，远程下载不可用。

添加来源后，可在创建订阅时选用该来源。每个来源可开启自动刷新，默认关闭。开启后，现有定时任务每 6 小时刷新，失败后间隔 12 小时重试，也可以手动刷新。页面会显示上次尝试、上次成功和下次刷新时间。对外订阅使用最近一次成功下载的节点列表。含凭据的源地址请通过 HTTPS 后台添加。

## 首次使用

1. 打开 `/admin#/admin`
2. 用户名 `admin`，密码等于刚设置的 `API_SECRET`
3. 登录后立刻改后台用户名和密码。改密码不会改探针用的 `API_SECRET`
4. 添加服务器 → 复制安装命令 → 在目标机器执行（脚本仓库是 `chrimast/cfm-agent`）
5. Linux (systemd) 复制的是一行 `curl | sudo sh`，以 root 安装系统服务（`/usr/local/bin/cf-probe`）。反向终端和文件管理以 root 运行。OpenWrt/Alpine/群晖/FreeBSD/macOS/Windows 仍按所选系统安装。
6. 需要终端时：对该机点 **TERM** 进入工作台；右侧是文件管理。关掉窗口后自动关闭

探针上报地址：Cloudflare 部署用 Worker 的 `/update`，例如 `https://cf-monitor.<子域>.workers.dev/update`；Docker 部署用 `http://<主机>:8787/update`。

## 本机用 Wrangler 部署（有 Token 时）

```bash
export CLOUDFLARE_API_TOKEN='...'
export CLOUDFLARE_ACCOUNT_ID='...'
cd CF-Monitor
npm install
npx wrangler d1 list --json
# 没有 cf-monitor-db 再创建：
npx wrangler d1 create cf-monitor-db
npm run build:frontend
# 把返回的 UUID 写进临时 wrangler.toml 的 database_id，不要提交
npx wrangler deploy
printf '%s' "$API_SECRET" | npx wrangler secret put API_SECRET
```

手机操作不要跑 `wrangler login`：OAuth 回调是本机 `localhost`，用 API Token。

## 部署后核对

Cloudflare：

- Worker 名称是 `cf-monitor`，不是 `cf-server-monitor`
- D1 绑定名是 `DB`，库名是 `cf-monitor-db`
- `API_SECRET` 已出现在 Worker Secrets
- `/admin#/admin` 能打开登录页
- 未登录不能连终端 WebSocket

Docker：

- `GET /health` 返回 `runtime: docker`
- `API_SECRET` 不是默认 `changeme`
- 探针 `WORKER_URL` 指向该面板的 `/update`

## Agent

安装、日志、升级见 https://github.com/chrimast/cfm-agent 。服务名仍是 `cf-probe`。
