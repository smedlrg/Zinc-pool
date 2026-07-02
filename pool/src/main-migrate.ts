import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { pool } from "./db.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const sql = readFileSync(join(__dirname, "../migrate.sql"), "utf-8");

const client = await pool.connect();
try {
  await client.query(sql);
  console.log("Migration complete");
} finally {
  client.release();
  await pool.end();
}
