# Build context: repository root (docker build -f optimizer/Dockerfile .)
FROM node:24-alpine AS web
WORKDIR /web
COPY dashboard/package.json dashboard/package-lock.json ./
RUN npm ci --silent
COPY dashboard/ ./
RUN npm run build

FROM golang:1.27-alpine AS go
WORKDIR /src
COPY optimizer/go.mod optimizer/go.sum ./
RUN go mod download
COPY optimizer/ ./
RUN CGO_ENABLED=0 go build -o /optimizer ./cmd/optimizer
# helm is used only for `helm template` validation of PR changes
ARG HELM_VERSION=v4.3.3
RUN wget -qO- https://get.helm.sh/helm-${HELM_VERSION}-linux-amd64.tar.gz | tar xz -C /tmp && mv /tmp/linux-amd64/helm /helm

# k6 runs as a child process for automatic post-change validation (no Kubernetes Jobs needed)
FROM grafana/k6:2.4.0 AS k6

FROM gcr.io/distroless/static:nonroot
COPY --from=go /optimizer /app/optimizer
COPY --from=go /helm /usr/local/bin/helm
COPY --from=k6 /usr/bin/k6 /usr/local/bin/k6
COPY loadtest/k6/script.js /app/k6/script.js
COPY --from=web /web/dist /app/dist
USER nonroot
ENTRYPOINT ["/app/optimizer", "-config", "/config/config.yaml"]
