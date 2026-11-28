FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.ts sms.ts ./
COPY public ./public
EXPOSE 3000
CMD ["node", "server.ts"]
