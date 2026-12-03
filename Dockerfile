FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY server.mjs ./
EXPOSE 4021
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4021/health || exit 1
CMD ["node", "server.mjs"]
