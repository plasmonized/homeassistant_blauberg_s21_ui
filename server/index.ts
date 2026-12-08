import express, { type Request, Response, NextFunction } from "express";
import { registerRoutes } from "./routes";
import { serveStatic } from "./static";
import { createServer } from "http";
import { stopAutomationEngine } from "./lib/automation";
import { disconnectMqtt } from "./lib/mqtt-client";
import { pool } from "./db";

const app = express();
const httpServer = createServer(app);

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false }));

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse) {
        logLine += ` :: ${JSON.stringify(capturedJsonResponse)}`;
      }

      log(logLine);
    }
  });

  next();
});

// === HOME ASSISTANT ADD-ON INGRESS SUPPORT ===
const isAddon = process.env.SUPERVISOR_TOKEN !== undefined;

// CORS + Cache headers required for HA Ingress iframe embedding
app.use((req, res, next) => {
  const ingressPath = req.headers["x-ingress-path"] as string | undefined;
  if (ingressPath) {
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
  }
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});

(async () => {
  // Don't auto-start simulator in production/addon mode
  if (process.env.NODE_ENV !== "production" && !isAddon) {
    const { startSimulator } = await import("./lib/simulator");
    try {
      await startSimulator(5502);
    } catch (e) {
      console.log("[Simulator] Could not auto-start:", (e as Error).message);
    }
  }

  await registerRoutes(httpServer, app);

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";

    res.status(status).json({ message });
    throw err;
  });

  // Ingress support: detect X-Ingress-Path header
  if (isAddon) {
    app.use((req, res, next) => {
      const ingressPath = req.headers["x-ingress-path"];
      if (ingressPath) {
        res.setHeader("X-Ingress-Path", ingressPath);
      }
      next();
    });
  }

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (process.env.NODE_ENV === "production" || isAddon) {
    serveStatic(app);
  } else {
    const { setupVite } = await import("./vite");
    await setupVite(httpServer, app);
  }

  // ALWAYS serve the app on the port specified in the environment variable PORT
  // Other ports are firewalled. Default to 5000 if not specified.
  const port = parseInt(process.env.PORT || "5000", 10);
  httpServer.listen(
    {
      port,
      host: "0.0.0.0",
      reusePort: true,
    },
    () => {
      log(`serving on port ${port}`);
      if (isAddon) {
        log("Running as Home Assistant Add-on (Ingress enabled)");
      }
    },
  );

  let shuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`Received ${signal}, shutting down cleanly...`);
    const forceTimer = setTimeout(() => {
      log("Shutdown timeout reached, forcing exit");
      process.exit(0);
    }, 5000);
    forceTimer.unref();

    try {
      stopAutomationEngine();
    } catch {}
    try {
      await disconnectMqtt();
    } catch {}
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
    try {
      await pool.end();
    } catch {}
    process.exit(0);
  };

  process.on("SIGTERM", () => {
    void gracefulShutdown("SIGTERM");
  });
  process.on("SIGINT", () => {
    void gracefulShutdown("SIGINT");
  });
})();
