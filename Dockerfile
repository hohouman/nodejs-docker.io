# 使用 Node.js 18 Alpine 作为基础镜像（内置全局 fetch）
FROM node:18-alpine

# 创建应用目录
WORKDIR /app

# 先拷贝依赖清单，利用分层缓存
COPY package*.json ./

# 安装生产依赖
RUN npm install --omit=dev

# 拷贝应用源码
COPY . .

# 降低权限，以非 root 用户运行
RUN chown -R node:node /app
USER node

# 暴露端口（可被环境变量 PORT 覆盖）
ENV PORT=3000
EXPOSE 3000

# 健康检查：用浏览器 UA 访问根路径，命中本地搜索页（无需外网）
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O - --user-agent="mozilla/5.0" http://127.0.0.1:3000/ >/dev/null 2>&1 || exit 1

# 启动服务
CMD ["node", "server.js"]
