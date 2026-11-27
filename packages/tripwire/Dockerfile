FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY ui ./ui
RUN ln -s /app/src/cli.ts /usr/local/bin/tripwire && chmod +x /app/src/cli.ts
ENV NODE_ENV=production
EXPOSE 7070
CMD ["node", "src/server.ts"]
