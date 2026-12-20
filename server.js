require("dotenv").config();
const express = require("express");
const path = require("path");
const { Pool } = require("pg");

const createAuthRouter = require("./routes/piAuth");
const createListingsRouter = require("./routes/listings");
const createPaymentsRouter = require("./routes/payments");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const PI_API_KEY = process.env.PI_API_KEY || "";
const PUBLIC_DIR = path.join(__dirname, "public");

const DAY_MS = 24 * 60 * 60 * 1000;
const SLOT_PRICE_PI = 0.05;

const connectionString =
  process.env.SMALLCART_DB_DATABASE_URL ||
  process.env.SMALLCART_DB_POSTGRES_URL ||
  process.env.SMALLCART_DB_DATABASE_URL_UNPOOLED ||
  process.env.DATABASE_URL ||
  process.env.DATABASE_URL_UNPOOLED ||
  "";

const pool = connectionString
  ? new Pool({
      connectionString,
      ssl: { rejectUnauthorized: false }
    })
  : null;

let dbInitPromise = null;

async function initDb() {
  if (!pool) return;
  if (dbInitPromise) return dbInitPromise;

  dbInitPromise = (async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        uid TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        plan_tier TEXT NOT NULL DEFAULT 'free_trial',
        plan_expires_at BIGINT NOT NULL DEFAULT 0,
        extra_slots INT NOT NULL DEFAULT 0,
        created_at BIGINT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS listings (
        id TEXT PRIMARY KEY,
        seller_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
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

      CREATE TABLE IF NOT EXISTS reviews (
        id TEXT PRIMARY KEY,
        seller_uid TEXT NOT NULL,
        reviewer_uid TEXT,
        rating NUMERIC(3, 2) NOT NULL DEFAULT 5,
        comment TEXT NOT NULL DEFAULT '',
        created_at BIGINT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS payments (
        payment_id TEXT PRIMARY KEY,
        uid TEXT NOT NULL,
        purpose TEXT NOT NULL,
        amount_pi NUMERIC(12, 4) NOT NULL,
        slots_added INT NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        created_at BIGINT NOT NULL
      );
    `);
  })().catch((err) => {
    dbInitPromise = null;
    throw err;
  });

  return dbInitPromise;
}

// In-memory snapshot hydrated from Postgres so existing synchronous routers
// continue working while you migrate route handlers directly to pool.query().
let memoryCache = { users: {}, listings: [], reviews: [], payments: [] };

async function loadDbFromPg() {
  await initDb();
  if (!pool) return memoryCache;

  const [usersRes, listingsRes, reviewsRes, paymentsRes] = await Promise.all([
    pool.query("SELECT * FROM users"),
    pool.query("SELECT * FROM listings ORDER BY created_at DESC"),
    pool.query("SELECT * FROM reviews ORDER BY created_at DESC"),
    pool.query("SELECT * FROM payments ORDER BY created_at DESC")
  ]);

  const users = {};
  for (const row of usersRes.rows) {
    users[row.uid] = {
      uid: row.uid,
      username: row.username,
      planTier: row.plan_tier,
      planExpiresAt: Number(row.plan_expires_at || 0),
      extraSlots: Number(row.extra_slots || 0),
      createdAt: Number(row.created_at || Date.now())
    };
  }

  memoryCache = {
    users,
    listings: listingsRes.rows.map((r) => ({
      id: r.id,
      sellerUid: r.seller_uid,
      sellerUsername: r.seller_username,
      title: r.title,
      pricePi: Number(r.price_pi),
      category: r.category,
      city: r.city,
      description: r.description,
      images: Array.isArray(r.images) ? r.images : [],
      status: r.status,
      createdAt: Number(r.created_at || Date.now())
    })),
    reviews: reviewsRes.rows.map((r) => ({
      id: r.id,
      sellerUid: r.seller_uid,
      reviewerUid: r.reviewer_uid,
      rating: Number(r.rating || 5),
      comment: r.comment || "",
      createdAt: Number(r.created_at || Date.now())
    })),
    payments: paymentsRes.rows.map((r) => ({
      paymentId: r.payment_id,
      uid: r.uid,
      purpose: r.purpose,
      amountPi: Number(r.amount_pi),
      slotsAdded: Number(r.slots_added || 0),
      status: r.status,
      createdAt: Number(r.created_at || Date.now())
    }))
  };

  return memoryCache;
}

async function saveDbToPg(db) {
  memoryCache = db;
  await initDb();
  if (!pool) return;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    for (const user of Object.values(db.users || {})) {
      await client.query(
        `INSERT INTO users (uid, username, plan_tier, plan_expires_at, extra_slots, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (uid) DO UPDATE SET
           username = EXCLUDED.username,
           plan_tier = EXCLUDED.plan_tier,
           plan_expires_at = EXCLUDED.plan_expires_at,
           extra_slots = EXCLUDED.extra_slots`,
        [
          user.uid,
          user.username,
          user.planTier || "free_trial",
          Number(user.planExpiresAt || 0),
          Number(user.extraSlots || 0),
          Number(user.createdAt || Date.now())
        ]
      );
    }

    for (const item of db.listings || []) {
      await client.query(
        `INSERT INTO listings (
           id, seller_uid, seller_username, title, price_pi, category, city, description, images, status, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)
         ON CONFLICT (id) DO UPDATE SET
           title = EXCLUDED.title,
           price_pi = EXCLUDED.price_pi,
           category = EXCLUDED.category,
           city = EXCLUDED.city,
           description = EXCLUDED.description,
           images = EXCLUDED.images,
           status = EXCLUDED.status`,
        [
          item.id,
          item.sellerUid,
          item.sellerUsername || "",
          item.title,
          Number(item.pricePi || 0),
          item.category || "General",
          item.city || "",
          item.description || "",
          JSON.stringify(Array.isArray(item.images) ? item.images : []),
          item.status || "active",
          Number(item.createdAt || Date.now())
        ]
      );
    }
	    const listingIds = (db.listings || []).map((item) => item.id).filter(Boolean);
    if (listingIds.length > 0) {
      await client.query(
        "DELETE FROM listings WHERE id <> ALL($1::text[])",
        [listingIds]
      );
    } else {
      await client.query("DELETE FROM listings");
    }


    for (const rev of db.reviews || []) {
      await client.query(
        `INSERT INTO reviews (id, seller_uid, reviewer_uid, rating, comment, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO UPDATE SET
           rating = EXCLUDED.rating,
           comment = EXCLUDED.comment`,
        [
          rev.id,
          rev.sellerUid,
          rev.reviewerUid || null,
          Number(rev.rating || 5),
          rev.comment || "",
          Number(rev.createdAt || Date.now())
        ]
      );
    }

    for (const pay of db.payments || []) {
      await client.query(
        `INSERT INTO payments (payment_id, uid, purpose, amount_pi, slots_added, status, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (payment_id) DO UPDATE SET
           status = EXCLUDED.status,
           slots_added = EXCLUDED.slots_added`,
        [
          pay.paymentId || pay.id,
          pay.uid,
          pay.purpose || "slots",
          Number(pay.amountPi || 0),
          Number(pay.slotsAdded || 0),
          pay.status || "completed",
          Number(pay.createdAt || Date.now())
        ]
      );
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

function loadDb() {
  return memoryCache;
}

function saveDb(db) {
  memoryCache = db;
  saveDbToPg(db).catch((err) => {
    console.error("Failed to sync DB snapshot to Neon Postgres:", err);
  });
}

app.use(express.json({ limit: "2mb" }));
app.use(express.static(PUBLIC_DIR));

app.use(async (req, res, next) => {
  try {
    if (req.path.startsWith("/api/")) {
      await loadDbFromPg();
    }
    next();
  } catch (err) {
    next(err);
  }
});

app.get("/validation-key.txt", (req, res) => {
  res.type("text/plain").send((process.env.PI_VALIDATION_KEY || "").trim());
});

function computeTrustScore(user, db) {
  let score = 20;
  const now = Date.now();

  if (user.planExpiresAt && user.planExpiresAt > now && user.planTier !== "free_trial") {
    score += 15;
  }

  const ageDays = Math.max(0, Math.floor((now - (user.createdAt || now)) / DAY_MS));
  score += Math.min(15, Math.floor(ageDays / 2));

  const userReviews = db.reviews.filter((r) => r.sellerUid === user.uid);
  const completedCount = userReviews.length;
  score += Math.min(30, completedCount * 5);

  if (completedCount > 0) {
    const avg = userReviews.reduce((s, r) => s + Number(r.rating || 5), 0) / completedCount;
    score += Math.round((avg / 5) * 20);
  }

  return Math.min(100, score);
}

function getUserSummary(user, db) {
  const now = Date.now();
  const planActive = Boolean(user.planExpiresAt && user.planExpiresAt > now);
  const effectiveTier = planActive ? user.planTier : "expired";

  let baseLimit = 0;
  if (planActive) {
    if (user.planTier === "free_trial") baseLimit = 5;
    else if (user.planTier === "starter_1pi") baseLimit = 20;
    else if (user.planTier === "pro_2pi") baseLimit = 50;
  }

  const extraSlots = Number(user.extraSlots || 0);
  const maxActiveListings = baseLimit + extraSlots;
  const activeCount = db.listings.filter(
    (item) => item.sellerUid === user.uid && item.status === "active"
  ).length;

  const userReviews = db.reviews.filter((r) => r.sellerUid === user.uid);
  const ratingAvg =
    userReviews.length > 0
      ? Number(
          (userReviews.reduce((s, r) => s + Number(r.rating || 5), 0) / userReviews.length).toFixed(1)
        )
      : null;

  return {
    uid: user.uid,
    username: user.username,
    createdAt: user.createdAt,
    planTier: effectiveTier,
    planExpiresAt: user.planExpiresAt,
    planActive,
    baseLimit,
    extraSlots,
    maxActiveListings,
    activeCount,
    remainingSlots: Math.max(0, maxActiveListings - activeCount),
    trustScore: computeTrustScore(user, db),
    completedDeals: userReviews.length,
    ratingAvg
  };
}

async function verifyPiAccessToken(accessToken) {
  const isLocal =
    process.env.ALLOW_LOCAL_TEST === "true" ||
    !PI_API_KEY ||
    PI_API_KEY === "replace_with_your_pi_server_api_key";

  if (isLocal && String(accessToken || "").startsWith("test_token_")) {
    const rawName = String(accessToken).replace("test_token_", "") || "TestPioneer";
    return { uid: `test_uid_${rawName.toLowerCase()}`, username: rawName };
  }

  const resp = await fetch("https://api.minepi.com/v2/me", {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  if (!resp.ok) {
    throw new Error("Invalid Pi access token");
  }
  return resp.json();
}

async function piPlatformRequest(endpointPath, method = "POST", body = null) {
  if (!PI_API_KEY) {
    throw new Error("PI_API_KEY is missing in .env");
  }
  const resp = await fetch(`https://api.minepi.com/v2${endpointPath}`, {
    method,
    headers: {
      Authorization: `Key ${PI_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(json.error || `Pi API error (${resp.status})`);
  }
  return json;
}

const sharedHelpers = {
  DAY_MS,
  SLOT_PRICE_PI,
  pool,
  initDb,
  loadDb,
  saveDb,
  loadDbFromPg,
  saveDbToPg,
  getUserSummary,
  verifyPiAccessToken,
  piPlatformRequest
};

app.use("/api/auth", createAuthRouter(sharedHelpers));
app.use("/api/listings", createListingsRouter(sharedHelpers));
app.use("/api/payments", createPaymentsRouter(sharedHelpers));

if (require.main === module) {
  initDb()
    .then(() => {
      app.listen(PORT, () => {
        console.log(`SmallCart server running on http://localhost:${PORT}`);
      });
    })
    .catch((err) => {
      console.error("Failed to initialize database:", err);
      process.exit(1);
    });
}

module.exports = app;
