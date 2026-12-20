const express = require("express");
const crypto = require("crypto");
const router = express.Router();

function sanitizeImages(images, thumbnailDataUrl) {
  const list = [];
  if (Array.isArray(images)) {
    for (const img of images) {
      if (typeof img === "string" && img.startsWith("data:image/") && img.length <= 650000) {
        list.push(img);
        if (list.length >= 5) break;
      }
    }
  }
  if (
    list.length === 0 &&
    typeof thumbnailDataUrl === "string" &&
    thumbnailDataUrl.startsWith("data:image/") &&
    thumbnailDataUrl.length <= 650000
  ) {
    list.push(thumbnailDataUrl);
  }
  return list;
}

function createListingsRouter({
  loadDb,
  saveDb,
  getUserSummary,
  verifyPiAccessToken
}) {
  router.get("/", (req, res) => {
    const db = loadDb();
    const q = String(req.query.q || "").trim().toLowerCase();
    const category = String(req.query.category || "All").trim();

    const items = db.listings
      .filter((item) => item.status === "active")
      .filter((item) => category === "All" || item.category === category)
      .filter((item) => {
        if (!q) return true;
        return (
          item.title.toLowerCase().includes(q) ||
          item.description.toLowerCase().includes(q) ||
          item.city.toLowerCase().includes(q) ||
          item.sellerUsername.toLowerCase().includes(q)
        );
      })
      .map((item) => {
        const seller = db.users[item.sellerUid] || {
          uid: item.sellerUid,
          username: item.sellerUsername,
          createdAt: item.createdAt
        };
        const summary = getUserSummary(seller, db);
        const normalizedImages =
          Array.isArray(item.images) && item.images.length > 0
            ? item.images
            : item.thumbnailDataUrl
            ? [item.thumbnailDataUrl]
            : [];

        return {
          ...item,
          images: normalizedImages,
          thumbnailDataUrl: normalizedImages[0] || "",
          sellerTrustScore: summary.trustScore,
          sellerCompletedDeals: summary.completedDeals,
          sellerRatingAvg: summary.ratingAvg
        };
      })
      .sort((a, b) => b.createdAt - a.createdAt);

    return res.json({ ok: true, listings: items });
  });

  router.post("/", async (req, res) => {
    try {
      const { accessToken, title, description, pricePi, category, city, thumbnailDataUrl, images } = req.body || {};
      if (!accessToken || !title || !city) {
        return res.status(400).json({ ok: false, error: "Title, city, and Pi login are required" });
      }

      const me = await verifyPiAccessToken(accessToken);
      const db = loadDb();
      const user = db.users[me.uid];
      if (!user) {
        return res.status(404).json({ ok: false, error: "User profile not found; please re-login" });
      }

      const summary = getUserSummary(user, db);
      if (summary.remainingSlots <= 0) {
        return res.status(403).json({
          ok: false,
          error: `Listing limit reached (${summary.maxActiveListings} slots). Upgrade to 1 Pi (20), 2 Pi (50), or buy extra slots at 0.05 Pi each.`
        });
      }

      const safeImages = sanitizeImages(images, thumbnailDataUrl);

      const listing = {
        id: crypto.randomUUID(),
        sellerUid: me.uid,
        sellerUsername: me.username,
        title: String(title).trim().slice(0, 100),
        description: String(description || "").trim().slice(0, 600),
        pricePi: Math.max(0, Number(pricePi || 0)),
        category: String(category || "General").trim(),
        city: String(city).trim().slice(0, 60),
        images: safeImages,
        thumbnailDataUrl: safeImages[0] || "",
        status: "active",
        createdAt: Date.now()
      };

      db.listings.push(listing);
      if (!summary.isFounder) {
      const currentUsed = Math.max(Number(user.listingsUsed || 0), Number(summary.listingsUsed || 0));
      user.listingsUsed = currentUsed + 1;
    }
    saveDb(db);
      return res.json({ ok: true, listing, user: getUserSummary(user, db) });
    } catch (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.put("/:id", async (req, res) => {
    try {
      const { accessToken, title, description, pricePi, category, city, thumbnailDataUrl, images } = req.body || {};
      if (!accessToken || !title || !city) {
        return res.status(400).json({ ok: false, error: "Title, city, and Pi login are required" });
      }

      const me = await verifyPiAccessToken(accessToken);
      const db = loadDb();
      const item = db.listings.find((l) => l.id === req.params.id);
      if (!item || item.sellerUid !== me.uid) {
        return res.status(403).json({ ok: false, error: "Not authorized to edit this listing" });
      }

      if (Array.isArray(images) || typeof thumbnailDataUrl === "string") {
        const safeImages = sanitizeImages(images, thumbnailDataUrl);
        item.images = safeImages;
        item.thumbnailDataUrl = safeImages[0] || "";
      }

      item.title = String(title).trim().slice(0, 100);
      item.description = String(description || "").trim().slice(0, 600);
      item.pricePi = Math.max(0, Number(pricePi || 0));
      item.category = String(category || "General").trim();
      item.city = String(city).trim().slice(0, 60);
      item.updatedAt = Date.now();

      saveDb(db);
      return res.json({
        ok: true,
        listing: item,
        user: db.users[me.uid] ? getUserSummary(db.users[me.uid], db) : null
      });
    } catch (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.delete("/:id", async (req, res) => {
    try {
      const { accessToken } = req.body || {};
      if (!accessToken) {
        return res.status(400).json({ ok: false, error: "accessToken is required" });
      }

      const me = await verifyPiAccessToken(accessToken);
      const db = loadDb();
      const idx = db.listings.findIndex((l) => l.id === req.params.id);
      if (idx === -1 || db.listings[idx].sellerUid !== me.uid) {
        return res.status(403).json({ ok: false, error: "Not authorized to remove this listing" });
      }

      db.listings.splice(idx, 1);
      saveDb(db);
      return res.json({
        ok: true,
        user: db.users[me.uid] ? getUserSummary(db.users[me.uid], db) : null
      });
    } catch (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.post("/:id/sold", async (req, res) => {
    try {
      const { accessToken } = req.body || {};
      if (!accessToken) {
        return res.status(400).json({ ok: false, error: "accessToken is required" });
      }

      const me = await verifyPiAccessToken(accessToken);
      const db = loadDb();
      const item = db.listings.find((l) => l.id === req.params.id);
      if (!item || item.sellerUid !== me.uid) {
        return res.status(403).json({ ok: false, error: "Not authorized for this listing" });
      }

      item.status = "sold";
      item.soldAt = Date.now();
      saveDb(db);
      return res.json({ ok: true, user: db.users[me.uid] ? getUserSummary(db.users[me.uid], db) : null });
    } catch (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.post("/reviews", async (req, res) => {
    try {
      const { accessToken, listingId, rating, note } = req.body || {};
      if (!accessToken || !listingId) {
        return res.status(400).json({ ok: false, error: "accessToken and listingId are required" });
      }

      const me = await verifyPiAccessToken(accessToken);
      const db = loadDb();
      const listing = db.listings.find((l) => l.id === listingId);
      if (!listing) {
        return res.status(404).json({ ok: false, error: "Listing not found" });
      }
      if (listing.sellerUid === me.uid) {
        return res.status(400).json({ ok: false, error: "Sellers cannot rate their own listing" });
      }
      if (db.reviews.some((r) => r.listingId === listingId && r.buyerUid === me.uid)) {
        return res.status(400).json({ ok: false, error: "You already rated this listing" });
      }

      db.reviews.push({
        id: crypto.randomUUID(),
        listingId,
        sellerUid: listing.sellerUid,
        buyerUid: me.uid,
        buyerUsername: me.username,
        rating: Math.min(5, Math.max(1, Number(rating || 5))),
        note: String(note || "").trim().slice(0, 200),
        createdAt: Date.now()
      });
      saveDb(db);
      return res.json({ ok: true });
    } catch (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }
  });

  return router;
}

module.exports = createListingsRouter;
