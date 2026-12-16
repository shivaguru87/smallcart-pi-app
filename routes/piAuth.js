const express = require("express");
const router = express.Router();

function isLocalDevMode() {
  return (
    process.env.ALLOW_LOCAL_TEST === "true" ||
    !process.env.PI_API_KEY ||
    process.env.PI_API_KEY === "replace_with_your_pi_server_api_key"
  );
}

function buildPortfolioPayload(user, db, includePrivateDetails) {
  const DAY_MS = 24 * 60 * 60 * 1000;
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

  const userListings = db.listings
    .filter((l) => l.sellerUid === user.uid)
    .sort((a, b) => b.createdAt - a.createdAt);

  const activeListings = userListings.filter((l) => l.status === "active");
  const soldListings = userListings.filter((l) => l.status === "sold");

  const sellerReviews = db.reviews
    .filter((r) => r.sellerUid === user.uid)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((r) => {
      const listing = db.listings.find((l) => l.id === r.listingId);
      return {
        ...r,
        listingTitle: listing ? listing.title : "Marketplace Item"
      };
    });

  const buyerReviews = db.reviews
    .filter((r) => r.buyerUid === user.uid)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((r) => {
      const listing = db.listings.find((l) => l.id === r.listingId);
      const seller = db.users[r.sellerUid];
      return {
        ...r,
        listingTitle: listing ? listing.title : "Marketplace Item",
        sellerUsername: seller ? seller.username : listing ? listing.sellerUsername : "Seller"
      };
    });

  const ratingAvg =
    sellerReviews.length > 0
      ? Number(
          (sellerReviews.reduce((s, r) => s + Number(r.rating || 5), 0) / sellerReviews.length).toFixed(1)
        )
      : null;

  // Trust Score breakdown (matches computeTrustScore in server.js)
  const basePoints = 20;
  const paidPassPoints = planActive && user.planTier !== "free_trial" ? 15 : 0;
  const ageDays = Math.max(0, Math.floor((now - (user.createdAt || now)) / DAY_MS));
  const agePoints = Math.min(15, Math.floor(ageDays / 2));
  const dealsPoints = Math.min(30, sellerReviews.length * 5);
  const ratingPoints =
    sellerReviews.length > 0 ? Math.round(((ratingAvg || 5) / 5) * 20) : 0;
  const trustScore = Math.min(
    100,
    basePoints + paidPassPoints + agePoints + dealsPoints + ratingPoints
  );

  const userPayments = includePrivateDetails
    ? db.payments
        .filter((p) => p.uid === user.uid)
        .sort((a, b) => b.completedAt - a.completedAt)
    : [];

  return {
    account: {
      uid: user.uid,
      username: user.username,
      createdAt: user.createdAt,
      ageDays,
      planTier: effectiveTier,
      planExpiresAt: user.planExpiresAt,
      planActive,
      baseLimit,
      extraSlots,
      maxActiveListings,
      activeCount: activeListings.length,
      soldCount: soldListings.length,
      remainingSlots: Math.max(0, maxActiveListings - activeListings.length)
    },
    trust: {
      trustScore,
      ratingAvg,
      completedDeals: sellerReviews.length,
      breakdown: {
        verifiedPiLogin: basePoints,
        activePaidPass: paidPassPoints,
        accountTenure: agePoints,
        completedMeetups: dealsPoints,
        buyerStarRating: ratingPoints
      }
    },
    sellerPortfolio: {
      activeListings: activeListings.map((item) => ({
        ...item,
        sellerTrustScore: trustScore,
        sellerCompletedDeals: sellerReviews.length,
        sellerRatingAvg: ratingAvg
      })),
      soldListings,
      reviewsReceived: sellerReviews
    },
    buyerPortfolio: {
      dealsRatedCount: buyerReviews.length,
      reviewsGiven: buyerReviews
    },
    payments: userPayments
  };
}

function createAuthRouter({
  DAY_MS,
  SLOT_PRICE_PI,
  loadDb,
  saveDb,
  getUserSummary,
  verifyPiAccessToken
}) {
  router.post("/login", async (req, res) => {
    try {
      const { accessToken, testUsername } = req.body || {};
      if (!accessToken) {
        return res.status(400).json({ ok: false, error: "accessToken is required" });
      }

      let me;
      if (isLocalDevMode() && accessToken.startsWith("test_token_")) {
        const cleanName =
          String(testUsername || "TestPioneer").replace(/[^a-zA-Z0-9_]/g, "") ||
          "TestPioneer";
        me = { uid: `test_uid_${cleanName.toLowerCase()}`, username: cleanName };
      } else {
        me = await verifyPiAccessToken(accessToken);
      }

      const db = loadDb();
      const now = Date.now();

      if (!db.users[me.uid]) {
        db.users[me.uid] = {
          uid: me.uid,
          username: me.username,
          createdAt: now,
          planTier: "free_trial",
          planExpiresAt: now + 30 * DAY_MS,
          extraSlots: 0
        };
      } else {
        db.users[me.uid].username = me.username;
      }

      saveDb(db);
      return res.json({ ok: true, user: getUserSummary(db.users[me.uid], db) });
    } catch (err) {
      return res.status(401).json({ ok: false, error: err.message });
    }
  });

  // Full private Buyer + Seller Portfolio & Subscription details for signed-in Pioneer
  router.post("/portfolio/me", async (req, res) => {
    try {
      const { accessToken } = req.body || {};
      if (!accessToken) {
        return res.status(400).json({ ok: false, error: "accessToken is required" });
      }
      const me = await verifyPiAccessToken(accessToken);
      const db = loadDb();
      const user = db.users[me.uid];
      if (!user) {
        return res.status(404).json({ ok: false, error: "User profile not found" });
      }
      return res.json({ ok: true, portfolio: buildPortfolioPayload(user, db, true) });
    } catch (err) {
      return res.status(401).json({ ok: false, error: err.message });
    }
  });

  // Public Buyer & Seller Trust Portfolio by @username
  router.get("/portfolio/:username", (req, res) => {
    const db = loadDb();
    const target = String(req.params.username || "").replace(/^@/, "").trim().toLowerCase();
    const user = Object.values(db.users).find(
      (u) => String(u.username || "").toLowerCase() === target
    );
    if (!user) {
      return res.status(404).json({ ok: false, error: "Pioneer profile not found" });
    }
    return res.json({ ok: true, portfolio: buildPortfolioPayload(user, db, false) });
  });

  // Local testing helper: simulate plan upgrades or reset 30-day free trial (5 listings)
  router.post("/test-action", (req, res) => {
    if (!isLocalDevMode()) {
      return res.status(403).json({ ok: false, error: "Test actions are disabled in production" });
    }

    const { accessToken, action, quantity } = req.body || {};
    if (!accessToken || !accessToken.startsWith("test_token_")) {
      return res.status(400).json({ ok: false, error: "Sign in with Test Pioneer first" });
    }

    const uid = `test_uid_${accessToken.replace("test_token_", "").toLowerCase()}`;
    const db = loadDb();
    const user = db.users[uid];
    if (!user) {
      return res.status(404).json({ ok: false, error: "Test user not found" });
    }

    const now = Date.now();
    if (action === "reset_trial") {
      user.planTier = "free_trial";
      user.planExpiresAt = now + 30 * DAY_MS;
      user.extraSlots = 0;
      db.listings = db.listings.filter((l) => l.sellerUid !== uid);
      db.reviews = db.reviews.filter((r) => r.sellerUid !== uid && r.buyerUid !== uid);
      db.payments = db.payments.filter((p) => p.uid !== uid);
    } else if (action === "expire_trial") {
      user.planExpiresAt = now - 1000;
    } else if (action === "plan_1pi") {
      user.planTier = "starter_1pi";
      user.planExpiresAt = now + 30 * DAY_MS;
    } else if (action === "plan_2pi") {
      user.planTier = "pro_2pi";
      user.planExpiresAt = now + 30 * DAY_MS;
    } else if (action === "extra_slots") {
      const qty = Math.max(1, Math.floor(Number(quantity || 1)));
      user.extraSlots = Number(user.extraSlots || 0) + qty;
    }

    saveDb(db);
    return res.json({
      ok: true,
      slotCostPi: Number(((quantity || 1) * SLOT_PRICE_PI).toFixed(2)),
      user: getUserSummary(user, db)
    });
  });

  return router;
}

module.exports = createAuthRouter;
