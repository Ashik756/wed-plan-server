import "dotenv/config";
import express from "express";
import cors from "cors";
import { MongoClient, ObjectId, ServerApiVersion } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";
import Stripe from "stripe";

const app = express();
const port = process.env.PORT || 5000;
const clientUrl = process.env.CLIENT_URL || "http://localhost:3000";
const authUrl = (process.env.BETTER_AUTH_URL || "http://localhost:3000").replace(/\/$/, "");

// ---------- Database ----------
const client = new MongoClient(process.env.MONGODB_URI, {
  serverApi: { version: ServerApiVersion.v1, strict: false, deprecationErrors: true },
});
const db = client.db("wedplan");
const users = db.collection("users");
const services = db.collection("services");
const bookings = db.collection("bookings");
const transactions = db.collection("transactions");

// ---------- Constants ----------
const CATEGORIES = [
  "Photography & Videography",
  "Wedding Venues",
  "Decoration & Florist",
  "Catering Services",
  "Makeup & Styling",
  "Wedding Fashion",
];
const PREMIUM_PRICE = 49;
const FREE_SERVICE_LIMIT = 3;

// ---------- Helpers ----------
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

let stripeInstance = null;
function getStripe() {
  if (!process.env.STRIPE_SECRET_KEY) {
    throw new HttpError(503, "Stripe is not configured on the server");
  }
  if (!stripeInstance) stripeInstance = new Stripe(process.env.STRIPE_SECRET_KEY);
  return stripeInstance;
}

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

function toObjectId(id) {
  if (typeof id !== "string" || !ObjectId.isValid(id)) return null;
  return new ObjectId(id);
}

function escapeRegex(value = "") {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parsePage(value, fallback = 1) {
  const page = Number.parseInt(value, 10);
  return Number.isFinite(page) && page > 0 ? page : fallback;
}

function parseLimit(value, fallback = 10, max = 50) {
  const limit = Number.parseInt(value, 10);
  if (!Number.isFinite(limit) || limit < 1) return fallback;
  return Math.min(limit, max);
}

function isPremiumUser(user) {
  if (!user || user.subscriptionPlan !== "premium") return false;
  if (!user.subscriptionExpiresAt) return true;
  return new Date(user.subscriptionExpiresAt).getTime() > Date.now();
}

function serializeUser(user) {
  if (!user) return null;
  return {
    id: user._id.toString(),
    name: user.name || "",
    contactName: user.name || "",
    email: user.email || "",
    image: user.image || null,
    role: user.role || "customer",
    isBlocked: Boolean(user.isBlocked),
    businessName: user.businessName || "",
    location: user.location || "",
    bio: user.bio || "",
    phone: user.phone || "",
    partnerName: user.partnerName || "",
    weddingDate: user.weddingDate || "",
    weddingLocation: user.weddingLocation || "",
    notifyEmail: user.notifyEmail !== false,
    notifyReminders: user.notifyReminders !== false,
    subscriptionPlan: isPremiumUser(user) ? "premium" : "free",
    subscriptionExpiresAt: user.subscriptionExpiresAt || null,
    createdAt: user.createdAt || null,
  };
}

function publicVendor(user) {
  if (!user) return null;
  const premium = isPremiumUser(user);
  return {
    id: user._id.toString(),
    name: user.businessName || user.name || "WedPlan Vendor",
    contactName: user.name || "",
    businessName: user.businessName || "",
    image: user.image || null,
    location: user.location || "",
    subscriptionPlan: premium ? "premium" : "free",
    isPremium: premium,
    memberSince: user.createdAt || null,
  };
}

function serializeService(service, vendor = null) {
  return {
    id: service._id.toString(),
    vendorId: service.vendorId,
    serviceName: service.serviceName,
    category: service.category,
    description: service.description,
    price: service.price,
    location: service.location,
    images: service.images || [],
    status: service.status || "pending",
    isActive: service.isActive !== false,
    createdAt: service.createdAt || null,
    updatedAt: service.updatedAt || null,
    vendor: vendor ? publicVendor(vendor) : undefined,
  };
}

async function mapUsersById(ids) {
  const uniqueIds = [...new Set(ids.filter(Boolean))];
  const objectIds = uniqueIds.map(toObjectId).filter(Boolean);
  if (!objectIds.length) return new Map();
  const docs = await users.find({ _id: { $in: objectIds } }).toArray();
  return new Map(docs.map((doc) => [doc._id.toString(), doc]));
}

async function mapServicesById(ids) {
  const uniqueIds = [...new Set(ids.filter(Boolean))];
  const objectIds = uniqueIds.map(toObjectId).filter(Boolean);
  if (!objectIds.length) return new Map();
  const docs = await services.find({ _id: { $in: objectIds } }).toArray();
  return new Map(docs.map((doc) => [doc._id.toString(), doc]));
}

function serializeBooking(booking, { service, vendor, customer }) {
  return {
    id: booking._id.toString(),
    code: `WP-${booking._id.toString().slice(-4).toUpperCase()}`,
    serviceId: booking.serviceId,
    vendorId: booking.vendorId,
    customerId: booking.customerId,
    eventDate: booking.eventDate,
    eventLocation: booking.eventLocation,
    message: booking.message || "",
    status: booking.status || "pending",
    createdAt: booking.createdAt || null,
    updatedAt: booking.updatedAt || null,
    service: service
      ? {
          id: service._id.toString(),
          serviceName: service.serviceName,
          category: service.category,
          price: service.price,
          location: service.location,
          images: service.images || [],
          status: service.status || "approved",
        }
      : {
          id: booking.serviceId,
          serviceName: "Service no longer available",
          category: "",
          price: null,
          location: "",
          images: [],
          status: "unavailable",
        },
    vendor: publicVendor(vendor),
    customer: customer
      ? {
          id: customer._id.toString(),
          name: customer.name || "",
          email: customer.email || "",
          image: customer.image || null,
          createdAt: customer.createdAt || null,
        }
      : null,
  };
}

async function populateBookings(docs) {
  const usersMap = await mapUsersById([
    ...docs.map((b) => b.vendorId),
    ...docs.map((b) => b.customerId),
  ]);
  const servicesMap = await mapServicesById(docs.map((b) => b.serviceId));
  return docs.map((booking) =>
    serializeBooking(booking, {
      service: servicesMap.get(booking.serviceId) || null,
      vendor: usersMap.get(booking.vendorId) || null,
      customer: usersMap.get(booking.customerId) || null,
    })
  );
}

// ---------- JWT verification (Better Auth JWKS) ----------
const jwks = createRemoteJWKSet(new URL(`${authUrl}/api/auth/jwks`));

async function verifyJwt(token) {
  const { payload } = await jwtVerify(token, jwks);
  return payload;
}

const requireAuth = asyncHandler(async (req, res, next) => {
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) {
    throw new HttpError(401, "Authentication required");
  }
  const token = header.slice(7).trim();
  if (!token) throw new HttpError(401, "Authentication required");

  let payload;
  try {
    payload = await verifyJwt(token);
  } catch {
    throw new HttpError(401, "Invalid or expired token");
  }

  const userId = payload.id || payload.sub;
  const _id = toObjectId(userId);
  if (!_id) throw new HttpError(401, "Invalid token payload");

  let user = await users.findOne({ _id });
  if (!user) throw new HttpError(401, "Account not found");
  if (user.isBlocked) throw new HttpError(403, "Your account has been blocked");

  // Lazily expire a premium subscription past its renewal date.
  if (
    user.subscriptionPlan === "premium" &&
    user.subscriptionExpiresAt &&
    new Date(user.subscriptionExpiresAt).getTime() <= Date.now()
  ) {
    await users.updateOne(
      { _id: user._id },
      { $set: { subscriptionPlan: "free", subscriptionExpiresAt: null, updatedAt: new Date() } }
    );
    user = { ...user, subscriptionPlan: "free", subscriptionExpiresAt: null };
  }

  req.user = { ...user, id: user._id.toString(), role: user.role || "customer" };
  next();
});

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return next(new HttpError(401, "Authentication required"));
    if (!roles.includes(req.user.role)) {
      return next(new HttpError(403, "You do not have permission to perform this action"));
    }
    next();
  };
}

// ---------- Stripe webhook (raw body, registered before express.json) ----------
app.post(
  "/api/webhooks/stripe",
  express.raw({ type: "application/json" }),
  asyncHandler(async (req, res) => {
    const stripe = getStripe();
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!webhookSecret) throw new HttpError(503, "Stripe webhook is not configured");
    const signature = req.headers["stripe-signature"];
    if (!signature) throw new HttpError(400, "Missing Stripe signature");

    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, signature, webhookSecret);
    } catch (error) {
      throw new HttpError(400, `Webhook signature verification failed: ${error.message}`);
    }

    const subscriptionPeriodEnd = (subscription) => {
      const fromSub = subscription?.current_period_end;
      const fromItem = subscription?.items?.data?.[0]?.current_period_end;
      const seconds = fromSub ?? fromItem;
      if (seconds) return new Date(seconds * 1000);
      return new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    };

    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      if (session.mode === "subscription" && session.payment_status === "paid") {
        const vendorId =
          session.metadata?.vendorId || session.client_reference_id || null;
        if (vendorId) {
          const subscriptionId =
            typeof session.subscription === "string"
              ? session.subscription
              : session.subscription?.id || null;
          let subscription = null;
          if (subscriptionId) {
            try {
              subscription = await stripe.subscriptions.retrieve(subscriptionId);
            } catch (error) {
              console.error("Could not retrieve Stripe subscription", error.message);
            }
          }
          const periodEnd = subscriptionPeriodEnd(subscription);
          const vendorObjectId = toObjectId(vendorId);
          if (vendorObjectId) {
            await users.updateOne(
              { _id: vendorObjectId },
              {
                $set: {
                  subscriptionPlan: "premium",
                  subscriptionExpiresAt: periodEnd,
                  updatedAt: new Date(),
                },
              }
            );
          }
          await transactions.updateOne(
            { stripeSessionId: session.id },
            {
              $set: {
                vendorId,
                plan: "premium",
                amount: (session.amount_total ?? PREMIUM_PRICE * 100) / 100,
                currency: session.currency || "usd",
                stripeSubscriptionId: subscriptionId,
                status: "completed",
                updatedAt: new Date(),
              },
              $setOnInsert: {
                createdAt: new Date(),
              },
            },
            { upsert: true }
          );
        }
      }
    } else if (event.type === "invoice.paid") {
      const invoice = event.data.object;
      const subscriptionId =
        typeof invoice.subscription === "string"
          ? invoice.subscription
          : invoice.parent?.subscription_details?.subscription || null;
      if (subscriptionId) {
        const tx = await transactions.findOne({
          stripeSubscriptionId: subscriptionId,
          status: "completed",
        });
        const vendorId = tx?.vendorId || null;
        let subscription = null;
        try {
          subscription = await stripe.subscriptions.retrieve(subscriptionId);
        } catch (error) {
          console.error("Could not retrieve Stripe subscription", error.message);
        }
        const vendorObjectId = vendorId ? toObjectId(vendorId) : null;
        if (vendorObjectId) {
          const periodEnd = subscriptionPeriodEnd(subscription);
          await users.updateOne(
            { _id: vendorObjectId },
            {
              $set: {
                subscriptionPlan: "premium",
                subscriptionExpiresAt: periodEnd,
                updatedAt: new Date(),
              },
            }
          );
        }
      }
    } else if (event.type === "customer.subscription.deleted") {
      const subscription = event.data.object;
      let vendorId = subscription.metadata?.vendorId || null;
      if (!vendorId) {
        const tx = await transactions.findOne({
          stripeSubscriptionId: subscription.id,
          status: "completed",
        });
        vendorId = tx?.vendorId || null;
      }
      if (vendorId) {
        const vendorObjectId = toObjectId(vendorId);
        if (vendorObjectId) {
          await users.updateOne(
            { _id: vendorObjectId },
            {
              $set: {
                subscriptionPlan: "free",
                subscriptionExpiresAt: null,
                updatedAt: new Date(),
              },
            }
          );
        }
      }
    } else if (event.type === "checkout.session.expired") {
      const session = event.data.object;
      await transactions.updateOne(
        { stripeSessionId: session.id, status: "pending" },
        { $set: { status: "failed", updatedAt: new Date() } }
      );
    } else if (event.type === "invoice.payment_failed") {
      const invoice = event.data.object;
      const subscriptionId =
        typeof invoice.subscription === "string"
          ? invoice.subscription
          : invoice.parent?.subscription_details?.subscription || null;
      if (subscriptionId) {
        const tx = await transactions.findOne({
          stripeSubscriptionId: subscriptionId,
          status: "completed",
        });
        const vendorId = tx?.vendorId;
        const vendorObjectId = vendorId ? toObjectId(vendorId) : null;
        if (vendorObjectId) {
          // Keep access until the paid period expires; lazy expiry in requireAuth handles it.
          await users.updateOne(
            { _id: vendorObjectId },
            { $set: { updatedAt: new Date() } }
          );
        }
      }
    }

    res.json({ received: true });
  })
);

// ---------- Middleware ----------
const allowedOrigins = clientUrl
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use((req, res, next) => {
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Referrer-Policy", "no-referrer");
  next();
});
app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
      return callback(new HttpError(403, "Origin not allowed by CORS"));
    },
    credentials: true,
  })
);
app.use(express.json({ limit: "12mb" }));

// ---------- Base routes ----------
app.get("/", (req, res) => {
  res.send("WedPlan server is running");
});

app.get(
  "/health",
  asyncHandler(async (req, res) => {
    await db.command({ ping: 1 });
    res.json({ success: true, message: "MongoDB connected" });
  })
);

// ---------- Upload (ImgBB) ----------
app.post(
  "/api/upload",
  requireAuth,
  asyncHandler(async (req, res) => {
    const apiKey = process.env.IMGBB_API_KEY;
    if (!apiKey) throw new HttpError(503, "Image upload service is not configured");

    const { image, filename } = req.body || {};
    if (typeof image !== "string" || !image.trim()) {
      throw new HttpError(400, "Image data is required");
    }

    const base64 = image.includes(",") ? image.slice(image.indexOf(",") + 1) : image;
    const buffer = Buffer.from(base64, "base64");
    if (!buffer.length) throw new HttpError(400, "Invalid image data");
    if (buffer.length > 5 * 1024 * 1024) {
      throw new HttpError(400, "Image must be 5MB or smaller");
    }

    const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    const isPng =
      buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
    const isWebp =
      buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.subarray(8, 12).toString("ascii") === "WEBP";
    if (!isJpeg && !isPng && !isWebp) {
      throw new HttpError(400, "Only JPG, PNG or WEBP images are allowed");
    }

    const form = new FormData();
    form.append("image", base64);
    if (filename) form.append("name", String(filename).replace(/\.[^.]+$/, "").slice(0, 50) || "wedplan");

    let response;
    try {
      response = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(apiKey)}`, {
        method: "POST",
        body: form,
      });
    } catch {
      throw new HttpError(502, "Could not reach the image upload service");
    }

    let data;
    try {
      data = await response.json();
    } catch {
      throw new HttpError(502, "Unexpected response from image upload service");
    }

    if (!response.ok || !data?.success) {
      throw new HttpError(502, data?.error?.message || "Image upload failed");
    }

    res.status(201).json({
      success: true,
      url: data.data.url,
      displayUrl: data.data.display_url || data.data.url,
      thumbUrl: data.data.thumb?.url || data.data.url,
      deleteUrl: data.data.delete_url || null,
    });
  })
);

// ---------- Current user & profile ----------
app.get(
  "/api/auth/me",
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json({ success: true, user: serializeUser(req.user) });
  })
);

app.patch(
  "/api/users/profile",
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = req.body || {};

    const forbidden = ["role", "subscriptionPlan", "subscriptionExpiresAt", "isBlocked", "email"];
    for (const key of forbidden) {
      if (body[key] !== undefined) {
        throw new HttpError(403, `${key} cannot be changed through profile settings`);
      }
    }

    const editable = [
      "name",
      "image",
      "phone",
      "location",
      "bio",
      "partnerName",
      "weddingDate",
      "weddingLocation",
      "notifyEmail",
      "notifyReminders",
    ];
    if (req.user.role === "vendor") editable.push("businessName");

    const update = {};
    for (const key of editable) {
      if (body[key] !== undefined) update[key] = body[key];
    }

    if (Object.keys(update).length === 0) {
      throw new HttpError(400, "No valid profile fields were provided");
    }

    if (update.name !== undefined) {
      if (typeof update.name !== "string" || update.name.trim().length < 2) {
        throw new HttpError(400, "Name must be at least 2 characters");
      }
      update.name = update.name.trim();
    }
    if (update.businessName !== undefined) {
      if (typeof update.businessName !== "string") {
        throw new HttpError(400, "Business name must be text");
      }
      update.businessName = update.businessName.trim();
    }
    if (update.bio !== undefined) {
      if (typeof update.bio !== "string") throw new HttpError(400, "Bio must be text");
      if (update.bio.length > 1500) throw new HttpError(400, "Bio is too long");
      update.bio = update.bio.trim();
    }
    if (update.phone !== undefined) {
      if (typeof update.phone !== "string") throw new HttpError(400, "Phone must be text");
      update.phone = update.phone.trim();
    }
    if (update.image !== undefined) {
      if (update.image !== null && typeof update.image !== "string") {
        throw new HttpError(400, "Profile image must be a URL");
      }
      if (typeof update.image === "string" && update.image && !/^https?:\/\//i.test(update.image)) {
        throw new HttpError(400, "Profile image must be a valid URL");
      }
    }
    if (update.notifyEmail !== undefined && typeof update.notifyEmail !== "boolean") {
      throw new HttpError(400, "notifyEmail must be true or false");
    }
    if (update.notifyReminders !== undefined && typeof update.notifyReminders !== "boolean") {
      throw new HttpError(400, "notifyReminders must be true or false");
    }

    update.updatedAt = new Date();
    await users.updateOne({ _id: req.user._id }, { $set: update });
    const updated = await users.findOne({ _id: req.user._id });
    res.json({ success: true, user: serializeUser(updated) });
  })
);

// ---------- Service validation helpers ----------
function validateServicePayload(body, { partial = false } = {}) {
  const has = (key) => body[key] !== undefined;
  const data = {};

  if (!partial || has("serviceName")) {
    if (typeof body.serviceName !== "string" || body.serviceName.trim().length < 3) {
      throw new HttpError(400, "Service name must be at least 3 characters");
    }
    if (body.serviceName.trim().length > 120) {
      throw new HttpError(400, "Service name must be 120 characters or fewer");
    }
    data.serviceName = body.serviceName.trim();
  }

  if (!partial || has("category")) {
    if (!CATEGORIES.includes(body.category)) {
      throw new HttpError(400, "Please select a valid service category");
    }
    data.category = body.category;
  }

  if (!partial || has("description")) {
    if (typeof body.description !== "string" || body.description.trim().length < 10) {
      throw new HttpError(400, "Description must be at least 10 characters");
    }
    if (body.description.trim().length > 3000) {
      throw new HttpError(400, "Description must be 3000 characters or fewer");
    }
    data.description = body.description.trim();
  }

  if (!partial || has("price")) {
    const price = Number(body.price);
    if (!Number.isFinite(price) || price <= 0) {
      throw new HttpError(400, "Price must be a positive number");
    }
    if (price > 10000000) throw new HttpError(400, "Price is too large");
    data.price = Math.round(price * 100) / 100;
  }

  if (!partial || has("location")) {
    if (typeof body.location !== "string" || body.location.trim().length < 2) {
      throw new HttpError(400, "Location is required");
    }
    if (body.location.trim().length > 120) {
      throw new HttpError(400, "Location must be 120 characters or fewer");
    }
    data.location = body.location.trim();
  }

  if (!partial || has("images")) {
    if (!Array.isArray(body.images) || body.images.length === 0) {
      throw new HttpError(400, "At least one service image is required");
    }
    if (body.images.length > 6) {
      throw new HttpError(400, "A service can have at most 6 images");
    }
    for (const image of body.images) {
      if (typeof image !== "string" || !/^https?:\/\//i.test(image)) {
        throw new HttpError(400, "Service images must be valid URLs");
      }
    }
    data.images = body.images;
  }

  if (partial && has("isActive")) {
    if (typeof body.isActive !== "boolean") {
      throw new HttpError(400, "Availability must be true or false");
    }
    data.isActive = body.isActive;
  }

  return data;
}

async function countActiveVendorServices(vendorId, excludeId = null) {
  const query = {
    vendorId,
    status: { $in: ["pending", "approved"] },
    isActive: true,
  };
  if (excludeId) query._id = { $ne: excludeId };
  return services.countDocuments(query);
}

async function fetchPublicServices(filters = {}) {
  const { search = "", category = "", location = "", sort = "featured" } = filters;
  const query = { status: "approved", isActive: true };
  if (category) query.category = category;
  if (location) query.location = { $regex: escapeRegex(location.trim()), $options: "i" };

  const docs = await services.find(query).toArray();
  const vendorsMap = await mapUsersById(docs.map((doc) => doc.vendorId));
  let items = docs.map((doc) => serializeService(doc, vendorsMap.get(doc.vendorId) || null));

  const term = search.trim().toLowerCase();
  if (term) {
    items = items.filter((item) =>
      [item.serviceName, item.category, item.location, item.vendor?.name, item.vendor?.contactName]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(term))
    );
  }

  const time = (value) => (value ? new Date(value).getTime() : 0);
  const premiumRank = (item) => (item.vendor?.isPremium ? 1 : 0);
  if (sort === "price_asc") {
    items.sort((a, b) => a.price - b.price);
  } else if (sort === "price_desc") {
    items.sort((a, b) => b.price - a.price);
  } else if (sort === "newest") {
    items.sort((a, b) => time(b.createdAt) - time(a.createdAt));
  } else if (sort === "name") {
    items.sort((a, b) => a.serviceName.localeCompare(b.serviceName));
  } else {
    items.sort(
      (a, b) =>
        premiumRank(b) - premiumRank(a) ||
        time(b.createdAt) - time(a.createdAt) ||
        a.serviceName.localeCompare(b.serviceName)
    );
  }

  return items;
}

// ---------- Public services ----------
app.get(
  "/api/services",
  asyncHandler(async (req, res) => {
    const { search = "", category = "", location = "", sort = "featured" } = req.query;
    const page = parsePage(req.query.page, 1);
    const limit = parseLimit(req.query.limit, 6, 24);
    const all = await fetchPublicServices({ search, category, location, sort });
    const total = all.length;
    const pages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, pages);
    const items = all.slice((safePage - 1) * limit, safePage * limit);
    res.json({ success: true, items, total, page: safePage, pages, limit });
  })
);

app.get(
  "/api/services/featured",
  asyncHandler(async (req, res) => {
    const limit = parseLimit(req.query.limit, 6, 12);
    const all = await fetchPublicServices({ sort: "featured" });
    res.json({ success: true, items: all.slice(0, limit) });
  })
);

app.get(
  "/api/services/meta",
  asyncHandler(async (req, res) => {
    const docs = await services
      .find({ status: "approved", isActive: true }, { projection: { category: 1, location: 1 } })
      .toArray();
    const counts = new Map(CATEGORIES.map((name) => [name, 0]));
    const locations = new Set();
    for (const doc of docs) {
      if (counts.has(doc.category)) counts.set(doc.category, counts.get(doc.category) + 1);
      if (doc.location) locations.add(doc.location);
    }
    res.json({
      success: true,
      categories: CATEGORIES.map((name) => ({ name, count: counts.get(name) || 0 })),
      locations: [...locations].sort((a, b) => a.localeCompare(b)),
      total: docs.length,
    });
  })
);

app.get(
  "/api/services/:id",
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new HttpError(404, "Service not found");
    const service = await services.findOne({ _id, status: "approved", isActive: true });
    if (!service) throw new HttpError(404, "Service not found or not available for booking");
    const vendor = await users.findOne({ _id: toObjectId(service.vendorId) });
    res.json({ success: true, service: serializeService(service, vendor) });
  })
);

// ---------- Vendor services ----------
app.get(
  "/api/vendor/services",
  requireAuth,
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const docs = await services.find({ vendorId: req.user.id }).sort({ createdAt: -1 }).toArray();
    const counts = {
      all: docs.length,
      approved: docs.filter((doc) => doc.status === "approved").length,
      pending: docs.filter((doc) => doc.status === "pending").length,
      rejected: docs.filter((doc) => doc.status === "rejected").length,
    };
    res.json({
      success: true,
      items: docs.map((doc) => serializeService(doc)),
      counts,
      isPremium: isPremiumUser(req.user),
      activeLimit: isPremiumUser(req.user) ? null : FREE_SERVICE_LIMIT,
      activeCount: docs.filter(
        (doc) => doc.isActive !== false && ["pending", "approved"].includes(doc.status)
      ).length,
    });
  })
);

app.get(
  "/api/vendor/services/:id",
  requireAuth,
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new HttpError(404, "Service not found");
    const service = await services.findOne({ _id, vendorId: req.user.id });
    if (!service) throw new HttpError(404, "Service not found");
    res.json({ success: true, service: serializeService(service) });
  })
);

app.post(
  "/api/vendor/services",
  requireAuth,
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const data = validateServicePayload(req.body || {});
    if (!isPremiumUser(req.user)) {
      const activeCount = await countActiveVendorServices(req.user.id);
      if (activeCount >= FREE_SERVICE_LIMIT) {
        throw new HttpError(
          403,
          `Free plan is limited to ${FREE_SERVICE_LIMIT} active services. Upgrade to Premium to publish more.`
        );
      }
    }

    const now = new Date();
    const doc = {
      vendorId: req.user.id,
      ...data,
      status: "pending",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };
    const result = await services.insertOne(doc);
    res.status(201).json({
      success: true,
      message: "Service submitted for admin approval",
      service: serializeService({ ...doc, _id: result.insertedId }),
    });
  })
);

app.patch(
  "/api/vendor/services/:id",
  requireAuth,
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new HttpError(404, "Service not found");
    const existing = await services.findOne({ _id, vendorId: req.user.id });
    if (!existing) throw new HttpError(404, "Service not found");

    const body = req.body || {};
    const data = validateServicePayload(body, { partial: true });
    if (Object.keys(data).length === 0) {
      throw new HttpError(400, "No valid service fields were provided");
    }

    const contentChanged = ["serviceName", "category", "description", "price", "location", "images"].some(
      (key) => data[key] !== undefined
    );
    if (existing.status === "rejected" && contentChanged) {
      data.status = "pending";
    }

    // Only enforce the free-plan slot limit when a service newly starts counting
    // toward it (reactivation or resubmitting a rejected listing), not when an
    // already-counted listing is edited after a plan downgrade.
    const wasCounting =
      existing.isActive !== false && ["pending", "approved"].includes(existing.status);
    const nextIsActive = data.isActive !== undefined ? data.isActive : existing.isActive !== false;
    const nextStatus = data.status || existing.status;
    const willCount = nextIsActive && ["pending", "approved"].includes(nextStatus);
    if (willCount && !wasCounting && !isPremiumUser(req.user)) {
      const activeCount = await countActiveVendorServices(req.user.id, _id);
      if (activeCount >= FREE_SERVICE_LIMIT) {
        throw new HttpError(
          403,
          `Free plan is limited to ${FREE_SERVICE_LIMIT} active services. Upgrade to Premium to publish more.`
        );
      }
    }

    data.updatedAt = new Date();

    await services.updateOne({ _id, vendorId: req.user.id }, { $set: data });
    const updated = await services.findOne({ _id });
    res.json({
      success: true,
      message: data.status === "pending" ? "Service resubmitted for approval" : "Service updated successfully",
      service: serializeService(updated),
    });
  })
);

app.delete(
  "/api/vendor/services/:id",
  requireAuth,
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new HttpError(404, "Service not found");
    const result = await services.deleteOne({ _id, vendorId: req.user.id });
    if (!result.deletedCount) throw new HttpError(404, "Service not found");
    res.json({ success: true, message: "Service deleted successfully" });
  })
);

// ---------- Bookings ----------
function normalizeEventDate(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(400, "Event date is required");
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new HttpError(400, "Please provide a valid event date");
  }
  return date.toISOString().slice(0, 10);
}

app.post(
  "/api/bookings",
  requireAuth,
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const serviceId = toObjectId(body.serviceId);
    if (!serviceId) throw new HttpError(400, "A valid service is required");

    const service = await services.findOne({ _id: serviceId });
    if (!service) throw new HttpError(404, "Service not found");
    if (service.status !== "approved" || service.isActive === false) {
      throw new HttpError(400, "This service is not available for booking");
    }
    if (service.vendorId === req.user.id) {
      throw new HttpError(400, "You cannot book your own service");
    }

    const eventDate = normalizeEventDate(body.eventDate);
    if (typeof body.eventLocation !== "string" || body.eventLocation.trim().length < 2) {
      throw new HttpError(400, "Event location is required");
    }
    if (body.eventLocation.trim().length > 200) {
      throw new HttpError(400, "Event location must be 200 characters or fewer");
    }
    if (body.message !== undefined && typeof body.message !== "string") {
      throw new HttpError(400, "Message must be text");
    }
    const message = (body.message || "").trim();
    if (message.length > 2000) throw new HttpError(400, "Message must be 2000 characters or fewer");

    const duplicate = await bookings.findOne({
      serviceId: serviceId.toString(),
      eventDate,
      status: { $in: ["pending", "accepted"] },
    });
    if (duplicate) {
      throw new HttpError(
        409,
        "An active booking request already exists for this service on the selected event date"
      );
    }

    const now = new Date();
    const doc = {
      serviceId: serviceId.toString(),
      vendorId: service.vendorId,
      customerId: req.user.id,
      eventDate,
      eventLocation: body.eventLocation.trim(),
      message,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };
    const result = await bookings.insertOne(doc);
    const [serialized] = await populateBookings([{ ...doc, _id: result.insertedId }]);
    res.status(201).json({
      success: true,
      message: "Booking request submitted successfully",
      booking: serialized,
    });
  })
);

app.get(
  "/api/customer/bookings",
  requireAuth,
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const { status = "", search = "" } = req.query;
    const query = { customerId: req.user.id };
    if (status && ["pending", "accepted", "rejected", "cancelled"].includes(status)) {
      query.status = status;
    }
    const docs = await bookings.find(query).sort({ createdAt: -1 }).toArray();
    let items = await populateBookings(docs);
    const term = String(search).trim().toLowerCase();
    if (term) {
      items = items.filter((item) =>
        [item.service?.serviceName, item.vendor?.name, item.vendor?.contactName, item.eventLocation]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(term))
      );
    }
    const counts = {
      all: await bookings.countDocuments({ customerId: req.user.id }),
      pending: await bookings.countDocuments({ customerId: req.user.id, status: "pending" }),
      accepted: await bookings.countDocuments({ customerId: req.user.id, status: "accepted" }),
      rejected: await bookings.countDocuments({ customerId: req.user.id, status: "rejected" }),
      cancelled: await bookings.countDocuments({ customerId: req.user.id, status: "cancelled" }),
    };
    res.json({ success: true, items, counts });
  })
);

app.get(
  "/api/customer/bookings/:id",
  requireAuth,
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new HttpError(404, "Booking not found");
    const booking = await bookings.findOne({ _id });
    if (!booking) throw new HttpError(404, "Booking not found");
    if (booking.customerId !== req.user.id) {
      throw new HttpError(403, "You cannot access another customer's booking");
    }
    const [serialized] = await populateBookings([booking]);
    res.json({ success: true, booking: serialized });
  })
);

app.patch(
  "/api/customer/bookings/:id/cancel",
  requireAuth,
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new HttpError(404, "Booking not found");
    const booking = await bookings.findOne({ _id });
    if (!booking) throw new HttpError(404, "Booking not found");
    if (booking.customerId !== req.user.id) {
      throw new HttpError(403, "You cannot modify another customer's booking");
    }
    if (booking.status !== "pending") {
      throw new HttpError(409, "Only pending booking requests can be cancelled");
    }
    await bookings.updateOne(
      { _id },
      { $set: { status: "cancelled", updatedAt: new Date() } }
    );
    const updated = await bookings.findOne({ _id });
    const [serialized] = await populateBookings([updated]);
    res.json({ success: true, message: "Booking request cancelled", booking: serialized });
  })
);

app.get(
  "/api/vendor/bookings",
  requireAuth,
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const { status = "", search = "" } = req.query;
    const query = { vendorId: req.user.id };
    if (status && ["pending", "accepted", "rejected", "cancelled"].includes(status)) {
      query.status = status;
    }
    const docs = await bookings.find(query).sort({ createdAt: -1 }).toArray();
    let items = await populateBookings(docs);
    const term = String(search).trim().toLowerCase();
    if (term) {
      items = items.filter((item) =>
        [item.customer?.name, item.customer?.email, item.service?.serviceName, item.eventLocation]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(term))
      );
    }
    const counts = {
      all: await bookings.countDocuments({ vendorId: req.user.id }),
      pending: await bookings.countDocuments({ vendorId: req.user.id, status: "pending" }),
      accepted: await bookings.countDocuments({ vendorId: req.user.id, status: "accepted" }),
      rejected: await bookings.countDocuments({ vendorId: req.user.id, status: "rejected" }),
      cancelled: await bookings.countDocuments({ vendorId: req.user.id, status: "cancelled" }),
    };
    res.json({ success: true, items, counts });
  })
);

app.get(
  "/api/vendor/bookings/:id",
  requireAuth,
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new HttpError(404, "Booking not found");
    const booking = await bookings.findOne({ _id });
    if (!booking) throw new HttpError(404, "Booking not found");
    if (booking.vendorId !== req.user.id) {
      throw new HttpError(403, "You cannot access another vendor's booking");
    }
    const [serialized] = await populateBookings([booking]);
    res.json({ success: true, booking: serialized });
  })
);

app.patch(
  "/api/vendor/bookings/:id",
  requireAuth,
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new HttpError(404, "Booking not found");
    const booking = await bookings.findOne({ _id });
    if (!booking) throw new HttpError(404, "Booking not found");
    if (booking.vendorId !== req.user.id) {
      throw new HttpError(403, "You cannot modify another vendor's booking");
    }
    const { status } = req.body || {};
    if (!["accepted", "rejected"].includes(status)) {
      throw new HttpError(400, "Status must be accepted or rejected");
    }
    if (booking.status !== "pending") {
      throw new HttpError(409, "Only pending booking requests can be processed");
    }
    await bookings.updateOne({ _id }, { $set: { status, updatedAt: new Date() } });
    const updated = await bookings.findOne({ _id });
    const [serialized] = await populateBookings([updated]);
    res.json({
      success: true,
      message: status === "accepted" ? "Booking request accepted" : "Booking request rejected",
      booking: serialized,
    });
  })
);

// ---------- Dashboard summary stats ----------
app.get(
  "/api/vendor/stats",
  requireAuth,
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const [vendorServices, vendorBookings] = await Promise.all([
      services.find({ vendorId: req.user.id }).sort({ createdAt: -1 }).toArray(),
      bookings.find({ vendorId: req.user.id }).sort({ createdAt: -1 }).toArray(),
    ]);

    const premium = isPremiumUser(req.user);
    const activeServices = vendorServices.filter(
      (doc) => doc.status === "approved" && doc.isActive !== false
    );
    const slotsUsed = vendorServices.filter(
      (doc) => doc.isActive !== false && ["pending", "approved"].includes(doc.status)
    );

    const pendingBookings = vendorBookings.filter((doc) => doc.status === "pending");
    const acceptedBookings = vendorBookings.filter((doc) => doc.status === "accepted");
    const rejectedBookings = vendorBookings.filter((doc) => doc.status === "rejected");

    const recentBookings = await populateBookings(vendorBookings.slice(0, 5));

    res.json({
      success: true,
      stats: {
        totalServices: vendorServices.length,
        activeServices: activeServices.length,
        pendingServices: vendorServices.filter((doc) => doc.status === "pending").length,
        pendingBookings: pendingBookings.length,
        acceptedBookings: acceptedBookings.length,
        rejectedBookings: rejectedBookings.length,
        totalBookings: vendorBookings.length,
        subscriptionPlan: premium ? "premium" : "free",
        subscriptionExpiresAt: req.user.subscriptionExpiresAt || null,
        activeSlotsUsed: slotsUsed.length,
        activeSlotsLimit: premium ? null : FREE_SERVICE_LIMIT,
      },
      recentBookings,
      recentServices: vendorServices.slice(0, 3).map((doc) => serializeService(doc)),
    });
  })
);

app.get(
  "/api/customer/stats",
  requireAuth,
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const docs = await bookings.find({ customerId: req.user.id }).sort({ createdAt: -1 }).toArray();
    const all = await populateBookings(docs);
    const counts = {
      totalBookings: docs.length,
      pendingBookings: docs.filter((doc) => doc.status === "pending").length,
      acceptedBookings: docs.filter((doc) => doc.status === "accepted").length,
      rejectedBookings: docs.filter((doc) => doc.status === "rejected").length,
      cancelledBookings: docs.filter((doc) => doc.status === "cancelled").length,
    };
    const estimatedBudget = all
      .filter((item) => ["pending", "accepted"].includes(item.status))
      .reduce((sum, item) => sum + (Number(item.service?.price) || 0), 0);

    res.json({
      success: true,
      stats: { ...counts, estimatedBudget },
      recentBookings: all.slice(0, 4),
    });
  })
);

// ---------- Admin APIs ----------
app.get(
  "/api/admin/stats",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const [
      totalUsers,
      totalVendors,
      totalCustomers,
      totalAdmins,
      totalServices,
      pendingServicesCount,
      totalTransactions,
      totalBookings,
      pendingServices,
      recentTransactions,
      vendorDocs,
    ] = await Promise.all([
      users.countDocuments(),
      users.countDocuments({ role: "vendor" }),
      users.countDocuments({ role: "customer" }),
      users.countDocuments({ role: "admin" }),
      services.countDocuments(),
      services.countDocuments({ status: "pending" }),
      transactions.countDocuments(),
      bookings.countDocuments(),
      services.find({ status: "pending" }).sort({ createdAt: -1 }).limit(5).toArray(),
      transactions.find().sort({ createdAt: -1 }).limit(5).toArray(),
      users.find({ role: "vendor" }, { projection: { subscriptionPlan: 1, subscriptionExpiresAt: 1 } }).toArray(),
    ]);

    const servicesVendors = await mapUsersById(pendingServices.map((doc) => doc.vendorId));
    const txVendors = await mapUsersById(recentTransactions.map((doc) => doc.vendorId));
    const premiumVendors = vendorDocs.filter(isPremiumUser).length;

    const revenueResult = await transactions
      .aggregate([
        { $match: { status: "completed" } },
        { $group: { _id: null, total: { $sum: "$amount" } } },
      ])
      .toArray();

    res.json({
      success: true,
      stats: {
        totalUsers,
        totalVendors,
        totalCustomers,
        totalAdmins,
        totalServices,
        pendingServices: pendingServicesCount,
        totalTransactions,
        totalBookings,
        totalRevenue: revenueResult[0]?.total || 0,
      },
      vendorPlanMix: {
        free: vendorDocs.length - premiumVendors,
        premium: premiumVendors,
        total: vendorDocs.length,
      },
      pendingServices: pendingServices.map((doc) =>
        serializeService(doc, servicesVendors.get(doc.vendorId) || null)
      ),
      recentTransactions: recentTransactions.map((tx) => ({
        id: tx._id.toString(),
        plan: tx.plan || "premium",
        amount: tx.amount || 0,
        currency: tx.currency || "usd",
        status: tx.status || "pending",
        createdAt: tx.createdAt || null,
        vendor: publicVendor(txVendors.get(tx.vendorId) || null),
      })),
    });
  })
);

app.get(
  "/api/admin/users",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const page = parsePage(req.query.page, 1);
    const limit = parseLimit(req.query.limit, 8, 50);
    const search = String(req.query.search || "").trim();
    const role = String(req.query.role || "").trim();
    const query = {};
    if (["customer", "vendor", "admin"].includes(role)) query.role = role;
    if (search) {
      const regex = { $regex: escapeRegex(search), $options: "i" };
      query.$or = [{ name: regex }, { email: regex }, { businessName: regex }];
    }
    const [total, docs, allCounts] = await Promise.all([
      users.countDocuments(query),
      users
        .find(query)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      users.aggregate([{ $group: { _id: "$role", count: { $sum: 1 } } }]).toArray(),
    ]);
    const counts = { all: 0, vendor: 0, customer: 0, admin: 0 };
    for (const item of allCounts) {
      counts[item._id || "customer"] = item.count;
      counts.all += item.count;
    }
    res.json({
      success: true,
      items: docs.map(serializeUser),
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
      limit,
      counts,
    });
  })
);

app.get(
  "/api/admin/users/:id",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new HttpError(404, "User not found");
    const user = await users.findOne({ _id });
    if (!user) throw new HttpError(404, "User not found");

    const userId = user._id.toString();
    const vendorServices = await services.find({ vendorId: userId }).sort({ createdAt: -1 }).toArray();
    const bookingsCount =
      user.role === "vendor"
        ? await bookings.countDocuments({ vendorId: userId })
        : await bookings.countDocuments({ customerId: userId });
    const txDocs = await transactions.find({ vendorId: userId }).sort({ createdAt: -1 }).toArray();
    const totalVolume = txDocs
      .filter((tx) => tx.status === "completed")
      .reduce((sum, tx) => sum + (Number(tx.amount) || 0), 0);

    res.json({
      success: true,
      user: serializeUser(user),
      services: vendorServices.map((doc) => serializeService(doc)),
      transactions: txDocs.slice(0, 5).map((tx) => ({
        id: tx._id.toString(),
        plan: tx.plan || "premium",
        amount: tx.amount || 0,
        currency: tx.currency || "usd",
        status: tx.status || "pending",
        createdAt: tx.createdAt || null,
      })),
      stats: {
        servicesCount: vendorServices.length,
        bookingsCount,
        transactionsCount: txDocs.length,
        totalVolume,
        totalSpent: totalVolume,
      },
    });
  })
);

app.patch(
  "/api/admin/users/:id/block",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new HttpError(404, "User not found");
    const { isBlocked } = req.body || {};
    if (typeof isBlocked !== "boolean") {
      throw new HttpError(400, "isBlocked must be true or false");
    }
    const user = await users.findOne({ _id });
    if (!user) throw new HttpError(404, "User not found");
    if (user.role === "admin") {
      throw new HttpError(400, "Admin accounts cannot be blocked");
    }
    await users.updateOne({ _id }, { $set: { isBlocked, updatedAt: new Date() } });
    const updated = await users.findOne({ _id });
    res.json({
      success: true,
      message: isBlocked ? "User blocked successfully" : "User unblocked successfully",
      user: serializeUser(updated),
    });
  })
);

app.get(
  "/api/admin/services",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const page = parsePage(req.query.page, 1);
    const limit = parseLimit(req.query.limit, 8, 50);
    const search = String(req.query.search || "").trim().toLowerCase();
    const status = String(req.query.status || "").trim();

    const allDocs = await services.find().sort({ createdAt: -1 }).toArray();
    const vendorsMap = await mapUsersById(allDocs.map((doc) => doc.vendorId));
    const counts = {
      all: allDocs.length,
      pending: allDocs.filter((doc) => doc.status === "pending").length,
      approved: allDocs.filter((doc) => doc.status === "approved").length,
      rejected: allDocs.filter((doc) => doc.status === "rejected").length,
    };

    let items = allDocs
      .filter((doc) => !status || doc.status === status)
      .map((doc) => serializeService(doc, vendorsMap.get(doc.vendorId) || null));
    if (search) {
      items = items.filter((item) =>
        [item.serviceName, item.vendor?.name, item.vendor?.contactName, item.category]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(search))
      );
    }

    const total = items.length;
    const pages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, pages);
    res.json({
      success: true,
      items: items.slice((safePage - 1) * limit, safePage * limit),
      total,
      page: safePage,
      pages,
      limit,
      counts,
    });
  })
);

app.get(
  "/api/admin/services/:id",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new HttpError(404, "Service not found");
    const service = await services.findOne({ _id });
    if (!service) throw new HttpError(404, "Service not found");
    const vendor = await users.findOne({ _id: toObjectId(service.vendorId) });
    res.json({
      success: true,
      service: serializeService(service, vendor),
      vendor: vendor ? serializeUser(vendor) : null,
    });
  })
);

app.patch(
  "/api/admin/services/:id/status",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new HttpError(404, "Service not found");
    const { status } = req.body || {};
    if (!["pending", "approved", "rejected"].includes(status)) {
      throw new HttpError(400, "Status must be pending, approved or rejected");
    }
    const service = await services.findOne({ _id });
    if (!service) throw new HttpError(404, "Service not found");

    const vendor = await users.findOne({ _id: toObjectId(service.vendorId) });
    if (status === "approved" && service.isActive !== false && vendor && !isPremiumUser(vendor)) {
      const activeCount = await services.countDocuments({
        vendorId: service.vendorId,
        status: "approved",
        isActive: true,
        _id: { $ne: service._id },
      });
      if (activeCount >= FREE_SERVICE_LIMIT) {
        throw new HttpError(
          400,
          `This vendor's free plan allows a maximum of ${FREE_SERVICE_LIMIT} active services`
        );
      }
    }

    await services.updateOne({ _id }, { $set: { status, updatedAt: new Date() } });
    const updated = await services.findOne({ _id });
    res.json({
      success: true,
      message:
        status === "approved"
          ? "Service approved and published"
          : status === "rejected"
            ? "Service rejected"
            : "Service status updated",
      service: serializeService(updated, vendor),
    });
  })
);

app.delete(
  "/api/admin/services/:id",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new HttpError(404, "Service not found");
    const result = await services.deleteOne({ _id });
    if (!result.deletedCount) throw new HttpError(404, "Service not found");
    res.json({ success: true, message: "Service deleted successfully" });
  })
);

app.get(
  "/api/admin/transactions",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const page = parsePage(req.query.page, 1);
    const limit = parseLimit(req.query.limit, 8, 50);
    const search = String(req.query.search || "").trim().toLowerCase();
    const status = String(req.query.status || "").trim();

    const allDocs = await transactions.find().sort({ createdAt: -1 }).toArray();
    const vendorsMap = await mapUsersById(allDocs.map((doc) => doc.vendorId));
    const summary = {
      totalTransactions: allDocs.length,
      completedCount: allDocs.filter((tx) => tx.status === "completed").length,
      completedAmount: allDocs
        .filter((tx) => tx.status === "completed")
        .reduce((sum, tx) => sum + (Number(tx.amount) || 0), 0),
      pendingCount: allDocs.filter((tx) => tx.status === "pending").length,
    };

    let items = allDocs.map((tx) => ({
      id: tx._id.toString(),
      code: `TXN-${tx._id.toString().slice(-4).toUpperCase()}`,
      vendorId: tx.vendorId,
      plan: tx.plan || "premium",
      amount: tx.amount || 0,
      currency: tx.currency || "usd",
      stripeSessionId: tx.stripeSessionId || null,
      stripeSubscriptionId: tx.stripeSubscriptionId || null,
      status: tx.status || "pending",
      createdAt: tx.createdAt || null,
      vendor: publicVendor(vendorsMap.get(tx.vendorId) || null),
    }));

    if (status) items = items.filter((item) => item.status === status);
    if (search) {
      items = items.filter((item) =>
        [
          item.code,
          item.id,
          item.stripeSessionId,
          item.vendor?.name,
          item.vendor?.contactName,
        ]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(search))
      );
    }

    const total = items.length;
    const pages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, pages);
    res.json({
      success: true,
      items: items.slice((safePage - 1) * limit, safePage * limit),
      total,
      page: safePage,
      pages,
      limit,
      summary,
      counts: {
        all: allDocs.length,
        completed: allDocs.filter((tx) => tx.status === "completed").length,
        pending: allDocs.filter((tx) => tx.status === "pending").length,
        failed: allDocs.filter((tx) => tx.status === "failed").length,
      },
    });
  })
);

// ---------- Premium subscription (Stripe Checkout) ----------
app.post(
  "/api/subscription/checkout",
  requireAuth,
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    if (isPremiumUser(req.user)) {
      throw new HttpError(400, "You already have an active Premium subscription");
    }
    const stripe = getStripe();
    if (!process.env.STRIPE_WEBHOOK_SECRET) {
      throw new HttpError(503, "Stripe webhook is not configured on the server");
    }
    const baseClientUrl = clientUrl.replace(/\/$/, "");
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      allowed_payment_method_types: ["card"],
      line_items: [
        {
          price_data: {
            currency: "usd",
            product_data: { name: "WedPlan Premium Vendor" },
            unit_amount: PREMIUM_PRICE * 100,
            recurring: { interval: "month" },
          },
          quantity: 1,
        },
      ],
      customer_email: req.user.email,
      client_reference_id: req.user.id,
      metadata: { vendorId: req.user.id, plan: "premium" },
      subscription_data: {
        metadata: { vendorId: req.user.id, plan: "premium" },
      },
      success_url: `${baseClientUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${baseClientUrl}/payment/cancel`,
    });

    const now = new Date();
    await transactions.insertOne({
      vendorId: req.user.id,
      plan: "premium",
      amount: PREMIUM_PRICE,
      currency: "usd",
      stripeSessionId: session.id,
      stripeSubscriptionId:
        typeof session.subscription === "string"
          ? session.subscription
          : session.subscription?.id || null,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    });

    res.status(201).json({ success: true, url: session.url, sessionId: session.id });
  })
);

app.get(
  "/api/subscription/session-status",
  requireAuth,
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const sessionId = String(req.query.sessionId || "").trim();
    if (!sessionId) throw new HttpError(400, "sessionId is required");
    const transaction = await transactions.findOne({
      stripeSessionId: sessionId,
      vendorId: req.user.id,
    });
    if (!transaction) throw new HttpError(404, "Transaction not found");
    res.json({
      success: true,
      status: transaction.status,
      plan: isPremiumUser(req.user) ? "premium" : "free",
      subscriptionExpiresAt: req.user.subscriptionExpiresAt || null,
      transaction: {
        id: transaction._id.toString(),
        plan: transaction.plan,
        amount: transaction.amount,
        currency: transaction.currency,
        status: transaction.status,
        createdAt: transaction.createdAt || null,
      },
    });
  })
);

app.post(
  "/api/subscription/cancel",
  requireAuth,
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    if (!isPremiumUser(req.user)) {
      throw new HttpError(400, "You do not have an active Premium subscription");
    }
    const transaction = await transactions.findOne(
      { vendorId: req.user.id, status: "completed", stripeSubscriptionId: { $ne: null } },
      { sort: { createdAt: -1 } }
    );
    if (!transaction?.stripeSubscriptionId) {
      throw new HttpError(404, "No active Stripe subscription was found");
    }
    const stripe = getStripe();
    await stripe.subscriptions.cancel(transaction.stripeSubscriptionId);
    res.json({
      success: true,
      message: "Subscription cancellation requested. Premium access will be removed once confirmed.",
    });
  })
);

// ---------- Error handling ----------
app.use((req, res) => {
  res.status(404).json({ success: false, message: "Route not found" });
});

app.use((error, req, res, next) => {
  if (error instanceof HttpError) {
    return res.status(error.status).json({ success: false, message: error.message });
  }
  if (error?.type === "entity.parse.failed") {
    return res.status(400).json({ success: false, message: "Invalid JSON body" });
  }
  if (error?.type === "entity.too.large") {
    return res.status(413).json({ success: false, message: "Request body is too large" });
  }
  console.error(error);
  res.status(500).json({ success: false, message: "Something went wrong" });
});

const server = app.listen(port, () => {
  console.log(`Server running on http://localhost:${port}`);
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, closing server`);
  const forceExit = setTimeout(() => process.exit(1), 10000);
  forceExit.unref();
  server.close(async () => {
    try {
      await client.close();
    } catch (error) {
      console.error("Error closing MongoDB client", error.message);
    }
    clearTimeout(forceExit);
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

export default app;
