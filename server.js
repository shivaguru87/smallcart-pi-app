require("dotenv").config();
const express = require("express");
const path = require("path");
const { Pool } = require("pg");

const createAuthRouter = require("./routes/piAuth");
const createListingsRouter = require("./routes/listings");
const createPaymentsRouter = require("./routes/payments");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const PI_API_KEY = (process.env.PI_API_KEY || process.env.PI_NETWORK_API_KEY || "").trim();
const PUBLIC_DIR = path.join(__dirname, "public");

const DAY_MS = 24 * 60 * 60 * 1000;
const SLOT_PRICE_PI = 0.05;

const DEMO_MODE = String(process.env.DEMO_MODE || "false").toLowerCase() === "true";
const FOUNDER_USERNAMES = new Set(
  String(process.env.FOUNDER_USERNAMES || process.env.OWNER_USERNAMES || "")
    .split(",")
    .map((s) => s.trim().replace(/^@/, "").toLowerCase())
    .filter(Boolean)
);
const FOUNDER_UIDS = new Set(
  String(process.env.FOUNDER_UIDS || process.env.OWNER_UID || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

function isFounderUser(user) {
  if (!user) return false;
  const uid = String(user.uid || "").trim();
  const uname = String(user.username || "").trim().replace(/^@/, "").toLowerCase();
  if (uid && FOUNDER_UIDS.has(uid)) return true;
  if (uname && FOUNDER_USERNAMES.has(uname)) return true;
  return false;
}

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
        listings_used INT NOT NULL DEFAULT 0,
        sold_count INT NOT NULL DEFAULT 0,
        deals_count INT NOT NULL DEFAULT 0,
        total_listing_views INT NOT NULL DEFAULT 0,
        portfolio_views INT NOT NULL DEFAULT 0,
        created_at BIGINT NOT NULL
      );

      ALTER TABLE users ADD COLUMN IF NOT EXISTS listings_used INT NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS sold_count INT NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS deals_count INT NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS total_listing_views INT NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS portfolio_views INT NOT NULL DEFAULT 0;

      CREATE TABLE IF NOT EXISTS listings (
        id TEXT PRIMARY KEY,
        seller_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
        seller_username TEXT NOT NULL,
        title TEXT NOT NULL,
        price_pi NUMERIC(18, 7) NOT NULL DEFAULT 0,
        category TEXT NOT NULL,
        city TEXT NOT NULL,
        description TEXT NOT NULL,
        images JSONB NOT NULL DEFAULT '[]'::jsonb,
        status TEXT NOT NULL DEFAULT 'active',
        views INT NOT NULL DEFAULT 0,
        edit_count INT NOT NULL DEFAULT 0,
        last_edited_at BIGINT NOT NULL DEFAULT 0,
        price_dropped BOOLEAN NOT NULL DEFAULT FALSE,
        created_at BIGINT NOT NULL
      );

      ALTER TABLE listings ADD COLUMN IF NOT EXISTS views INT NOT NULL DEFAULT 0;
      ALTER TABLE listings ADD COLUMN IF NOT EXISTS edit_count INT NOT NULL DEFAULT 0;
      ALTER TABLE listings ADD COLUMN IF NOT EXISTS last_edited_at BIGINT NOT NULL DEFAULT 0;
      ALTER TABLE listings ADD COLUMN IF NOT EXISTS price_dropped BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE listings ALTER COLUMN price_pi TYPE NUMERIC(18, 7);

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
        amount_pi NUMERIC(18, 7) NOT NULL DEFAULT 0,
        slots_added INT NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        created_at BIGINT NOT NULL
      );

      ALTER TABLE payments ALTER COLUMN amount_pi TYPE NUMERIC(18, 7);
    `);
  })().catch((err) => {
    dbInitPromise = null;
    throw err;
  });

  return dbInitPromise;
}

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
      listingsUsed: Number(row.listings_used || 0),
      soldCount: Number(row.sold_count || 0),
      dealsCount: Number(row.deals_count || 0),
      totalListingViews: Number(row.total_listing_views || 0),
      portfolioViews: Number(row.portfolio_views || 0),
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
      views: Number(r.views || 0),
      editCount: Number(r.edit_count || 0),
      lastEditedAt: Number(r.last_edited_at || 0),
      priceDropped: Boolean(r.price_dropped),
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
        `INSERT INTO users (
           uid, username, plan_tier, plan_expires_at, extra_slots,
           listings_used, sold_count, deals_count, total_listing_views, portfolio_views, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (uid) DO UPDATE SET
           username = EXCLUDED.username,
           plan_tier = EXCLUDED.plan_tier,
           plan_expires_at = EXCLUDED.plan_expires_at,
           extra_slots = EXCLUDED.extra_slots,
           listings_used = GREATEST(users.listings_used, EXCLUDED.listings_used),
           sold_count = GREATEST(users.sold_count, EXCLUDED.sold_count),
           deals_count = GREATEST(users.deals_count, EXCLUDED.deals_count),
           total_listing_views = GREATEST(users.total_listing_views, EXCLUDED.total_listing_views),
           portfolio_views = GREATEST(users.portfolio_views, EXCLUDED.portfolio_views)`,
        [
          user.uid,
          user.username,
          user.planTier || "free_trial",
          Number(user.planExpiresAt || 0),
          Number(user.extraSlots || 0),
          Number(user.listingsUsed || 0),
          Number(user.soldCount || 0),
          Number(user.dealsCount || 0),
          Number(user.totalListingViews || 0),
          Number(user.portfolioViews || 0),
          Number(user.createdAt || Date.now())
        ]
      );
    }

    for (const item of db.listings || []) {
      await client.query(
        `INSERT INTO listings (
           id, seller_uid, seller_username, title, price_pi, category, city, description,
           images, status, views, edit_count, last_edited_at, price_dropped, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $15)
         ON CONFLICT (id) DO UPDATE SET
           title = EXCLUDED.title,
           price_pi = EXCLUDED.price_pi,
           category = EXCLUDED.category,
           city = EXCLUDED.city,
           description = EXCLUDED.description,
           images = EXCLUDED.images,
           status = EXCLUDED.status,
           views = GREATEST(listings.views, EXCLUDED.views),
           edit_count = GREATEST(listings.edit_count, EXCLUDED.edit_count),
           last_edited_at = GREATEST(listings.last_edited_at, EXCLUDED.last_edited_at),
           price_dropped = EXCLUDED.price_dropped`,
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
          Number(item.views || 0),
          Number(item.editCount || 0),
          Number(item.lastEditedAt || 0),
          Boolean(item.priceDropped),
          Number(item.createdAt || Date.now())
        ]
      );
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
           purpose = EXCLUDED.purpose,
           amount_pi = GREATEST(payments.amount_pi, EXCLUDED.amount_pi),
           status = EXCLUDED.status,
           slots_added = GREATEST(payments.slots_added, EXCLUDED.slots_added)`,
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

async function saveDbAsync(db) {
  memoryCache = db;
  await saveDbToPg(db);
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

app.get("/api/config", (req, res) => {
  res.json({
    ok: true,
    demoMode: DEMO_MODE
  });
});

function computeTrustScore(user, db) {
  let score = 20;
  const now = Date.now();

  if (isFounderUser(user) || (user.planExpiresAt && user.planExpiresAt > now && user.planTier !== "free_trial")) {
    score += 15;
  }

  const ageDays = Math.max(0, Math.floor((now - (user.createdAt || now)) / DAY_MS));
  score += Math.min(15, Math.floor(ageDays / 2));

  const userReviews = db.reviews.filter((r) => r.sellerUid === user.uid);
  const completedCount = Math.max(userReviews.length, Number(user.dealsCount || 0));
  score += Math.min(30, completedCount * 5);

  if (userReviews.length > 0) {
    const avg = userReviews.reduce((s, r) => s + Number(r.rating || 5), 0) / userReviews.length;
    score += Math.round((avg / 5) * 20);
  }

  return Math.min(100, score);
}

function getUserSummary(user, db) {
  const founder = isFounderUser(user);
  const now = Date.now();
  const planActive = founder || Boolean(user.planExpiresAt && user.planExpiresAt > now);
  const effectiveTier = founder ? "founder_unlimited" : (planActive ? user.planTier : "expired");

  let baseLimit = 0;
  if (founder) {
    baseLimit = 999999;
  } else if (planActive) {
    if (user.planTier === "free_trial") baseLimit = 5;
    else if (user.planTier === "starter_1pi" || user.planTier === "plan_1pi") baseLimit = 20;
    else if (user.planTier === "pro_2pi" || user.planTier === "plan_2pi") baseLimit = 50;
  }

  const extraSlots = Number(user.extraSlots || 0);
  const maxActiveListings = founder ? 999999 : (baseLimit + extraSlots);
  const activeCount = db.listings.filter(
    (item) => item.sellerUid === user.uid && String(item.status || "active").toLowerCase() === "active"
  ).length;
  const soldItemsCount = db.listings.filter(
    (item) => item.sellerUid === user.uid && String(item.status || "").toLowerCase() === "sold"
  ).length;
  const listingsUsed = Math.max(Number(user.listingsUsed || 0), activeCount + soldItemsCount);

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
    isFounder: founder,
    badge: founder ? "Founder" : "Community",
    createdAt: user.createdAt,
    planTier: effectiveTier,
    planExpiresAt: user.planExpiresAt,
    planActive,
    baseLimit,
    extraSlots,
    maxActiveListings,
    activeCount,
    listingsUsed,
    remainingSlots: founder ? 999999 : Math.max(0, maxActiveListings - listingsUsed),
    soldCount: Math.max(Number(user.soldCount || 0), soldItemsCount),
    dealsCount: Number(user.dealsCount || 0),
    totalListingViews: Number(user.totalListingViews || 0),
    portfolioViews: Number(user.portfolioViews || 0),
    trustScore: computeTrustScore(user, db),
    completedDeals: Math.max(userReviews.length, Number(user.dealsCount || 0)),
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
    throw new Error("PI_API_KEY (or PI_NETWORK_API_KEY) is missing in environment variables");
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
    throw new Error(json.error || json.message || `Pi API error (${resp.status})`);
  }
  return json;
}

async function verifyRewardedAd(adId) {
  if (!adId || typeof adId !== "string") {
    return { ok: false, error: "Missing rewarded adId." };
  }
  const status = await piPlatformRequest(
    `/ads_network/status/${encodeURIComponent(adId.trim())}`,
    "GET"
  );
  if (status?.mediator_ack_status !== "granted") {
    return {
      ok: false,
      error: `Rewarded ad not granted (status: ${status?.mediator_ack_status || "unknown"}).`
    };
  }
  return { ok: true, status };
}

// Temporary reset endpoint (ONLY works while DEMO_MODE=true)
app.post("/api/auth/reset-free-trial", async (req, res) => {
  try {
    if (!DEMO_MODE) {
      return res.status(403).json({ ok: false, error: "Reset is disabled in production mode." });
    }
    const { uid } = req.body || {};
    if (!uid) return res.status(400).json({ ok: false, error: "Missing uid" });

    const db = loadDb();
    const user = db.users[uid];
    if (!user) return res.status(404).json({ ok: false, error: "User not found" });

    const now = Date.now();
    user.planTier = "free_trial";
    user.planExpiresAt = now + 30 * DAY_MS;
    user.listingsUsed = 0;
    user.soldCount = 0;

    if (pool) {
      await pool.query(
        "UPDATE users SET plan_tier = $1, plan_expires_at = $2, listings_used = 0, sold_count = 0 WHERE uid = $3",
        ["free_trial", user.planExpiresAt, uid]
      );
    }

    return res.json({ ok: true, user: getUserSummary(user, db) });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Search both registered SmallCart accounts and unregistered Pioneer usernames
app.get("/api/users/search", (req, res) => {
  try {
    const rawQuery = String(req.query?.q || "").trim().replace(/^@/, "");
    const db = loadDb();
    const allUsers = Object.values(db.users || {});

    if (!rawQuery) {
      const recent = allUsers
        .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
        .slice(0, 20)
        .map((u) => ({
          ...getUserSummary(u, db),
          registered: true
        }));
      return res.json({ ok: true, query: "", results: recent });
    }

    const qLower = rawQuery.toLowerCase();
    const registeredMatches = allUsers
      .filter((u) => String(u.username || "").toLowerCase().includes(qLower))
      .map((u) => ({
        ...getUserSummary(u, db),
        registered: true
      }));

    const hasExactRegistered = registeredMatches.some(
      (u) => String(u.username || "").toLowerCase() === qLower
    );

    const results = [...registeredMatches];
    if (!hasExactRegistered) {
      results.push({
        uid: null,
        username: rawQuery,
        registered: false,
        isFounder: false,
        badge: "Unregistered",
        planTier: "unregistered",
        planActive: false,
        activeCount: 0,
        soldCount: 0,
        dealsCount: 0,
        totalListingViews: 0,
        portfolioViews: 0,
        trustScore: null,
        ratingAvg: null,
        message: "This Pioneer username has not created a SmallCart account yet."
      });
    }

    return res.json({ ok: true, query: rawQuery, results });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// View counter: ignores self-views when viewerUid === item.sellerUid
app.post("/api/listings/:id/view", async (req, res) => {
  try {
    const db = loadDb();
    const item = db.listings.find((l) => l.id === req.params.id);
    if (!item) return res.status(404).json({ ok: false, error: "Listing not found" });

    const viewerUid = String(req.body?.viewerUid || "").trim();
    if (viewerUid && viewerUid === item.sellerUid) {
      return res.json({ ok: true, views: Number(item.views || 0), ignoredSelfView: true });
    }

    item.views = Number(item.views || 0) + 1;
    const seller = db.users[item.sellerUid];
    if (seller) {
      seller.totalListingViews = Number(seller.totalListingViews || 0) + 1;
    }

    if (pool) {
      await pool.query(
        "UPDATE listings SET views = COALESCE(views, 0) + 1 WHERE id = $1",
        [req.params.id]
      );
      await pool.query(
        "UPDATE users SET total_listing_views = COALESCE(total_listing_views, 0) + 1 WHERE uid = $1",
        [item.sellerUid]
      );
    }

    return res.json({ ok: true, views: item.views });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Edit listing: locked if sold, category locked, primary photo (images[0]) locked, Pi Ad required for non-founders
app.patch("/api/listings/:id", async (req, res) => {
  try {
    const db = loadDb();
    const item = db.listings.find((l) => l.id === req.params.id);
    if (!item) return res.status(404).json({ ok: false, error: "Listing not found" });

    if (String(item.status || "").toLowerCase() === "sold") {
      return res.status(400).json({ ok: false, error: "Sold listings are read-only and cannot be edited." });
    }

    const b = req.body || {};
    if (b.uid && item.sellerUid !== b.uid) {
      return res.status(403).json({ ok: false, error: "Not your listing" });
    }

    const seller = db.users[item.sellerUid];
    const founder = isFounderUser(seller);

        if (!founder) {
      if (b.adId) {
        const adCheck = await verifyRewardedAd(b.adId).catch((err) => ({
          ok: false,
          error: err.message
        }));
        if (!adCheck.ok) {
          return res.status(402).json({
            ok: false,
            requiresAd: true,
            error: adCheck.error || "Rewarded ad verification failed."
          });
        }
      } else if (!b.adWatched) {
        return res.status(402).json({
          ok: false,
          requiresAd: true,
          error: "Please watch the Pi rewarded ad to save edits to your listing."
        });
      }
    }

    if (typeof b.title === "string" && b.title.trim()) item.title = b.title.trim();

    if (b.price_pi !== undefined || b.pricePi !== undefined) {
      const nextPrice = Number(b.price_pi ?? b.pricePi ?? item.pricePi);
      if (nextPrice < Number(item.pricePi)) {
        item.priceDropped = true;
      }
      item.pricePi = nextPrice;
    }

    // Category is locked after publishing to prevent product swaps
    // (item.category stays unchanged)

    if (typeof b.city === "string") item.city = b.city;
    if (typeof b.description === "string") item.description = b.description;
    if (typeof b.status === "string" && b.status !== "sold") item.status = b.status;

    // Primary photo (images[0]) is locked once published; photos 2..5 can be edited freely
    if (Array.isArray(b.images)) {
      const existingImgs = Array.isArray(item.images) ? item.images : [];
      if (existingImgs.length > 0) {
        const primaryImg = existingImgs[0];
        const extras = b.images.slice(1, 5);
        item.images = [primaryImg, ...extras];
      } else {
        item.images = b.images.slice(0, 5);
      }
    }

    item.editCount = Number(item.editCount || 0) + 1;
    item.lastEditedAt = Date.now();

    await saveDbAsync(db);
    return res.json({ ok: true, listing: item });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/listings/:id/sold", async (req, res) => {
  try {
    const db = loadDb();
    const item = db.listings.find((l) => l.id === req.params.id);
    if (!item) return res.status(404).json({ ok: false, error: "Listing not found" });

    if (req.body?.uid && item.sellerUid !== req.body.uid) {
      return res.status(403).json({ ok: false, error: "Not your listing" });
    }

    if (item.status !== "sold") {
      item.status = "sold";
      const seller = db.users[item.sellerUid];
      if (seller) {
        seller.soldCount = Number(seller.soldCount || 0) + 1;
        seller.dealsCount = Number(seller.dealsCount || 0) + 1;
      }
      await saveDbAsync(db);
    }

    return res.json({ ok: true, listing: item });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete("/api/listings/:id", async (req, res) => {
  try {
    const db = loadDb();
    const idx = db.listings.findIndex((l) => l.id === req.params.id);
    if (idx === -1) return res.status(404).json({ ok: false, error: "Listing not found" });

    const item = db.listings[idx];
    const uid = req.body?.uid || req.query?.uid;
    if (uid && item.sellerUid !== uid) {
      return res.status(403).json({ ok: false, error: "Not your listing" });
    }

    // Strict no-refund: listings_used is NOT decremented on delete.
    // sold_count, deals_count, total_listing_views, portfolio_views, reviews, and payments stay intact.
    db.listings.splice(idx, 1);
    memoryCache = db;
    if (pool) {
      await pool.query("DELETE FROM listings WHERE id = $1", [req.params.id]);
    }
    return res.json({ ok: true, deletedId: req.params.id });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/listings/portfolio/:uid", async (req, res) => {
  try {
    const db = loadDb();
    const targetUid = req.params.uid;
    const user = db.users[targetUid];
    if (!user) return res.status(404).json({ ok: false, error: "User not found" });

    const viewerUid = String(req.query?.viewerUid || "").trim();
    if (!viewerUid || viewerUid !== targetUid) {
      user.portfolioViews = Number(user.portfolioViews || 0) + 1;
      if (pool) {
        await pool.query(
          "UPDATE users SET portfolio_views = COALESCE(portfolio_views, 0) + 1 WHERE uid = $1",
          [targetUid]
        );
      }
    }

    const summary = getUserSummary(user, db);
    const soldListings = db.listings.filter(
      (l) => l.sellerUid === targetUid && String(l.status || "").toLowerCase() === "sold"
    );
    const sellerReviews = db.reviews
      .filter((r) => r.sellerUid === targetUid)
      .map((r) => ({
        ...r,
        reviewer_username: db.users[r.reviewerUid]?.username || r.reviewerUid || "Pioneer",
        reviewer_is_founder: isFounderUser(db.users[r.reviewerUid]),
        seller_username: db.users[r.sellerUid]?.username || r.sellerUid || "Seller",
        seller_is_founder: isFounderUser(db.users[r.sellerUid])
      }));
    const buyerReviews = db.reviews
      .filter((r) => r.reviewerUid === targetUid)
      .map((r) => ({
        ...r,
        reviewer_username: db.users[r.reviewerUid]?.username || r.reviewerUid || "Pioneer",
        reviewer_is_founder: isFounderUser(db.users[r.reviewerUid]),
        seller_username: db.users[r.sellerUid]?.username || r.sellerUid || "Seller",
        seller_is_founder: isFounderUser(db.users[r.sellerUid])
      }));

    const payments = db.payments.filter((p) => p.uid === targetUid);

    return res.json({
      ok: true,
      user: summary,
      activeCount: summary.activeCount,
      maxSlots: summary.maxActiveListings,
      soldCount: Math.max(soldListings.length, summary.soldCount),
      soldListings,
      sellerReviews,
      buyerReviews,
      payments
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

const sharedHelpers = {
  DAY_MS,
  SLOT_PRICE_PI,
  DEMO_MODE,
  isFounderUser,
  pool,
  initDb,
  loadDb,
  saveDb,
  saveDbAsync,
  loadDbFromPg,
  saveDbToPg,
  getUserSummary,
  verifyPiAccessToken,
  piPlatformRequest,
  verifyRewardedAd
};

// Enrich every marketplace listing with Founder badge & Trust Score
app.get("/api/listings", (req, res) => {
  try {
    const db = loadDb();
    const enriched = (db.listings || []).map((item) => {
      const seller = db.users[item.sellerUid] || {
        uid: item.sellerUid,
        username: item.sellerUsername
      };
      const founder = isFounderUser(seller);
      const trust = computeTrustScore(seller, db);
      return {
        ...item,
        price_pi: item.pricePi,
        seller_uid: item.sellerUid,
        seller_username: item.sellerUsername || seller.username || "Seller",
        sellerIsFounder: founder,
        seller_is_founder: founder,
        isFounder: founder,
        sellerTrustScore: trust,
        seller_trust_score: trust,
        created_at: item.createdAt
      };
    });
    return res.json({ ok: true, listings: enriched });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Save a buyer-to-seller meetup rating (fixes Rating failed 404)
app.post("/api/reviews", async (req, res) => {
  try {
    const db = loadDb();
    const b = req.body || {};
    const sellerUid = String(b.sellerUid || b.seller_uid || "").trim();
    const reviewerUid = String(b.reviewerUid || b.reviewer_uid || b.buyerUid || "").trim();
    const rating = Math.min(5, Math.max(1, Number(b.rating || 5)));
    const comment = String(b.comment || "").trim().slice(0, 500);

    if (!sellerUid) {
      return res.status(400).json({ ok: false, error: "Missing sellerUid." });
    }
    if (reviewerUid && reviewerUid === sellerUid) {
      return res.status(400).json({ ok: false, error: "You cannot rate yourself." });
    }

    const review = {
      id: `rev_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      sellerUid,
      reviewerUid: reviewerUid || null,
      rating,
      comment,
      createdAt: Date.now()
    };

    db.reviews.unshift(review);
    await saveDbAsync(db);

    return res.json({ ok: true, review });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Direct Pi payment approval & completion endpoints (if not handled inside routes/payments.js)
app.post("/api/payments/approve", async (req, res) => {
  try {
    const { paymentId, accessToken } = req.body || {};
    if (!paymentId || !accessToken) {
      return res.status(400).json({ ok: false, error: "paymentId and accessToken are required" });
    }
    await verifyPiAccessToken(accessToken);
    const approved = await piPlatformRequest(`/payments/${encodeURIComponent(paymentId)}/approve`, "POST");
    return res.json({ ok: true, payment: approved });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/payments/complete", async (req, res) => {
  try {
    const { paymentId, txid, accessToken, planTier, amountPi, qty } = req.body || {};
    if (!paymentId || !txid || !accessToken) {
      return res.status(400).json({ ok: false, error: "paymentId, txid, and accessToken are required" });
    }

    const me = await verifyPiAccessToken(accessToken);
    const completed = await piPlatformRequest(
      `/payments/${encodeURIComponent(paymentId)}/complete`,
      "POST",
      { txid }
    );

    const db = loadDb();
    const user = db.users[me.uid];
    if (!user) {
      return res.status(404).json({ ok: false, error: "User profile not found" });
    }

    const verifiedAmount = Number(completed?.amount ?? amountPi ?? 0);
    const tier = String(planTier || completed?.metadata?.planTier || "extra_slots");
    let slotsAdded = 0;
    let purpose = tier;

    if (tier === "extra_slots") {
      const requestedQty = Number(qty || 0);
      slotsAdded = requestedQty > 0
        ? requestedQty
        : Math.max(1, Math.round(verifiedAmount / SLOT_PRICE_PI));
      user.extraSlots = Number(user.extraSlots || 0) + slotsAdded;
      purpose = `+${slotsAdded} Extra Slot(s)`;
    } else if (tier === "plan_1pi" || tier === "starter_1pi") {
      user.planTier = "starter_1pi";
      user.planExpiresAt = Math.max(Number(user.planExpiresAt || 0), Date.now()) + 30 * DAY_MS;
      purpose = "1 π / mo Pass (20 Slots)";
    } else if (tier === "plan_2pi" || tier === "pro_2pi") {
      user.planTier = "pro_2pi";
      user.planExpiresAt = Math.max(Number(user.planExpiresAt || 0), Date.now()) + 30 * DAY_MS;
      purpose = "2 π / mo Pass (50 Slots)";
    }

    const existingIdx = db.payments.findIndex((p) => (p.paymentId || p.id) === paymentId);
    const paymentRecord = {
      paymentId,
      uid: user.uid,
      purpose,
      amountPi: verifiedAmount,
      slotsAdded,
      status: "completed",
      createdAt: Date.now()
    };
    if (existingIdx >= 0) db.payments[existingIdx] = paymentRecord;
    else db.payments.unshift(paymentRecord);

    await saveDbAsync(db);

    return res.json({
      ok: true,
      payment: paymentRecord,
      user: getUserSummary(user, db)
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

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
