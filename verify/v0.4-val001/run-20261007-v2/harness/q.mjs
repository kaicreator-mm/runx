import { DatabaseSync } from "node:sqlite";
const [dbPath, ...queries] = process.argv.slice(2);
const db = new DatabaseSync(dbPath, { readOnly: true });
db.exec("PRAGMA busy_timeout=8000;");
if (queries.length === 0) {
  for (const r of db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()) console.log(r.name);
} else {
  for (const q of queries) {
    console.log("-- " + q.slice(0, 90));
    try { for (const r of db.prepare(q).all()) console.log(JSON.stringify(r).slice(0, 220)); }
    catch (e) { console.log("ERR " + String(e).slice(0, 120)); }
  }
}
db.close();
