# api と worker で共用（起動コマンドだけ変える）
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY migrations ./migrations
# RDS の証明書（AWS 公式の配布元）。DB_SSL_ROOT_CERT=/app/rds-ca.pem で検証付きの暗号化接続にする
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /app/rds-ca.pem
USER node
EXPOSE 3000
CMD ["node", "src/server.ts"]
