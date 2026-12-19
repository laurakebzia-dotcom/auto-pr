FROM node:22-bookworm-slim

WORKDIR /app

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

COPY package.json ./
RUN npm install --legacy-peer-deps --no-audit --no-fund && \
    npx playwright install --with-deps chromium-headless-shell && \
    npm cache clean --force

COPY . .

RUN npm run build

ENV NODE_ENV=production

EXPOSE 3000

CMD ["npm", "run", "start"]
