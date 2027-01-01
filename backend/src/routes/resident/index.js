import express from "express";
import qrcode from "qrcode";
import nodemailer from "nodemailer";
import prisma from "../../../lib/prisma.js";
import { authMiddleware } from "../../middleware/auth.js";
import { checkFeature } from "../../middleware/checkFeature.js";
import {
  sendBulkPushNotifications,
  sendPushNotification,
} from "../../../lib/notifications.js";

const router = express.Router();
router.use(authMiddleware);
router.use(checkAuth);

function checkAuth(req, res, next) {
  if (req.user.role !== "RESIDENT") {
    return res.status(403).json({ error: "Forbidden" });
  }
  next();
}

const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: {
    user: process.env.EMAIL_ID,
    pass: process.env.EMAIL_PASSWORD,
  },
});

// Helper function to check if booking aligns to slot
function isAlignedToSlot(start, end, slotMins) {
  const durationMins = (end.getTime() - start.getTime()) / 60000;
  return durationMins === slotMins;
}

router.get("/dashboard", async (req, res) => {
  const userId = req.user.id;
  const communityId = req.user.communityId;
  try {
    // Get community announcements (not user-specific)
    const announcements = await prisma.announcement.findMany({
      where: { communityId: communityId },
      select: { id: true, title: true, content: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      take: 5,
    });

    const announcementsCount = await prisma.announcement.count({
      where: { communityId: communityId },
    });

    const tickets = await prisma.ticket.findMany({
      where: { userId: userId, communityId: communityId },
      select: { id: true, title: true, description: true, status: true },
      orderBy: { createdAt: "desc" },
      take: 25,
    });

    const payments = await prisma.payment.findMany({
      where: { userId: userId, communityId: communityId },
      select: { id: true, amount: true, status: true },
      orderBy: { createdAt: "desc" },
      take: 25,
    });

    const bookings = await prisma.booking.findMany({
      where: { userId: userId, communityId: communityId },
      select: {
        id: true,
        facility: true,
        status: true,
        startsAt: true,
        endsAt: true,
      },
      orderBy: { startsAt: "desc" },
      take: 25,
    });

    res.status(200).json({
      announcements: announcements,
      announcementsCount: announcementsCount,
      maintenance: tickets,
      payments: payments,
      bookings: bookings,
    });
  } catch (e) {
    console.error("Error fetching dashboard data:", e);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/my-unit-info", async (req, res) => {
  try {
    const { unitId, communityId } = req.user;
    if (!unitId) {
      return res.json({ unit: null, residents: [], ownershipGroup: null });
    }

    const [unit, residents, ownershipGroup] = await Promise.all([
      prisma.unit.findFirst({
        where: { id: unitId, communityId },
        select: { id: true, number: true, maxResidents: true },
      }),
      prisma.user.findMany({
        where: {
          unitId,
          communityId,
          role: "RESIDENT",
        },
        select: {
          id: true,
          name: true,
          residentSubtype: true,
          isPrimaryContact: true,
          residencyGroupId: true,
          residentStatus: true,
          isMinor: true,
        },
        orderBy: { createdAt: "asc" },
      }),
      prisma.residencyGroup.findFirst({
        where: {
          unitId,
          communityId,
          groupType: "OWNERSHIP",
          dissolvedAt: null,
        },
        select: {
          id: true,
          name: true,
          groupType: true,
          primaryResidentId: true,
        },
      }),
    ]);

    if (!unit) {
      return res.status(404).json({ error: "Unit not found" });
    }

    return res.status(200).json({
      success: true,
      data: {
        unit,
        residents,
        ownershipGroup,
        slots: {
          used: residents.length,
          total: unit.maxResidents,
          remaining: unit.maxResidents - residents.length,
        },
      },
    });
  } catch (err) {
    console.error("Error fetching resident unit info:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Maintenance routes for residents
router.get("/maintenance", checkFeature("HELPDESK"), async (req, res) => {
  try {
    const userId = req.user.id;
    const communityId = req.user.communityId;
    const tickets = await prisma.ticket.findMany({
      where: { userId, communityId },
      include: {
        comments: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                role: true,
              },
            },
          },
        },
        history: {
          orderBy: { changedAt: "desc" },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    res.json(tickets);
  } catch (err) {
    console.error("Error fetching tickets:", err);
    res.status(500).json({ error: "Failed to fetch tickets" });
  }
});

router.post("/maintenance", checkFeature("HELPDESK"), async (req, res) => {
  try {
    const { title, category, description } = req.body;
    const userId = req.user.id;
    const communityId = req.user.communityId;

    if (!title || !category) {
      return res.status(400).json({
        error: "Missing required fields: title, category",
      });
    }

    const ticket = await prisma.ticket.create({
      data: {
        title,
        category,
        description,
        userId,
        communityId,
        status: "SUBMITTED",
        priority: "LOW", // Default priority
        history: {
          create: {
            status: "SUBMITTED",
          },
        },
      },
      include: {
        comments: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                role: true,
              },
            },
          },
        },
        history: {
          orderBy: { changedAt: "desc" },
        },
      },
    });

    // Notify all admins in the community about the new maintenance request
    const admins = await prisma.user.findMany({
      where: {
        communityId,
        role: "ADMIN",
        pushToken: { not: null },
      },
      select: { pushToken: true },
    });
    await sendBulkPushNotifications(
      admins.map((a) => a.pushToken),
      "🔧 New Maintenance Request",
      `${ticket.title} — submitted by a resident`,
      { type: "MAINTENANCE_REQUEST", ticketId: ticket.id },
    );

    res.status(201).json(ticket);
  } catch (err) {
    console.error("Error creating ticket:", err);
    res.status(500).json({ error: "Failed to create ticket" });
  }
});

router.post(
  "/maintenance/:id/comments",
  checkFeature("HELPDESK"),
  async (req, res) => {
    try {
      const { id } = req.params;
      const text = typeof req.body.text === "string" ? req.body.text.trim() : "";
      const userId = req.user.id;

      if (!text) {
        return res.status(400).json({ error: "Comment text is required" });
      }

      const ticket = await prisma.ticket.findFirst({
        where: { id, communityId: req.user.communityId, userId },
        select: { id: true },
      });
      if (!ticket) {
        return res.status(404).json({ error: "Ticket not found" });
      }

      const comment = await prisma.comment.create({
        data: { text, userId, ticketId: id },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              role: true,
            },
          },
        },
      });

      res.status(201).json({
        id: comment.id,
        text: comment.text,
        userId: comment.userId,
        name: comment.user?.name,
        at: comment.createdAt,
      });
    } catch (err) {
      console.error("Error adding comment:", err);
      res.status(500).json({ error: "Failed to add comment" });
    }
  },
);

// Get visitors for a resident
router.get(
  "/visitors",
  checkFeature("VISITOR_MANAGEMENT"),
  async (req, res) => {
    try {
      const { from, to } = req.query;
      const userId = req.user.id;
      const communityId = req.user.communityId;

      if (!communityId) {
        return res.status(400).json({ error: "communityId is required" });
      }

      // Build where clause — always scoped to the authenticated resident
      const whereClause = {
        communityId: String(communityId),
        userId,
      };

      // Date range filtering — frontend sends full ISO local-day boundaries
      whereClause.visitDate = {};
      if (from) {
        whereClause.visitDate.gte = new Date(from);
      }

      if (to) {
        whereClause.visitDate.lte = new Date(to);
      }

      const visitors = await prisma.visitor.findMany({
        where: whereClause,
        include: {
          user: {
            select: {
              name: true,
              id: true,
              unit: {
                select: {
                  id: true,
                  number: true,
                  block: {
                    select: {
                      id: true,
                      name: true,
                    },
                  },
                },
              },
            },
          },
        },
        orderBy: {
          visitDate: "desc",
        },
      });
      // Transform data to match frontend expectations
      const transformedVisitors = visitors.map((visitor) => ({
        ...visitor,
        hostName: visitor.user?.name || "Unknown",
        unitNumber: visitor.user?.unit?.number || "N/A",
        blockName: visitor.user?.unit?.block?.name || "N/A",
        status: visitor.checkOutAt
          ? "checked_out"
          : visitor.checkInAt
            ? "checked_in"
            : "pending",
      }));

      res.status(200).json(transformedVisitors);
    } catch (e) {
      console.error("Error fetching visitors:", e);
      res.status(500).json({ error: "Internal server error" });
    }
  },
);

router.post(
  "/visitors",
  checkFeature("VISITOR_MANAGEMENT"),
  async (req, res) => {
    try {
      const { name, contact, visitorType, visitDate, vehicleNo } =
        req.body || {};

      // Always use the authenticated user's ID and communityId
      const actualUserId = req.user.id;
      const actualCommunityId = req.user.communityId;

      if (!name || !actualCommunityId || !actualUserId) {
        return res.status(400).json({
          error: "Missing required fields: name, communityId, and userId",
        });
      }

      const validTypes = ["GUEST", "DELIVERY", "CAB_AUTO"];
      const actualVisitorType =
        visitorType && validTypes.includes(visitorType.toUpperCase())
          ? visitorType.toUpperCase()
          : "GUEST";

      if (actualVisitorType === "GUEST") {
        const cleanEmail = String(contact || "").trim().toLowerCase();
        const emailRegex =
          /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.[a-zA-Z]{2,}$/;
        const typoDomains = {
          "gmai.com": "gmail.com",
          "gmal.com": "gmail.com",
          "gmial.com": "gmail.com",
          "gamil.com": "gmail.com",
          "gnail.com": "gmail.com",
          "gmail.co": "gmail.com",
          "gmail.con": "gmail.com",
          "gmail.cm": "gmail.com",
          "yaho.com": "yahoo.com",
          "yahooo.com": "yahoo.com",
          "hotmial.com": "hotmail.com",
          "hotmai.com": "hotmail.com",
          "outlok.com": "outlook.com",
          "outloo.com": "outlook.com",
          "iclod.com": "icloud.com",
        };
        if (
          !cleanEmail ||
          cleanEmail.includes("..") ||
          !emailRegex.test(cleanEmail)
        ) {
          return res.status(400).json({
            error:
              "Valid email is required in contact field for GUEST visitor type",
          });
        }
        const emailDomain = cleanEmail.slice(cleanEmail.lastIndexOf("@") + 1);
        if (typoDomains[emailDomain]) {
          return res.status(400).json({
            error: `Invalid email domain "${emailDomain}". Did you mean "${typoDomains[emailDomain]}"?`,
          });
        }
      }

      const visitorData = {
        name,
        contact: contact ?? "",
        vehicleNo,
        visitorType: actualVisitorType,
        visitDate: visitDate ? new Date(visitDate) : new Date(),
        community: { connect: { id: String(actualCommunityId) } },
        ...(actualUserId
          ? { user: { connect: { id: String(actualUserId) } } }
          : {}),
      };

      const visitor = await prisma.visitor.create({
        data: visitorData,
        select: {
          id: true,
          name: true,
          contact: true,
          vehicleNo: true,
          visitorType: true,
          visitDate: true,
          checkInAt: true,
          checkOutAt: true,
          communityId: true,
          userId: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      if (!visitor) {
        throw new Error("Visitor creation failed");
      }

      // Send QR code email for GUEST visitors
      if (visitor.visitorType === "GUEST") {
        if (!process.env.EMAIL_ID || !process.env.EMAIL_PASSWORD) {
          console.warn("Email credentials not configured — skipping QR email");
        } else {
          try {
            const qrPngBuffer = await qrcode.toBuffer(
              `${process.env.BACKEND_URL}/gatekeeper/scan?id=${visitor.id}&communityId=${visitor.communityId}`,
              {
                type: "png",
                width: 300,
                margin: 2,
                errorCorrectionLevel: "M",
              },
            );

            const qrCid = `qr-${visitor.id}@gatezen`;
            const subject = `Your GateZen visitor pass (QR) — ${name}`;

            await transporter.sendMail({
              from: process.env.EMAIL_ID,
              to: contact,
              subject,
              text: `Hi ${name},\n\nPlease scan this QR code at the entrance to check in:`,
              html: `
            <div style="font-family: Arial, sans-serif; line-height: 1.5; color: #111;">
              <h2 style="margin: 0 0 12px;">Hi ${name},</h2>
              <p style="margin: 0 0 12px;">Your visitor pass is ready. Show this QR at the gate:</p>
              <p style="margin: 0 0 16px;"><img src="cid:${qrCid}" alt="Visitor QR Code" width="300" height="300" style="display:block;border:0;outline:none;text-decoration:none;" /></p>
              <p style="margin: 0;">Thanks,<br/>GateZen</p>
            </div>
          `,
              attachments: [
                {
                  filename: "visitor-qr.png",
                  content: qrPngBuffer,
                  contentType: "image/png",
                  cid: qrCid,
                },
              ],
            });
          } catch (emailErr) {
            console.error("Failed to send QR email:", emailErr);
            // Visitor was already created — don't fail the request
          }
        }
      }

      return res.status(201).json({
        visitor: visitor,
        message: "Visitor created successfully",
      });
    } catch (err) {
      console.error("Error creating visitor:", err);
      return res.status(500).json({ error: "Failed to create visitor" });
    }
  },
);

router.get("/facilities", checkFeature("AMENITY_BOOKING"), async (req, res) => {
  try {
    const communityId = req.user.communityId;

    const community = await prisma.community.findUnique({
      where: { id: communityId },
      select: {
        facilityConfigs: {
          where: { enabled: true }, // Only return enabled facilities
          select: {
            id: true,
            facilityType: true,
            enabled: true,
            quantity: true,
            maxCapacity: true,
            isPaid: true,
            price: true,
            priceType: true,
            operatingHours: true,
            rules: true,
            createdAt: true,
            updatedAt: true,
            facilities: {
              select: {
                id: true,
                name: true,
                open: true,
                close: true,
                slotMins: true,
                capacity: true,
              },
            },
          },
        },
      },
    });

    if (!community) {
      return res.status(404).json({
        success: false,
        message: "No community configuration found",
      });
    }

    // Transform the data to provide both configuration and facility information
    const transformedFacilities = community.facilityConfigs.map((config) => {
      // If there's an actual facility, use its details, otherwise use config defaults
      const facility = config.facilities[0]; // Assuming one facility per config for now

      return {
        // Use configuration ID for booking (our endpoint handles the mapping)
        id: config.id,
        facilityType: config.facilityType,
        name: facility?.name || config.facilityType.replace(/_/g, " "),
        enabled: config.enabled,
        quantity: config.quantity,
        maxCapacity: config.maxCapacity,
        capacity: facility?.capacity || config.maxCapacity, // Use actual facility capacity if available
        isPaid: config.isPaid,
        price: config.price,
        priceType: config.priceType,
        operatingHours: config.operatingHours,
        rules: config.rules,
        // Provide slotMins - use actual facility value or default to 60
        slotMins: facility?.slotMins || 60,
        // Parse operating hours "09:00-21:00" into separate open/close times for frontend
        ...(config.operatingHours && {
          open: config.operatingHours.split("-")[0]?.trim(),
          close: config.operatingHours.split("-")[1]?.trim(),
        }),
        // If there's an actual facility, include its specific details
        ...(facility && {
          actualFacilityId: facility.id,
        }),
        createdAt: config.createdAt,
        updatedAt: config.updatedAt,
      };
    });

    res.status(200).json({
      success: true,
      data: transformedFacilities,
    });
  } catch (error) {
    console.error("Error fetching available facilities:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch available facilities",
      error: error.message,
    });
  }
});

function getISTDayBounds(dateInput) {
  let ymd;
  if (typeof dateInput === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dateInput)) {
    ymd = dateInput;
  } else {
    const d = new Date(dateInput);
    if (isNaN(d.getTime())) return null;
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(d);
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const day = parts.find((p) => p.type === "day")?.value;
    ymd = `${y}-${m}-${day}`;
  }
  const dayStart = new Date(`${ymd}T00:00:00.000+05:30`);
  if (isNaN(dayStart.getTime())) return null;
  const dayEnd = new Date(dayStart.getTime() + 24 * 3600e3);
  return { dayStart, dayEnd };
}

function toHM(date) {
  // returns "HH:mm" in IST (Asia/Kolkata) — consistent regardless of server timezone
  const d = new Date(date);
  const formatter = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = formatter.formatToParts(d);
  const hh = (parts.find((p) => p.type === "hour")?.value || "00").padStart(
    2,
    "0",
  );
  const mm = (parts.find((p) => p.type === "minute")?.value || "00").padStart(
    2,
    "0",
  );
  return `${hh}:${mm}`;
}

function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

// GET /bookings?facilityId=&date=YYYY-MM-DD  (facility availability)
// GET /bookings?communityId=               (resident's own bookings)
router.get("/bookings", checkFeature("AMENITY_BOOKING"), async (req, res) => {
  try {
    const { facilityId, date } = req.query;
    const communityId = req.user.communityId;
    const userId = req.user.id;

    // ── Resident's own bookings ──────────────────────────────
    if (!facilityId && !date) {
      const where = { userId };
      if (communityId) where.communityId = communityId;

      const bookings = await prisma.booking.findMany({
        where,
        include: {
          facility: { select: { id: true, name: true, facilityType: true } },
        },
        orderBy: { startsAt: "desc" },
      });

      return res.json({
        bookings: bookings.map((b) => ({
          ...b,
          status: b.status === "CANCELLED" ? "cancelled" : "confirmed",
        })),
      });
    }

    // ── Facility availability for a date ─────────────────────
    if (!facilityId || !date) {
      return res
        .status(400)
        .json({ error: "facilityId and date are required" });
    }

    const bounds = getISTDayBounds(date);
    if (!bounds) {
      return res
        .status(400)
        .json({ error: "Invalid date format. Use YYYY-MM-DD" });
    }
    const { dayStart, dayEnd } = bounds;

    // Determine if this is a configuration ID or actual facility ID
    let actualFacilityIds = [];

    const facilityConfig = await prisma.facilityConfiguration.findFirst({
      where: { id: facilityId, communityId: req.user.communityId },
      include: { facilities: { select: { id: true } } },
    });

    if (facilityConfig) {
      // This is a configuration ID, get all linked facility IDs
      actualFacilityIds = facilityConfig.facilities.map((f) => f.id);
    } else {
      // Check if it's already a facility ID
      const facility = await prisma.facility.findFirst({
        where: { id: facilityId, communityId: req.user.communityId },
        select: { id: true },
      });
      if (facility) {
        actualFacilityIds = [facility.id];
      }
    }

    if (actualFacilityIds.length === 0) {
      return res
        .status(404)
        .json({ error: "No facilities found for the given ID" });
    }

    const list = await prisma.booking.findMany({
      where: {
        facilityId: { in: actualFacilityIds },
        startsAt: { gte: dayStart, lt: dayEnd },
      },
      select: {
        id: true,
        facilityId: true,
        userId: true,
        startsAt: true,
        endsAt: true,
        status: true,
        peopleCount: true,
        note: true,
        facility: {
          select: {
            name: true,
            facilityType: true,
          },
        },
      },
      orderBy: { startsAt: "asc" },
    });

    // Map DB enum -> frontend lowercase string
    const payload = list.map((b) => ({
      ...b,
      status: b.status === "CANCELLED" ? "cancelled" : "confirmed",
    }));

    res.json(payload);
  } catch (err) {
    console.error("Error fetching bookings:", err);
    res.status(500).json({ error: "Failed to fetch bookings" });
  }
});

// GET /user-bookings?userId=xxx&date=YYYY-MM-DD
router.get(
  "/user-bookings",
  checkFeature("AMENITY_BOOKING"),
  async (req, res) => {
    try {
      const userId = req.user.id;
      const { date } = req.query;
      if (!date) {
        return res.status(400).json({ error: "date is required" });
      }

      const bounds = getISTDayBounds(date);
      if (!bounds) {
        return res
          .status(400)
          .json({ error: "Invalid date format. Use YYYY-MM-DD" });
      }
      const { dayStart, dayEnd } = bounds;

      const bookings = await prisma.booking.findMany({
        where: {
          userId,
          status: "CONFIRMED",
          startsAt: { gte: dayStart, lt: dayEnd },
        },
      });
      // Normalize status to lowercase to match the frontend expectation
      const payload = bookings.map((b) => ({
        ...b,
        status: b.status === "CANCELLED" ? "cancelled" : "confirmed",
      }));
      res.json(payload);
    } catch (err) {
      console.error("Error fetching user bookings:", err);
      res.status(500).json({ error: "Failed to fetch user bookings" });
    }
  },
);

router.post("/bookings", checkFeature("AMENITY_BOOKING"), async (req, res) => {
  try {
    const { facilityId, startsAt, endsAt, note, peopleCount } = req.body;
    const userId = req.user.id;
    if (!facilityId || !startsAt || !endsAt) {
      return res
        .status(400)
        .json({ error: "facilityId, startsAt, endsAt are required" });
    }

    const parsedPeopleCount = Number(peopleCount);
    if (
      peopleCount === undefined ||
      peopleCount === null ||
      peopleCount === "" ||
      !Number.isInteger(parsedPeopleCount) ||
      parsedPeopleCount < 1
    ) {
      return res
        .status(400)
        .json({ error: "peopleCount is required and must be a whole number (1 or more)" });
    }

    // First, try to find if this is a FacilityConfiguration ID
    let actualFacility = null;
    let facilityConfig = null;

    // Check if facilityId is a FacilityConfiguration ID
    facilityConfig = await prisma.facilityConfiguration.findFirst({
      where: { id: facilityId, communityId: req.user.communityId },
      include: { facilities: true },
    });

    if (facilityConfig) {
      // This is a configuration ID, we need to find or create the actual facility
      if (!facilityConfig.enabled) {
        return res.status(400).json({ error: "Facility is not enabled" });
      }

      // Look for existing facility linked to this configuration
      actualFacility = facilityConfig.facilities[0]; // Get first available facility

      // If no facility exists, create one from the configuration
      if (!actualFacility) {
        const operatingHours = facilityConfig.operatingHours || "09:00-21:00";
        const [openTime, closeTime] = operatingHours.split("-");

        if (!openTime || !closeTime) {
          return res.status(400).json({
            error: "Invalid operating hours format in facility configuration",
          });
        }

        try {
          actualFacility = await prisma.facility.create({
            data: {
              name: `${facilityConfig.facilityType.replace(/_/g, " ")} 1`, // Convert ENUM to readable name
              open: openTime.trim(),
              close: closeTime.trim(),
              slotMins: 60, // Default slot duration
              capacity: facilityConfig.maxCapacity,
              communityId: facilityConfig.communityId,
              facilityType: facilityConfig.facilityType,
              configurationId: facilityConfig.id,
            },
          });
        } catch (createError) {
          console.error("Error creating facility:", createError);
          return res.status(500).json({
            error: "Failed to create facility from configuration",
          });
        }
      }
    } else {
      // Check if it's already a Facility ID
      actualFacility = await prisma.facility.findFirst({
        where: { id: facilityId, communityId: req.user.communityId },
        include: { configuration: true },
      });

      if (!actualFacility) {
        return res.status(404).json({ error: "Facility not found" });
      }

      // If facility has a configuration, check if it's enabled
      if (
        actualFacility.configuration &&
        !actualFacility.configuration.enabled
      ) {
        return res.status(400).json({ error: "Facility is not enabled" });
      }
    }

    if (!actualFacility) {
      return res.status(404).json({ error: "Could not resolve facility" });
    }

    const communityId = actualFacility.communityId;
    const start = new Date(startsAt);
    const end = new Date(endsAt);

    // Validate dates
    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      return res.status(400).json({ error: "Invalid date format" });
    }

    // Prevent booking in the past
    const now = new Date();
    if (start < now) {
      return res.status(400).json({ error: "Cannot book a slot in the past" });
    }

    if (!(start < end)) {
      return res.status(400).json({ error: "Invalid time range" });
    }

    // Check within operating hours (compare HH:mm strings)
    const startHM = toHM(start);
    const endHM = toHM(end);

    if (startHM < actualFacility.open || endHM > actualFacility.close) {
      return res.status(400).json({
        error: `Booking must be within ${actualFacility.open}–${actualFacility.close}`,
      });
    }

    if (!isAlignedToSlot(start, end, actualFacility.slotMins)) {
      return res.status(400).json({
        error: `Booking must align to a single ${actualFacility.slotMins}-minute slot`,
      });
    }

    // 3-hour daily usage limit per user (across all facilities, IST day boundaries)
    const istBounds = getISTDayBounds(start);
    const dayStart = istBounds ? istBounds.dayStart : new Date(start);
    const dayEnd = istBounds ? istBounds.dayEnd : new Date(start.getTime() + 24 * 3600e3);

    const userBookings = await prisma.booking.findMany({
      where: {
        userId,
        status: "CONFIRMED",
        startsAt: { gte: dayStart, lt: dayEnd },
      },
    });

    // Merge overlapping intervals for this user's bookings
    function mergeIntervals(intervals) {
      if (!intervals.length) return [];
      intervals.sort((a, b) => a[0] - b[0]);
      const merged = [intervals[0]];
      for (let i = 1; i < intervals.length; i++) {
        const last = merged[merged.length - 1];
        if (intervals[i][0] <= last[1]) {
          last[1] = Math.max(last[1], intervals[i][1]);
        } else {
          merged.push(intervals[i]);
        }
      }
      return merged;
    }

    const intervals = userBookings.map((b) => [
      new Date(b.startsAt).getTime(),
      new Date(b.endsAt).getTime(),
    ]);

    // Add the new booking interval
    intervals.push([start.getTime(), end.getTime()]);

    const merged = mergeIntervals(intervals);
    const alreadyBookedMins = Math.round(
      merged.reduce((sum, [s, e]) => sum + (e - s), 0) / 60000,
    );

    if (alreadyBookedMins > 180) {
      return res.status(400).json({
        error: "You can only book up to 3 hours per day across all facilities.",
      });
    }

    let errorResponse = null;
    const created = await prisma.$transaction(async (tx) => {
      // Find all bookings for this slot using the actual facility ID
      const overlapping = await tx.booking.findMany({
        where: {
          facilityId: actualFacility.id,
          status: "CONFIRMED",
          startsAt: { equals: start },
          endsAt: { equals: end },
        },
      });

      const totalPeople =
        overlapping.reduce((sum, b) => sum + (b.peopleCount || 1), 0) +
        parsedPeopleCount;
      if (totalPeople > actualFacility.capacity) {
        errorResponse = {
          status: 400,
          message: `This slot is full. Max allowed: ${actualFacility.capacity}`,
        };
        throw new Error("SLOT_FULL");
      }

      // Prevent partial overlaps (no booking can overlap a slot unless it's for the exact same slot)
      const partialOverlap = await tx.booking.findFirst({
        where: {
          facilityId: actualFacility.id,
          status: "CONFIRMED",
          OR: [
            {
              startsAt: { lt: end },
              endsAt: { gt: start },
              NOT: [{ startsAt: { equals: start }, endsAt: { equals: end } }],
            },
          ],
        },
      });
      if (partialOverlap) {
        errorResponse = {
          status: 409,
          message: "Time slot conflict: partial overlap with another booking.",
        };
        throw new Error("SLOT_CONFLICT");
      }

      return await tx.booking.create({
        data: {
          userId,
          facilityId: actualFacility.id, // Use the actual facility ID
          startsAt: start,
          endsAt: end,
          note,
          status: "CONFIRMED",
          peopleCount: parsedPeopleCount,
          communityId,
        },
        include: {
          facility: { select: { name: true } },
          user: { select: { name: true } },
        },
      });
    }).catch((txErr) => {
      if (errorResponse) return null;
      throw txErr;
    });

    if (errorResponse) {
      return res.status(errorResponse.status).json({ error: errorResponse.message });
    }

    res.status(201).json({ ...created, status: "confirmed" });
  } catch (err) {
    console.error("Error creating booking:", err);
    res.status(500).json({ error: "Failed to create booking" });
  }
});

// PATCH /bookings/:id/cancel
router.patch("/bookings/:id/cancel", checkFeature("AMENITY_BOOKING"), async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await prisma.booking.findFirst({
      where: { id, userId: req.user.id },
    });
    if (!existing) {
      return res.status(404).json({ error: "Booking not found" });
    }
    const updated = await prisma.booking.update({
      where: { id },
      data: { status: "CANCELLED" },
    });
    res.json({ ...updated, status: "cancelled" });
  } catch (err) {
    console.error("Error cancelling booking:", err);
    res.status(500).json({ error: "Failed to cancel booking" });
  }
});

// Get resident profile with unit and block information
router.get("/profile", async (req, res) => {
  try {
    const userId = req.user.id;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        vehicleRegistrations: true,
        role: true,
        status: true,
        communityId: true,
        unitId: true,
        createdAt: true,
        unit: {
          select: {
            id: true,
            number: true,
            block: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
        community: {
          select: {
            id: true,
            name: true,
            address: true,
          },
        },
      },
    });

    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    const profileData = {
      ...user,
      unitNumber: user.unit?.number || null,
      blockName: user.unit?.block?.name || null,
      communityName: user.community?.name || null,
      communityAddress: user.community?.address || null,
    };

    res.status(200).json({
      success: true,
      data: profileData,
    });
  } catch (error) {
    console.error("Error fetching profile:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch profile",
      error: error.message,
    });
  }
});

// Update resident profile
router.patch("/profile", async (req, res) => {
  try {
    const userId = req.user.id;
    const { name, phone } = req.body;

    if (!name || typeof name !== "string" || !name.trim()) {
      return res.status(400).json({ error: "name is required" });
    }

    const data = {
      name: name.trim(),
      phone: phone !== undefined ? phone?.trim() || null : undefined,
    };

    const updated = await prisma.user.update({
      where: { id: userId },
      data,
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
      },
    });

    res.status(200).json({
      success: true,
      data: updated,
    });
  } catch (error) {
    console.error("Error updating profile:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update profile",
      error: error.message,
    });
  }
});

// Get all announcements for the resident's community
router.get("/announcements", async (req, res) => {
  try {
    const communityId = req.user.communityId;

    const announcements = await prisma.announcement.findMany({
      where: { communityId },
      select: {
        id: true,
        title: true,
        content: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { createdAt: "desc" },
    });

    res.status(200).json({
      success: true,
      data: announcements,
    });
  } catch (error) {
    console.error("Error fetching announcements:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch announcements",
      error: error.message,
    });
  }
});

// Get resident's payments
router.get("/payments", checkFeature("UTILITY_PAYMENT"), async (req, res) => {
  try {
    const { status, from, to } = req.query;
    const userId = req.user.id;
    const communityId = req.user.communityId;

    let whereClause = {
      userId,
      communityId,
    };

    // Status filter
    if (status) {
      whereClause.status = status.toUpperCase();
    }

    // Date range filter
    if (from || to) {
      whereClause.createdAt = {};
      if (from) {
        whereClause.createdAt.gte = new Date(from);
      }
      if (to) {
        whereClause.createdAt.lte = new Date(to);
      }
    }

    const payments = await prisma.payment.findMany({
      where: whereClause,
      select: {
        id: true,
        amount: true,
        currency: true,
        description: true,
        method: true,
        status: true,
        dueDate: true,
        paidAt: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { createdAt: "desc" },
    });

    res.status(200).json({
      success: true,
      data: payments,
    });
  } catch (error) {
    console.error("Error fetching payments:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch payments",
      error: error.message,
    });
  }
});

// Get resident's community statistics
router.get("/community-stats", async (req, res) => {
  try {
    const communityId = req.user.communityId;

    const [
      totalBlocks,
      totalUnits,
      totalResidents,
      totalFacilities,
      myActiveTickets,
      myBookingsThisMonth,
    ] = await Promise.all([
      prisma.block.count({ where: { communityId } }),
      prisma.unit.count({ where: { communityId } }),
      prisma.user.count({
        where: {
          communityId,
          role: "RESIDENT",
          status: "APPROVED",
        },
      }),
      prisma.facility.count({ where: { communityId } }),
      prisma.ticket.count({
        where: {
          userId: req.user.id,
          communityId,
          status: { in: ["SUBMITTED", "IN_PROGRESS"] },
        },
      }),
      prisma.booking.count({
        where: {
          userId: req.user.id,
          communityId,
          createdAt: {
            gte: new Date(new Date().getFullYear(), new Date().getMonth(), 1),
          },
        },
      }),
    ]);

    res.status(200).json({
      success: true,
      data: {
        community: {
          totalBlocks,
          totalUnits,
          totalResidents,
          totalFacilities,
        },
        personal: {
          myActiveTickets,
          myBookingsThisMonth,
        },
      },
    });
  } catch (error) {
    console.error("Error fetching community stats:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch community statistics",
      error: error.message,
    });
  }
});

router.get("/packages", checkFeature("DELIVERY_MANAGEMENT"), async (req, res) => {
  const communityId = req.user.communityId;
  const userId = req.user.id;
  const { from, to } = req.query;

  if (!from || !to) {
    return res.status(400).json({ error: "date required" });
  }

  const fromDate = new Date(from);
  const toDate = new Date(to);
  toDate.setDate(toDate.getDate() + 1);

  if (isNaN(fromDate) || isNaN(toDate)) {
    return res.status(400).json({ error: "invalid date format" });
  }

  try {
    const packages = await prisma.packages.findMany({
      where: {
        communityId,
        userId,
        createdAt: {
          gte: fromDate,
          lte: toDate,
        },
      },
      select: {
        id: true,
        name: true,
        image: true,
        status: true,
      },
      orderBy: {
        createdAt: "desc",
      },
      take: 50,
    });

    return res.status(200).json(packages);
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// Get neighbor information (residents in the same block)
router.get("/neighbors", checkFeature("DIRECTORY"), async (req, res) => {
  try {
    const userId = req.user.id;

    // Get current user's unit and block information
    const currentUser = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        unitId: true,
        unit: {
          select: {
            blockId: true,
            block: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
    });

    if (!currentUser?.unit?.blockId) {
      return res.status(200).json({
        success: true,
        data: [],
        message: "User not assigned to any unit/block",
      });
    }

    // Get all residents in the same block
    const neighbors = await prisma.user.findMany({
      where: {
        unit: {
          blockId: currentUser.unit.blockId,
        },
        role: "RESIDENT",
        status: "APPROVED",
        NOT: {
          id: userId, // Exclude current user
        },
      },
      select: {
        id: true,
        name: true,
        email: true,
        unit: {
          select: {
            id: true,
            number: true,
          },
        },
      },
      orderBy: {
        unit: {
          number: "asc",
        },
      },
    });

    const formattedNeighbors = neighbors.map((neighbor) => ({
      id: neighbor.id,
      name: neighbor.name,
      email: neighbor.email,
      unitNumber: neighbor.unit?.number || "N/A",
    }));

    res.status(200).json({
      success: true,
      data: formattedNeighbors,
      blockInfo: {
        id: currentUser.unit.block.id,
        name: currentUser.unit.block.name,
      },
    });
  } catch (error) {
    console.error("Error fetching neighbors:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch neighbors",
      error: error.message,
    });
  }
});

// ─── GET community directory (all residents) ────────────────
router.get("/directory", checkFeature("E_INTERCOM"), async (req, res) => {
  try {
    const { communityId } = req.user;

    const residents = await prisma.user.findMany({
      where: {
        communityId,
        role: "RESIDENT",
        status: "APPROVED",
      },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        unit: {
          select: {
            number: true,
            block: {
              select: {
                name: true,
              },
            },
          },
        },
      },
      orderBy: [
        { unit: { block: { name: "asc" } } },
        { unit: { number: "asc" } },
        { name: "asc" },
      ],
    });

    const data = residents.map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email,
      unitNumber: r.unit?.number || "N/A",
      blockName: r.unit?.block?.name || "N/A",
      phone: r.phone || null,
    }));

    res.json({ success: true, data });
  } catch (error) {
    console.error("Error fetching directory:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch directory" });
  }
});

router.get("/pdfs", checkFeature("DOCUMENTS_UPLOADING"), async (req, res) => {
  try {
    const communityId = req.user.communityId;

    const pdfs = await prisma.pdfs.findMany({
      where: { communityId },
      select: {
        id: true,
        name: true,
      },
    });

    res.status(200).json({ pdfs });
  } catch (e) {
    console.error("Error fetching PDFs:", e);
    res.status(500).json({ error: "Server error" });
  }
});

router.get(
  "/pdf/:id",
  checkFeature("DOCUMENTS_UPLOADING"),
  async (req, res) => {
    const { id } = req.params;
    try {
      const pdf = await prisma.pdfs.findFirst({
        where: { id, communityId: req.user.communityId },
      });

      if (!pdf) {
        console.error("PDF not found:", id);
        return res.status(404).json({ error: "PDF not found" });
      }

      if (!pdf.content) {
        console.error("PDF content is empty:", id);
        return res.status(400).json({ error: "PDF content is empty" });
      }

      // Convert content to Buffer if it's a string (base64) or already a Buffer
      let pdfBuffer;
      try {
        if (typeof pdf.content === "string") {
          // Try to decode from base64
          pdfBuffer = Buffer.from(pdf.content, "base64");
        } else if (Buffer.isBuffer(pdf.content)) {
          pdfBuffer = pdf.content;
        } else if (pdf.content instanceof Uint8Array) {
          pdfBuffer = Buffer.from(pdf.content);
        } else {
          console.error("Unknown PDF content type:", typeof pdf.content);
          return res.status(400).json({ error: "Invalid PDF content format" });
        }
      } catch (bufferError) {
        console.error("Error converting PDF content:", bufferError);
        return res.status(400).json({ error: "Failed to process PDF content" });
      }

      if (!pdfBuffer || pdfBuffer.length === 0) {
        console.error("PDF buffer is empty after conversion");
        return res.status(400).json({ error: "PDF content is empty" });
      }

      const fileName = pdf.name.endsWith(".pdf") ? pdf.name : `${pdf.name}.pdf`;

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Length", pdfBuffer.length);
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${encodeURIComponent(fileName)}"`,
      );
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");

      res.end(pdfBuffer);
    } catch (e) {
      console.error("Error fetching PDF:", e.message, e.stack);
      res.status(500).json({ error: "Server error: " + e.message });
    }
  },
);

// Get kid passes for a resident
router.get("/kid-passes", checkFeature("KIDS_CHECKOUT"), async (req, res) => {
  try {
    const userId = req.user.id;
    const communityId = req.user.communityId;

    const kidPasses = await prisma.kidPass.findMany({
      where: {
        userId: String(userId),
        communityId: String(communityId),
      },
      include: {
        user: {
          select: {
            name: true,
            id: true,
          },
        },
      },
      orderBy: {
        createdAt: "desc",
      },
      take: 50,
    });

    res.status(200).json(kidPasses);
  } catch (e) {
    console.error("Error fetching kid passes:", e);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Create a kid pass
router.post("/kid-passes", checkFeature("KIDS_CHECKOUT"), async (req, res) => {
  try {
    const {
      childName,
      childAge,
      parentName,
      contact,
      permissions,
      validFrom,
      validTo,
    } = req.body;

    const actualUserId = req.user.id;
    const actualCommunityId = req.user.communityId;

    if (
      !childName ||
      !parentName ||
      !contact ||
      !actualCommunityId ||
      !actualUserId
    ) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    if (!validFrom || !validTo) {
      return res.status(400).json({ error: "Valid dates are required" });
    }

    const kidPass = await prisma.kidPass.create({
      data: {
        childName,
        childAge: childAge ? parseInt(childAge) : null,
        parentName,
        contact,
        permissions: permissions || "Standard access",
        validFrom: new Date(validFrom),
        validTo: new Date(validTo),
        communityId: String(actualCommunityId),
        userId: String(actualUserId),
        status: "PENDING",
      },
    });

    res.status(201).json(kidPass);
  } catch (err) {
    console.error("Error creating kid pass:", err);
    res.status(500).json({ error: "Failed to create kid pass" });
  }
});

router.get("/notice-board/", checkFeature("NOTICE_BOARD"), async (req, res) => {
  try {
    const { communityId } = req.user;

    const notices = await prisma.notice.findMany({
      where: { communityId },
      orderBy: [{ isPinned: "desc" }, { createdAt: "desc" }],
    });

    res.json({ success: true, data: notices });
  } catch (error) {
    console.error("Error fetching notices:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch notices" });
  }
});

router.get("/surveys/", checkFeature("SURVEYS"), async (req, res) => {
  try {
    const { communityId, id: userId } = req.user;

    const surveys = await prisma.survey.findMany({
      where: { communityId },
      include: {
        questions: true,
        _count: { select: { responses: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    // For each survey, check if the current user has already responded
    const userResponses = await prisma.surveyResponse.findMany({
      where: {
        userId,
        surveyId: { in: surveys.map((s) => s.id) },
      },
      select: { surveyId: true },
    });

    const respondedSet = new Set(userResponses.map((r) => r.surveyId));

    const data = surveys.map((survey) => ({
      id: survey.id,
      title: survey.title,
      description: survey.description,
      startDate: survey.startDate,
      endDate: survey.endDate,
      createdAt: survey.createdAt,
      questionCount: survey.questions.length,
      responseCount: survey._count.responses,
      hasResponded: respondedSet.has(survey.id),
      questions: survey.questions.map((q) => ({
        id: q.id,
        question: q.question,
        type: q.type,
        options: q.options,
      })),
    }));

    res.json({ success: true, data });
  } catch (error) {
    console.error("Error fetching surveys:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch surveys" });
  }
});

router.post(
  "/surveys/:id/respond",
  checkFeature("SURVEYS"),
  async (req, res) => {
    try {
      const { id } = req.params;
      const { answers } = req.body;
      const userId = req.user.id;

      if (!answers) {
        return res
          .status(400)
          .json({ success: false, message: "Answers are required" });
      }

      // Verify survey exists and belongs to user's community
      const survey = await prisma.survey.findFirst({
        where: { id, communityId: req.user.communityId },
      });

      if (!survey) {
        return res
          .status(404)
          .json({ success: false, message: "Survey not found" });
      }

      // Check if survey is still open
      if (new Date() > new Date(survey.endDate)) {
        return res
          .status(400)
          .json({ success: false, message: "Survey has ended" });
      }

      // Check if user already responded
      const existingResponse = await prisma.surveyResponse.findUnique({
        where: { surveyId_userId: { surveyId: id, userId } },
      });

      if (existingResponse) {
        return res.status(400).json({
          success: false,
          message: "You have already responded to this survey",
        });
      }

      const response = await prisma.surveyResponse.create({
        data: {
          surveyId: id,
          userId,
          answers,
        },
      });

      res.status(201).json({ success: true, data: response });
    } catch (error) {
      if (error?.code === "P2002") {
        return res.status(409).json({
          success: false,
          message: "You have already responded to this survey",
        });
      }
      console.error("Error submitting survey response:", error);
      res
        .status(500)
        .json({ success: false, message: "Failed to submit response" });
    }
  },
);

router.get("/polls/", checkFeature("ELECTION_POLLS"), async (req, res) => {
  try {
    const { communityId, id: userId } = req.user;

    const polls = await prisma.poll.findMany({
      where: { communityId },
      include: {
        candidates: {
          include: {
            _count: { select: { votes: true } },
          },
        },
        _count: { select: { votes: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    // Check which polls the user has voted in
    const userVotes = await prisma.pollVote.findMany({
      where: {
        userId,
        pollId: { in: polls.map((p) => p.id) },
      },
      select: { pollId: true, candidateId: true },
    });

    const voteMap = new Map(userVotes.map((v) => [v.pollId, v.candidateId]));

    const data = polls.map((poll) => ({
      id: poll.id,
      title: poll.title,
      description: poll.description,
      startDate: poll.startDate,
      endDate: poll.endDate,
      createdAt: poll.createdAt,
      totalVotes: poll._count.votes,
      hasVoted: voteMap.has(poll.id),
      userVotedFor: voteMap.get(poll.id) || null,
      candidates: poll.candidates.map((c) => ({
        id: c.id,
        name: c.name,
        description: c.description,
        votes: c._count.votes,
      })),
    }));

    res.json({ success: true, data });
  } catch (error) {
    console.error("Error fetching polls:", error);
    res.status(500).json({ success: false, message: "Failed to fetch polls" });
  }
});

// ─── GET single poll ────────────────────────────────────────
router.get("/polls/:id", checkFeature("ELECTION_POLLS"), async (req, res) => {
  try {
    const { communityId, id: userId } = req.user;
    const { id } = req.params;

    const poll = await prisma.poll.findFirst({
      where: { id, communityId },
      include: {
        candidates: {
          include: {
            _count: { select: { votes: true } },
          },
        },
        _count: { select: { votes: true } },
      },
    });

    if (!poll) {
      return res
        .status(404)
        .json({ success: false, message: "Poll not found" });
    }

    const userVote = await prisma.pollVote.findUnique({
      where: { pollId_userId: { pollId: id, userId } },
    });

    res.json({
      success: true,
      data: {
        ...poll,
        totalVotes: poll._count.votes,
        hasVoted: !!userVote,
        userVotedFor: userVote?.candidateId || null,
        candidates: poll.candidates.map((c) => ({
          id: c.id,
          name: c.name,
          description: c.description,
          votes: c._count.votes,
        })),
      },
    });
  } catch (error) {
    console.error("Error fetching poll:", error);
    res.status(500).json({ success: false, message: "Failed to fetch poll" });
  }
});

router.post(
  "/polls/:id/vote",
  checkFeature("ELECTION_POLLS"),
  async (req, res) => {
    try {
      const { id } = req.params;
      const { candidateId } = req.body;
      const userId = req.user.id;

      if (!candidateId) {
        return res
          .status(400)
          .json({ success: false, message: "candidateId is required" });
      }

      // Verify poll exists and belongs to user's community
      const poll = await prisma.poll.findFirst({
        where: { id, communityId: req.user.communityId },
      });

      if (!poll) {
        return res
          .status(404)
          .json({ success: false, message: "Poll not found" });
      }

      // Check if poll is still open
      if (new Date() > new Date(poll.endDate)) {
        return res
          .status(400)
          .json({ success: false, message: "Poll has ended" });
      }

      if (new Date() < new Date(poll.startDate)) {
        return res
          .status(400)
          .json({ success: false, message: "Poll has not started yet" });
      }

      // Check if user already voted
      const existingVote = await prisma.pollVote.findUnique({
        where: { pollId_userId: { pollId: id, userId } },
      });

      if (existingVote) {
        return res.status(400).json({
          success: false,
          message: "You have already voted in this poll",
        });
      }

      // Verify candidate belongs to this poll
      const candidate = await prisma.pollCandidate.findFirst({
        where: { id: candidateId, pollId: id },
      });

      if (!candidate) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid candidate for this poll" });
      }

      const vote = await prisma.pollVote.create({
        data: {
          pollId: id,
          candidateId,
          userId,
        },
      });

      res.status(201).json({ success: true, data: vote });
    } catch (error) {
      if (error?.code === "P2002") {
        return res.status(409).json({
          success: false,
          message: "You have already voted in this poll",
        });
      }
      console.error("Error casting vote:", error);
      res.status(500).json({ success: false, message: "Failed to cast vote" });
    }
  },
);

// ─── Vehicle Management ────────────────────────────────────────────

// GET /resident/vehicles — list user's own vehicles
router.get(
  "/vehicles",
  checkFeature("VEHICLE_MANAGEMENT"),
  async (req, res) => {
    try {
      const vehicles = await prisma.vehicle.findMany({
        where: { userId: req.user.id },
        orderBy: { createdAt: "desc" },
      });
      res.json({ vehicles });
    } catch (error) {
      console.error("Error fetching vehicles:", error);
      res.status(500).json({ error: "Internal Server Error" });
    }
  },
);

// POST /resident/vehicles — register a new vehicle (PENDING)
router.post(
  "/vehicles",
  checkFeature("VEHICLE_MANAGEMENT"),
  async (req, res) => {
    const { plateNumber, vehicleType, brand, model, color } = req.body;

    if (!plateNumber?.trim()) {
      return res.status(400).json({ error: "plateNumber is required" });
    }

    const plate = plateNumber.trim().toUpperCase();

    try {
      // Prevent duplicate active or pending plates within the same community
      const existing = await prisma.vehicle.findFirst({
        where: {
          plateNumber: plate,
          communityId: req.user.communityId,
          status: { in: ["PENDING", "APPROVED"] },
        },
      });
      if (existing) {
        return res.status(409).json({
          error:
            existing.status === "PENDING"
              ? "A registration request for this plate number is already pending"
              : "A vehicle with this plate number is already registered",
        });
      }

      const vehicle = await prisma.vehicle.create({
        data: {
          plateNumber: plate,
          vehicleType: vehicleType ?? "CAR",
          brand: brand?.trim() || null,
          model: model?.trim() || null,
          color: color?.trim() || null,
          userId: req.user.id,
          communityId: req.user.communityId,
        },
      });

      // Notify all admins in the community
      const admins = await prisma.user.findMany({
        where: {
          communityId: req.user.communityId,
          role: "ADMIN",
          status: "APPROVED",
          pushToken: { not: null },
        },
        select: { pushToken: true },
      });

      if (admins.length > 0) {
        await Promise.allSettled(
          admins.map((a) =>
            sendPushNotification(
              a.pushToken,
              "🚗 New Vehicle Request",
              `${req.user.name} registered ${plate}`,
              { type: "VEHICLE_REQUEST", vehicleId: vehicle.id },
            ),
          ),
        );
      }

      res.status(201).json({ vehicle });
    } catch (error) {
      console.error("Error creating vehicle:", error);
      res.status(500).json({ error: "Internal Server Error" });
    }
  },
);

// DELETE /resident/vehicles/:id — delete a vehicle
router.delete(
  "/vehicles/:id",
  checkFeature("VEHICLE_MANAGEMENT"),
  async (req, res) => {
    const { id } = req.params;
    try {
      const vehicle = await prisma.vehicle.findFirst({
        where: { id, userId: req.user.id },
      });
      if (!vehicle) return res.status(404).json({ error: "Vehicle not found" });

      await prisma.vehicle.delete({ where: { id } });
      res.json({ message: "Vehicle removed" });
    } catch (error) {
      console.error("Error deleting vehicle:", error);
      res.status(500).json({ error: "Internal Server Error" });
    }
  },
);

router.get("/meetings", checkFeature("MEETING_ALIGNMENT"), async (req, res) => {
  try {
    const communityId = req.user.communityId;
    const userId = req.user.id;

    const meetings = await prisma.meeting.findMany({
      where: { communityId },
      orderBy: { scheduledAt: "asc" },
      include: {
        rsvps: {
          select: { userId: true, response: true },
        },
      },
    });

    const data = meetings.map((m) => {
      const rsvpCounts = { GOING: 0, NOT_GOING: 0, MAYBE: 0 };
      let myRsvp = null;
      for (const r of m.rsvps) {
        if (rsvpCounts[r.response] !== undefined) rsvpCounts[r.response]++;
        if (userId && r.userId === userId) myRsvp = r.response;
      }
      return {
        id: m.id,
        title: m.title,
        description: m.description,
        location: m.location,
        agenda: m.agenda,
        scheduledAt: m.scheduledAt,
        communityId: m.communityId,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
        rsvpCounts,
        myRsvp,
      };
    });

    res.json({ meetings: data });
  } catch (error) {
    console.error("Error fetching meetings:", error);
    res.status(500).json({ error: "Failed to fetch meetings" });
  }
});

router.post(
  "/meetings/:id/rsvp",
  checkFeature("MEETING_ALIGNMENT"),
  async (req, res) => {
    try {
      const { id } = req.params;
      const { response, userId } = req.body;
      const resolvedUserId = req.user.id;

      const validResponses = ["GOING", "NOT_GOING", "MAYBE"];
      if (!response || !validResponses.includes(response)) {
        return res
          .status(400)
          .json({ error: "response must be GOING, NOT_GOING, or MAYBE" });
      }

      const meeting = await prisma.meeting.findFirst({
        where: { id, communityId: req.user.communityId },
        select: { id: true },
      });
      if (!meeting) {
        return res.status(404).json({ error: "Meeting not found" });
      }

      const rsvp = await prisma.meetingRsvp.upsert({
        where: { meetingId_userId: { meetingId: id, userId: resolvedUserId } },
        update: { response },
        create: { meetingId: id, userId: resolvedUserId, response },
      });

      res.json({ success: true, data: rsvp });
    } catch (error) {
      console.error("Error saving RSVP:", error);
      res.status(500).json({ error: "Failed to save RSVP" });
    }
  },
);

router.get("/home-planner", checkFeature("HOME_PLANNER"), async (req, res) => {
  try {
    const communityId = req.user.communityId;
    const resolvedUserId = req.user.id;

    const tasks = await prisma.homePlannerTask.findMany({
      where: { communityId, userId: resolvedUserId },
      orderBy: { scheduledDate: "asc" },
    });

    res.json({ tasks: tasks.map((t) => ({ ...t, taskType: t.type })) });
  } catch (error) {
    console.error("Error fetching home planner tasks:", error);
    res.status(500).json({ error: "Failed to fetch tasks" });
  }
});

const VALID_TASK_TYPES = [
  "MAINTENANCE",
  "CONTRACTOR",
  "SERVICE",
  "CLEANING",
  "OTHER",
];
const VALID_TASK_STATUSES = ["PENDING", "IN_PROGRESS", "DONE", "CANCELLED"];

// ─── POST /home-planner ──────────────────────────────────────
router.post("/home-planner", checkFeature("HOME_PLANNER"), async (req, res) => {
  try {
    const { title, description, taskType, scheduledDate } = req.body;
    const communityId = req.user.communityId;
    const resolvedUserId = req.user.id;

    if (!title?.trim()) {
      return res.status(400).json({ error: "title is required" });
    }

    const normalizedType =
      taskType !== undefined && taskType !== null && String(taskType).trim() !== ""
        ? String(taskType).trim().toUpperCase()
        : "OTHER";
    if (!VALID_TASK_TYPES.includes(normalizedType)) {
      return res.status(400).json({
        error: `Invalid taskType. Must be one of: ${VALID_TASK_TYPES.join(", ")}`,
      });
    }

    let parsedDate = null;
    if (scheduledDate) {
      parsedDate = new Date(scheduledDate);
      if (isNaN(parsedDate.getTime())) {
        return res.status(400).json({ error: "Invalid scheduledDate" });
      }
    }

    const task = await prisma.homePlannerTask.create({
      data: {
        communityId,
        userId: resolvedUserId,
        title: title.trim(),
        description: description?.trim() || null,
        type: normalizedType,
        scheduledDate: parsedDate,
      },
    });

    res
      .status(201)
      .json({ success: true, data: { ...task, taskType: task.type } });
  } catch (error) {
    console.error("Error creating home planner task:", error);
    res.status(500).json({ error: "Failed to create task" });
  }
});

// ─── PATCH /home-planner/:id ─────────────────────────────────
router.patch(
  "/home-planner/:id",
  checkFeature("HOME_PLANNER"),
  async (req, res) => {
    try {
      const { id } = req.params;
      const { title, description, taskType, scheduledDate, status } = req.body;

      // Ensure the task belongs to the requesting user
      const existing = await prisma.homePlannerTask.findUnique({
        where: { id },
      });
      if (!existing) {
        return res.status(404).json({ error: "Task not found" });
      }
      if (existing.userId !== req.user.id && req.user.role !== "ADMIN") {
        return res.status(403).json({ error: "Forbidden" });
      }

      const data = {};
      if (title !== undefined) data.title = title.trim();
      if (description !== undefined)
        data.description = description?.trim() || null;
      if (taskType !== undefined) {
        const normalizedType = String(taskType).trim().toUpperCase();
        if (!VALID_TASK_TYPES.includes(normalizedType)) {
          return res.status(400).json({
            error: `Invalid taskType. Must be one of: ${VALID_TASK_TYPES.join(", ")}`,
          });
        }
        data.type = normalizedType;
      }
      if (scheduledDate !== undefined) {
        if (scheduledDate) {
          const parsedDate = new Date(scheduledDate);
          if (isNaN(parsedDate.getTime())) {
            return res.status(400).json({ error: "Invalid scheduledDate" });
          }
          data.scheduledDate = parsedDate;
        } else {
          data.scheduledDate = null;
        }
      }
      if (status !== undefined) {
        const normalizedStatus = String(status).trim().toUpperCase();
        if (!VALID_TASK_STATUSES.includes(normalizedStatus)) {
          return res.status(400).json({
            error: `Invalid status. Must be one of: ${VALID_TASK_STATUSES.join(", ")}`,
          });
        }
        data.status = normalizedStatus;
      }

      const task = await prisma.homePlannerTask.update({ where: { id }, data });
      res.json({ success: true, data: { ...task, taskType: task.type } });
    } catch (error) {
      console.error("Error updating home planner task:", error);
      res.status(500).json({ error: "Failed to update task" });
    }
  },
);

// ─── DELETE /home-planner/:id ────────────────────────────────
router.delete(
  "/home-planner/:id",
  checkFeature("HOME_PLANNER"),
  async (req, res) => {
    try {
      const { id } = req.params;
      const existing = await prisma.homePlannerTask.findUnique({
        where: { id },
      });
      if (!existing) {
        return res.status(404).json({ error: "Task not found" });
      }
      if (existing.userId !== req.user.id && req.user.role !== "ADMIN") {
        return res.status(403).json({ error: "Forbidden" });
      }
      await prisma.homePlannerTask.delete({ where: { id } });
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting home planner task:", error);
      res.status(500).json({ error: "Failed to delete task" });
    }
  },
);

// ── Parking ────────────────────────────────────────────────────

// GET /resident/parking — available spots (simple alias)
router.get("/parking", checkFeature("RENT_A_PARKING"), async (req, res) => {
  try {
    const communityId = req.user.communityId;

    const spots = await prisma.parkingSpot.findMany({
      where: { communityId, isAvailable: true },
      orderBy: { spotNumber: "asc" },
    });
    res.json({ spots });
  } catch (error) {
    console.error("Error fetching parking:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});

// GET /resident/parking/spots
router.get(
  "/parking/spots",
  checkFeature("RENT_A_PARKING"),
  async (req, res) => {
    try {
      const communityId = req.user.communityId;

      const spots = await prisma.parkingSpot.findMany({
        where: { communityId },
        orderBy: { spotNumber: "asc" },
      });
      res.json({ spots });
    } catch (error) {
      console.error("Error fetching parking spots:", error);
      res.status(500).json({ error: "Internal Server Error" });
    }
  },
);

// GET /resident/parking/bookings
router.get(
  "/parking/bookings",
  checkFeature("RENT_A_PARKING"),
  async (req, res) => {
    try {
      const communityId = req.user.communityId;
      const userId = req.user.id;

      const bookings = await prisma.parkingBooking.findMany({
        where: { communityId, userId },
        include: {
          spot: {
            select: {
              spotNumber: true,
              spotType: true,
              floor: true,
              block: true,
            },
          },
        },
        orderBy: { createdAt: "desc" },
      });
      res.json({ bookings });
    } catch (error) {
      console.error("Error fetching parking bookings:", error);
      res.status(500).json({ error: "Internal Server Error" });
    }
  },
);

// POST /resident/parking/bookings
router.post(
  "/parking/bookings",
  checkFeature("RENT_A_PARKING"),
  async (req, res) => {
    try {
      const { spotId, fromDate, toDate } = req.body;
      const userId = req.user.id;
      const communityId = req.user.communityId;
      if (!spotId || !fromDate || !toDate) {
        return res.status(400).json({
          error: "spotId, fromDate, toDate are required",
        });
      }

      const parsedFrom = new Date(fromDate);
      const parsedTo = new Date(toDate);
      if (
        Number.isNaN(parsedFrom.getTime()) ||
        Number.isNaN(parsedTo.getTime()) ||
        parsedTo <= parsedFrom
      ) {
        return res.status(400).json({
          error: "Invalid date range: toDate must be after fromDate",
        });
      }
      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);
      if (parsedFrom < startOfToday) {
        return res.status(400).json({
          error: "fromDate cannot be in the past",
        });
      }

      const booking = await prisma.$transaction(async (tx) => {
        // Atomic conditional claim prevents concurrent double-booking (TOCTOU)
        const claimed = await tx.parkingSpot.updateMany({
          where: { id: spotId, communityId, isAvailable: true },
          data: { isAvailable: false },
        });
        if (claimed.count !== 1) {
          return null;
        }

        return tx.parkingBooking.create({
          data: {
            spotId,
            userId,
            communityId,
            fromDate: parsedFrom,
            toDate: parsedTo,
            status: "ACTIVE",
          },
          include: {
            spot: { select: { spotNumber: true, spotType: true } },
          },
        });
      });

      if (!booking) {
        return res
          .status(409)
          .json({ error: "Parking spot not found or unavailable" });
      }

      res.status(201).json({ booking });
    } catch (error) {
      console.error("Error booking parking spot:", error);
      res.status(500).json({ error: "Internal Server Error" });
    }
  },
);

// PATCH /resident/parking/bookings/:id/cancel
router.patch(
  "/parking/bookings/:id/cancel",
  checkFeature("RENT_A_PARKING"),
  async (req, res) => {
    try {
      const { id } = req.params;
      const communityId = req.user.communityId;

      const result = await prisma.$transaction(async (tx) => {
        const booking = await tx.parkingBooking.findFirst({
          where: { id, communityId },
        });
        if (!booking) return { status: 404, error: "Parking booking not found" };
        if (booking.userId !== req.user.id)
          return { status: 403, error: "Forbidden" };

        const updatedCount = await tx.parkingBooking.updateMany({
          where: { id, communityId, userId: req.user.id, status: "ACTIVE" },
          data: { status: "CANCELLED" },
        });
        if (updatedCount.count !== 1) {
          return { status: 409, error: "Booking is already cancelled" };
        }

        const updated = await tx.parkingBooking.findUnique({ where: { id } });

        await tx.parkingSpot.update({
          where: { id: booking.spotId },
          data: { isAvailable: true },
        });

        return { status: 200, booking: updated };
      });

      if (result.error) {
        return res.status(result.status).json({ error: result.error });
      }

      res.json({ booking: result.booking });
    } catch (error) {
      console.error("Error cancelling parking booking:", error);
      res.status(500).json({ error: "Internal Server Error" });
    }
  },
);

// ── Overstay (resident view of their visitors) ─────────────────
router.get(
  "/overstay-limits",
  checkFeature("VISITOR_MANAGEMENT"),
  async (req, res) => {
    try {
      const community = await prisma.community.findUnique({
        where: { id: req.user.communityId },
        select: { overstayLimits: true },
      });
      res.json({ overstayLimits: community?.overstayLimits || {} });
    } catch (error) {
      console.error("Error fetching overstay limits:", error);
      res.status(500).json({ error: "Internal Server Error" });
    }
  },
);

router.get(
  "/overstay",
  checkFeature("OVERSTAY_ALERT"),
  async (req, res) => {
    try {
      const communityId = req.user.communityId;

      const community = await prisma.community.findUnique({
        where: { id: communityId },
        select: { overstayLimits: true },
      });

      const limits = {
        DELIVERY: 10,
        GUEST: 240,
        STAFF: 600,
        CAB_AUTO: 15,
        OTHER: 120,
        ...(community?.overstayLimits || {}),
      };

      const activeVisitors = await prisma.visitor.findMany({
        where: {
          communityId,
          userId: req.user.id,
          checkInAt: { not: null },
          checkOutAt: null,
        },
        orderBy: { checkInAt: "asc" },
      });

      const now = Date.now();
      const visitors = activeVisitors.filter((v) => {
        const limitMinutes = limits[v.visitorType] ?? limits.OTHER ?? 120;
        const elapsedMinutes = (now - new Date(v.checkInAt).getTime()) / 60000;
        return elapsedMinutes >= limitMinutes;
      });

      res.json({ visitors });
    } catch (error) {
      console.error("Error fetching overstay:", error);
      res.status(500).json({ error: "Internal Server Error" });
    }
  },
);

export default router;
