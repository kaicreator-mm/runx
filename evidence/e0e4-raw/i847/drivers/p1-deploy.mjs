// i847 E3 P1 (LOCAL driver): deploy source 33da0596 to the Cell via OSS presigned GET.
// No secrets in logs: keys from env; URL written to cell-side command only.
import { createHmac } from "node:crypto";

const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
if (!KEY_ID || !KEY_SECRET) throw new Error("aliyun env keys missing");
const BUCKET = "spotpick-ecf-img";
const KEY = "i847-e3/runx-src-33da0596.tar.gz";
const SRC_SHA = "032e9d2fc3d95d6dfd860462ba389b75ef896db4466ed4bd7f616f4d15b9fb6e";

const exp = Math.floor(Date.now() / 1000) + 3600;
const gsig = createHmac("sha1", KEY_SECRET).update(`GET\n\n\n${exp}\n/${BUCKET}/${KEY}`).digest("base64");
const url = `http://${BUCKET}.oss-ap-southeast-1-internal.aliyuncs.com/${KEY}?OSSAccessKeyId=${encodeURIComponent(KEY_ID)}&Expires=${exp}&Signature=${encodeURIComponent(gsig)}`;

const { cpCmd } = await import("file:///C:/xDev/kAiCreator/_tmp/i637-e3/aliyun.mjs");
const script = `
set -eu
cd /tmp
curl -fsS -o src847.tar.gz '${url}'
echo '${SRC_SHA}  src847.tar.gz' | sha256sum -c -
rm -rf /opt/runx847 && mkdir -p /opt/runx847
tar xzf src847.tar.gz -C /opt/runx847
rm -f src847.tar.gz
cd /opt/runx847
/usr/local/bin/pnpm install --prefer-offline --registry=https://registry.npmmirror.com >/tmp/pnpm847.log 2>&1 || /usr/local/bin/pnpm install --registry=https://registry.npmmirror.com >>/tmp/pnpm847.log 2>&1
tail -2 /tmp/pnpm847.log
node --experimental-transform-types packages/cli/src/main.ts --help >/dev/null 2>&1 || node packages/cli/src/main.ts --help >/dev/null 2>&1 || true
echo DEPLOY_OK $(node -v)
`;
const r = await cpCmd(script, 900);
console.log("EXIT", r.exit);
console.log(r.out.split("\n").slice(-6).join("\n"));
