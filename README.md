# 🐳 nodejs-docker.io

`CF-Workers-docker.io` 的 **Node.js / Docker 容器化移植版**。

原项目基于 Cloudflare Workers 运行，本项目将其核心代理逻辑改写为一个可独立部署为 Docker 容器的 Node.js 服务，功能与原版完全一致：

- 中转 Docker 官方镜像仓库（`registry-1.docker.io`）请求
- 支持 `quay` / `gcr` / `k8s` / `ghcr` / `cloudsmith` / `nvcr` 等上游仓库路由
- 自动处理 `/token` 认证、`/v2/.../manifests|blobs|tags` 的 Bearer Token 获取
- 重写 `Www-Authenticate` 与 `Location`，保证 Docker 客户端可正常 `pull`
- 浏览器访问 `/` 显示镜像搜索页（伪装页 / 跳转可配置）
- 屏蔽指定爬虫 UA（默认 `netcraft`）

## 📁 目录结构

```
nodejs-docker.io/
├── server.js                      # Express 代理服务（核心逻辑）
├── package.json
├── Dockerfile
├── .dockerignore
├── docker-compose.yml
└── .github/workflows/build.yml    # 自动构建并推送镜像到 GHCR
```

## 🚀 本地运行

### 方式一：docker compose（推荐）

```shell
docker compose up -d --build
```

### 方式二：docker run

```shell
docker run -d --name nodejs-docker.io -p 3000:3000 nodejs-docker.io
```

### 方式三：直接运行 Node.js

```shell
npm install
npm start
```

## ⚙️ 环境变量

| 变量名 | 示例 | 必填 | 说明 |
| -- | -- | -- | -- |
| `PORT` | `3000` | 否 | 服务监听端口 |
| `HUB_HOST` | `registry-1.docker.io` | 否 | 覆盖默认上游仓库地址 |
| `URL302` | `https://example.com` | 否 | 主页 302 跳转地址 |
| `URL` | `nginx` | 否 | 主页伪装（设为 `nginx` 显示 nginx 默认页，否则代理到该 URL） |
| `UA` | `netcraft` | 否 | 追加需屏蔽的爬虫 UA，空格/换行分隔 |
| `ALLOWED_HOSTS` | `registry-1.docker.io,ghcr.io` | 否 | **SSRF 防护白名单**：设置后仅允许列表内的上游主机；未设置则保持原开放代理行为 |
| `FETCH_TIMEOUT_MS` | `30000` | 否 | 上游请求超时时间（毫秒），超时后中断并释放连接 |
| `LOG_LEVEL` | `info` | 否 | 日志级别：`error` / `info` / `debug`（或设 `DEBUG=1` 开启 debug） |

### 🔒 SSRF 防护说明

`ns` / `hubhost` 查询参数允许客户端指定任意上游主机，若服务暴露在公网，攻击者可将其作为开放代理或用于访问内网/云元数据（SSRF）。默认行为保持与原版一致的「开放代理」，以便灵活指定上游；若需加固，请设置 `ALLOWED_HOSTS` 白名单，例如：

```shell
docker run -d --name nodejs-docker.io -p 3000:3000 \
  -e ALLOWED_HOSTS="registry-1.docker.io,ghcr.io,quay.io,gcr.io" \
  nodejs-docker.io
```

设置后，仅白名单内的上游主机可被代理，其余返回 `403 Forbidden`。

### 🌐 CORS 预检

服务自动响应浏览器的 CORS 预检（`OPTIONS` 且带 `Access-Control-Request-Headers`），返回 `Access-Control-Allow-Origin: *`、`Access-Control-Allow-Methods` 与 `Access-Control-Max-Age: 1728000`，便于 Web 客户端跨域拉取。无需额外配置。

## 🐳 如何使用？

假设服务运行在 `http://localhost:3000`：

### 1. 镜像路径前加地址

```shell
docker pull localhost:3000/library/nginx:latest
docker pull localhost:3000/stilleshan/frpc:latest
```

### 2. 一键设置镜像加速

修改 `/etc/docker/daemon.json`：

```shell
sudo mkdir -p /etc/docker
sudo tee /etc/docker/daemon.json <<-'EOF'
{
  "registry-mirrors": ["http://localhost:3000"]
}
EOF
sudo systemctl daemon-reload
sudo systemctl restart docker
```

> 注意：容器场景下通常使用 HTTP，daemon.json 中镜像地址用 `http://` 并确认 Docker 已允许不安全仓库。

### 3. 指定上游仓库

通过 `hubhost` / `ns` 查询参数切换上游，例如访问 `ghcr.io`：

```
http://localhost:3000/v2/...?hubhost=ghcr.io
```

或直接通过子路径/域名方式（与原 Worker 的 `hostTop` 路由一致）。

## 🔧 GitHub Actions 自动构建并推送镜像到 GHCR

工作流文件：`.github/workflows/build.yml`

- **触发条件**：推送到 `main` 分支、打 `v*` 标签、`pull_request` 到 `main`，以及手动 `workflow_dispatch`。
- **产物**：自动构建 `linux/amd64` 与 `linux/arm64` 多架构镜像，并推送到 GitHub Container Registry（GHCR）。
- **镜像地址**：`ghcr.io/<你的用户名>/nodejs-docker.io:<tag>`，tag 包含分支名、PR 号、语义化版本、commit sha，默认分支额外打 `latest`。

推送后拉取镜像：

```shell
docker pull ghcr.io/<你的用户名>/nodejs-docker.io:latest
```

> 需要在仓库 **Settings → Actions → General → Workflow permissions** 中保持 `Read and write permissions`（工作流内已声明 `packages: write`），GHCR 镜像默认私有，可在 **Packages** 页面将其设为公开。

## ⚠️ 免责声明

与上游项目一致：本项目仅用于学习与技术研究，请遵守相关服务条款，自行评估使用风险。
