import "dotenv/config";
import express from "express";
import cors from "cors";
import { MongoClient, ServerApiVersion } from "mongodb";

const app = express();
const port = process.env.PORT || 5000;

// ---------- Database ----------
const client = new MongoClient(process.env.MONGODB_URI, {
  serverApi: { version: ServerApiVersion.v1, strict: false, deprecationErrors: true },
});
const db = client.db("wedplan");
const users = db.collection("users");
const services = db.collection("services");
const bookings = db.collection("bookings");
const transactions = db.collection("transactions");

// ---------- Middleware ----------
app.use(cors({ origin: process.env.CLIENT_URL, credentials: true }));
app.use(express.json());

// ---------- Routes ----------
app.get("/", (req, res) => {
  res.send("WedPlan server is running");
});

app.get("/health", async (req, res) => {
  await db.command({ ping: 1 });
  res.json({ success: true, message: "MongoDB connected" });
});

// নতুন route গুলো এখানে যোগ হবে

// ---------- Errors (সবসময় সবার নিচে থাকবে) ----------
app.use((req, res) => {
  res.status(404).json({ success: false, message: "Route not found" });
});

app.use((error, req, res, next) => {
  console.error(error);
  res.status(500).json({ success: false, message: "Something went wrong" });
});

app.listen(port, () => {
  console.log(`Server running on http://localhost:${port}`);
});

export default app;