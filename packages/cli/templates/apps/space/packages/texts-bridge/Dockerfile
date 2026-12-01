# The texts bridge's image: the Go program, static, on busybox. The install builds it and pins it by digest in
# the files that run it (the runbook is ../inbox/docs/runbooks/inbox-texts-bridge.md), for example:
#
#   docker build -t <registry>/texts-bridge:<tag> packages/texts-bridge
#
# What is in it: the program, and a CA bundle (it speaks to Google and to the space over TLS). busybox gives the pod's wrapper
# its `sh`, `sleep`, `kill` and `wait` (a start delay longer than the shutdown grace, and the hold when the sign-in has ended).
# Nothing else: no shell history, no package manager, no tool that could read the session beyond what the process itself can.
#
# Licence: libgm (inside mautrix-gmessages) is AGPL-3.0-or-later and is linked into this binary, so this program, and any image
# of it, is distributed under AGPL-3.0-or-later (LICENSE beside this file). It is a separate program from the space, which is
# MIT and reaches it only through the texts door's HTTP calls. Both bases are pinned by digest, the Go toolchain is the one go.mod names.

FROM docker.io/library/golang:1.26.0-bookworm@sha256:2a0ba12e116687098780d3ce700f9ce3cb340783779646aafbabed748fa6677c AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o /out/texts-bridge .

FROM docker.io/library/busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/texts-bridge /app/texts-bridge
# The AGPL travels with the program: whoever receives the image receives the licence.
COPY LICENSE /app/LICENSE
USER 1000:1000
ENTRYPOINT ["/app/texts-bridge"]
CMD ["bridge"]
