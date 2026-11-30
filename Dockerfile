# Imagen única: compila el frontend y lo sirve junto con la API MySQL.
#
# Se construye desde la carpeta que contiene los dos proyectos:
#   upeu/
#   ├── backend/              (este proyecto)
#   └── sistema-de-gestion/   (frontend)
#
#   docker build -f backend/Dockerfile -t sistema-upeu .
# (docker compose ya lo hace: ver backend/docker-compose.yml)

# --- 1. Frontend -------------------------------------------------------------
FROM node:22-alpine AS web
WORKDIR /web
COPY sistema-de-gestion/package*.json ./
RUN npm ci
COPY sistema-de-gestion/ ./
RUN npm run build:mysql

# --- 2. API ------------------------------------------------------------------
FROM node:22-alpine
ENV NODE_ENV=production \
    PORT=3001 \
    WEB_DIR=/app/web \
    UPLOADS_DIR=/app/uploads
WORKDIR /app
COPY backend/package*.json ./
RUN npm ci --omit=dev
COPY backend/src ./src
COPY backend/sql ./sql
COPY --from=web /web/dist ./web
RUN mkdir -p /app/uploads && chown -R node:node /app/uploads
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3001/health || exit 1
CMD ["node", "src/index.js"]
