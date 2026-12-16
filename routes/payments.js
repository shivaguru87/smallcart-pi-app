const express = require("express");
const router = express.Router();

function createPaymentsRouter({
  DAY_MS,
  SLOT_PRICE_PI,
  loadDb,
  saveDb,
  getUserSummary,
  verifyPiAccessToken,
  piPlatformRequest
}) {
  router.post("/approve", async (req, res) => {
    try {
      const { paymentId } = req.body || {};
      if (!paymentId) {
        return res.status(400).json({ ok: false, error: "paymentId is required" });
      }
      const approved = await piPlatformRequest(
        `/payments/${encodeURIComponent(paymentId)}/approve`,
        "POST"
      );
      return res.json({ ok: true, payment: approved });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post("/complete", async (req, res) => {
    try {
      const { paymentId, txid, accessToken } = req.body || {};
      if (!paymentId || !txid || !accessToken) {
        return res.status(400).json({
          ok: false,
          error: "paymentId, txid, and accessToken are required"
        });
      }

      const me = await verifyPiAccessToken(accessToken);
      const completed = await piPlatformRequest(
        `/payments/${encodeURIComponent(paymentId)}/complete`,
        "POST",
        { txid }
      );

      const db = loadDb();
      const user = db.users[me.uid];

      if (user && !db.payments.some((p) => p.paymentId === paymentId)) {
        const meta = completed.metadata || {};
        const now = Date.now();
        const currentExpiry =
          user.planExpiresAt && user.planExpiresAt > now ? user.planExpiresAt : now;

        if (meta.kind === "plan_1pi") {
          user.planTier = "starter_1pi";
          user.planExpiresAt = currentExpiry + 30 * DAY_MS;
        } else if (meta.kind === "plan_2pi") {
          user.planTier = "pro_2pi";
          user.planExpiresAt = currentExpiry + 30 * DAY_MS;
        } else if (meta.kind === "extra_slots") {
          const qty = Math.max(1, Math.floor(Number(meta.quantity || 1)));
          const expectedAmount = Number((qty * SLOT_PRICE_PI).toFixed(2));
          if (Number(completed.amount) >= expectedAmount) {
            user.extraSlots = Number(user.extraSlots || 0) + qty;
          }
        }

        db.payments.push({
          paymentId,
          txid,
          uid: me.uid,
          amount: completed.amount,
          metadata: meta,
          completedAt: now
        });
        saveDb(db);
      }

      return res.json({
        ok: true,
        payment: completed,
        user: user ? getUserSummary(user, db) : null
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  return router;
}

module.exports = createPaymentsRouter;
