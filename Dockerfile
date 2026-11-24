# Peak Sensibility: production image
FROM node:20-alpine

ENV NODE_ENV=production
WORKDIR /app

# No npm dependencies to install: copy the app and run it
COPY package.json server.js ./
COPY lib ./lib
COPY public ./public

# Run as the unprivileged "node" user, not root
USER node
# Render sets PORT itself (10000); locally it defaults to 3000
EXPOSE 3000

# Lets Docker (and most hosts) restart the container if it stops answering
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/healthz" || exit 1

# Docker sends SIGTERM on stop/deploy; the server finishes in-flight answers before exiting
STOPSIGNAL SIGTERM
CMD ["node", "server.js"]
