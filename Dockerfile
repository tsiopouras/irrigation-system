# Smart irrigation platform: web interface + API + simulator in one container.
# Build:  docker build -t irrigation .
# Run:    docker run -p 8000:8000 -v irrigation-data:/data -e IRRIGATION_PASSWORD=choose-one irrigation

# ---- 1. build the web interface
FROM node:22-slim AS web
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npx tsc -b && npx vite build

# ---- 2. Python runtime
FROM python:3.13-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    IRRIGATION_DATA_DIR=/data \
    IRRIGATION_FRONTEND_DIST=/app/frontend/dist \
    PORT=8000
WORKDIR /app/backend
COPY backend/requirements.txt ./
RUN pip install --no-cache-dir fastapi "uvicorn[standard]" pydantic reportlab paho-mqtt pymodbus
COPY backend/app ./app
COPY --from=web /src/frontend/dist /app/frontend/dist
RUN useradd --create-home --uid 1000 farm && mkdir -p /data && chown farm /data
USER farm
VOLUME /data
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD python -c "import urllib.request,os; urllib.request.urlopen(f'http://127.0.0.1:{os.environ[\"PORT\"]}/api/health')"
# --proxy-headers: behind a hosting platform's HTTPS proxy, cookies are marked Secure
CMD ["sh", "-c", "exec uvicorn app.main:app --host 0.0.0.0 --port ${PORT} --proxy-headers --forwarded-allow-ips='*'"]
