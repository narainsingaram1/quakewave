# Builds one Go service. Pick it with --build-arg SERVICE=ingest|windower|associator|gateway
# Build context: the repository root.
FROM --platform=$BUILDPLATFORM golang:1.26 AS build
WORKDIR /src
COPY services/go.mod services/go.sum ./
RUN go mod download
COPY services/ ./
ARG SERVICE TARGETOS TARGETARCH
RUN --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags="-s -w" -o /out/service ./cmd/$SERVICE

FROM gcr.io/distroless/static-debian12:nonroot AS service
COPY --from=build /out/service /service
COPY data/ /data/
ENV QW_DATA=/data
USER 65532:65532
EXPOSE 9100
ENTRYPOINT ["/service"]

FROM --platform=$BUILDPLATFORM node:24-slim AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

FROM service AS gateway
COPY --from=web /web/out /web
ENV QW_WEB=/web
EXPOSE 8080
