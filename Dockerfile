# Stage 1: build the static mirror (Astro copies public/ -> dist/ verbatim)
FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .
RUN npm run build

# Stage 2: production - nginx serves the clone; regenerator sidecar for updates
FROM node:22-alpine AS production
RUN apk add --no-cache nginx
WORKDIR /app
COPY --from=builder /app/dist /var/www/html
COPY --from=builder /app/dependency-manifest.json /app/dependency-manifest.json
COPY regenerator/ /app/regenerator/
RUN cd /app/regenerator && npm install --production
COPY nginx.conf /etc/nginx/nginx.conf
COPY start.sh /start.sh
RUN chmod +x /start.sh
EXPOSE 80 8080
CMD ["/start.sh"]
