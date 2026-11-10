import { createHmac } from "node:crypto";
const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID, KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
const BUCKET = "spotpick-ecf-img";
const keys = [
  "i847-e3/secrets/ds.env",
  "i847-e3/ubuntu-deb-zcode-3163-r1.qcow2",
  "i847-e3/runx-src-33da0596.tar.gz",
  "i847-e3/hotfix-73c7b9b1.tar.gz",
  "i847-e3/hotfix-54c15189.tar.gz",
  "i847-e3/hotfix-2202826e.tar.gz",
  "i847-e3/hotfix-f23c35de.tar.gz",
  "i847-e3/hotfix-b38381f8.tar.gz",
  "i847-e3/hotfix-nodeenv.tar.gz",
];
for (const key of keys) {
  const date = new Date().toUTCString();
  const sig = createHmac("sha1", KEY_SECRET).update(`DELETE


${date}
/${BUCKET}/${key}`).digest("base64");
  const res = await fetch(`https://${BUCKET}.oss-ap-southeast-1.aliyuncs.com/${key}`, {
    method: "DELETE",
    headers: { date, authorization: `OSS ${KEY_ID}:${sig}` },
  });
  console.log(res.status === 204 ? "DELETED" : `KEEP(${res.status})`, key);
}
