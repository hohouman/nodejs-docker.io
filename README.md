# python-docker.io

Docker 镜像仓库代理（单文件版），移植自 [CF-Workers-docker.io](https://github.com/cmliu/CF-Workers-docker.io) / nodejs-docker.io。

使用 `aiohttp` 实现，**单文件 `app.py` + `requirements.txt`**，无需 Dockerfile，可直接部署到 [wasmer.io](https://wasmer.io) 等平台。

## 功能

- 中转 Docker 官方仓库（`registry-1.docker.io`）请求
- 支持 `quay` / `gcr` / `k8s` / `ghcr` / `cloudsmith` / `nvcr` 等上游路由
- 处理 `/token` 认证，自动为 `/v2/.../manifests|blobs|tags` 获取 Bearer Token
- 重写 `Www-Authenticate` 与 `Location`，保证 `docker pull` 正常工作
- 浏览器访问 `/` 显示镜像搜索页（伪装页 / 302 跳转可配置）
- 屏蔽指定爬虫 UA（默认 `netcraft`）

## 本地运行

```bash
pip install -r requirements.txt
python3 app.py          # 监听 PORT 环境变量，默认 3000
```

## 部署到 wasmer.io

仓库只需两个文件：`app.py` 和 `requirements.txt`。推送后平台会按 `requirements.txt` 安装 `aiohttp` 并运行 `python3 app.py`，自动绑定其分配的 `PORT`。

```bash
wasmer deploy
```

## 用法

```bash
# 拉取官方镜像
docker pull <你的域名>/library/nginx

# 拉取你的镜像
docker pull <你的域名>/hohou/hello
```

## 环境变量

| 变量 | 说明 | 默认 |
|------|------|------|
| `PORT` / `SERVER_PORT` | 监听端口 | `3000` |
| `HUB_HOST` | 默认仓库主机 | `registry-1.docker.io` |
| `FETCH_TIMEOUT_MS` | 上游请求超时（毫秒） | `30000` |
| `URL302` | 访问 `/` 时 302 跳转到该地址 | 无 |
| `URL` | 访问 `/` 时代理到该地址（`nginx` 显示伪装页） | 无 |
| `UA` | 额外屏蔽的爬虫 UA（逗号分隔） | 无 |
| `ALLOWED_HOSTS` | 上游白名单（设置后启用严格模式） | 无 |
| `DEBUG` | 设为 `1` 开启 debug 日志 | 无 |

## 实现说明

- 全部代理逻辑（路由、token 获取、响应头重写、流式转发）集中在 `app.py`
- 出站请求使用共享的 `aiohttp.ClientSession`，禁用自动重定向以手动重写 `Location`
- `Www-Authenticate` 的 `realm` 会被改写为本服务的 `/token` 端点（优先读取 `X-Forwarded-Proto`，适配 Railway / wasmer 等 TLS 终止代理）
