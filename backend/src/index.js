import "dotenv/config";

import express from "express";
import cors from "cors";

import authRoutes from "./routes/auth/index.js";
import adminRoutes from "./routes/admin/index.js";
import residentRoutes from "./routes/resident/index.js";
import gatekeeperRoutes from "./routes/gatekeeper/index.js";
import intercomRoutes from "./routes/intercom/index.js";
import notificationsRoutes from "./routes/notifications/index.js";
import cronRoutes from "./routes/cron/index.js";
import superAdminRoutes from "./routes/superadmin/index.js";
import emergencyRoutes from "./routes/emergency/index.js";
import cgateRoutes from "./routes/cgate/index.js";

import { limiter } from "./middleware/auth.js";

const app = express();

app.use(
  cors({
    allowedHeaders: ["Authorization", "Content-Type", "x-setup-secret", "x-cron-secret"],
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  }),
);
app.use(express.json({ limit: "15mb" }));
app.use(express.urlencoded({ extended: true, limit: "15mb" }));
app.use(limiter);

app.set("trust proxy", 1);

// Structured stdout request logging (serverless-safe, no local FS writes or external HTTP lookups)
app.use((req, res, next) => {
  const start = Date.now();

  res.on("finish", () => {
    const rawIp =
      req.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
      req.socket.remoteAddress ||
      req.ip;
    const ip = rawIp?.includes("::ffff:") ? rawIp.split(":").pop() : rawIp;
    const userAgent = req.headers["user-agent"] || "Unknown";

    console.log(
      `[${new Date().toISOString()}] ${req.method} ${req.url} | ${res.statusCode} | ${Date.now() - start}ms | IP: ${ip} | UA: ${userAgent}`,
    );
  });

  next();
});

app.options("*", cors());

app.get("/", (req, res) => {
  res.send("Welcome to the GateZen backend!");
});

app.use("/auth", authRoutes);
app.use("/admin", adminRoutes);
app.use("/resident", residentRoutes);
app.use("/gatekeeper", gatekeeperRoutes);
app.use("/intercom", intercomRoutes);
app.use("/notifications", notificationsRoutes);
app.use("/cron", cronRoutes);
app.use("/superadmin", superAdminRoutes);
app.use("/emergency", emergencyRoutes);
app.use("/cgate", cgateRoutes);

// 404 Fallback JSON handler
app.use((req, res) => {
  res.status(404).json({ error: "Route not found", path: req.originalUrl });
});

// Global error handler
app.use((err, req, res, next) => {
  console.error(
    `[${new Date().toISOString()}] Unhandled error on ${req.method} ${req.url}:`,
    err,
  );
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Internal server error" });
});

export default app;

if (process.env.VERCEL !== "1") {
  const port = process.env.PORT || 5000;
  app.listen(port, "0.0.0.0", () => {
    console.log(`GateZen backend running on port ${port}`);
  });
}
