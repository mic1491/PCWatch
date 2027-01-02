# PCWatch 伺服器。只有 Node.js 和 server/ 資料夾，不裝其他套件
FROM node:22-alpine
WORKDIR /app
COPY server/ ./
ENV PCWATCH_RUN=docker TZ=Asia/Taipei
VOLUME /app/data
EXPOSE 8787
HEALTHCHECK --interval=60s --timeout=15s --start-period=30s CMD ["node", "health.js", "8"]
# 一開始用 root 把 data 資料夾交給一般帳號，接著就放棄 root 權限（見 run.js）
CMD ["node", "run.js"]
