FROM node:22-alpine
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY boot.js gateway.js places.js service.js start.js storage.js ./
COPY public ./public

ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "start.js"]
