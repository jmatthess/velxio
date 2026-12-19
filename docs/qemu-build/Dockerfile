# Reproduce the distributed libqemu-xtensa 1.2.10 environment (GCC 13.3, Ubuntu 24.04).
# Builds libqemu-xtensa and libqemu-riscv32 from qemu-source-98580369 + docs/qemu-patches
# (docs/BUILD-QEMU.md section 8). QEMU is GPL-2.0-or-later.
# Build context: a dir containing qemu-source-<rev>.tar.gz and optional patches/*.patch
#   docker build --build-arg REV=98580369 -t velxio-qemu-2404 <ctx>
#   id=$(docker create velxio-qemu-2404) && docker cp $id:/out . && docker rm $id
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive PYTHONHASHSEED=0
RUN apt-get update -y -q && apt-get install -y -q --no-install-recommends \
      build-essential git wget curl python3-pip python3-setuptools python3-venv \
      ninja-build pkg-config flex bison patch \
      libglib2.0-dev libgcrypt-dev libslirp-dev libpixman-1-dev libfdt-dev zlib1g-dev jq meson \
 && LIBDIR=$(dpkg-architecture -q DEB_HOST_MULTIARCH) && ar rcs /usr/lib/${LIBDIR}/libiconv.a \
 && rm -rf /var/lib/apt/lists/*
ARG REV=98580369
COPY qemu-source-${REV}.tar.gz /src.tgz
COPY patches/ /patches/
RUN mkdir /w && tar xzf /src.tgz -C /w && cd /w/velxio-qemu-${REV} \
 && for p in $(ls /patches/*.patch 2>/dev/null | sort); do \
      patch -p1 --forward --batch --dry-run < "$p" >/dev/null || { echo "DRY RUN FAILED $p"; exit 1; }; \
      patch -p1 --forward --batch < "$p" >/dev/null; done \
 && bash build_libqemu-esp32.sh > /build.log 2>&1 || (tail -60 /build.log; exit 1)
RUN mkdir /out && cp /w/velxio-qemu-*/build/libqemu-xtensa.so /w/velxio-qemu-*/build/libqemu-riscv32.so /out/ \
 && sha256sum /out/*.so | tee /out/SHA256SUMS
