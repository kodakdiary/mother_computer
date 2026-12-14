# 運営の見張り（watch）のイメージ。運営専用（参加者に配らない）。docs/watch.md
# 置き場は運営アカウントの ECR travel-pulse/watch（infra/shared）。作り方は docs/watch.md「イメージ」
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY package.json package-lock.json ./
# 画面なしの Chromium（headless shell）だけと、その動作に要る OS の部品（Playwright の版に合ったもの）。
# 完全な Chromium は入れない（イメージを小さくする＝5分ごとの取り出しが速い・NAT を通る環境の費用が小さい。docs/watch.md 8.）
RUN npm ci --omit=dev && npx playwright install --with-deps --only-shell chromium && npm cache clean --force && rm -rf /var/lib/apt/lists/*
COPY src ./src
COPY templates ./templates
# RDS の証明書（AWS 公式の配布元。app/api/Dockerfile と同じ）
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /app/rds-ca.pem
USER node
CMD ["node", "src/main.ts"]
