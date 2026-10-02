# syntax=docker/dockerfile:1
# L1 measurement fixture: OCI workload with repeated immutable layers.
# The two RUN layers generate deterministic (seeded PRNG) incompressible content,
# so they are immutable, identical between app/sibling builds, and do not vanish
# under layer compression.
FROM node@sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c
RUN node -e "let x=0x2b992dda;const b=Buffer.alloc(16777216);for(let i=0;i<b.length;i+=4){x=(x*1664525+1013904223)>>>0;b.writeUInt32LE(x,i)}require('fs').writeFileSync('/immutable-a.bin',b)"
RUN node -e "let x=0xc0ffee11;const b=Buffer.alloc(8388608);for(let i=0;i<b.length;i+=4){x=(x*1664525+1013904223)>>>0;b.writeUInt32LE(x,i)}require('fs').writeFileSync('/immutable-b.bin',b)"
COPY app.js /app/app.js
CMD ["node","/app/app.js"]
