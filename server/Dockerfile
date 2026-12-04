FROM python:3.12-slim

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg curl ca-certificates \
    && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod +x /usr/local/bin/yt-dlp \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY ytdl_server.py /app/ytdl_server.py

ENV YTDL_HOST=0.0.0.0
ENV YTDL_PORT=8082
EXPOSE 8082

CMD ["python3", "/app/ytdl_server.py"]
