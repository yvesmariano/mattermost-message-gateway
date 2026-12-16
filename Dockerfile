FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
USER node
# Only used when HTTP_PORT=8080 is set.
EXPOSE 8080
CMD ["node", "src/index.js"]
