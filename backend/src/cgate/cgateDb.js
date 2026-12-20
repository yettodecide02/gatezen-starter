import { PrismaClient } from "@prisma/client";

const globalForCGate = globalThis;

const cgatePrisma =
  globalForCGate.__cgatePrisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") {
  globalForCGate.__cgatePrisma = cgatePrisma;
}

export default cgatePrisma;
