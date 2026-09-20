// Generic Tencent Cloud API caller (TC3-HMAC-SHA256) — no SDK needed.
// Usage: node tmp/tc-api.cjs <service> <version> <region> <Action> '<json-payload>'
const crypto = require("node:crypto");

function sha256Hex(s) { return crypto.createHash("sha256").update(s).digest("hex"); }
function hmac(key, msg) { return crypto.createHmac("sha256", key).update(msg).digest(); }

async function call(service, version, region, action, payload) {
  const secretId = process.env.TENCENT_CLOUD_ACCESS_KEY_ID;
  const secretKey = process.env.TENCENT_CLOUD_ACCESS_KEY_SECRET;
  if (!secretId || !secretKey) throw new Error("missing TENCENT_CLOUD_ACCESS_KEY_ID/SECRET");
  const host = `${service}.tencentcloudapi.com`;
  const body = JSON.stringify(payload ?? {});
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);

  const canonicalRequest = ["POST", "/", "", `content-type:application/json; charset=utf-8\nhost:${host}\n`, "content-type;host", sha256Hex(body)].join("\n");
  const credentialScope = `${date}/${service}/tc3_request`;
  const stringToSign = ["TC3-HMAC-SHA256", String(timestamp), credentialScope, sha256Hex(canonicalRequest)].join("\n");
  const secretDate = hmac(`TC3${secretKey}`, date);
  const secretService = hmac(secretDate, service);
  const secretSigning = hmac(secretService, "tc3_request");
  const signature = crypto.createHmac("sha256", secretSigning).update(stringToSign).digest("hex");
  const authorization = `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, SignedHeaders=content-type;host, Signature=${signature}`;

  const resp = await fetch(`https://${host}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Host: host,
      Authorization: authorization,
      "X-TC-Action": action,
      "X-TC-Version": version,
      "X-TC-Timestamp": String(timestamp),
      "X-TC-Region": region,
    },
    body,
  });
  const json = await resp.json();
  if (json.Response?.Error) {
    const err = new Error(json.Response.Error.Message);
    err.code = json.Response.Error.Code;
    throw err;
  }
  return json.Response;
}

if (require.main === module) {
  const [service, version, region, action, payloadJson] = process.argv.slice(2);
  call(service, version, region, action, payloadJson ? JSON.parse(payloadJson) : {})
    .then((r) => console.log(JSON.stringify(r, null, 1).slice(0, 4000)))
    .catch((e) => { console.log("API FAIL:", e.code || "", e.message.slice(0, 250)); process.exit(1); });
}
module.exports = { call };
