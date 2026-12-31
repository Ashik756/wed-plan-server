# WedPlan Server

Single-file Express 5 + MongoDB REST API for **WedPlan**, a wedding-services marketplace connecting couples with wedding vendors. Authentication is handled by Better Auth on the Next.js client; this API verifies Better Auth-issued JWTs through the remote JWKS endpoint and reloads the user from MongoDB on every request.

## Live Links

- **Live Website:** https://wed-plan-client.vercel.app
- **Client Repository:** https://github.com/Ashik756/wed-plan-client
- **Server Repository:** https://github.com/Ashik756/wed-plan-server

## Features

- **JWT authentication middleware** — verifies Better Auth JWTs with `jose` and a remote JWKS, reloads the user from MongoDB, rejects missing/invalid tokens with `401`, and blocked accounts with `403`.
- **Role-based access control** — `customer`, `vendor`, and `admin` guards on every protected endpoint (server-side role + ownership checks).
- **Public marketplace API**
  - `GET /api/services` — search, category, location, sort, and pagination (approved + active listings from non-blocked vendors only); regex search terms are escaped
  - `GET /api/services/featured` — featured/premium-first curated listings
  - `GET /api/services/meta` — categories and listing counts for visible listings
  - `GET /api/services/:id` — public service details (pending/rejected listings and blocked vendors hidden)
- **Vendor services**
  - CRUD for services with validation, default `pending` status, and image URL list
  - Free plan limited to 3 active services (pending + approved, active listings); Premium is unlimited
  - Editing approved or rejected service content resubmits it for approval
  - Toggle availability and delete own services
  - When a Premium subscription expires or is cancelled, only the three oldest active pending/approved services remain active; extras are deactivated
- **Booking requests**
  - Customers create requests for approved/active services from non-blocked vendors; past dates are rejected
  - Duplicate active booking for the same customer, service, and event date returns `409`
  - Customers can cancel only `pending` bookings
  - Vendors can accept or reject only `pending` bookings; accepting a second booking for the same service and event date returns `409`
  - Status updates use a `status: 'pending'` filter to prevent concurrent state changes
  - Strict customer/vendor ownership checks (`403`)
- **Dashboards & statistics**
  - Customer overview stats and booking list/detail
  - Vendor stats (jobs, active slots, subscription plan), bookings, and services
  - Admin stats, user directory (escaped regex search), user details, block/unblock (admins cannot be blocked), service moderation (approve/reject/delete; deleting a service cancels its pending bookings), and subscription transactions
- **Subscription payments (Stripe Checkout)**
  - `POST /api/subscription/checkout` — creates a monthly `$49` subscription Checkout Session
  - `POST /api/webhooks/stripe` — raw-body signature-verified webhook handling `checkout.session.completed`, `invoice.paid`, `customer.subscription.deleted`, and `checkout.session.expired`
  - Monthly renewal invoices (`billing_reason: subscription_cycle`) are recorded as transactions keyed by Stripe invoice ID
  - Premium activation happens **only** through a verified Stripe webhook; payment status cannot be changed manually by admins
  - `GET /api/subscription/session-status` — polling endpoint for the success page
  - `POST /api/subscription/cancel` — cancels the Stripe subscription; access ends on webhook confirmation
  - Expired premium plans are lazily downgraded to `free`, which also enforces the 3-active-service Free Plan limit
- **Profile management** — users update personal/vendor profile fields; `role`, `email`, `isBlocked`, `subscriptionPlan`, and `subscriptionExpiresAt` are rejected with `403`.
- **Image uploads** — authenticated base64 image upload proxied to ImgBB (`POST /api/upload`) with MIME/size validation.
- **Health check** — `GET /health` pings MongoDB.
- **API hardening** — CORS restricted to the comma-separated `CLIENT_URL` allowlist, security headers, JSON parse/size error handling, JSON 404 fallback, and centralized error handling.

## Tech Stack

- **Node.js** + **Express 5**
- **MongoDB** official driver (database `wedplan`)
- **jose** for Better Auth JWT/JWKS verification
- **Stripe** Node SDK (Checkout subscriptions + webhooks)
- **ImgBB** REST API for image hosting
- **cors**, **dotenv**

## Project Structure

```text
index.js          Complete API (single-file Express app)
package.json      Dependencies and scripts
.env.example      Required environment variables
```

## Environment Variables

Copy `.env.example` to `.env` and fill in the values (never commit `.env`):

| Variable | Description |
| --- | --- |
| `PORT` | Port to listen on (default `5000`) |
| `CLIENT_URL` | Allowed client origin(s), comma-separated (e.g. `http://localhost:3000`) |
| `MONGODB_URI` | MongoDB connection string (database `wedplan`, user collection `users`) |
| `BETTER_AUTH_URL` | Better Auth base URL of the Next.js client; used to fetch JWKS from `${BETTER_AUTH_URL}/api/auth/jwks` |
| `STRIPE_SECRET_KEY` | Stripe secret key (`sk_test_...` or live) |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook signing secret (`whsec_...`) |
| `IMGBB_API_KEY` | ImgBB API key for image uploads |

## Run Locally

```bash
npm install
npm run dev    # starts with node --watch on http://localhost:5000
```

Production:

```bash
npm start      # node index.js
```

Verify the API:

```bash
curl http://localhost:5000/health
```

The Next.js client must also be running on `BETTER_AUTH_URL` (default `http://localhost:3000`) so the API can fetch the Better Auth JWKS and issue valid sessions/tokens.

## Stripe Webhook Setup

1. Create a Stripe account in **Test mode** and copy the secret key into `STRIPE_SECRET_KEY`.
2. Forward webhooks locally with the Stripe CLI:

   ```bash
   stripe listen --forward-to localhost:5000/api/webhooks/stripe
   ```

3. Copy the generated `whsec_...` signing secret into `STRIPE_WEBHOOK_SECRET` and restart the server.
4. Subscribe to these events:
   - `checkout.session.completed`
   - `invoice.paid`
   - `customer.subscription.deleted`
   - `checkout.session.expired`

For production, add the deployed webhook endpoint (`https://<server-host>/api/webhooks/stripe`) in the Stripe dashboard and set its signing secret on the host.

## Admin Bootstrapping

Public sign-up can only create `customer` or `vendor` accounts. To create an admin, register a normal account and update its role directly in MongoDB:

```js
db.users.updateOne({ email: "admin@example.com" }, { $set: { role: "admin" } })
```

## Deployment Notes

- Deploy as a long-running Node web service (Render, Railway, Fly.io, etc.) with build `npm install` and start `npm start`.
- Vercel serverless is also supported through `api/index.js` and `vercel.json`; `app.listen` is skipped when `VERCEL` is set. Vercel still requires `CLIENT_URL` to exactly match the deployed client origin (comma-separate multiple origins, with the primary site first) and `BETTER_AUTH_URL` to point to the same client origin.
- Live deployments must be redeployed after changing environment variables.
- Ensure `MONGODB_URI` allows connections from the host (MongoDB Atlas network access).
- Register the production Stripe webhook URL and set `STRIPE_WEBHOOK_SECRET` accordingly.
