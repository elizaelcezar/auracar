FROM node:24-alpine

RUN apk add --no-cache nginx wget

WORKDIR /app

COPY car-image/package.json car-image/package-lock.json ./car-image/
RUN cd car-image && npm ci --omit=dev --no-audit --no-fund

COPY car-image/server.js ./car-image/
COPY web/ /usr/share/nginx/html/
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY docker-entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENV NODE_ENV=production
ENV PORT=3000
ENV DATA_DIR=/data

EXPOSE 80
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1/ >/dev/null && wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1

CMD ["/entrypoint.sh"]
