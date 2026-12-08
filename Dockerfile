FROM oven/bun:1.4.2-alpine
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY src ./src
ENV CHRONICLE_CONFIG=/app/chronicle.yaml
USER bun
CMD ["bun", "run", "src/main.ts"]
