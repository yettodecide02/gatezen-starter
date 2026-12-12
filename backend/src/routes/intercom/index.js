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
      orderBy: { onDuty: "desc" },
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

export default router;
