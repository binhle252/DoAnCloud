FROM node:22-alpine
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY auth.js boot.js gateway.js http-utils.js places.js routing.js service.js start.js storage.js ./
COPY public ./public
COPY services ./services
RUN mkdir -p /data /app/data && chown -R node:node /app /data

USER node
ENV NODE_ENV=production
# Mỗi container chạy đúng 1 vai trò qua boot.js (SERVICE=user|driver|payment|ride|gateway)
CMD ["node", "boot.js"]
