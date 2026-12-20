import crypto from "crypto";

function timingSafeMatch(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") {
    return false;
  }
  const providedBuf = Buffer.from(provided);
  const expectedBuf = Buffer.from(expected);
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

export function requireCGateAccess(req, res, next) {
  const expectedKey = process.env.CGATE_API_KEY;
  if (!expectedKey) {
    return res.status(503).json({
      success: false,
      error: "CGate integration is not configured",
    });
  }

  // Block direct browser-originated requests; CGate calls server-to-server.
  if (req.headers.origin) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: server-to-server access only",
    });
  }

  const providedKey = req.headers["x-cgate-key"];
  if (!providedKey || !timingSafeMatch(providedKey, expectedKey)) {
    return res.status(401).json({
      success: false,
      error: "Unauthorized",
    });
  }

  return next();
}

const rateBuckets = new Map();
const WINDOW_MS = 60 * 1000;
const MAX_REQUESTS = 120;
const MAX_TRACKED_KEYS = 1000;

if (typeof setInterval !== "undefined") {
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of rateBuckets.entries()) {
      if (now - entry.start > WINDOW_MS) {
        rateBuckets.delete(key);
      }
    }
  }, 5 * 60 * 1000).unref?.();
}

export function cgateRateLimit(req, res, next) {
  const key = req.ip || req.socket?.remoteAddress || "cgate";
  const now = Date.now();
  const entry = rateBuckets.get(key);

  if (!entry || now - entry.start > WINDOW_MS) {
    if (rateBuckets.size >= MAX_TRACKED_KEYS) {
      rateBuckets.delete(rateBuckets.keys().next().value);
    }
    rateBuckets.set(key, { count: 1, start: now });
    return next();
  }

  if (entry.count >= MAX_REQUESTS) {
    return res.status(429).json({
      success: false,
      error: "Too many requests",
    });
  }

  entry.count += 1;
  return next();
}
