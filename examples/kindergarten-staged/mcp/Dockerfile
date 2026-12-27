FROM docker.io/library/node:24-bookworm-slim
WORKDIR /app
COPY server.mjs ./server.mjs
RUN mkdir -p /data && chown node:node /data
USER node
ENV KG_STAGE_HOST=0.0.0.0 \
    KG_STAGE_PORT=18082 \
    KG_STAGE_STORE_PATH=/data/state.json
EXPOSE 18082
CMD ["node", "/app/server.mjs"]
