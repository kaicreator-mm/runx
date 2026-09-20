// Sign a Woodpecker 3.x UserToken JWT exactly like the server's PostToken does:
//   jwt HS256, claims {type:"user","user-id":"<id>"}, secret = users.hash
// Reads hash+id from the copied server sqlite db; prints the token.
// Usage: GITEA_USER=ecf node sign-wp-token.mjs /tmp/wp-extract.sqlite
import { DatabaseSync } from "node:sqlite";
import { createHmac } from "node:crypto";

const dbPath = process.argv[2] ?? "/tmp/wp-extract.sqlite";
const login = process.env.GITEA_USER ?? "ecf";
const db = new DatabaseSync(dbPath, { readOnly: true });
const row = db.prepare("SELECT id, hash FROM users WHERE login = ? AND admin = 1").get(login);
if (!row) {
  console.error("no admin user row for", login);
  process.exit(1);
}
const b64url = (input) => Buffer.from(input).toString("base64url");
const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
const payload = b64url(JSON.stringify({ type: "user", "user-id": String(row.id) }));
const sig = createHmac("sha256", Buffer.from(String(row.hash), "utf8")).update(`${header}.${payload}`).digest("base64url");
process.stdout.write(`${header}.${payload}.${sig}`);
