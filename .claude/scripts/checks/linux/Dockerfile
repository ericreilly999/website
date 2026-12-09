# Image for scripts/checks/run-in-linux.sh: python 3.12 + node 22 + git on Debian bookworm (glibc 2.36,
# so manylinux x86_64 wheels built for Lambda python3.12 import). Both bases are pinned by digest
# (tags python:3.12.8-slim-bookworm and node:22.12.0-bookworm-slim, linux/amd64 index digests).
# run-in-linux.sh tags the image with a hash of this file, so editing it rebuilds the image.
FROM python:3.12.8-slim-bookworm@sha256:2199a62885a12290dc9c5be3ca0681d367576ab7bf037da120e564723292a2f0
COPY --from=node:22.12.0-bookworm-slim@sha256:35531c52ce27b6575d69755c73e65d4468dba93a25644eed56dc12879cae9213 /usr/local/bin/node /usr/local/bin/node
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && git config --system --add safe.directory '*'
# boto3 stands in for the Lambda runtime's own copy (handler-import-smoke lets runtime-provided packages resolve from the host).
RUN pip install --no-cache-dir boto3==1.35.99
ENV PYTHONDONTWRITEBYTECODE=1 PIP_DISABLE_PIP_VERSION_CHECK=1
