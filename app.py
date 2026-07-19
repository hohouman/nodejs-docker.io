#!/usr/bin/env python3
# -*- coding: utf-8 -*-
#
# python-docker.io —— Docker 镜像仓库代理（单文件版）
#
# 移植自 CF-Workers-docker.io / nodejs-docker.io，使用 aiohttp 实现，
# 适配 wasmer.io 等平台：只需本文件 + requirements.txt，无需 Dockerfile。
#
# 功能：
#   - 中转 Docker 官方仓库（registry-1.docker.io）请求
#   - 支持 quay / gcr / k8s / ghcr / cloudsmith / nvcr 等上游路由
#   - 处理 /token 认证与 /v2/.../manifests|blobs|tags 的 Bearer Token 获取
#   - 重写 Www-Authenticate 与 Location，保证 docker 客户端可正常 pull
#   - 浏览器访问 / 显示镜像搜索页（伪装页 / 302 跳转可配置）
#   - 屏蔽指定爬虫 UA（默认 netcraft）
#
# 部署（wasmer.io）：推送本仓库即可，平台会按 requirements.txt 安装 aiohttp
# 并运行 `python3 app.py`。监听 PORT 环境变量（默认 3000）。

import os
import re
import sys
import json
import asyncio
import logging
from aiohttp import web, ClientSession, ClientTimeout

# ---------------------------------------------------------------------------
# 配置
# ---------------------------------------------------------------------------

DEFAULT_HUB_HOST = os.environ.get("HUB_HOST", "registry-1.docker.io")
AUTH_URL = "https://auth.docker.io"

FETCH_TIMEOUT = float(os.environ.get("FETCH_TIMEOUT_MS", "30000")) / 1000.0
PORT = int(os.environ.get("SERVER_PORT") or os.environ.get("PORT") or 3000)

LOG_LEVEL = os.environ.get("LOG_LEVEL") or ("DEBUG" if os.environ.get("DEBUG") == "1" else "INFO")
logging.basicConfig(level=getattr(logging, LOG_LEVEL), format="%(asctime)s - %(levelname)s - %(message)s")
logger = logging.getLogger("python-docker.io")


def parse_ua_list(env_add):
    text = re.sub(r"[\t |\"'\r\n]+", ",", env_add)
    text = re.sub(r",+", ",", text)
    return [x for x in text.strip(",").split(",") if x]


blocked_uas = ["netcraft"]
if os.environ.get("UA"):
    blocked_uas += parse_ua_list(os.environ["UA"])

ROUTES = {
    "quay": "quay.io",
    "gcr": "gcr.io",
    "k8s-gcr": "k8s.gcr.io",
    "k8s": "registry.k8s.io",
    "ghcr": "ghcr.io",
    "cloudsmith": "docker.cloudsmith.io",
    "nvcr": "nvcr.io",
    "test": "registry-1.docker.io",
}

AUTH_SERVERS = {
    "registry-1.docker.io": {"base": "https://auth.docker.io", "service": "registry.docker.io"},
    "ghcr.io": {"base": "https://ghcr.io/token", "service": "ghcr.io"},
    "quay.io": {"base": "https://quay.io/v2/auth", "service": "quay.io"},
    "gcr.io": {"base": "https://gcr.io/v2/token", "service": "gcr.io"},
    "k8s.gcr.io": {"base": "https://gcr.io/v2/token", "service": "gcr.io"},
    "registry.k8s.io": {"base": "https://registry.k8s.io/v2/token", "service": "registry.k8s.io"},
    "docker.cloudsmith.io": {"base": "https://docker.cloudsmith.io/v2/auth", "service": "docker.cloudsmith.io"},
    "nvcr.io": {"base": "https://nvcr.io/v2/auth", "service": "nvcr.io"},
}


def auth_server_for(host):
    return AUTH_SERVERS.get(host, {"base": "https://auth.docker.io", "service": "registry.docker.io"})


ALLOWED_HOSTS = [s.strip() for s in os.environ.get("ALLOWED_HOSTS", "").split(",") if s.strip()]
STRICT_ALLOWLIST = len(ALLOWED_HOSTS) > 0


def is_allowed_host(host):
    return not STRICT_ALLOWLIST or host in ALLOWED_HOSTS


def route_by_hosts(host):
    if host in ROUTES:
        return ROUTES[host], False
    return DEFAULT_HUB_HOST, True


HOP_BY_HOP = {
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailers", "transfer-encoding", "upgrade",
}

# 共享的客户端会话（禁用自动重定向，便于手动重写 Location）
_client = None


def get_client():
    global _client
    if _client is None or _client.closed:
        _client = ClientSession(timeout=ClientTimeout(total=FETCH_TIMEOUT), auto_decompress=False)
    return _client


# ---------------------------------------------------------------------------
# 请求头 / URL 构造
# ---------------------------------------------------------------------------

def build_headers(request):
    h = {}
    for k in ("User-Agent", "Accept", "Accept-Language", "Accept-Encoding", "Cache-Control"):
        v = request.headers.get(k)
        if v:
            h[k] = v
    auth = request.headers.get("Authorization")
    if auth:
        h["Authorization"] = auth
    amz = request.headers.get("X-Amz-Content-Sha256")
    if amz:
        h["X-Amz-Content-Sha256"] = amz
    return h


def workers_url(request):
    proto = request.headers.get("X-Forwarded-Proto") or "https"
    host = request.headers.get("Host") or "localhost"
    return f"{proto}://{host}"


def build_url(host, path, params):
    query = "&".join(f"{k}={v}" for k, v in params)
    url = f"https://{host}{path}"
    if query:
        url += "?" + query
    return url


# ---------------------------------------------------------------------------
# 响应回写（流式）
# ---------------------------------------------------------------------------

async def pipe_response(resp, request, hub_host, cache_control=False):
    wk = workers_url(request)

    out_headers = {}
    www_auth = None
    location = None
    for k, v in resp.headers.items():
        lk = k.lower()
        if lk == "www-authenticate":
            www_auth = v
            continue
        if lk == "location":
            location = v
            continue
        if lk in HOP_BY_HOP or lk == "content-length":
            continue
        if lk in ("content-security-policy", "content-security-policy-report-only", "clear-site-data"):
            continue
        out_headers[k] = v

    if location:
        logger.debug("redirect -> %s", location)
        await resp.release()
        target = location if location.startswith("http") else f"https://{hub_host}{location}"
        async with get_client().get(target) as r2:
            return await pipe_response(r2, request, hub_host, cache_control=True)

    if www_auth is not None:
        if hub_host == "registry-1.docker.io":
            www_auth = re.sub(re.escape(AUTH_URL), wk, www_auth)
        out_headers["Www-Authenticate"] = www_auth

    out_headers["Access-Control-Allow-Origin"] = "*"
    out_headers["Access-Control-Expose-Headers"] = "*"
    if cache_control:
        out_headers["Cache-Control"] = "max-age=1500"

    out = web.StreamResponse(status=resp.status, headers=out_headers)
    await out.prepare(request)

    async for chunk in resp.content.iter_chunked(64 * 1024):
        await out.write(chunk)
    await out.write_eof()
    return out


# ---------------------------------------------------------------------------
# 主处理
# ---------------------------------------------------------------------------

async def handle(request):
    try:
        return await do_proxy(request)
    except web.HTTPException:
        # 302 等 HTTP 异常需原样抛出，交由 aiohttp 处理
        raise
    except Exception as err:  # noqa: BLE001
        logger.error("handler error: %s", repr(err))
        return web.Response(text="Internal Server Error: " + str(err), status=500)


async def do_proxy(request):
    user_agent = (request.headers.get("User-Agent") or "null").lower()

    if request.method == "OPTIONS" and request.headers.get("Access-Control-Request-Headers"):
        return web.Response(
            status=204,
            headers={
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,TRACE,DELETE,HEAD,OPTIONS",
                "Access-Control-Max-Age": "1728000",
            },
        )

    raw_path = request.path_qs
    query_string = request.query_string
    if "%2F" not in query_string and "%3A" in raw_path:
        raw_path = re.sub(r"%3A(?=.*?&)", "%3Alibrary%2F", raw_path, count=1)
        logger.debug("handle_url(raw): %s", raw_path)

    split = raw_path.split("?", 1)
    path = split[0]
    params = list(request.query.items())
    params_dict = dict(params)

    host_header = request.headers.get("Host") or "localhost"
    ns = params_dict.get("ns")
    hostname = params_dict.get("hubhost") or host_header.split(":")[0]
    host_top = hostname.split(".")[0]

    if ns:
        hub_host = "registry-1.docker.io" if ns == "docker.io" else ns
        check_host = None
    else:
        check_host = route_by_hosts(host_top)
        hub_host = check_host[0]

    fake_page = check_host[1] if check_host else False
    logger.debug("host: %s upstream: %s searchInterface: %s", host_top, hub_host, fake_page)

    if not is_allowed_host(hub_host):
        return web.Response(text=f"Forbidden upstream host: {hub_host}", status=403)

    upstream_host = hub_host
    hub_params = ["/v1/search", "/v1/repositories"]

    # 1) 屏蔽的爬虫 UA -> nginx 伪装页
    if blocked_uas and any(b in user_agent for b in blocked_uas):
        return web.Response(text=nginx_page(), content_type="text/html")

    # 2) 浏览器（mozilla）或访问搜索/仓库接口
    if ("mozilla" in user_agent) or any(p in path for p in hub_params):
        if path == "/":
            url302 = os.environ.get("URL302")
            url_env = os.environ.get("URL")
            if url302:
                raise web.HTTPFound(url302)
            if url_env:
                if url_env.lower() == "nginx":
                    return web.Response(text=nginx_page(), content_type="text/html")
                async with get_client().request(
                    request.method, url_env, headers=build_headers(request), data=await request.read()
                ) as r:
                    return await pipe_response(r, request, hub_host)
            if fake_page:
                return web.Response(text=search_interface(), content_type="text/html")
        else:
            if path.startswith("/v1/"):
                upstream_host = "index.docker.io"
            elif fake_page:
                upstream_host = "hub.docker.com"
            q = params_dict.get("q")
            if q and "library/" in q and q != "library/":
                params = [(k, v.replace("library/", "")) if k == "q" else (k, v) for k, v in params]
            target = build_url(upstream_host, path, params)
            async with get_client().request(
                request.method, target, headers=build_headers(request), data=await request.read()
            ) as r:
                return await pipe_response(r, request, hub_host)

    # 3) token 请求
    if "/token" in path:
        token_url = AUTH_URL + path
        if request.query_string:
            token_url += "?" + request.query_string
        async with get_client().request(request.method, token_url, headers=build_headers(request)) as r:
            return await pipe_response(r, request, hub_host)

    # 4) /v2/ 路径补 library 前缀
    if (
        hub_host == "registry-1.docker.io"
        and re.match(r"^/v2/[^/]+/[^/]+/[^/]+$", path)
        and not re.match(r"^/v2/library", path)
    ):
        path = "/v2/library/" + path.split("/v2/", 1)[1]
        logger.debug("modified_url: %s", path)

    # 5) manifests / blobs / tags 先取 token 再请求
    if path.startswith("/v2/") and (
        "/manifests/" in path or "/blobs/" in path or "/tags/" in path or path.endswith("/tags/list")
    ):
        m = re.match(r"^/v2/(.+?)(?:/(manifests|blobs|tags)(?:/|$))", path)
        repo = m.group(1) if m else ""
        if repo:
            auth = auth_server_for(hub_host)
            token_url = f"{auth['base']}/token?service={auth['service']}&scope=repository:{repo}:pull"
            async with get_client().get(token_url, headers=build_headers(request)) as tr:
                token = ""
                try:
                    token_data = json.loads(await tr.text())
                    token = token_data.get("token", "")
                except Exception as e:  # noqa: BLE001
                    logger.error("token parse error: %s", repr(e))
            req_headers = build_headers(request)
            if token:
                req_headers["Authorization"] = f"Bearer {token}"
            target = build_url(upstream_host, path, params)
            async with get_client().request(
                request.method, target, headers=req_headers, data=await request.read()
            ) as r:
                return await pipe_response(r, request, hub_host)

    # 6) 通用转发
    target = build_url(upstream_host, path, params)
    async with get_client().request(
        request.method, target, headers=build_headers(request), data=await request.read()
    ) as r:
        return await pipe_response(r, request, hub_host)


# ---------------------------------------------------------------------------
# 伪装页 / 搜索页
# ---------------------------------------------------------------------------

def nginx_page():
    return """
<!DOCTYPE html>
<html>
<head>
<title>Welcome to nginx!</title>
<style>
    body { width: 35em; margin: 0 auto; font-family: Tahoma, Verdana, Arial, sans-serif; }
</style>
</head>
<body>
<h1>Welcome to nginx!</h1>
<p>If you see this page, the nginx web server is successfully installed and
working. Further configuration is required.</p>
<p>For online documentation and support please refer to
<a href="http://nginx.org/">nginx.org</a>.<br/>
Commercial support is available at
<a href="http://nginx.com/">nginx.com</a>.</p>
<p><em>Thank you for using nginx.</em></p>
</body>
</html>
"""


def search_interface():
    return """
<!DOCTYPE html>
<html>
<head>
    <title>Docker Hub 镜像搜索</title>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <style>
    :root {
        --gradient-start: #1a90ff; --gradient-end: #003eb3; --text-color: #ffffff;
        --primary-color: #0066ff; --primary-dark: #0052cc; --transition-time: 0.3s;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
        display: flex; flex-direction: column; justify-content: center; align-items: center;
        min-height: 100vh; margin: 0;
        background: linear-gradient(135deg, var(--gradient-start) 0%, var(--gradient-end) 100%);
        padding: 20px; color: var(--text-color);
    }
    .container { text-align: center; width: 100%; max-width: 800px; padding: 20px; }
    .title { font-size: 2.3em; margin-bottom: 10px; font-weight: 700; }
    .subtitle { color: rgba(255,255,255,0.9); font-size: 1.1em; margin-bottom: 25px; }
    .search-container {
        display: flex; align-items: stretch; width: 100%; max-width: 600px; margin: 0 auto; height: 55px;
        box-shadow: 0 10px 25px rgba(0,0,0,0.15); border-radius: 12px; overflow: hidden;
    }
    #search-input { flex: 1; padding: 0 20px; font-size: 16px; border: none; outline: none; height: 100%; }
    #search-button {
        width: 60px; background-color: var(--primary-color); border: none; cursor: pointer;
        display: flex; align-items: center; justify-content: center; height: 100%;
    }
    #search-button:hover { background-color: var(--primary-dark); }
    #search-button svg { stroke: white; }
    .tips { color: rgba(255,255,255,0.8); margin-top: 20px; font-size: 0.9em; }
    </style>
</head>
<body>
    <div class="container">
        <h1 class="title">Docker Hub 镜像搜索</h1>
        <p class="subtitle">快速查找、下载和部署 Docker 容器镜像</p>
        <div class="search-container">
            <input type="text" id="search-input" placeholder="输入关键词搜索镜像，如: nginx, mysql, redis...">
            <button id="search-button" title="搜索">
                <svg width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                    <path d="M13 5l7 7-7 7M5 5l7 7-7 7" stroke-linecap="round" stroke-linejoin="round"></path>
                </svg>
            </button>
        </div>
        <p class="tips">基于 aiohttp 构建，面向 wasmer.io 等平台的 Docker 镜像代理服务。</p>
    </div>
    <script>
    function performSearch() {
        const query = document.getElementById('search-input').value;
        if (query) { window.location.href = '/search?q=' + encodeURIComponent(query); }
    }
    document.getElementById('search-button').addEventListener('click', performSearch);
    document.getElementById('search-input').addEventListener('keypress', function(e) {
        if (e.key === 'Enter') { performSearch(); }
    });
    window.addEventListener('load', function() { document.getElementById('search-input').focus(); });
    </script>
</body>
</html>
"""


# ---------------------------------------------------------------------------
# 启动
# ---------------------------------------------------------------------------

async def main():
    app = web.Application()
    app.router.add_route("*", "/{path:.*}", handle)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "0.0.0.0", PORT)
    await site.start()
    logger.info("python-docker.io proxy listening on http://0.0.0.0:%s", PORT)
    try:
        await asyncio.Future()
    except KeyboardInterrupt:
        pass
    finally:
        await runner.cleanup()
        await get_client().close()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\nServer stopped by user")
