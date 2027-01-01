import crypto from "crypto";
import express from "express";
import jwt from "jsonwebtoken";
import nodemailer from "nodemailer";
import prisma from "../../../lib/prisma.js";
import { sendBulkPushNotifications } from "../../../lib/notifications.js";
import { hashPassword, verifyPassword } from "../../../lib/passwords.js";
import { authMiddleware } from "../../middleware/auth.js";

const router = express.Router();

const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: {
    user: process.env.EMAIL_ID,
    pass: process.env.EMAIL_PASSWORD,
  },
});

const otps = new Map(); // email -> { code: string, expiresAt: number, attempts: number }
const deleteOtps = new Map(); // email -> { code: string, expiresAt: number, attempts: number }
const OTP_EXPIRY_MS = 5 * 60 * 1000; // 5 minutes
const resetTokens = new Map(); // token -> { email: string, expiresAt: number }
const RESET_TOKEN_EXPIRY_MS = 15 * 60 * 1000; // 15 minutes

router.post("/login", async (req, res) => {
  const email = req.body.email?.trim().toLowerCase();
  const { password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: "Email and password are required" });
  }

  try {
    const normalizedEmail = email.trim().toLowerCase();
    const user = await prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: {
        id: true,
        name: true,
        email: true,
        password: true,
        role: true,
        status: true,
        communityId: true,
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
    });

    if (!user || !verifyPassword(password, user.password)) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    if (user.status === "REJECTED") {
      return res.status(403).json({ error: "Account has been rejected" });
    }

    const community = await prisma.community.findUnique({
      where: { id: user.communityId },
      select: {
        id: true,
        name: true,
        plan: { select: { id: true, name: true, features: true } },
      },
    });

    const jwttoken = jwt.sign(
      { userId: user.id, id: user.id, role: user.role, communityId: user.communityId },
      process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );

    const { password: _pw, ...safeUser } = user;
    const data = {
      ...safeUser,
      communityName: community?.name,
      unitNumber: user.unit?.number,
      blockName: user.unit?.block?.name,
      enabledFeatures: community?.plan?.features ?? [],
      plan: community?.plan
        ? { id: community.plan.id, name: community.plan.name }
        : null,
    };

    return res.status(200).json({ user: data, jwttoken });
  } catch (e) {
    console.error("Error logging in:", e);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/community-signup", async (req, res) => {
  console.log("Community signup request received:", {
    ...req.body,
    password: "[HIDDEN]",
  });

  const { name, password, communityName, address } = req.body;
  const email = req.body.email?.trim().toLowerCase();

  // Validate required fields
  if (!name || !email || !password || !communityName) {
    console.log("Missing required fields:", {
      name: !!name,
      email: !!email,
      password: !!password,
      communityName: !!communityName,
    });
    return res
      .status(400)
      .json({ error: "All required fields must be filled" });
  }

  try {
    const existingAdmin = await prisma.user.findUnique({
      where: { email },
    });
    const existingCommunity = await prisma.community.findUnique({
      where: { name: communityName },
    });
    if (existingAdmin) {
      return res.status(400).json({ error: "Admin with this email exists" });
    }
    if (existingCommunity) {
      return res.status(400).json({ error: "Community with this name exists" });
    }

    const hashedPassword = hashPassword(password);

    const { community, admin } = await prisma.$transaction(async (tx) => {
      const newCommunity = await tx.community.create({
        data: { name: communityName, address },
      });
      const newAdmin = await tx.user.create({
        data: {
          name,
          email,
          password: hashedPassword,
          role: "ADMIN",
          status: "APPROVED",
          communityId: newCommunity.id,
        },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          status: true,
          communityId: true,
        },
      });
      return { community: newCommunity, admin: newAdmin };
    });

    const jwttoken = jwt.sign(
      { userId: admin.id, id: admin.id, role: admin.role, communityId: admin.communityId },
      process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );
    return res.status(201).json({ user: admin, jwttoken });
  } catch (e) {
    console.error("Error during community signup:", e);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/signup", async (req, res) => {
  const name = req.body.name?.trim();
  const email = req.body.email?.trim().toLowerCase();
  const { password, communityId, blockId, unitId } = req.body;

  try {
    if (!name || !email || !password) {
      return res.status(400).json({
        error: "Name, email, and password are required.",
      });
    }
    if (!communityId) {
      return res.status(400).json({
        error: "Community selection is required.",
      });
    }

    const community = await prisma.community.findUnique({
      where: { id: communityId },
    });

    if (!community) {
      return res.status(400).json({
        error: "Selected community not found. Please select a valid community.",
      });
    }

    // Validate block and unit if provided
    if (blockId) {
      const block = await prisma.block.findFirst({
        where: {
          id: blockId,
          communityId: communityId,
        },
      });

      if (!block) {
        return res.status(400).json({
          error: "Selected block not found in this community.",
        });
      }
    }

    const hashedPassword = hashPassword(password);

    const user = await prisma.$transaction(async (tx) => {
      if (unitId) {
        const unit = await tx.unit.findFirst({
          where: {
            id: unitId,
            communityId: communityId,
            ...(blockId && { blockId: blockId }),
          },
          select: { id: true, maxResidents: true },
        });

        if (!unit) {
          const err = new Error("Selected unit not found in this community/block.");
          err.statusCode = 404;
          throw err;
        }

        const activeUsers = await tx.user.count({
          where: {
            unitId: unitId,
            role: "RESIDENT",
            status: { not: "REJECTED" },
            residentStatus: { not: "INACTIVE" },
          },
        });

        if (activeUsers >= unit.maxResidents) {
          const err = new Error("The maximum limit of users for this unit is reached");
          err.statusCode = 409;
          throw err;
        }
      }

      return await tx.user.create({
        data: {
          name,
          email,
          password: hashedPassword,
          role: "RESIDENT",
          status: "PENDING",
          communityId: community.id,
          unitId: unitId,
          residentStatus: "PENDING",
        },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          status: true,
          communityId: true,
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
      });
    });

    const jwttoken = jwt.sign(
      { userId: user.id, id: user.id, role: user.role, communityId: user.communityId },
      process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );

    // Push notification to all admins of the community
    const admins = await prisma.user.findMany({
      where: {
        communityId: community.id,
        role: "ADMIN",
        pushToken: { not: null },
      },
      select: { pushToken: true },
    });
    await sendBulkPushNotifications(
      admins.map((a) => a.pushToken),
      "👤 New Registration",
      `${name} has registered and is pending approval`,
      { type: "NEW_USER", userId: user.id },
    );

    const data = { ...user, communityName: community.name };

    return res.status(201).json({ user: data, jwttoken });
  } catch (e) {
    if (e?.statusCode) {
      return res.status(e.statusCode).json({ error: e.message });
    }
    if (e?.code === "P2002") {
      return res.status(409).json({ error: "An account with this email already exists." });
    }
    console.error("Error signing up:", e);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/existing-user", async (req, res) => {
  const { email } = req.query;
  try {
    const existingUser = await prisma.user.findUnique({
      where: { email },
      select: { id: true },
    });

    if (existingUser) {
      return res.status(200).json({ exists: true });
    }
    return res.status(200).json({ exists: false });
  } catch (e) {
    return res.status(200).json({ exists: false });
  }
});

router.get("/me", authMiddleware, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        status: true,
        communityId: true,
        unitId: true,
        phone: true,
        unit: {
          select: {
            number: true,
            block: { select: { name: true } },
          },
        },
        community: {
          select: {
            id: true,
            name: true,
            plan: { select: { id: true, name: true, features: true } },
          },
        },
      },
    });
    if (!user) return res.status(404).json({ error: "User not found" });

    const { unit, community, ...safeUser } = user;
    return res.status(200).json({
      success: true,
      data: {
        ...safeUser,
        communityName: community?.name,
        unitNumber: unit?.number,
        blockName: unit?.block?.name,
        enabledFeatures: community?.plan?.features ?? [],
        plan: community?.plan
          ? { id: community.plan.id, name: community.plan.name }
          : null,
      },
    });
  } catch (e) {
    console.error("Error fetching current user:", e);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/oauth-login", async (req, res) => {
  const { accessToken } = req.body;
  if (!accessToken || typeof accessToken !== "string") {
    return res.status(400).json({ error: "Supabase access token is required" });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey =
    process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !supabaseKey) {
    console.error("SUPABASE_URL or SUPABASE_ANON_KEY not configured");
    return res.status(500).json({ error: "OAuth verification not configured" });
  }

  try {
    const supaRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        apikey: supabaseKey,
      },
    });
    if (!supaRes.ok) {
      return res.status(401).json({ error: "Invalid or expired OAuth token" });
    }
    const supaUser = await supaRes.json();
    const email = supaUser?.email;
    if (!email) {
      return res.status(401).json({ error: "OAuth user email not found" });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const user = await prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        status: true,
        communityId: true,
        unit: {
          select: {
            number: true,
            block: { select: { name: true } },
          },
        },
      },
    });

    if (!user) {
      return res.status(200).json({ exists: false });
    }

    if (user.status === "REJECTED") {
      return res.status(403).json({
        error: "Your account registration has been rejected by the admin.",
      });
    }

    const community = user.communityId
      ? await prisma.community.findUnique({
          where: { id: user.communityId },
          select: {
            id: true,
            name: true,
            plan: { select: { id: true, name: true, features: true } },
          },
        })
      : null;

    const jwttoken = jwt.sign(
      { userId: user.id, id: user.id, role: user.role, communityId: user.communityId },
      process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );

    const data = {
      ...user,
      communityName: community?.name,
      unitNumber: user.unit?.number,
      blockName: user.unit?.block?.name,
      enabledFeatures: community?.plan?.features ?? [],
      plan: community?.plan
        ? { id: community.plan.id, name: community.plan.name }
        : null,
    };

    return res.status(200).json({ exists: true, user: data, jwttoken });
  } catch (e) {
    console.error("Error in OAuth login:", e);
    return res.status(500).json({ error: "Internal server error" });
  }
});

function safeOtpCompare(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(provided.trim());
  const b = Buffer.from(expected.trim());
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

router.post("/send-otp", async (req, res) => {
  const email = req.body.email?.trim().toLowerCase();
  const { operation } = req.body;
  if (!email || !operation) {
    return res.status(400).json({ success: false, message: "Email and operation are required" });
  }

  // Basic per-email cooldown (30s) to mitigate OTP flooding
  const existingRecord = otps.get(email);
  if (existingRecord && existingRecord.sentAt && Date.now() - existingRecord.sentAt < 30_000) {
    return res.status(429).json({
      success: false,
      message: "Please wait before requesting another code.",
    });
  }

  // Periodic cleanup of expired entries
  const now = Date.now();
  if (otps.size > 500) {
    for (const [k, v] of otps.entries()) {
      if (now > v.expiresAt) otps.delete(k);
    }
  }

  try {
    if (operation !== "Sign-up") {
      const existingUser = await prisma.user.findUnique({
        where: { email },
        select: { id: true },
      });
      if (!existingUser) {
        // Avoid user enumeration: return generic success without storing OTP or sending mail
        return res.status(200).json({ success: true, message: "If an account exists, an OTP has been sent." });
      }
    }

    const userOtp = crypto.randomInt(100000, 1000000).toString();
    otps.set(email, { code: userOtp, expiresAt: Date.now() + OTP_EXPIRY_MS, attempts: 0, sentAt: Date.now() });

    await transporter.sendMail({
      from: process.env.EMAIL_ID,
      to: email,
      subject:
        operation === "Sign-up"
          ? "Your GateZen email verification code"
          : "Your GateZen password reset code",
      text: "Your OTP code is: " + userOtp,
    });
    return res.status(200).json({ success: true, message: "OTP sent successfully" });
  } catch (error) {
    otps.delete(email);
    console.error("Error sending OTP:", error);
    return res.status(500).json({ success: false, message: "Error sending OTP" });
  }
});

router.post("/check-otp", async (req, res) => {
  const email = req.body.email?.trim().toLowerCase();
  const { otp } = req.body;
  if (!email || !otp) {
    return res.status(400).json({ message: "Email and OTP are required." });
  }
  const record = otps.get(email);
  if (!record) {
    return res
      .status(400)
      .json({ message: "No OTP found. Please request a new code." });
  }
  if (Date.now() > record.expiresAt) {
    otps.delete(email);
    return res
      .status(400)
      .json({ message: "OTP has expired. Please request a new code." });
  }

  record.attempts = (record.attempts || 0) + 1;
  if (record.attempts > 5) {
    otps.delete(email);
    return res.status(429).json({
      message: "Too many failed attempts. Please request a new code.",
    });
  }

  if (safeOtpCompare(String(otp), record.code)) {
    otps.delete(email);
    const resetToken = crypto.randomBytes(32).toString("hex");
    resetTokens.set(resetToken, {
      email,
      expiresAt: Date.now() + RESET_TOKEN_EXPIRY_MS,
    });
    return res.status(200).json({
      message: "OTP verified successfully.",
      success: true,
      resetToken,
    });
  }
  return res.status(400).json({ message: "Invalid OTP." });
});

router.post("/password-reset", async (req, res) => {
  const { password, resetToken } = req.body;
  if (!password || !resetToken) {
    return res
      .status(400)
      .json({ message: "Password and reset token are required." });
  }
  const record = resetTokens.get(resetToken);
  if (!record) {
    return res.status(400).json({ message: "Invalid or expired reset token." });
  }
  if (Date.now() > record.expiresAt) {
    resetTokens.delete(resetToken);
    return res
      .status(400)
      .json({ message: "Reset token has expired. Please start over." });
  }
  const { email } = record;
  resetTokens.delete(resetToken);
  try {
    const hashedPassword = hashPassword(password);
    const result = await prisma.user.update({
      where: { email },
      data: { password: hashedPassword },
    });

    if (!result) {
      return res.status(400).json({ message: "Password reset failed." });
    }

    return res.status(200).json({ message: "Password reset successful." });
  } catch (e) {
    return res.status(500).json({ message: "Internal server error." });
  }
});

// Send OTP for account deletion (unprotected)
router.post("/delete-account/send-otp", async (req, res) => {
  const email = req.body.email?.trim().toLowerCase();
  if (!email) {
    return res.status(400).json({ success: false, message: "Email is required." });
  }

  try {
    const existingUser = await prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true },
    });

    if (!existingUser) {
      return res.status(404).json({
        success: false,
        exists: false,
        message: "Account not present.",
      });
    }

    const userOtp = crypto.randomInt(100000, 1000000).toString();
    deleteOtps.set(email, {
      code: userOtp,
      expiresAt: Date.now() + OTP_EXPIRY_MS,
      attempts: 0,
    });

    await transporter.sendMail({
      from: process.env.EMAIL_ID,
      to: existingUser.email,
      subject: "Your GateZen account deletion verification code",
      text: `Your OTP code to confirm account deletion is: ${userOtp}. This code expires in 5 minutes.`,
    });

    return res.status(200).json({
      success: true,
      exists: true,
      message: "OTP sent successfully.",
    });
  } catch (error) {
    console.error("Error sending account deletion OTP:", error);
    return res.status(500).json({
      success: false,
      message: "Error sending OTP.",
    });
  }
});

// Verify OTP and delete user account (unprotected)
router.post("/delete-account", async (req, res) => {
  const email = req.body.email?.trim().toLowerCase();
  const otp = req.body.otp?.toString().trim();

  if (!email || !otp) {
    return res.status(400).json({
      success: false,
      message: "Email and OTP are required.",
    });
  }

  const record = deleteOtps.get(email);
  if (!record) {
    return res.status(400).json({
      success: false,
      message: "No OTP found. Please request a new code.",
    });
  }

  if (Date.now() > record.expiresAt) {
    deleteOtps.delete(email);
    return res.status(400).json({
      success: false,
      message: "OTP has expired. Please request a new code.",
    });
  }

  record.attempts = (record.attempts || 0) + 1;
  if (record.attempts > 5) {
    deleteOtps.delete(email);
    return res.status(429).json({
      success: false,
      message: "Too many failed attempts. Please request a new code.",
    });
  }

  if (!safeOtpCompare(String(otp), record.code)) {
    return res.status(400).json({
      success: false,
      message: "Invalid OTP.",
    });
  }

  deleteOtps.delete(email);

  try {
    const existingUser = await prisma.user.findUnique({
      where: { email },
      select: { id: true, name: true, email: true },
    });

    if (!existingUser) {
      return res.status(404).json({
        success: false,
        exists: false,
        message: "Account not present.",
      });
    }

    await prisma.$transaction(async (tx) => {
      await tx.booking.deleteMany({ where: { userId: existingUser.id } });
      await tx.user.delete({ where: { id: existingUser.id } });
    });

    try {
      await transporter.sendMail({
        from: process.env.EMAIL_ID,
        to: existingUser.email,
        subject: "Your GateZen account has been deleted",
        text: `Hello ${existingUser.name || "User"},\n\nYour GateZen account associated with ${existingUser.email} has been permanently deleted.\n\nIf you did not request this, please contact support immediately.`,
      });
    } catch (mailErr) {
      console.error("Error sending account deletion confirmation email:", mailErr);
    }

    return res.status(200).json({
      success: true,
      deleted: true,
      message: "Account deleted successfully.",
    });
  } catch (error) {
    console.error("Error deleting user account:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error.",
    });
  }
});

// Get all communities for dropdown selection
router.get("/communities", async (req, res) => {
  try {
    const communities = await prisma.community.findMany({
      select: {
        id: true,
        name: true,
        address: true,
      },
      orderBy: {
        name: "asc",
      },
    });

    res.status(200).json({
      success: true,
      data: communities,
    });
  } catch (error) {
    console.error("Error fetching communities:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch communities",
      error: error.message,
    });
  }
});

// Get blocks for a specific community
router.get("/communities/:communityId/blocks", async (req, res) => {
  const { communityId } = req.params;

  try {
    const blocks = await prisma.block.findMany({
      where: {
        communityId: communityId,
      },
      select: {
        id: true,
        name: true,
        communityId: true,
      },
      orderBy: {
        name: "asc",
      },
    });

    res.status(200).json({
      success: true,
      data: blocks,
    });
  } catch (error) {
    console.error("Error fetching blocks:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch blocks",
      error: error.message,
    });
  }
});

// Get units for a specific block
router.get("/blocks/:blockId/units", async (req, res) => {
  const { blockId } = req.params;

  try {
    const units = await prisma.unit.findMany({
      where: {
        blockId: blockId,
      },
      select: {
        id: true,
        number: true,
        blockId: true,
        communityId: true,
      },
      orderBy: {
        number: "asc",
      },
    });

    res.status(200).json({
      success: true,
      data: units,
    });
  } catch (error) {
    console.error("Error fetching units:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch units",
      error: error.message,
    });
  }
});

// Get units for a specific community (all units across all blocks)
router.get("/communities/:communityId/units", async (req, res) => {
  const { communityId } = req.params;

  try {
    const units = await prisma.unit.findMany({
      where: {
        communityId: communityId,
      },
      select: {
        id: true,
        number: true,
        blockId: true,
        communityId: true,
        block: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: [
        {
          block: {
            name: "asc",
          },
        },
        {
          number: "asc",
        },
      ],
    });

    res.status(200).json({
      success: true,
      data: units,
    });
  } catch (error) {
    console.error("Error fetching units:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch units",
      error: error.message,
    });
  }
});

export default router;
