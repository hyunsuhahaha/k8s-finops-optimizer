FROM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod main.go ./
RUN CGO_ENABLED=0 go build -o /testapp .

FROM gcr.io/distroless/static:nonroot
COPY --from=build /testapp /testapp
USER nonroot
ENTRYPOINT ["/testapp"]
