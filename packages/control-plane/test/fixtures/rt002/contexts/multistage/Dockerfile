FROM alpine:3.21 AS base
ENV STAGE=base
COPY . /ctx
RUN test -f /ctx/keep.txt

FROM base AS final
ARG MARKER_ARG=none
ENV STAGE=final
ENV MARKER=${MARKER_ARG}
RUN test ! -e /ctx/sentinel.txt && test -f /ctx/keep.txt

FROM base AS default-last
ENV STAGE=default-last
