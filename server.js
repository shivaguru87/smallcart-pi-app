require("dotenv").config();
const express = require("express");
const fs = require("fs");
const path = require("path");
  

const createAuthRouter = require("./routes/piAuth");
const createListingsRouter = require("./routes/listings");
const createPaymentsRouter = require("./routes/payments");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const PI_API_KEY = process.env.PI_API_KEY || "";

const DATA_DIR = process.env.VERCEL
  ? path.join("/tmp", "smallcart-data")
  : path.join(__dirname, "data");
const DB_FILE = path.join(DATA_DIR, "smallcart-db.json");
const PUBLIC_DIR = path.join(__dirname, "public");

const DAY_MS = 24 * 60 * 60 * 1000;
const SLOT_PRICE_PI = 0.05;

app.use(express.json({ limit: "2mb" }));
app.use(express.static(PUBLIC_DIR));

app.get("/validation-key.txt", (req, res) => {
  res.type("text/plain").send((process.env.PI_VALIDATION_KEY || "").trim());
});

function loadDb() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(DB_FILE)) {
    const initial = { users: {}, listings: [], reviews: [], payments: [] };
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2), "utf8");
    return initial;
  }
  return JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
}

function saveDb(db) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), "utf8");
}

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
  loadDb,
  saveDb,
  getUserSummary,
  verifyPiAccessToken,
  piPlatformRequest
};

app.use("/api/auth", createAuthRouter(sharedHelpers));
app.use("/api/listings", createListingsRouter(sharedHelpers));
app.use("/api/payments", createPaymentsRouter(sharedHelpers));

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`SmallCart server running on http://localhost:${PORT}`);
  });
}

module.exports = app;

