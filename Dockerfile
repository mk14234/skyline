FROM node:22-alpine
WORKDIR /app
COPY . .
RUN npm install --omit=dev --no-audit --no-fund \
 && mkdir -p /app/data && chown -R node:node /app
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data \
    ACCOUNT_TTL_MS=31536000000 \
    GUEST_TTL_MS=31536000000
USER node
EXPOSE 3000
CMD ["node", "server.js"]
