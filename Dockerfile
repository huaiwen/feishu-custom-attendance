FROM node:24-alpine AS web-build
WORKDIR /app/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY server.mjs ./
COPY src/ ./src/
COPY --from=web-build /app/frontend/dist ./frontend/dist
RUN mkdir -p /app/data && chown node:node /app/data && chmod 700 /app/data

ENV NODE_ENV=production HOST=0.0.0.0 PORT=4173
USER node
VOLUME ["/app/data"]
EXPOSE 4173
CMD ["node", "server.mjs"]
