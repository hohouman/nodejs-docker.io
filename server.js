// server.js
// Node.js / Express 移植版 of CF-Workers-docker.io
// 以 Docker 容器形式提供与原 Cloudflare Worker 相同的 Docker 镜像代理功能。

import express from 'express';
import { Readable } from 'stream';

const app = express();

// Railway 等 PaaS 在前面终止 TLS，需信任代理才能正确识别客户端真实协议
app.set('trust proxy', true);

// Docker 镜像仓库主机地址（可被环境变量 HUB_HOST 覆盖）
const DEFAULT_HUB_HOST = process.env.HUB_HOST || 'registry-1.docker.io';
// Docker 默认认证服务器地址（docker.io）
const auth_url = 'https://auth.docker.io';

// 日志级别：error < info < debug，通过 LOG_LEVEL 或 DEBUG=1 控制
const LOG_LEVEL = process.env.LOG_LEVEL || (process.env.DEBUG === '1' ? 'debug' : 'info');
const LOG_RANK = { error: 0, info: 1, debug: 2 };
function log(level, ...args) {
  if ((LOG_RANK[level] ?? 1) <= (LOG_RANK[LOG_LEVEL] ?? 1)) {
    console.log(`[${level}]`, ...args);
  }
}

// 上游请求超时（毫秒），可通过 FETCH_TIMEOUT_MS 覆盖
const FETCH_TIMEOUT_MS = Number(process.env.FETCH_TIMEOUT_MS || 30000);
function fetchWithTimeout(url, options = {}) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
}

// 需要屏蔽的爬虫 UA
let blockedUAs = ['netcraft'];
if (process.env.UA) {
  blockedUAs = blockedUAs.concat(parseUAList(process.env.UA));
}

// 根据主机名前缀选择对应的上游地址
const routes = {
  quay: 'quay.io',
  gcr: 'gcr.io',
  'k8s-gcr': 'k8s.gcr.io',
  k8s: 'registry.k8s.io',
  ghcr: 'ghcr.io',
  cloudsmith: 'docker.cloudsmith.io',
  nvcr: 'nvcr.io',
  test: 'registry-1.docker.io',
};

// 各上游对应的 token 认证服务器（用于主动获取 Bearer Token）
const AUTH_SERVERS = {
  'registry-1.docker.io': { base: 'https://auth.docker.io', service: 'registry.docker.io' },
  'ghcr.io': { base: 'https://ghcr.io/token', service: 'ghcr.io' },
  'quay.io': { base: 'https://quay.io/v2/auth', service: 'quay.io' },
  'gcr.io': { base: 'https://gcr.io/v2/token', service: 'gcr.io' },
  'k8s.gcr.io': { base: 'https://gcr.io/v2/token', service: 'gcr.io' },
  'registry.k8s.io': { base: 'https://registry.k8s.io/v2/token', service: 'registry.k8s.io' },
  'docker.cloudsmith.io': { base: 'https://docker.cloudsmith.io/v2/auth', service: 'docker.cloudsmith.io' },
  'nvcr.io': { base: 'https://nvcr.io/v2/auth', service: 'nvcr.io' },
};
function authServerFor(host) {
  return AUTH_SERVERS[host] || { base: 'https://auth.docker.io', service: 'registry.docker.io' };
}

// SSRF 防护：若设置了 ALLOWED_HOSTS，则仅允许白名单内的上游主机
const ALLOWED_HOSTS = (process.env.ALLOWED_HOSTS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
const STRICT_ALLOWLIST = ALLOWED_HOSTS.length > 0;
function isAllowedHost(host) {
  if (!STRICT_ALLOWLIST) return true;
  return ALLOWED_HOSTS.includes(host);
}

function routeByHosts(host) {
  if (Object.prototype.hasOwnProperty.call(routes, host)) return [routes[host], false];
  return [DEFAULT_HUB_HOST, true];
}

const PORT = process.env.PORT || 3000;

app.all('*', async (req, res) => {
  try {
    await handle(req, res);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) {
      res.status(500).send('Internal Server Error: ' + err.message);
    }
  }
});

async function handle(req, res) {
  const getReqHeader = (key) => req.get(key);
  // 优先使用反向代理传递的真实协议，避免 TLS 终止后误写成 http（否则 Www-Authenticate 的 realm 会变成 http，docker 客户端取不到 token）
  const proto = req.get('x-forwarded-proto') || req.protocol;
  const workers_url = `${proto}://${req.get('host')}`;

  // CORS 预检（OPTIONS）处理，对齐原项目 PREFLIGHT_INIT
  if (req.method === 'OPTIONS' && req.get('access-control-request-headers')) {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,TRACE,DELETE,HEAD,OPTIONS');
    res.set('Access-Control-Max-Age', '1728000');
    return res.status(204).end();
  }

  // 在 URL 解析前基于原始请求串处理 %3A（镜像 tag 的兼容写法），
  // 避免 URL 构造时 %3A 被解码为 ':' 导致后续逻辑失效
  let rawPath = req.originalUrl;
  const queryString = rawPath.split('?')[1] || '';
  if (!/%2F/.test(queryString) && /%3A/.test(rawPath)) {
    rawPath = rawPath.replace(/%3A(?=.*?&)/, '%3Alibrary%2F');
    log('debug', `handle_url(raw): ${rawPath}`);
  }
  let url = new URL(req.protocol + '://' + req.get('host') + rawPath);

  const userAgentHeader = req.get('User-Agent');
  const userAgent = userAgentHeader ? userAgentHeader.toLowerCase() : 'null';

  // 获取请求参数中的 ns / hubhost
  let hub_host = DEFAULT_HUB_HOST;
  const ns = url.searchParams.get('ns');
  const hostname = url.searchParams.get('hubhost') || url.hostname;
  const hostTop = hostname.split('.')[0];

  let checkHost;
  if (ns) {
    if (ns === 'docker.io') {
      hub_host = 'registry-1.docker.io';
    } else {
      hub_host = ns;
    }
  } else {
    checkHost = routeByHosts(hostTop);
    hub_host = checkHost[0];
  }

  const fakePage = checkHost ? checkHost[1] : false;
  log('debug', `域名头部: ${hostTop} 反代地址: ${hub_host} searchInterface: ${fakePage}`);

  // SSRF 防护：校验最终上游主机是否在白名单内
  if (!isAllowedHost(hub_host)) {
    return res.status(403).send(`Forbidden upstream host: ${hub_host}`);
  }

  url.hostname = hub_host;
  const hubParams = ['/v1/search', '/v1/repositories'];

  // 1) 命中屏蔽的爬虫 UA -> 返回 nginx 伪装页
  if (blockedUAs.some((fxxk) => userAgent.includes(fxxk)) && blockedUAs.length > 0) {
    return sendHtml(res, await nginx());
  }

  // 2) 浏览器（mozilla）或访问搜索/仓库接口
  if ((userAgent && userAgent.includes('mozilla')) || hubParams.some((param) => url.pathname.includes(param))) {
    if (url.pathname === '/') {
      if (process.env.URL302) {
        return res.redirect(302, process.env.URL302);
      } else if (process.env.URL) {
        if (process.env.URL.toLowerCase() === 'nginx') {
          return sendHtml(res, await nginx());
        } else {
          return proxyTo(res, req, process.env.URL, hub_host);
        }
      } else if (fakePage) {
        return sendHtml(res, await searchInterface());
      }
    } else {
      // /v1/ 路径特殊处理
      if (url.pathname.startsWith('/v1/')) {
        url.hostname = 'index.docker.io';
      } else if (fakePage) {
        url.hostname = 'hub.docker.com';
      }
      if (url.searchParams.get('q')?.includes('library/') && url.searchParams.get('q') !== 'library/') {
        const search = url.searchParams.get('q');
        url.searchParams.set('q', search.replace('library/', ''));
      }
      return proxyUrl(res, req, url, workers_url, hub_host);
    }
  }

  // 4) 处理 token 请求（%3A 兼容已在 URL 构造前处理）
  if (url.pathname.includes('/token')) {
    const tokenUrl = auth_url + url.pathname + url.search;
    const r = await fetchWithTimeout(tokenUrl, { headers: buildHeaders(req) });
    return pipeResponse(res, r, workers_url, hub_host);
  }

  // 5) 修改 /v2/ 请求路径：默认 docker.io 且非 library 时补上 library 前缀
  if (
    hub_host === 'registry-1.docker.io' &&
    /^\/v2\/[^/]+\/[^/]+\/[^/]+$/.test(url.pathname) &&
    !/^\/v2\/library/.test(url.pathname)
  ) {
    url.pathname = '/v2/library/' + url.pathname.split('/v2/')[1];
    log('debug', `modified_url: ${url.pathname}`);
  }

  // 6) /v2/、/manifests/、/blobs/、/tags/ 先获取 token 再请求
  if (
    url.pathname.startsWith('/v2/') &&
    (url.pathname.includes('/manifests/') ||
      url.pathname.includes('/blobs/') ||
      url.pathname.includes('/tags/') ||
      url.pathname.endsWith('/tags/list'))
  ) {
    let repo = '';
    const v2Match = url.pathname.match(/^\/v2\/(.+?)(?:\/(manifests|blobs|tags)(?:\/|$))/);
    if (v2Match) {
      repo = v2Match[1];
    }
    if (repo) {
      const auth = authServerFor(hub_host);
      const tokenUrl = `${auth.base}/token?service=${auth.service}&scope=repository:${repo}:pull`;
      const tokenRes = await fetchWithTimeout(tokenUrl, { headers: buildHeaders(req) });
      const tokenData = await tokenRes.json();
      const token = tokenData.token;
      const r = await fetchWithTimeout(url.toString(), {
        method: req.method,
        headers: { ...buildHeaders(req), Authorization: `Bearer ${token}` },
        body: hasBody(req) ? Readable.toWeb(req) : undefined,
        duplex: 'half',
      });
      return pipeResponse(res, r, workers_url, hub_host);
    }
  }

  // 7) 通用请求转发
  const r = await fetchWithTimeout(url.toString(), {
    method: req.method,
    headers: buildHeaders(req),
    body: hasBody(req) ? Readable.toWeb(req) : undefined,
    duplex: 'half',
  });
  return pipeResponse(res, r, workers_url, hub_host);
}

/**
 * 构造转发请求头
 */
function buildHeaders(req) {
  const h = {
    'User-Agent': req.get('User-Agent') || '',
    Accept: req.get('Accept') || '',
    'Accept-Language': req.get('Accept-Language') || '',
    'Accept-Encoding': req.get('Accept-Encoding') || '',
    Connection: 'keep-alive',
    'Cache-Control': 'max-age=0',
  };
  const auth = req.get('Authorization');
  if (auth) h['Authorization'] = auth;
  const amz = req.get('X-Amz-Content-Sha256');
  if (amz) h['X-Amz-Content-Sha256'] = amz;
  return h;
}

/**
 * 将上游响应流式写回客户端，并处理 Www-Authenticate / Location 重写
 */
function pipeResponse(res, r, workers_url, hub_host, opts = {}) {
  const newHeaders = new Headers(r.headers);

  // 修改 Www-Authenticate 头：docker.io 上游把 realm 指向本服务的 /token 端点；
  // 其他上游保持原 realm，由 Docker 客户端直接向上游认证服务器获取 token
  if (newHeaders.get('Www-Authenticate')) {
    const auth = newHeaders.get('Www-Authenticate');
    if (hub_host === 'registry-1.docker.io') {
      const re = new RegExp(auth_url, 'g');
      newHeaders.set('Www-Authenticate', auth.replace(re, workers_url));
    }
  }
  newHeaders.set('access-control-allow-origin', '*');
  newHeaders.set('access-control-expose-headers', '*');
  // 对齐原项目 proxy()：移除可能干扰客户端的响应头
  newHeaders.delete('content-security-policy');
  newHeaders.delete('content-security-policy-report-only');
  newHeaders.delete('clear-site-data');
  // 仅重定向跟随（原 proxy 路径）设置短缓存，避免误缓存 token / 主响应
  if (opts.cacheControl) {
    newHeaders.set('Cache-Control', 'max-age=1500');
  }

  // 处理重定向
  if (newHeaders.get('Location')) {
    const location = newHeaders.get('Location');
    log('debug', `Found redirection location, redirecting to ${location}`);
    return followRedirect(res, location, hub_host, workers_url);
  }

  res.status(r.status);
  for (const [k, v] of newHeaders.entries()) {
    res.set(k, v);
  }

  if (r.body) {
    const nodeStream = Readable.fromWeb(r.body);
    nodeStream.pipe(res);
    nodeStream.on('error', (e) => {
      console.error('stream error', e);
      if (!res.writableEnded) res.end();
    });
  } else {
    res.end();
  }
}

async function followRedirect(res, location, baseHost, workers_url) {
  const urlObj = newUrl(location, 'https://' + baseHost);
  if (!urlObj) {
    return res.status(500).send('Bad redirect location: ' + location);
  }
  const r = await fetchWithTimeout(urlObj.href, { redirect: 'follow' });
  return pipeResponse(res, r, workers_url, baseHost, { cacheControl: true });
}

async function proxyUrl(res, req, url, workers_url, hub_host) {
  const r = await fetchWithTimeout(url.toString(), {
    method: req.method,
    headers: buildHeaders(req),
    body: hasBody(req) ? Readable.toWeb(req) : undefined,
    duplex: 'half',
  });
  return pipeResponse(res, r, workers_url, hub_host);
}

async function proxyTo(res, req, targetUrl, hub_host) {
  const r = await fetchWithTimeout(targetUrl, {
    method: req.method,
    headers: buildHeaders(req),
    body: hasBody(req) ? Readable.toWeb(req) : undefined,
    duplex: 'half',
  });
  return pipeResponse(res, r, `${req.protocol}://${req.get('host')}`, hub_host);
}

function hasBody(req) {
  return req.method !== 'GET' && req.method !== 'HEAD';
}

function sendHtml(res, html) {
  res.set('Content-Type', 'text/html; charset=UTF-8');
  res.send(html);
}

function newUrl(urlStr, base) {
  try {
    return new URL(urlStr, base);
  } catch (err) {
    console.error(err);
    return null;
  }
}

async function nginx() {
  const text = `
	<!DOCTYPE html>
	<html>
	<head>
	<title>Welcome to nginx!</title>
	<style>
		body {
			width: 35em;
			margin: 0 auto;
			font-family: Tahoma, Verdana, Arial, sans-serif;
		}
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
	`;
  return text;
}

async function searchInterface() {
  const html = `
	<!DOCTYPE html>
	<html>
	<head>
		<title>Docker Hub 镜像搜索</title>
		<meta charset="UTF-8">
		<meta name="viewport" content="width=device-width, initial-scale=1.0">
		<style>
		:root {
			--github-color: rgb(27,86,198);
			--github-bg-color: #ffffff;
			--primary-color: #0066ff;
			--primary-dark: #0052cc;
			--gradient-start: #1a90ff;
			--gradient-end: #003eb3;
			--text-color: #ffffff;
			--shadow-color: rgba(0,0,0,0.1);
			--transition-time: 0.3s;
		}

		* {
			box-sizing: border-box;
			margin: 0;
			padding: 0;
		}

		body {
			font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
			display: flex;
			flex-direction: column;
			justify-content: center;
			align-items: center;
			min-height: 100vh;
			margin: 0;
			background: linear-gradient(135deg, var(--gradient-start) 0%, var(--gradient-end) 100%);
			padding: 20px;
			color: var(--text-color);
			overflow-x: hidden;
		}

		.container {
			text-align: center;
			width: 100%;
			max-width: 800px;
			padding: 20px;
			margin: 0 auto;
			display: flex;
			flex-direction: column;
			justify-content: center;
			min-height: 60vh;
			animation: fadeIn 0.8s ease-out;
		}

		@keyframes fadeIn {
			from { opacity: 0; transform: translateY(20px); }
			to { opacity: 1; transform: translateY(0); }
		}

		.github-corner {
			position: fixed;
			top: 0;
			right: 0;
			z-index: 999;
			transition: transform var(--transition-time) ease;
		}

		.github-corner:hover {
			transform: scale(1.08);
		}

		.github-corner svg {
			fill: var(--github-bg-color);
			color: var(--github-color);
			position: absolute;
			top: 0;
			border: 0;
			right: 0;
			width: 80px;
			height: 80px;
			filter: drop-shadow(0 2px 5px rgba(0, 0, 0, 0.2));
		}

		.logo {
			margin-bottom: 20px;
			transition: transform var(--transition-time) ease;
			animation: float 6s ease-in-out infinite;
		}

		@keyframes float {
			0%, 100% { transform: translateY(0); }
			50% { transform: translateY(-10px); }
		}

		.logo:hover {
			transform: scale(1.08) rotate(5deg);
		}

		.logo svg {
			filter: drop-shadow(0 5px 15px rgba(0, 0, 0, 0.2));
		}

		.title {
			color: var(--text-color);
			font-size: 2.3em;
			margin-bottom: 10px;
			text-shadow: 0 2px 10px rgba(0, 0, 0, 0.2);
			font-weight: 700;
			letter-spacing: -0.5px;
			animation: slideInFromTop 0.5s ease-out 0.2s both;
		}

		@keyframes slideInFromTop {
			from { opacity: 0; transform: translateY(-20px); }
			to { opacity: 1; transform: translateY(0); }
		}

		.subtitle {
			color: rgba(255, 255, 255, 0.9);
			font-size: 1.1em;
			margin-bottom: 25px;
			max-width: 600px;
			margin-left: auto;
			margin-right: auto;
			line-height: 1.4;
			animation: slideInFromTop 0.5s ease-out 0.4s both;
		}

		.search-container {
			display: flex;
			align-items: stretch;
			width: 100%;
			max-width: 600px;
			margin: 0 auto;
			height: 55px;
			position: relative;
			animation: slideInFromBottom 0.5s ease-out 0.6s both;
			box-shadow: 0 10px 25px rgba(0, 0, 0, 0.15);
			border-radius: 12px;
			overflow: hidden;
		}

		@keyframes slideInFromBottom {
			from { opacity: 0; transform: translateY(20px); }
			to { opacity: 1; transform: translateY(0); }
		}

		#search-input {
			flex: 1;
			padding: 0 20px;
			font-size: 16px;
			border: none;
			outline: none;
			transition: all var(--transition-time) ease;
			height: 100%;
		}

		#search-input:focus {
			padding-left: 25px;
		}

		#search-button {
			width: 60px;
			background-color: var(--primary-color);
			border: none;
			cursor: pointer;
			transition: all var(--transition-time) ease;
			height: 100%;
			display: flex;
			align-items: center;
			justify-content: center;
			position: relative;
		}

		#search-button svg {
			transition: transform 0.3s ease;
			stroke: white;
		}

		#search-button:hover {
			background-color: var(--primary-dark);
		}

		#search-button:hover svg {
			transform: translateX(2px);
		}

		#search-button:active svg {
			transform: translateX(4px);
		}

		.tips {
			color: rgba(255, 255, 255, 0.8);
			margin-top: 20px;
			font-size: 0.9em;
			animation: fadeIn 0.5s ease-out 0.8s both;
			transition: transform var(--transition-time) ease;
		}

		.tips:hover {
			transform: translateY(-2px);
		}

		@media (max-width: 768px) {
			.container {
				padding: 20px 15px;
				min-height: 60vh;
			}

			.title {
				font-size: 2em;
			}

			.subtitle {
				font-size: 1em;
				margin-bottom: 20px;
			}

			.search-container {
				height: 50px;
			}
		}

		@media (max-width: 480px) {
			.container {
				padding: 15px 10px;
				min-height: 60vh;
			}

			.github-corner svg {
				width: 60px;
				height: 60px;
			}

			.search-container {
				height: 45px;
			}

			#search-input {
				padding: 0 15px;
			}

			#search-button {
				width: 50px;
			}

			#search-button svg {
				width: 18px;
				height: 18px;
			}

			.title {
				font-size: 1.7em;
				margin-bottom: 8px;
			}

			.subtitle {
				font-size: 0.95em;
				margin-bottom: 18px;
			}
		}
		</style>
	</head>
	<body>
		<a href="https://github.com/cmliu/CF-Workers-docker.io" target="_blank" class="github-corner" aria-label="View source on Github">
			<svg viewBox="0 0 250 250" aria-hidden="true">
				<path d="M0,0 L115,115 L130,115 L142,142 L250,250 L250,0 Z"></path>
				<path d="M128.3,109.0 C113.8,99.7 119.0,89.6 119.0,89.6 C122.0,82.7 120.5,78.6 120.5,78.6 C119.2,72.0 123.4,76.3 123.4,76.3 C127.3,80.9 125.5,87.3 125.5,87.3 C122.9,97.6 130.6,101.9 134.4,103.2" fill="currentColor" style="transform-origin: 130px 106px;" class="octo-arm"></path>
				<path d="M115.0,115.0 C114.9,115.1 118.7,116.5 119.8,115.4 L133.7,101.6 C136.9,99.2 139.9,98.4 142.2,98.6 C133.8,88.0 127.5,74.4 143.8,58.0 C148.5,53.4 154.0,51.2 159.7,51.0 C160.3,49.4 163.2,43.6 171.4,40.1 C171.4,40.1 176.1,42.5 178.8,56.2 C183.1,58.6 187.2,61.8 190.9,65.4 C194.5,69.0 197.7,73.2 200.1,77.6 C213.8,80.2 216.3,84.9 216.3,84.9 C212.7,93.1 206.9,96.0 205.4,96.6 C205.1,102.4 203.0,107.8 198.3,112.5 C181.9,128.9 168.3,122.5 157.7,114.1 C157.9,116.9 156.7,120.9 152.7,124.9 L141.0,136.5 C139.8,137.7 141.6,141.9 141.8,141.8 Z" fill="currentColor" class="octo-body"></path>
			</svg>
		</a>
		<div class="container">
			<div class="logo">
				<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 18" fill="#ffffff" width="110" height="85">
					<path d="M23.763 6.886c-.065-.053-.673-.512-1.954-.512-.32 0-.659.03-1.01.087-.248-1.703-1.651-2.533-1.716-2.57l-.345-.2-.227.328a4.596 4.596 0 0 0-.611 1.433c-.23.972-.09 1.884.403 2.666-.596.331-1.546.418-1.744.42H.752a.753.753 0 0 0-.75.749c-.007 1.456.233 2.864.692 4.07.545 1.43 1.355 2.483 2.409 3.13 1.181.725 3.104 1.14 5.276 1.14 1.016 0 2.03-.092 2.93-.266 1.417-.273 2.705-.742 3.826-1.391a10.497 10.497 0 0 0 2.61-2.14c1.252-1.42 1.998-3.005 2.553-4.408.075.003.148.005.221.005 1.371 0 2.215-.55 2.68-1.01.505-.5.685-.998.704-1.053L24 7.076l-.237-.19Z"></path>
					<path d="M2.216 8.075h2.119a.186.186 0 0 0 .185-.186V6a.186.186 0 0 0-.185-.186H2.216A.186.186 0 0 0 2.031 6v1.89c0 .103.083.186.185.186Zm2.92 0h2.118a.185.185 0 0 0 .185-.186V6a.185.185 0 0 0-.185-.186H5.136A.185.185 0 0 0 4.95 6v1.89c0 .103.083.186.186.186Zm2.964 0h2.118a.186.186 0 0 0 .185-.186V6a.186.186 0 0 0-.185-.186H8.1A.185.185 0 0 0 7.914 6v1.89c0 .103.083.186.186.186Zm2.928 0h2.119a.185.185 0 0 0 .185-.186V6a.185.185 0 0 0-.185-.186h-2.119a.186.186 0 0 0-.185.186v1.89c0 .103.083.186.185.186Zm-5.892-2.72h2.118a.185.185 0 0 0 .185-.186V3.28a.186.186 0 0 0-.185-.186H5.136a.186.186 0 0 0-.186.186v1.89c0 .103.083.186.186.186Zm2.964 0h2.118a.186.186 0 0 0 .185-.186V3.28a.186.186 0 0 0-.185-.186H8.1a.186.186 0 0 0-.186.186v1.89c0 .103.083.186.186.186Zm2.928 0h2.119a.185.185 0 0 0 .185-.186V3.28a.186.186 0 0 0-.185-.186h-2.119a.186.186 0 0 0-.185.186v1.89c0 .103.083.186.185.186Zm0-2.72h2.119a.186.186 0 0 0 .185-.186V.56a.185.185 0 0 0-.185-.186h-2.119a.186.186 0 0 0-.185.186v1.89c0 .103.083.186.185.186Zm2.955 5.44h2.118a.185.185 0 0 0 .186-.186V6a.185.185 0 0 0-.186-.186h-2.118a.185.185 0 0 0-.185.186v1.89c0 .103.083.186.185.186Z"></path>
				</svg>
			</div>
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
			<p class="tips">基于 Node.js / Docker 构建的 Docker 镜像代理服务。</p>
		</div>
		<script>
		function performSearch() {
			const query = document.getElementById('search-input').value;
			if (query) {
				window.location.href = '/search?q=' + encodeURIComponent(query);
			}
		}

		document.getElementById('search-button').addEventListener('click', performSearch);
		document.getElementById('search-input').addEventListener('keypress', function(event) {
			if (event.key === 'Enter') {
				performSearch();
			}
		});

		window.addEventListener('load', function() {
			document.getElementById('search-input').focus();
		});
		</script>
	</body>
	</html>
	`;
  return html;
}

function parseUAList(envadd) {
  var addtext = envadd.replace(/[	 |"'\r\n]+/g, ',').replace(/,+/g, ',');
  if (addtext.charAt(0) == ',') addtext = addtext.slice(1);
  if (addtext.charAt(addtext.length - 1) == ',') addtext = addtext.slice(0, addtext.length - 1);
  const add = addtext.split(',');
  return add;
}

app.listen(PORT, () => {
  console.log(`nodejs-docker.io proxy listening on port ${PORT}`);
});
