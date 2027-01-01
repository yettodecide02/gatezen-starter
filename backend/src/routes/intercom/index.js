import express from "express";
import prisma from "../../../lib/prisma.js";
import { authMiddleware } from "../../middleware/auth.js";
import { checkFeature } from "../../middleware/checkFeature.js";
import { sendPushNotification } from "../../../lib/notifications.js";

const router = express.Router();

router.use(authMiddleware);
router.use(checkFeature("E_INTERCOM"));

// GET /intercom/gatekeeper?communityId={id}
// Returns the on-duty gatekeeper for the given community.
router.get("/gatekeeper", async (req, res) => {
  const { communityId } = req.query;

  if (!communityId) {
    return res.status(400).json({ error: "communityId is required" });
  }

  // Only allow users to look up gatekeepers in their own community
  if (communityId !== req.user.communityId) {
    return res.status(403).json({ error: "Forbidden" });
  }

  try {
    const gatekeeper = await prisma.user.findFirst({
      where: {
        communityId,
        role: "GATEKEEPER",
        status: "APPROVED",
      },
      select: {
        id: true,
        name: true,
        role: true,
      },
    });

    if (!gatekeeper) {
      return res.status(404).json({ error: "No on-duty gatekeeper found" });
    }

    res.json({ gatekeeper });
  } catch (error) {
    console.error("Error fetching on-duty gatekeeper:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});

// POST /intercom/notify
// Sends a push notification to the call receiver so they get an alert
// when their app is in the background or killed.
router.post("/notify", async (req, res) => {
  const { receiverId, callerName, callId, callType, callerUnit, callerBlock } =
    req.body;
  // Always use the authenticated user as the caller — never trust callerId or callerName from the body
  const callerId = req.user.id;
  const verifiedCallerName = req.user.name || "Resident";

  if (!receiverId || !callId) {
    return res
      .status(400)
      .json({ error: "receiverId and callId are required" });
  }

  try {
    const receiver = await prisma.user.findUnique({
      where: { id: receiverId },
      select: { pushToken: true, communityId: true },
    });

    // Prevent cross-community push notifications
    if (
      receiver?.communityId &&
      receiver.communityId !== req.user.communityId
    ) {
      return res.status(403).json({ error: "Forbidden" });
    }

    // Record initiated call in call history (non-blocking if DB write fails)
    prisma.callLog
      .upsert({
        where: { callId },
        create: {
          callId,
          callType: callType ?? "R2G",
          callerId,
          receiverId,
          communityId: req.user.communityId,
          status: "INITIATED",
        },
        update: {},
      })
      .catch((err) => {
        // Ignore P2002 when /history already inserted this callId concurrently
        if (err?.code !== "P2002") {
          console.warn("Failed to log initiated call:", err);
        }
      });

    if (!receiver?.pushToken) {
      return res.json({ success: false, reason: "No push token registered" });
    }

    const location = [
      callerBlock ? `Block ${callerBlock}` : null,
      callerUnit ? `Unit ${callerUnit}` : null,
    ]
      .filter(Boolean)
      .join(" · ");

    await sendPushNotification(
      receiver.pushToken,
      "Incoming Intercom Call",
      location ? `${verifiedCallerName} (${location})` : verifiedCallerName,
      {
        type: "INTERCOM_CALL",
        callId,
        callType: callType ?? "R2G",
        callerId: callerId ?? "",
        callerName: verifiedCallerName,
        callerUnit: callerUnit ?? "",
        callerBlock: callerBlock ?? "",
        sentAt: String(Date.now()),
      },
    );

    res.json({ success: true });
  } catch (error) {
    console.error("Error sending intercom push notification:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});

// POST /intercom/notify-cancel
// Push a "call cancelled" notification to the receiver so they can clear
// the incoming-call notification from their tray when the app is backgrounded.
router.post("/notify-cancel", async (req, res) => {
  const { receiverId, callId, callerName } = req.body;
  const callerId = req.user.id;

  if (!receiverId || !callId) {
    return res
      .status(400)
      .json({ error: "receiverId and callId are required" });
  }

  try {
    const receiver = await prisma.user.findUnique({
      where: { id: receiverId },
      select: { pushToken: true, communityId: true },
    });

    if (
      receiver?.communityId &&
      receiver.communityId !== req.user.communityId
    ) {
      return res.status(403).json({ error: "Forbidden" });
    }

    // Mark initiated call as MISSED when caller cancels before answer
    prisma.callLog
      .updateMany({
        where: { callId, callerId, status: "INITIATED" },
        data: { status: "MISSED", endedAt: new Date() },
      })
      .catch((err) => console.warn("Failed to mark cancelled call missed:", err));

    if (!receiver?.pushToken) {
      return res.json({ success: false, reason: "No push token registered" });
    }

    const verifiedCallerName = req.user.name || callerName || "Someone";

    await sendPushNotification(
      receiver.pushToken,
      "Missed Call",
      `${verifiedCallerName} cancelled the call`,
      {
        type: "INTERCOM_CALL_CANCELLED",
        callId,
        callerId,
        sentAt: String(Date.now()),
      },
    );

    res.json({ success: true });
  } catch (error) {
    console.error("Error sending cancel notification:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});

const VALID_CALL_STATUSES = new Set([
  "INITIATED",
  "ACCEPTED",
  "REJECTED",
  "MISSED",
  "ENDED",
  "BUSY",
]);
const TERMINAL_CALL_STATUSES = new Set(["REJECTED", "MISSED", "ENDED", "BUSY"]);

// POST /intercom/history
// Records or updates a call lifecycle event (INITIATED, ACCEPTED, REJECTED, MISSED, ENDED, BUSY).
router.post("/history", async (req, res) => {
  const { callId, callType, callerId, receiverId, status, durationSec } =
    req.body;

  if (!callId || !status || !VALID_CALL_STATUSES.has(status)) {
    return res
      .status(400)
      .json({ error: "Valid callId and status are required" });
  }

  try {
    const applyUpdate = async (record) => {
      if (
        record.callerId !== req.user.id &&
        record.receiverId !== req.user.id
      ) {
        return { forbidden: true };
      }

      // Never revert a terminal status back to INITIATED or ACCEPTED
      if (
        TERMINAL_CALL_STATUSES.has(record.status) &&
        !TERMINAL_CALL_STATUSES.has(status)
      ) {
        return { call: record };
      }

      // If already ENDED, don't overwrite with MISSED/REJECTED
      if (record.status === "ENDED" && status !== "ENDED") {
        return { call: record };
      }

      const now = new Date();
      const updateData = { status };

      if (status === "ACCEPTED" && !record.answeredAt) {
        updateData.answeredAt = now;
      }

      if (TERMINAL_CALL_STATUSES.has(status)) {
        updateData.endedAt = record.endedAt ?? now;
      }

      if (status === "ENDED") {
        const parsedDur = Number.isFinite(Number(durationSec))
          ? Math.max(0, Math.round(Number(durationSec)))
          : 0;
        const computedDur = record.answeredAt
          ? Math.max(
              0,
              Math.round((now.getTime() - record.answeredAt.getTime()) / 1000),
            )
          : 0;
        updateData.durationSec = Math.max(
          record.durationSec || 0,
          parsedDur,
          computedDur,
        );
      }

      const updated = await prisma.callLog.update({
        where: { callId },
        data: updateData,
      });
      return { call: updated };
    };

    const existing = await prisma.callLog.findUnique({ where: { callId } });

    if (existing) {
      const result = await applyUpdate(existing);
      if (result.forbidden) {
        return res.status(403).json({ error: "Forbidden" });
      }
      return res.json({ call: result.call });
    }

    if (!callerId || !receiverId) {
      return res
        .status(400)
        .json({ error: "callerId and receiverId are required for new call log" });
    }
    if (callerId !== req.user.id && receiverId !== req.user.id) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const otherUserId = callerId === req.user.id ? receiverId : callerId;
    const otherUser = await prisma.user.findUnique({
      where: { id: otherUserId },
      select: { communityId: true },
    });
    if (!otherUser || otherUser.communityId !== req.user.communityId) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const now = new Date();
    try {
      const created = await prisma.callLog.create({
        data: {
          callId,
          callType: callType ?? "R2G",
          callerId,
          receiverId,
          communityId: req.user.communityId,
          status,
          answeredAt: status === "ACCEPTED" || status === "ENDED" ? now : null,
          endedAt: TERMINAL_CALL_STATUSES.has(status) ? now : null,
          durationSec:
            status === "ENDED" && Number.isFinite(Number(durationSec))
              ? Math.max(0, Math.round(Number(durationSec)))
              : 0,
        },
      });
      res.json({ call: created });
    } catch (createError) {
      if (createError?.code !== "P2002") {
        throw createError;
      }
      // Concurrent insert (e.g. from /notify or another /history call) — update the existing row
      const raced = await prisma.callLog.findUnique({ where: { callId } });
      if (!raced) {
        throw createError;
      }
      const result = await applyUpdate(raced);
      if (result.forbidden) {
        return res.status(403).json({ error: "Forbidden" });
      }
      res.json({ call: result.call });
    }
  } catch (error) {
    console.error("Error recording call history:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});

// GET /intercom/history?filter=all|missed|incoming|outgoing&limit=50
// Returns the authenticated user's call history in their community.
router.get("/history", async (req, res) => {
  const userId = req.user.id;
  const communityId = req.user.communityId;
  const filter = String(req.query.filter || "all").toLowerCase();
  const rawLimit = Number(req.query.limit || 50);
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(rawLimit, 1), 100)
    : 50;

  let where = {
    communityId,
    OR: [{ callerId: userId }, { receiverId: userId }],
  };

  if (filter === "outgoing") {
    where = { communityId, callerId: userId };
  } else if (filter === "incoming") {
    where = { communityId, receiverId: userId };
  } else if (filter === "missed") {
    where = {
      communityId,
      receiverId: userId,
      status: { in: ["MISSED", "INITIATED", "BUSY"] },
    };
  }

  try {
    const logs = await prisma.callLog.findMany({
      where,
      orderBy: { startedAt: "desc" },
      take: limit,
      include: {
        caller: {
          select: {
            id: true,
            name: true,
            role: true,
            unit: { select: { number: true, block: { select: { name: true } } } },
          },
        },
        receiver: {
          select: {
            id: true,
            name: true,
            role: true,
            unit: { select: { number: true, block: { select: { name: true } } } },
          },
        },
      },
    });

    const calls = logs.map((log) => {
      const isOutgoing = log.callerId === userId;
      const peer = isOutgoing ? log.receiver : log.caller;
      return {
        id: log.id,
        callId: log.callId,
        callType: log.callType,
        direction: isOutgoing ? "outgoing" : "incoming",
        status: log.status,
        durationSec: log.durationSec,
        startedAt: log.startedAt,
        answeredAt: log.answeredAt,
        endedAt: log.endedAt,
        peer: {
          id: peer.id,
          name: peer.name,
          role: peer.role,
          unitNumber: peer.unit?.number ?? null,
          blockName: peer.unit?.block?.name ?? null,
        },
      };
    });

    res.json({ calls });
  } catch (error) {
    console.error("Error fetching call history:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});

export default router;
