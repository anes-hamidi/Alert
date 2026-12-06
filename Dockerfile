FROM node:24-alpine AS deps
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -S nidaa && adduser -S nidaa -G nidaa
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN mkdir -p /app/data/uploads_sandbox && chown -R nidaa:nidaa /app
USER nidaa
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1
CMD ["node", "server.js"]
