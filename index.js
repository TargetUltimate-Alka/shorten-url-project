const express = require("express");
const path = require("path");
const fs = require("fs");
const ejs = require("ejs");
require("dotenv").config();

const urlRoute = require("./route/url");
const userRoute = require("./route/user");
const session = require("express-session");
const { MongoStore } = require("connect-mongo");
const mongoose = require("mongoose");
const connectDB = require("./connection/database");
const URL = require("./model/url");

const app = express();
const PORT = process.env.PORT || 8001;

// Trust proxy for secure cookies behind Netlify / reverse proxy
app.set("trust proxy", 1);

// When the request arrives through the Netlify rewrite, the function path may be
// prefixed to the URL. Strip it so Express routes match the public paths.
const FUNCTION_PREFIX = "/.netlify/functions/api";
app.use((req, res, next) => {
  if (req.url.startsWith(FUNCTION_PREFIX)) {
    req.url = req.url.slice(FUNCTION_PREFIX.length) || "/";
  }
  next();
});

// Middleware to ensure DB connection on serverless requests
app.use(async (req, res, next) => {
  try {
    await connectDB();
  } catch (err) {
    console.error("Database connection middleware error:", err.message);
  }
  next();
});

// Fail fast with a clear message when the database isn't available
// (MONGO_URI missing or unreachable) instead of hanging until Mongoose times out.
// Plain page views (GET /, /user/login, /user/register) still render without it.
const PAGES_WITHOUT_DB = ["/", "/user/login", "/user/register", "/user/logout", "/favicon.ico"];
app.use((req, res, next) => {
  if (mongoose.connection.readyState === 1) return next();
  if (req.method === "GET" && PAGES_WITHOUT_DB.includes(req.path)) return next();
  if (req.method === "GET" && req.path === "/style.css") return next();
  return res
    .status(503)
    .send(
      "Database not configured: set a valid MONGO_URI environment variable to enable accounts, short URLs and analytics."
    );
});

// Middleware for body parsing
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// EJS View Engine setup (resolving views path for both local and Netlify function bundle)
const viewsPath = fs.existsSync(path.join(process.cwd(), "views"))
  ? path.join(process.cwd(), "views")
  : path.join(__dirname, "views");

// Register the engine explicitly: Express otherwise loads it with a dynamic
// require(), which fails once the function is bundled with esbuild.
app.engine("ejs", ejs.__express);
app.set("view engine", "ejs");
app.set("views", viewsPath);

// Static files fallback for local dev (Netlify CDN handles /public directly in production)
app.use(express.static(path.join(__dirname, "public")));

// Session configuration
const sessionOptions = {
  name: "url_shortener_sid",
  secret: process.env.SESSION_SECRET || "url_shortener_secret_fallback_key",
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 1000 * 60 * 60 * 24,
  },
};

// Session store: reuse the Mongoose connection instead of letting connect-mongo
// open its own. connect-mongo's own connection attempt rejects without a handler
// when MongoDB is unreachable, which crashes the whole serverless function.
// Until the database is connected, sessions fall back to the in-memory store.
let mongoSessionMiddleware = null;
const memorySessionMiddleware = session(sessionOptions);

app.use((req, res, next) => {
  if (!mongoSessionMiddleware && mongoose.connection.readyState === 1) {
    mongoSessionMiddleware = session({
      ...sessionOptions,
      store: MongoStore.create({
        client: mongoose.connection.getClient(),
        collectionName: "sessions",
      }),
    });
  }
  return (mongoSessionMiddleware || memorySessionMiddleware)(req, res, next);
});

// Routes
app.use("/url", urlRoute);
app.use("/user", userRoute);

// Frontend route
app.get("/", (req, res) => {
  return res.render("home", {
    userId: req.session ? req.session.userId : null,
  });
});

// Short URL redirection
app.get("/:shortId", async (req, res) => {
  try {
    const shortId = req.params.shortId;

    const entry = await URL.findOneAndUpdate(
      {
        shortId,
      },
      {
        $push: {
          visitHistory: {
            timestamp: Date.now(),
          },
        },
      },
      {
        returnDocument: "after",
      }
    );

    if (!entry) {
      return res.status(404).json({
        error: "short URL not found",
      });
    }

    return res.redirect(entry.originalURL);
  } catch (error) {
    console.error("Redirect error:", error);
    return res.status(500).json({
      error: "something went wrong",
    });
  }
});

// Start server locally when not imported as a module (e.g. by serverless function)
if (require.main === module) {
  app.listen(PORT, () => console.log(`Server started at PORT ${PORT}`));
}

module.exports = app;
