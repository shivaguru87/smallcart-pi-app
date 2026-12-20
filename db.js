const { Pool } = require("pg");

const connectionString =
  process.env.DATABASE_URL || process.env.DATABASE_URL_UNPOOLED;

const pool = connectionString
  ? new Pool({
      connectionString,
      ssl: { rejectUnauthorized: false },
    })
  : null;

async function initDb() {
  if (!pool) {
    console.warn("No DATABASE_URL found; skipping Postgres table init.");
    return;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      pi_uid TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      trust_score INT NOT NULL DEFAULT 20,
      plan_type TEXT NOT NULL DEFAULT 'trial',
      plan_expires_at BIGINT NOT NULL,
      extra_slots INT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS listings (
      id TEXT PRIMARY KEY,
      seller_uid TEXT NOT NULL REFERENCES users(pi_uid) ON DELETE CASCADE,
      seller_username TEXT NOT NULL,
      title TEXT NOT NULL,
      price_pi NUMERIC(12, 4) NOT NULL,
      category TEXT NOT NULL,
      city TEXT NOT NULL,
      description TEXT NOT NULL,
      images JSONB NOT NULL DEFAULT '[]'::jsonb,
      status TEXT NOT NULL DEFAULT 'active',
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS payments (
      payment_id TEXT PRIMARY KEY,
      pi_uid TEXT NOT NULL REFERENCES users(pi_uid) ON DELETE CASCADE,
      purpose TEXT NOT NULL,
      amount_pi NUMERIC(12, 4) NOT NULL,
      slots_added INT NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      created_at BIGINT NOT NULL
    );
  `);
}

module.exports = { pool, initDb };
