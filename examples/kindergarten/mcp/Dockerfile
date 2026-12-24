FROM golang:1.24-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
COPY main.go store.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/kindergarten-mcp .

FROM alpine:3.22
RUN addgroup -g 10003 kindergarten && adduser -D -H -u 10003 -G kindergarten kindergarten \
    && mkdir -p /var/lib/kindergarten-mcp \
    && chown 10003:10003 /var/lib/kindergarten-mcp
COPY --from=build --chown=10003:10003 /out/kindergarten-mcp /usr/local/bin/kindergarten-mcp
ENV KGMCP_LISTEN_ADDR=0.0.0.0:8080 \
    KGMCP_TOKEN_FILE=/run/secrets/kindergarten_mcp_token \
    KGMCP_STORE_PATH=/var/lib/kindergarten-mcp/state.json
USER 10003:10003
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/kindergarten-mcp"]
