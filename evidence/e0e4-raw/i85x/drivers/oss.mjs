// i85x-hk OSS staging helpers (same signed-request pattern as the i853 driver).
import { createHmac, createHash } from "node:crypto";

const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
if (!KEY_ID || !KEY_SECRET) throw new Error("aliyun keys missing");
export const BUCKET = "spotpick-ecf-img";

const sha256 = (b) => createHash("sha256").update(b).digest("hex");

export async function ossPut(key, body, ctype) {
  const date = new Date().toUTCString();
  const sig = createHmac("sha1", KEY_SECRET)
    .update(`PUT\n\n${ctype}\n${date}\n/${BUCKET}/${key}`).digest("base64");
  const r = await fetch(`https://${BUCKET}.oss-ap-southeast-1.aliyuncs.com/${key}`, {
    method: "PUT",
    headers: { date, "content-type": ctype, "content-length": String(body.length), authorization: `OSS ${KEY_ID}:${sig}` },
    body,
  });
  if (!r.ok) throw new Error("PUT " + key + " " + r.status);
  return sha256(body);
}

export function presignedGet(key, ttl = 3600) {
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const sig = createHmac("sha1", KEY_SECRET)
    .update(`GET\n\n\n${exp}\n/${BUCKET}/${key}`).digest("base64");
  return `http://${BUCKET}.oss-ap-southeast-1-internal.aliyuncs.com/${key}?OSSAccessKeyId=${encodeURIComponent(KEY_ID)}&Expires=${exp}&Signature=${encodeURIComponent(sig)}`;
}

export async function ossDelete(key) {
  const date = new Date().toUTCString();
  const sig = createHmac("sha1", KEY_SECRET)
    .update(`DELETE\n\n\n${date}\n/${BUCKET}/${key}`).digest("base64");
  const r = await fetch(`https://${BUCKET}.oss-ap-southeast-1.aliyuncs.com/${key}`, {
    method: "DELETE",
    headers: { date, authorization: `OSS ${KEY_ID}:${sig}` },
  });
  return r.status === 204 || r.ok;
}
