import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import type { NextFunction, Request, Response } from "express";
import { authRouter, profileRouter, usersRouter } from "./auth/router.js";
import { pool } from "./db.js";
import { incidentsRouter } from "./routes/incidents.js";

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 5000;
app.set("trust proxy", 1);

app.use(
  cors({
    origin: process.env.FRONTEND_URL || "http://127.0.0.1:5173",
    credentials: true,
  }),
);

app.use(express.json());
app.use("/api/auth", authRouter);
app.use("/api/profile", profileRouter);
app.use("/api/users", usersRouter);
app.use("/api/incidents", incidentsRouter);

app.get("/api/health", (_req, res) => {
  res.status(200).json({
    success: true,
    message: "ERCS backend is running",
    timestamp: new Date().toISOString(),
  });
});

app.get("/api/db-health", async (_req, res) => {
  try {
    const result = await pool.query(
      "SELECT NOW() AS database_time, current_database() AS database_name",
    );

    res.status(200).json({
      success: true,
      message: "PostgreSQL connection successful",
      database: result.rows[0].database_name,
      databaseTime: result.rows[0].database_time,
    });
  } catch (error) {
    console.error("Database connection test failed:", error);

    const message = "Database connection failed";
    res.status(503).json({
      success: false,
      error: { code: "DATABASE_UNAVAILABLE", message },
      message,
    });
  }
});

app.use("/api", (_req, res) => {
  const message = "API endpoint not found";
  res.status(404).json({
    success: false,
    error: { code: "NOT_FOUND", message },
    message,
  });
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (res.headersSent) {
    return _next(error);
  }

  const status =
    typeof error === "object" && error !== null && "status" in error &&
    typeof error.status === "number" && error.status >= 400 && error.status < 500
      ? error.status
      : 500;
  const message =
    status === 400
      ? "Invalid JSON request body"
      : status === 413
        ? "Request body is too large"
        : status < 500
          ? "Request could not be processed"
          : "Internal server error";
  const code =
    status === 400
      ? "INVALID_JSON"
      : status === 413
        ? "PAYLOAD_TOO_LARGE"
        : status < 500
          ? "REQUEST_ERROR"
          : "INTERNAL_ERROR";

  if (status === 500) {
    console.error("Unhandled API error:", error);
  }

  res.status(status).json({
    success: false,
    error: { code, message },
    message,
  });
});

app.listen(PORT, () => {
  console.log(`ERCS API running at http://localhost:${PORT}`);
});
