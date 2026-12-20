import express from "express";
import cgatePrisma from "../../cgate/cgateDb.js";
import { cgateRateLimit, requireCGateAccess } from "../../cgate/cgateAuth.js";
import {
  formatLeadResponse,
  validateCreateLead,
  validateLeadStatus,
} from "../../cgate/cgateValidators.js";

const router = express.Router();

// Every route under /cgate is strictly server-to-server from CGate only.
router.use(cgateRateLimit);
router.use(requireCGateAccess);

// GET /cgate/health
router.get("/health", async (req, res) => {
  try {
    await cgatePrisma.$queryRaw`SELECT 1`;
    return res.status(200).json({
      success: true,
      status: "OK",
      message: "CGate backend route is reachable",
    });
  } catch (error) {
    console.error("CGate health check error:", error);
    return res.status(503).json({
      success: false,
      status: "ERROR",
      error: "Database unavailable",
    });
  }
});

// GET /cgate/stats
// Returns dummy marketing metrics for now; swap with real Prisma counts when ready.
router.get("/stats", (req, res) => {
  return res.status(200).json({
    success: true,
    data: {
      societies: "120+",
      residents: "1.5L+",
      uptime: "99.9%",
      visitorsToday: 1240,
      expectedDeliveries: 386,
      gateAlerts: 4,
      entriesVerified: "12L+",
      ticketsResolved: "48K+",
      amenityBookings: "9K+",
      averageRating: "4.8/5",
      renewalRate: "96%",
    },
  });
});

// POST /cgate/leads
router.post("/leads", async (req, res) => {
  const validated = validateCreateLead(req.body);
  if (!validated.ok) {
    return res.status(400).json({
      success: false,
      error: validated.error,
    });
  }

  try {
    const lead = await cgatePrisma.lead.create({
      data: validated.data,
    });

    return res.status(201).json({
      success: true,
      data: formatLeadResponse(lead),
    });
  } catch (error) {
    console.error("CGate create lead error:", error);
    return res.status(500).json({
      success: false,
      error: "Unable to submit request right now",
    });
  }
});

// GET /cgate/leads
router.get("/leads", async (req, res) => {
  const where = {};
  if (req.query.status !== undefined && req.query.status !== "") {
    const statusCheck = validateLeadStatus(String(req.query.status));
    if (!statusCheck.ok) {
      return res.status(400).json({
        success: false,
        error: statusCheck.error,
      });
    }
    where.status = statusCheck.value;
  }

  const rawLimit = Number.parseInt(String(req.query.limit ?? "100"), 10);
  const take = Number.isFinite(rawLimit)
    ? Math.min(Math.max(rawLimit, 1), 200)
    : 100;

  const rawOffset = Number.parseInt(String(req.query.offset ?? "0"), 10);
  const skip = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;

  try {
    const leads = await cgatePrisma.lead.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take,
      skip,
    });

    return res.status(200).json({
      success: true,
      data: leads.map(formatLeadResponse),
    });
  } catch (error) {
    console.error("CGate list leads error:", error);
    return res.status(500).json({
      success: false,
      error: "Server error",
    });
  }
});

// PATCH /cgate/leads/:id/status
router.patch("/leads/:id/status", async (req, res) => {
  const { id } = req.params;
  if (!id || typeof id !== "string" || id.length > 100) {
    return res.status(400).json({
      success: false,
      error: "Invalid lead ID",
    });
  }

  const statusCheck = validateLeadStatus(req.body?.status);
  if (!statusCheck.ok) {
    return res.status(400).json({
      success: false,
      error: statusCheck.error,
    });
  }

  try {
    const updated = await cgatePrisma.lead.update({
      where: { id },
      data: { status: statusCheck.value },
    });

    return res.status(200).json({
      success: true,
      data: formatLeadResponse(updated),
    });
  } catch (error) {
    if (error?.code === "P2025") {
      return res.status(404).json({
        success: false,
        error: "Lead not found",
      });
    }
    console.error("CGate update lead status error:", error);
    return res.status(500).json({
      success: false,
      error: "Server error",
    });
  }
});

export default router;
