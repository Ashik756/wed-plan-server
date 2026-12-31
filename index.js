import express from 'express';
import cors from 'cors';
import 'dotenv/config';
import { MongoClient, ObjectId } from 'mongodb';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import Stripe from 'stripe';

const app = express();
const port = process.env.PORT || 5000;
const allowedOrigins = (process.env.CLIENT_URL || 'http://localhost:3000')
    .split(',')
    .map((origin) => origin.trim().replace(/\/$/, ''))
    .filter(Boolean);
const clientUrl = allowedOrigins[0] || 'http://localhost:3000';
const authUrl = (process.env.BETTER_AUTH_URL || 'http://localhost:3000').replace(/\/$/, '');
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
const PREMIUM_PRICE = 49;
const FREE_LIMIT = 3;
const CATEGORIES = [
    'Photography & Videography',
    'Wedding Venues',
    'Decoration & Florist',
    'Catering Services',
    'Makeup & Styling',
    'Wedding Fashion',
];

// database connection
const client = new MongoClient(process.env.MONGODB_URI);

export async function connectToMongoDB() {
    try {
        await client.connect();
        console.log('You successfully connected to MongoDB!');
        return client;
    } catch (err) {
        console.dir(err);
    }
}

const database = (await connectToMongoDB()).db('wedplan');
const users = database.collection('users');
const services = database.collection('services');
const bookings = database.collection('bookings');
const transactions = database.collection('transactions');

// middleware
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
});
app.use(cors({
    origin(origin, callback) {
        if (!origin) return callback(null, true);
        const normalized = origin.replace(/\/$/, '');
        if (allowedOrigins.includes(normalized)) return callback(null, true);
        const error = new Error('Origin not allowed by CORS');
        error.status = 403;
        return callback(error);
    },
    credentials: true,
}));

// payment apis (webhook needs raw body, so it stays before express.json)
app.post('/api/webhooks/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
    if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
        return res.status(503).send({ message: 'Stripe webhook is not configured' });
    }
    if (!req.headers['stripe-signature']) {
        return res.status(400).send({ message: 'Missing Stripe signature' });
    }

    let event;
    try {
        event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
    } catch (err) {
        return res.status(400).send({ message: `Webhook signature verification failed: ${err.message}` });
    }

    const obj = event.data.object;
    const uid = (id) => (id && ObjectId.isValid(id) ? new ObjectId(id) : null);
    const periodEnd = (sub) => new Date(((sub?.current_period_end || sub?.items?.data?.[0]?.current_period_end) || Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60) * 1000);
    const getSubscription = async (id) => {
        if (!id) return null;
        try {
            return await stripe.subscriptions.retrieve(id);
        } catch (err) {
            console.log('Could not retrieve Stripe subscription', err.message);
            return null;
        }
    };

    if (event.type === 'checkout.session.completed' && obj.mode === 'subscription' && obj.payment_status === 'paid') {
        const vendorId = obj.metadata?.vendorId || obj.client_reference_id;
        if (vendorId) {
            const subscriptionId = typeof obj.subscription === 'string' ? obj.subscription : obj.subscription?.id || null;
            const subscription = await getSubscription(subscriptionId);

            if (uid(vendorId)) {
                await users.updateOne(
                    { _id: uid(vendorId) },
                    { $set: { subscriptionPlan: 'premium', subscriptionExpiresAt: periodEnd(subscription), updatedAt: new Date() } }
                );
            }

            await transactions.updateOne(
                { stripeSessionId: obj.id },
                {
                    $set: {
                        vendorId,
                        plan: 'premium',
                        amount: (obj.amount_total ?? PREMIUM_PRICE * 100) / 100,
                        currency: obj.currency || 'usd',
                        stripeSubscriptionId: subscriptionId,
                        status: 'completed',
                        updatedAt: new Date(),
                    },
                    $setOnInsert: { createdAt: new Date() },
                },
                { upsert: true }
            );
        }
    }

    if (event.type === 'invoice.paid') {
        const subscriptionId = typeof obj.subscription === 'string'
            ? obj.subscription
            : obj.parent?.subscription_details?.subscription || null;
        const transaction = subscriptionId
            ? await transactions.findOne({ stripeSubscriptionId: subscriptionId, status: 'completed' })
            : null;
        const subscription = subscriptionId ? await getSubscription(subscriptionId) : null;
        const vendorId = transaction?.vendorId
            || obj.parent?.subscription_details?.metadata?.vendorId
            || subscription?.metadata?.vendorId
            || obj.metadata?.vendorId;

        if (uid(vendorId)) {
            await users.updateOne(
                { _id: uid(vendorId) },
                { $set: { subscriptionPlan: 'premium', subscriptionExpiresAt: periodEnd(subscription), updatedAt: new Date() } }
            );

            if (obj.billing_reason === 'subscription_cycle') {
                await transactions.updateOne(
                    { stripeInvoiceId: obj.id },
                    {
                        $set: {
                            vendorId,
                            plan: 'premium',
                            amount: (obj.amount_paid ?? PREMIUM_PRICE * 100) / 100,
                            currency: obj.currency || 'usd',
                            stripeSubscriptionId: subscriptionId,
                            stripeInvoiceId: obj.id,
                            status: 'completed',
                            updatedAt: new Date(),
                        },
                        $setOnInsert: {
                            createdAt: obj.created ? new Date(obj.created * 1000) : new Date(),
                        },
                    },
                    { upsert: true }
                );
            }
        }
    }

    if (event.type === 'customer.subscription.deleted') {
        const transaction = await transactions.findOne({ stripeSubscriptionId: obj.id, status: 'completed' });
        const vendorId = obj.metadata?.vendorId || transaction?.vendorId;

        if (uid(vendorId)) {
            await users.updateOne(
                { _id: uid(vendorId) },
                { $set: { subscriptionPlan: 'free', subscriptionExpiresAt: null, updatedAt: new Date() } }
            );
            await enforceFreeLimit(String(vendorId));
        }
    }

    if (event.type === 'checkout.session.expired') {
        await transactions.updateOne(
            { stripeSessionId: obj.id, status: 'pending' },
            { $set: { status: 'failed', updatedAt: new Date() } }
        );
    }

    res.send({ received: true });
});

app.use(express.json({ limit: '12mb' }));

// helpers
const isPremium = (u) => Boolean(u)
    && u.subscriptionPlan === 'premium'
    && (!u.subscriptionExpiresAt || new Date(u.subscriptionExpiresAt).getTime() > Date.now());

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const enforceFreeLimit = async (vendorId) => {
    const extra = await services
        .find({ vendorId, status: { $in: ['pending', 'approved'] }, isActive: true })
        .sort({ createdAt: 1 })
        .skip(FREE_LIMIT)
        .toArray();
    if (!extra.length) return;
    await services.updateMany(
        { _id: { $in: extra.map((s) => s._id) } },
        { $set: { isActive: false, updatedAt: new Date() } }
    );
};

const serializeUser = (u) => {
    if (!u) return null;
    return {
        id: u._id.toString(),
        name: u.name || '',
        contactName: u.name || '',
        email: u.email || '',
        image: u.image || null,
        role: u.role || 'customer',
        isBlocked: Boolean(u.isBlocked),
        businessName: u.businessName || '',
        location: u.location || '',
        bio: u.bio || '',
        phone: u.phone || '',
        partnerName: u.partnerName || '',
        weddingDate: u.weddingDate || '',
        weddingLocation: u.weddingLocation || '',
        notifyEmail: u.notifyEmail !== false,
        notifyReminders: u.notifyReminders !== false,
        subscriptionPlan: isPremium(u) ? 'premium' : 'free',
        subscriptionExpiresAt: u.subscriptionExpiresAt || null,
        createdAt: u.createdAt || null,
    };
};

const publicVendor = (u) => {
    if (!u) return null;
    const premium = isPremium(u);
    return {
        id: u._id.toString(),
        name: u.businessName || u.name || 'WedPlan Vendor',
        contactName: u.name || '',
        businessName: u.businessName || '',
        image: u.image || null,
        location: u.location || '',
        subscriptionPlan: premium ? 'premium' : 'free',
        isPremium: premium,
        memberSince: u.createdAt || null,
    };
};

const serializeService = (s, vendor) => ({
    id: s._id.toString(),
    vendorId: s.vendorId,
    serviceName: s.serviceName,
    category: s.category,
    description: s.description,
    price: s.price,
    location: s.location,
    images: s.images || [],
    status: s.status || 'pending',
    isActive: s.isActive !== false,
    createdAt: s.createdAt || null,
    updatedAt: s.updatedAt || null,
    vendor: vendor ? publicVendor(vendor) : undefined,
});

const userMap = async (ids) => {
    const objectIds = [...new Set(ids.filter((id) => id && ObjectId.isValid(id)))].map((id) => new ObjectId(id));
    const list = await users.find({ _id: { $in: objectIds } }).toArray();
    const map = {};
    list.forEach((u) => {
        map[u._id.toString()] = u;
    });
    return map;
};

const addBookingDetails = async (list) => {
    const map = await userMap(list.flatMap((b) => [b.vendorId, b.customerId]));
    const serviceMap = {};
    const ids = list.map((b) => b.serviceId).filter((id) => id && ObjectId.isValid(id)).map((id) => new ObjectId(id));
    (await services.find({ _id: { $in: ids } }).toArray()).forEach((s) => {
        serviceMap[s._id.toString()] = s;
    });

    return list.map((b) => {
        const s = serviceMap[b.serviceId];
        const v = map[b.vendorId];
        const c = map[b.customerId];

        return {
            id: b._id.toString(),
            code: `WP-${b._id.toString().slice(-4).toUpperCase()}`,
            serviceId: b.serviceId,
            vendorId: b.vendorId,
            customerId: b.customerId,
            eventDate: b.eventDate,
            eventLocation: b.eventLocation,
            message: b.message || '',
            status: b.status || 'pending',
            createdAt: b.createdAt || null,
            updatedAt: b.updatedAt || null,
            service: s ? {
                id: s._id.toString(),
                serviceName: s.serviceName,
                category: s.category,
                price: s.price,
                location: s.location,
                images: s.images || [],
                status: s.status || 'approved',
            } : {
                id: b.serviceId,
                serviceName: 'Service no longer available',
                category: '',
                price: null,
                location: '',
                images: [],
                status: 'unavailable',
            },
            vendor: publicVendor(v),
            customer: c ? {
                id: c._id.toString(),
                name: c.name || '',
                email: c.email || '',
                image: c.image || null,
                createdAt: c.createdAt || null,
            } : null,
        };
    });
};

const getServiceData = (b = {}, partial = false) => {
    const d = {};
    const has = (k) => b[k] !== undefined;
    const text = (v, min) => (typeof v === 'string' && v.trim().length >= min ? v.trim() : null);

    if (!partial || has('serviceName')) {
        const v = text(b.serviceName, 3);
        if (!v) return { error: 'Service name must be at least 3 characters' };
        d.serviceName = v;
    }
    if (!partial || has('category')) {
        if (!CATEGORIES.includes(b.category)) return { error: 'Please select a valid service category' };
        d.category = b.category;
    }
    if (!partial || has('description')) {
        const v = text(b.description, 10);
        if (!v) return { error: 'Description must be at least 10 characters' };
        d.description = v;
    }
    if (!partial || has('price')) {
        const price = Number(b.price);
        if (!Number.isFinite(price) || price <= 0) return { error: 'Price must be a positive number' };
        d.price = Math.round(price * 100) / 100;
    }
    if (!partial || has('location')) {
        const v = text(b.location, 2);
        if (!v) return { error: 'Location is required' };
        d.location = v;
    }
    if (!partial || has('images')) {
        if (!Array.isArray(b.images) || !b.images.length || b.images.length > 6) {
            return { error: 'At least one service image is required' };
        }
        d.images = b.images;
    }
    if (partial && has('isActive')) {
        if (typeof b.isActive !== 'boolean') return { error: 'Availability must be true or false' };
        d.isActive = b.isActive;
    }

    return { data: d };
};

const findPublicServices = async (f = {}) => {
    const query = { status: 'approved', isActive: true };
    if (f.category) query.category = f.category;
    if (f.location) query.location = { $regex: escapeRegex(f.location.trim()), $options: 'i' };

    const list = await services.find(query).toArray();
    const map = await userMap(list.map((s) => s.vendorId));
    const term = String(f.search || '').trim().toLowerCase();
    let items = list
        .filter((s) => map[s.vendorId] && !map[s.vendorId].isBlocked)
        .map((s) => serializeService(s, map[s.vendorId]));

    if (term) {
        items = items.filter((i) => [i.serviceName, i.category, i.location, i.vendor?.name, i.vendor?.contactName]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(term)));
    }

    const t = (v) => (v ? new Date(v).getTime() : 0);
    const rank = (i) => (i.vendor?.isPremium ? 1 : 0);
    const sorts = {
        price_asc: (a, b) => a.price - b.price,
        price_desc: (a, b) => b.price - a.price,
        newest: (a, b) => t(b.createdAt) - t(a.createdAt),
        name: (a, b) => a.serviceName.localeCompare(b.serviceName),
    };
    items.sort(sorts[f.sort] || ((a, b) => rank(b) - rank(a)
        || t(b.createdAt) - t(a.createdAt)
        || a.serviceName.localeCompare(b.serviceName)));
    return items;
};

// token verify middleware
const jwks = createRemoteJWKSet(new URL(`${authUrl}/api/auth/jwks`));

const verifyToken = async (req, res, next) => {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).send({ message: 'Unauthorized' });

    let payload;
    try {
        payload = (await jwtVerify(token, jwks)).payload;
    } catch {
        return res.status(401).send({ message: 'Invalid or expired token' });
    }

    const id = payload.id || payload.sub;
    let user = id && ObjectId.isValid(id) ? await users.findOne({ _id: new ObjectId(id) }) : null;
    if (!user) return res.status(401).send({ message: 'Unauthorized' });
    if (user.isBlocked) return res.status(403).send({ message: 'Your account has been blocked' });

    if (user.subscriptionPlan === 'premium' && user.subscriptionExpiresAt && new Date(user.subscriptionExpiresAt).getTime() <= Date.now()) {
        await users.updateOne(
            { _id: user._id },
            { $set: { subscriptionPlan: 'free', subscriptionExpiresAt: null, updatedAt: new Date() } }
        );
        await enforceFreeLimit(user._id.toString());
        user.subscriptionPlan = 'free';
        user.subscriptionExpiresAt = null;
    }

    req.user = user;
    next();
};

// must call these middleware after verifyToken
const verifyCustomer = (req, res, next) => {
    if (req.user.role !== 'customer') return res.status(403).send({ message: 'Forbidden' });
    next();
};

const verifyVendor = (req, res, next) => {
    if (req.user.role !== 'vendor') return res.status(403).send({ message: 'Forbidden' });
    next();
};

const verifyAdmin = (req, res, next) => {
    if (req.user.role !== 'admin') return res.status(403).send({ message: 'Forbidden' });
    next();
};

app.get('/', (req, res) => {
    res.send('WedPlan server is running');
});

app.get('/health', async (req, res) => {
    await database.command({ ping: 1 });
    res.send({ success: true, message: 'MongoDB connected' });
});

// upload related api
app.post('/api/upload', verifyToken, async (req, res) => {
    if (!process.env.IMGBB_API_KEY) {
        return res.status(503).send({ message: 'Image upload service is not configured' });
    }

    const { image, filename } = req.body || {};
    if (typeof image !== 'string' || !image.trim()) {
        return res.status(400).send({ message: 'Image data is required' });
    }

    const base64 = image.includes(',') ? image.slice(image.indexOf(',') + 1) : image;
    const form = new FormData();
    form.append('image', base64);
    if (filename) {
        form.append('name', String(filename).replace(/\.[^.]+$/, '').slice(0, 50) || 'wedplan');
    }

    try {
        const response = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(process.env.IMGBB_API_KEY)}`, {
            method: 'POST',
            body: form,
        });
        const data = await response.json();

        if (!response.ok || !data.success) {
            return res.status(502).send({ message: data?.error?.message || 'Image upload failed' });
        }

        res.status(201).send({
            success: true,
            url: data.data.url,
            displayUrl: data.data.display_url || data.data.url,
            thumbUrl: data.data.thumb?.url || data.data.url,
            deleteUrl: data.data.delete_url || null,
        });
    } catch {
        res.status(502).send({ message: 'Could not reach the image upload service' });
    }
});

// users related apis
app.get('/api/auth/me', verifyToken, (req, res) => {
    res.send({ success: true, user: serializeUser(req.user) });
});

app.patch('/api/users/profile', verifyToken, async (req, res) => {
    const b = req.body || {};
    const allowed = ['name', 'image', 'phone', 'location', 'bio', 'partnerName', 'weddingDate', 'weddingLocation', 'notifyEmail', 'notifyReminders', ...(req.user.role === 'vendor' ? ['businessName'] : [])];
    const update = {};

    for (const k of allowed) {
        if (b[k] !== undefined) update[k] = typeof b[k] === 'string' ? b[k].trim() : b[k];
    }

    if (!Object.keys(update).length) {
        return res.status(400).send({ message: 'No valid profile fields were provided' });
    }
    if (update.name !== undefined && update.name.length < 2) {
        return res.status(400).send({ message: 'Name must be at least 2 characters' });
    }
    if ((update.notifyEmail !== undefined && typeof update.notifyEmail !== 'boolean') || (update.notifyReminders !== undefined && typeof update.notifyReminders !== 'boolean')) {
        return res.status(400).send({ message: 'Notification settings must be true or false' });
    }

    await users.updateOne({ _id: req.user._id }, { $set: { ...update, updatedAt: new Date() } });
    res.send({ success: true, user: serializeUser(await users.findOne({ _id: req.user._id })) });
});

// service related apis
app.get('/api/services', async (req, res) => {
    const limit = Math.min(24, Math.max(1, parseInt(req.query.limit) || 6));
    const all = await findPublicServices(req.query);
    const pages = Math.max(1, Math.ceil(all.length / limit));
    const page = Math.min(Math.max(1, parseInt(req.query.page) || 1), pages);
    res.send({ success: true, items: all.slice((page - 1) * limit, page * limit), total: all.length, page, pages, limit });
});

app.get('/api/services/featured', async (req, res) => {
    const limit = Math.min(12, Math.max(1, parseInt(req.query.limit) || 6));
    res.send({ success: true, items: (await findPublicServices({ sort: 'featured' })).slice(0, limit) });
});

app.get('/api/services/meta', async (req, res) => {
    const raw = await services.find(
        { status: 'approved', isActive: true },
        { projection: { category: 1, location: 1, vendorId: 1 } }
    ).toArray();
    const map = await userMap(raw.map((s) => s.vendorId));
    const list = raw.filter((s) => map[s.vendorId] && !map[s.vendorId].isBlocked);
    res.send({
        success: true,
        categories: CATEGORIES.map((name) => ({ name, count: list.filter((s) => s.category === name).length })),
        locations: [...new Set(list.map((s) => s.location).filter(Boolean))].sort(),
        total: list.length,
    });
});

app.get('/api/services/:id', async (req, res) => {
    const service = ObjectId.isValid(req.params.id)
        ? await services.findOne({ _id: new ObjectId(req.params.id), status: 'approved', isActive: true })
        : null;
    if (!service) {
        return res.status(404).send({ message: 'Service not found or not available for booking' });
    }

    const vendor = ObjectId.isValid(service.vendorId)
        ? await users.findOne({ _id: new ObjectId(service.vendorId) })
        : null;
    if (!vendor || vendor.isBlocked) {
        return res.status(404).send({ message: 'Service not found or not available for booking' });
    }
    res.send({ success: true, service: serializeService(service, vendor) });
});

// vendor service apis
app.get('/api/vendor/services', verifyToken, verifyVendor, async (req, res) => {
    const list = await services.find({ vendorId: req.user._id.toString() }).sort({ createdAt: -1 }).toArray();
    const premium = isPremium(req.user);
    res.send({
        success: true,
        items: list.map((s) => serializeService(s)),
        counts: {
            all: list.length,
            approved: list.filter((s) => s.status === 'approved').length,
            pending: list.filter((s) => s.status === 'pending').length,
            rejected: list.filter((s) => s.status === 'rejected').length,
        },
        isPremium: premium,
        activeLimit: premium ? null : FREE_LIMIT,
        activeCount: list.filter((s) => s.isActive !== false && ['pending', 'approved'].includes(s.status)).length,
    });
});

app.get('/api/vendor/services/:id', verifyToken, verifyVendor, async (req, res) => {
    const service = ObjectId.isValid(req.params.id)
        ? await services.findOne({ _id: new ObjectId(req.params.id), vendorId: req.user._id.toString() })
        : null;
    if (!service) return res.status(404).send({ message: 'Service not found' });
    res.send({ success: true, service: serializeService(service) });
});

app.post('/api/vendor/services', verifyToken, verifyVendor, async (req, res) => {
    const { data, error } = getServiceData(req.body);
    if (error) return res.status(400).send({ message: error });

    const vendorId = req.user._id.toString();
    const activeCount = await services.countDocuments({ vendorId, status: { $in: ['pending', 'approved'] }, isActive: true });
    if (!isPremium(req.user) && activeCount >= FREE_LIMIT) {
        return res.status(403).send({ message: `Free plan is limited to ${FREE_LIMIT} active services. Upgrade to Premium to publish more.` });
    }

    const now = new Date();
    const service = { vendorId, ...data, status: 'pending', isActive: true, createdAt: now, updatedAt: now };
    const result = await services.insertOne(service);
    res.status(201).send({
        success: true,
        message: 'Service submitted for admin approval',
        service: serializeService({ ...service, _id: result.insertedId }),
    });
});

app.patch('/api/vendor/services/:id', verifyToken, verifyVendor, async (req, res) => {
    const vendorId = req.user._id.toString();
    const serviceId = ObjectId.isValid(req.params.id) ? new ObjectId(req.params.id) : null;
    const existing = serviceId ? await services.findOne({ _id: serviceId, vendorId }) : null;
    const { data, error } = getServiceData(req.body, true);

    if (!existing) return res.status(404).send({ message: 'Service not found' });
    if (error) return res.status(400).send({ message: error });
    if (!Object.keys(data).length) {
        return res.status(400).send({ message: 'No valid service fields were provided' });
    }

    const contentChanged = ['serviceName', 'category', 'description', 'price', 'location', 'images']
        .some((k) => data[k] !== undefined && JSON.stringify(data[k]) !== JSON.stringify(existing[k]));

    if (existing.status !== 'pending' && contentChanged) {
        data.status = 'pending';
    }

    const wasCounting = existing.isActive !== false && ['pending', 'approved'].includes(existing.status);
    const willCount = (data.isActive ?? existing.isActive !== false) && ['pending', 'approved'].includes(data.status || existing.status);
    if (willCount && !wasCounting && !isPremium(req.user)) {
        const activeCount = await services.countDocuments({
            vendorId,
            status: { $in: ['pending', 'approved'] },
            isActive: true,
            _id: { $ne: serviceId },
        });
        if (activeCount >= FREE_LIMIT) {
            return res.status(403).send({ message: `Free plan is limited to ${FREE_LIMIT} active services. Upgrade to Premium to publish more.` });
        }
    }

    data.updatedAt = new Date();
    await services.updateOne({ _id: serviceId, vendorId }, { $set: data });
    res.send({
        success: true,
        message: data.status === 'pending' ? 'Service resubmitted for approval' : 'Service updated successfully',
        service: serializeService(await services.findOne({ _id: serviceId })),
    });
});

app.delete('/api/vendor/services/:id', verifyToken, verifyVendor, async (req, res) => {
    const result = ObjectId.isValid(req.params.id)
        ? await services.deleteOne({ _id: new ObjectId(req.params.id), vendorId: req.user._id.toString() })
        : { deletedCount: 0 };
    if (!result.deletedCount) return res.status(404).send({ message: 'Service not found' });
    res.send({ success: true, message: 'Service deleted successfully' });
});

// booking related apis
app.post('/api/bookings', verifyToken, verifyCustomer, async (req, res) => {
    const { serviceId, eventDate, eventLocation, message = '' } = req.body || {};
    const date = new Date(eventDate);
    if (!serviceId || !ObjectId.isValid(serviceId)) {
        return res.status(400).send({ message: 'A valid service is required' });
    }

    const service = await services.findOne({ _id: new ObjectId(serviceId), status: 'approved', isActive: true });
    if (!service) {
        return res.status(400).send({ message: 'This service is not available for booking' });
    }
    const vendor = ObjectId.isValid(service.vendorId)
        ? await users.findOne({ _id: new ObjectId(service.vendorId) })
        : null;
    if (!vendor || vendor.isBlocked) {
        return res.status(400).send({ message: 'This service is not available for booking' });
    }
    if (typeof eventDate !== 'string' || !eventDate.trim() || Number.isNaN(date.getTime())) {
        return res.status(400).send({ message: 'Please provide a valid event date' });
    }
    if (typeof eventLocation !== 'string' || !eventLocation.trim()) {
        return res.status(400).send({ message: 'Event location is required' });
    }

    const day = date.toISOString().slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);
    if (day < today) {
        return res.status(400).send({ message: 'Event date cannot be in the past' });
    }
    const customerId = req.user._id.toString();
    const duplicate = await bookings.findOne({
        serviceId,
        customerId,
        eventDate: day,
        status: { $in: ['pending', 'accepted'] },
    });
    if (duplicate) {
        return res.status(409).send({ message: 'An active booking request already exists for this service on the selected event date' });
    }

    const now = new Date();
    const booking = {
        serviceId,
        vendorId: service.vendorId,
        customerId,
        eventDate: day,
        eventLocation: eventLocation.trim(),
        message: String(message || '').trim(),
        status: 'pending',
        createdAt: now,
        updatedAt: now,
    };
    const result = await bookings.insertOne(booking);
    const [saved] = await addBookingDetails([{ ...booking, _id: result.insertedId }]);
    res.status(201).send({ success: true, message: 'Booking request submitted successfully', booking: saved });
});

app.get('/api/customer/bookings', verifyToken, verifyCustomer, async (req, res) => {
    const customerId = req.user._id.toString();
    const all = await bookings.find({ customerId }).sort({ createdAt: -1 }).toArray();
    const counts = { all: all.length };
    for (const s of ['pending', 'accepted', 'rejected', 'cancelled']) {
        counts[s] = all.filter((b) => b.status === s).length;
    }

    const status = req.query.status;
    const term = String(req.query.search || '').trim().toLowerCase();
    let items = await addBookingDetails(['pending', 'accepted', 'rejected', 'cancelled'].includes(status)
        ? all.filter((b) => b.status === status)
        : all);
    if (term) {
        items = items.filter((i) => [i.service?.serviceName, i.vendor?.name, i.vendor?.contactName, i.eventLocation]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(term)));
    }
    res.send({ success: true, items, counts });
});

app.get('/api/customer/bookings/:id', verifyToken, verifyCustomer, async (req, res) => {
    const booking = ObjectId.isValid(req.params.id) ? await bookings.findOne({ _id: new ObjectId(req.params.id) }) : null;
    if (!booking) return res.status(404).send({ message: 'Booking not found' });
    if (booking.customerId !== req.user._id.toString()) {
        return res.status(403).send({ message: "You cannot access another customer's booking" });
    }

    const [saved] = await addBookingDetails([booking]);
    res.send({ success: true, booking: saved });
});

app.patch('/api/customer/bookings/:id/cancel', verifyToken, verifyCustomer, async (req, res) => {
    const _id = ObjectId.isValid(req.params.id) ? new ObjectId(req.params.id) : null;
    const booking = _id ? await bookings.findOne({ _id }) : null;
    if (!booking) return res.status(404).send({ message: 'Booking not found' });
    if (booking.customerId !== req.user._id.toString()) {
        return res.status(403).send({ message: "You cannot modify another customer's booking" });
    }
    if (booking.status !== 'pending') {
        return res.status(409).send({ message: 'Only pending booking requests can be cancelled' });
    }

    const result = await bookings.updateOne(
        { _id, status: 'pending' },
        { $set: { status: 'cancelled', updatedAt: new Date() } }
    );
    if (!result.matchedCount) {
        return res.status(409).send({ message: 'Only pending booking requests can be cancelled' });
    }
    const [saved] = await addBookingDetails([await bookings.findOne({ _id })]);
    res.send({ success: true, message: 'Booking request cancelled', booking: saved });
});

app.get('/api/vendor/bookings', verifyToken, verifyVendor, async (req, res) => {
    const vendorId = req.user._id.toString();
    const all = await bookings.find({ vendorId }).sort({ createdAt: -1 }).toArray();
    const counts = { all: all.length };
    for (const s of ['pending', 'accepted', 'rejected', 'cancelled']) {
        counts[s] = all.filter((b) => b.status === s).length;
    }

    const status = req.query.status;
    const term = String(req.query.search || '').trim().toLowerCase();
    let items = await addBookingDetails(['pending', 'accepted', 'rejected', 'cancelled'].includes(status)
        ? all.filter((b) => b.status === status)
        : all);
    if (term) {
        items = items.filter((i) => [i.customer?.name, i.customer?.email, i.service?.serviceName, i.eventLocation]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(term)));
    }
    res.send({ success: true, items, counts });
});

app.get('/api/vendor/bookings/:id', verifyToken, verifyVendor, async (req, res) => {
    const booking = ObjectId.isValid(req.params.id) ? await bookings.findOne({ _id: new ObjectId(req.params.id) }) : null;
    if (!booking) return res.status(404).send({ message: 'Booking not found' });
    if (booking.vendorId !== req.user._id.toString()) {
        return res.status(403).send({ message: "You cannot access another vendor's booking" });
    }

    const [saved] = await addBookingDetails([booking]);
    res.send({ success: true, booking: saved });
});

app.patch('/api/vendor/bookings/:id', verifyToken, verifyVendor, async (req, res) => {
    const _id = ObjectId.isValid(req.params.id) ? new ObjectId(req.params.id) : null;
    const booking = _id ? await bookings.findOne({ _id }) : null;
    if (!booking) return res.status(404).send({ message: 'Booking not found' });
    if (booking.vendorId !== req.user._id.toString()) {
        return res.status(403).send({ message: "You cannot modify another vendor's booking" });
    }

    const status = req.body?.status;
    if (!['accepted', 'rejected'].includes(status)) {
        return res.status(400).send({ message: 'Status must be accepted or rejected' });
    }
    if (booking.status !== 'pending') {
        return res.status(409).send({ message: 'Only pending booking requests can be processed' });
    }
    if (status === 'accepted') {
        const conflict = await bookings.findOne({
            _id: { $ne: _id },
            serviceId: booking.serviceId,
            eventDate: booking.eventDate,
            status: 'accepted',
        });
        if (conflict) {
            return res.status(409).send({ message: 'Another booking is already accepted for this service on the selected event date' });
        }
    }

    const result = await bookings.updateOne(
        { _id, status: 'pending' },
        { $set: { status, updatedAt: new Date() } }
    );
    if (!result.matchedCount) {
        return res.status(409).send({ message: 'Only pending booking requests can be processed' });
    }
    const [saved] = await addBookingDetails([await bookings.findOne({ _id })]);
    res.send({
        success: true,
        message: status === 'accepted' ? 'Booking request accepted' : 'Booking request rejected',
        booking: saved,
    });
});

// stats related apis
app.get('/api/vendor/stats', verifyToken, verifyVendor, async (req, res) => {
    const vendorId = req.user._id.toString();
    const premium = isPremium(req.user);
    const list = await services.find({ vendorId }).sort({ createdAt: -1 }).toArray();
    const bookingList = await bookings.find({ vendorId }).sort({ createdAt: -1 }).toArray();
    const activeSlotsUsed = list.filter((s) => s.isActive !== false && ['pending', 'approved'].includes(s.status)).length;

    res.send({
        success: true,
        stats: {
            totalServices: list.length,
            activeServices: list.filter((s) => s.status === 'approved' && s.isActive !== false).length,
            pendingServices: list.filter((s) => s.status === 'pending').length,
            pendingBookings: bookingList.filter((b) => b.status === 'pending').length,
            acceptedBookings: bookingList.filter((b) => b.status === 'accepted').length,
            rejectedBookings: bookingList.filter((b) => b.status === 'rejected').length,
            totalBookings: bookingList.length,
            subscriptionPlan: premium ? 'premium' : 'free',
            subscriptionExpiresAt: req.user.subscriptionExpiresAt || null,
            activeSlotsUsed,
            activeSlotsLimit: premium ? null : FREE_LIMIT,
        },
        recentBookings: await addBookingDetails(bookingList.slice(0, 5)),
        recentServices: list.slice(0, 3).map((s) => serializeService(s)),
    });
});

app.get('/api/customer/stats', verifyToken, verifyCustomer, async (req, res) => {
    const customerId = req.user._id.toString();
    const list = await bookings.find({ customerId }).sort({ createdAt: -1 }).toArray();
    const all = await addBookingDetails(list);
    const count = (s) => list.filter((b) => b.status === s).length;
    const estimatedBudget = all
        .filter((b) => ['pending', 'accepted'].includes(b.status))
        .reduce((sum, b) => sum + (Number(b.service?.price) || 0), 0);

    res.send({
        success: true,
        stats: {
            totalBookings: list.length,
            pendingBookings: count('pending'),
            acceptedBookings: count('accepted'),
            rejectedBookings: count('rejected'),
            cancelledBookings: count('cancelled'),
            estimatedBudget,
        },
        recentBookings: all.slice(0, 4),
    });
});

// admin related apis
app.get('/api/admin/stats', verifyToken, verifyAdmin, async (req, res) => {
    const pendingList = await services.find({ status: 'pending' }).sort({ createdAt: -1 }).limit(5).toArray();
    const recentTx = await transactions.find().sort({ createdAt: -1 }).limit(5).toArray();
    const vendors = await users.find({ role: 'vendor' }).toArray();
    const completed = await transactions.find({ status: 'completed' }).toArray();
    const pendingMap = await userMap(pendingList.map((s) => s.vendorId));
    const txMap = await userMap(recentTx.map((t) => t.vendorId));
    const premium = vendors.filter(isPremium).length;

    res.send({
        success: true,
        stats: {
            totalUsers: await users.countDocuments(),
            totalVendors: vendors.length,
            totalCustomers: await users.countDocuments({ role: 'customer' }),
            totalAdmins: await users.countDocuments({ role: 'admin' }),
            totalServices: await services.countDocuments(),
            pendingServices: await services.countDocuments({ status: 'pending' }),
            totalTransactions: await transactions.countDocuments(),
            totalBookings: await bookings.countDocuments(),
            totalRevenue: completed.reduce((sum, t) => sum + (Number(t.amount) || 0), 0),
        },
        vendorPlanMix: { free: vendors.length - premium, premium, total: vendors.length },
        pendingServices: pendingList.map((s) => serializeService(s, pendingMap[s.vendorId])),
        recentTransactions: recentTx.map((t) => ({
            id: t._id.toString(),
            plan: t.plan || 'premium',
            amount: t.amount || 0,
            currency: t.currency || 'usd',
            status: t.status || 'pending',
            createdAt: t.createdAt || null,
            vendor: publicVendor(txMap[t.vendorId]),
        })),
    });
});

app.get('/api/admin/users', verifyToken, verifyAdmin, async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 8));
    const query = {};

    if (['customer', 'vendor', 'admin'].includes(req.query.role)) {
        query.role = req.query.role;
    }
    if (req.query.search?.trim()) {
        const regex = { $regex: escapeRegex(req.query.search.trim()), $options: 'i' };
        query.$or = [{ name: regex }, { email: regex }, { businessName: regex }];
    }

    const total = await users.countDocuments(query);
    const list = await users.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).toArray();
    res.send({
        success: true,
        items: list.map(serializeUser),
        total,
        page,
        pages: Math.max(1, Math.ceil(total / limit)),
        limit,
        counts: {
            all: await users.countDocuments(),
            vendor: await users.countDocuments({ role: 'vendor' }),
            customer: await users.countDocuments({ role: 'customer' }),
            admin: await users.countDocuments({ role: 'admin' }),
        },
    });
});

app.get('/api/admin/users/:id', verifyToken, verifyAdmin, async (req, res) => {
    const user = ObjectId.isValid(req.params.id) ? await users.findOne({ _id: new ObjectId(req.params.id) }) : null;
    if (!user) return res.status(404).send({ message: 'User not found' });

    const userId = user._id.toString();
    const list = await services.find({ vendorId: userId }).sort({ createdAt: -1 }).toArray();
    const txList = await transactions.find({ vendorId: userId }).sort({ createdAt: -1 }).toArray();
    const totalVolume = txList
        .filter((t) => t.status === 'completed')
        .reduce((sum, t) => sum + (Number(t.amount) || 0), 0);

    res.send({
        success: true,
        user: serializeUser(user),
        services: list.map((s) => serializeService(s)),
        transactions: txList.slice(0, 5).map((t) => ({
            id: t._id.toString(),
            plan: t.plan || 'premium',
            amount: t.amount || 0,
            currency: t.currency || 'usd',
            status: t.status || 'pending',
            createdAt: t.createdAt || null,
        })),
        stats: {
            servicesCount: list.length,
            bookingsCount: await bookings.countDocuments(user.role === 'vendor' ? { vendorId: userId } : { customerId: userId }),
            transactionsCount: txList.length,
            totalVolume,
            totalSpent: totalVolume,
        },
    });
});

app.patch('/api/admin/users/:id/block', verifyToken, verifyAdmin, async (req, res) => {
    if (!ObjectId.isValid(req.params.id)) return res.status(404).send({ message: 'User not found' });
    if (typeof req.body?.isBlocked !== 'boolean') {
        return res.status(400).send({ message: 'isBlocked must be true or false' });
    }

    const _id = new ObjectId(req.params.id);
    const user = await users.findOne({ _id });
    if (!user) return res.status(404).send({ message: 'User not found' });
    if (user.role === 'admin') {
        return res.status(400).send({ message: 'Admin accounts cannot be blocked' });
    }

    await users.updateOne({ _id }, { $set: { isBlocked: req.body.isBlocked, updatedAt: new Date() } });
    res.send({
        success: true,
        message: req.body.isBlocked ? 'User blocked successfully' : 'User unblocked successfully',
        user: serializeUser(await users.findOne({ _id })),
    });
});

app.get('/api/admin/services', verifyToken, verifyAdmin, async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 8));
    const all = await services.find().sort({ createdAt: -1 }).toArray();
    const map = await userMap(all.map((s) => s.vendorId));
    const term = String(req.query.search || '').trim().toLowerCase();
    const counts = {
        all: all.length,
        pending: all.filter((s) => s.status === 'pending').length,
        approved: all.filter((s) => s.status === 'approved').length,
        rejected: all.filter((s) => s.status === 'rejected').length,
    };

    let items = all.map((s) => serializeService(s, map[s.vendorId]));
    if (req.query.status) {
        items = items.filter((i) => i.status === req.query.status);
    }
    if (term) {
        items = items.filter((i) => [i.serviceName, i.vendor?.name, i.vendor?.contactName, i.category]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(term)));
    }

    const pages = Math.max(1, Math.ceil(items.length / limit));
    const safePage = Math.min(page, pages);
    res.send({
        success: true,
        items: items.slice((safePage - 1) * limit, safePage * limit),
        total: items.length,
        page: safePage,
        pages,
        limit,
        counts,
    });
});

app.get('/api/admin/services/:id', verifyToken, verifyAdmin, async (req, res) => {
    const service = ObjectId.isValid(req.params.id) ? await services.findOne({ _id: new ObjectId(req.params.id) }) : null;
    if (!service) return res.status(404).send({ message: 'Service not found' });

    const vendor = ObjectId.isValid(service.vendorId)
        ? await users.findOne({ _id: new ObjectId(service.vendorId) })
        : null;
    res.send({ success: true, service: serializeService(service, vendor), vendor: serializeUser(vendor) });
});

app.patch('/api/admin/services/:id/status', verifyToken, verifyAdmin, async (req, res) => {
    const status = req.body?.status;
    if (!['pending', 'approved', 'rejected'].includes(status)) {
        return res.status(400).send({ message: 'Status must be pending, approved or rejected' });
    }

    const _id = ObjectId.isValid(req.params.id) ? new ObjectId(req.params.id) : null;
    const service = _id ? await services.findOne({ _id }) : null;
    if (!service) return res.status(404).send({ message: 'Service not found' });

    const vendor = ObjectId.isValid(service.vendorId)
        ? await users.findOne({ _id: new ObjectId(service.vendorId) })
        : null;

    if (status === 'approved' && service.isActive !== false && vendor && !isPremium(vendor)) {
        const count = await services.countDocuments({
            vendorId: service.vendorId,
            status: 'approved',
            isActive: true,
            _id: { $ne: _id },
        });
        if (count >= FREE_LIMIT) {
            return res.status(400).send({ message: `This vendor's free plan allows a maximum of ${FREE_LIMIT} active services` });
        }
    }

    await services.updateOne({ _id }, { $set: { status, updatedAt: new Date() } });
    res.send({
        success: true,
        message: status === 'approved' ? 'Service approved and published' : status === 'rejected' ? 'Service rejected' : 'Service status updated',
        service: serializeService(await services.findOne({ _id }), vendor),
    });
});

app.delete('/api/admin/services/:id', verifyToken, verifyAdmin, async (req, res) => {
    const result = ObjectId.isValid(req.params.id)
        ? await services.deleteOne({ _id: new ObjectId(req.params.id) })
        : { deletedCount: 0 };
    if (!result.deletedCount) return res.status(404).send({ message: 'Service not found' });
    await bookings.updateMany({ serviceId: req.params.id, status: 'pending' }, { $set: { status: 'cancelled', updatedAt: new Date() } });
    res.send({ success: true, message: 'Service deleted' });
});

app.get('/api/admin/transactions', verifyToken, verifyAdmin, async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 8));
    const all = await transactions.find().sort({ createdAt: -1 }).toArray();
    const map = await userMap(all.map((t) => t.vendorId));
    const term = String(req.query.search || '').trim().toLowerCase();
    const completed = all.filter((t) => t.status === 'completed');
    const summary = {
        totalTransactions: all.length,
        completedCount: completed.length,
        completedAmount: completed.reduce((sum, t) => sum + (Number(t.amount) || 0), 0),
        pendingCount: all.filter((t) => t.status === 'pending').length,
    };
    const counts = {
        all: all.length,
        completed: completed.length,
        pending: summary.pendingCount,
        failed: all.filter((t) => t.status === 'failed').length,
    };

    let items = all.map((t) => ({
        id: t._id.toString(),
        code: `TXN-${t._id.toString().slice(-4).toUpperCase()}`,
        vendorId: t.vendorId,
        plan: t.plan || 'premium',
        amount: t.amount || 0,
        currency: t.currency || 'usd',
        stripeSessionId: t.stripeSessionId || null,
        stripeSubscriptionId: t.stripeSubscriptionId || null,
        status: t.status || 'pending',
        createdAt: t.createdAt || null,
        vendor: publicVendor(map[t.vendorId]),
    }));
    if (req.query.status) {
        items = items.filter((i) => i.status === req.query.status);
    }
    if (term) {
        items = items.filter((i) => [i.code, i.id, i.stripeSessionId, i.vendor?.name, i.vendor?.contactName]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(term)));
    }

    const pages = Math.max(1, Math.ceil(items.length / limit));
    const safePage = Math.min(page, pages);
    res.send({
        success: true,
        items: items.slice((safePage - 1) * limit, safePage * limit),
        total: items.length,
        page: safePage,
        pages,
        limit,
        summary,
        counts,
    });
});

// subscription related apis
app.post('/api/subscription/checkout', verifyToken, verifyVendor, async (req, res) => {
    if (isPremium(req.user)) {
        return res.status(400).send({ message: 'You already have an active Premium subscription' });
    }
    if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
        return res.status(503).send({ message: 'Stripe is not configured on the server' });
    }

    const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        allowed_payment_method_types: ['card'],
        line_items: [{
            price_data: {
                currency: 'usd',
                product_data: { name: 'WedPlan Premium Vendor' },
                unit_amount: PREMIUM_PRICE * 100,
                recurring: { interval: 'month' },
            },
            quantity: 1,
        }],
        customer_email: req.user.email,
        client_reference_id: req.user._id.toString(),
        metadata: { vendorId: req.user._id.toString(), plan: 'premium' },
        subscription_data: { metadata: { vendorId: req.user._id.toString(), plan: 'premium' } },
        success_url: `${clientUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${clientUrl}/payment/cancel`,
    });

    const now = new Date();
    await transactions.insertOne({
        vendorId: req.user._id.toString(),
        plan: 'premium',
        amount: PREMIUM_PRICE,
        currency: 'usd',
        stripeSessionId: session.id,
        stripeSubscriptionId: typeof session.subscription === 'string' ? session.subscription : session.subscription?.id || null,
        status: 'pending',
        createdAt: now,
        updatedAt: now,
    });
    res.status(201).send({ success: true, url: session.url, sessionId: session.id });
});

app.get('/api/subscription/session-status', verifyToken, verifyVendor, async (req, res) => {
    const sessionId = String(req.query.sessionId || '').trim();
    if (!sessionId) return res.status(400).send({ message: 'sessionId is required' });

    const transaction = await transactions.findOne({ stripeSessionId: sessionId, vendorId: req.user._id.toString() });
    if (!transaction) return res.status(404).send({ message: 'Transaction not found' });

    res.send({
        success: true,
        status: transaction.status,
        plan: isPremium(req.user) ? 'premium' : 'free',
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
});

app.post('/api/subscription/cancel', verifyToken, verifyVendor, async (req, res) => {
    if (!isPremium(req.user)) {
        return res.status(400).send({ message: 'You do not have an active Premium subscription' });
    }
    if (!stripe) {
        return res.status(503).send({ message: 'Stripe is not configured on the server' });
    }

    const transaction = await transactions.findOne(
        { vendorId: req.user._id.toString(), status: 'completed', stripeSubscriptionId: { $ne: null } },
        { sort: { createdAt: -1 } }
    );
    if (!transaction?.stripeSubscriptionId) {
        return res.status(404).send({ message: 'No active Stripe subscription was found' });
    }

    await stripe.subscriptions.cancel(transaction.stripeSubscriptionId);
    res.send({
        success: true,
        message: 'Subscription cancellation requested. Premium access will be removed once confirmed.',
    });
});

app.use((req, res) => {
    res.status(404).send({ message: 'Route not found' });
});

app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400 && 'body' in err)) {
        return res.status(400).send({ message: 'Invalid JSON payload' });
    }
    if (err.type === 'entity.too.large') {
        return res.status(413).send({ message: 'Request body is too large' });
    }
    const status = Number(err.status || err.statusCode) || 500;
    if (status >= 500) console.error(err);
    res.status(status).send({ message: status >= 500 ? 'Internal server error' : (err.message || 'Request failed') });
});

if (!process.env.VERCEL) {
    app.listen(port, () => {
        console.log(`WedPlan server is running on port ${port}`);
    });
}

export default app;
