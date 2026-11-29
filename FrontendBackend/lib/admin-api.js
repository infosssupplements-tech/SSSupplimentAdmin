import { ObjectId } from "mongodb";
import bcrypt from "bcryptjs";
import { currentIdentity, database } from "./inventory-server.js";

class ApiError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const ok = (data, status = 200, extra = {}) => Response.json({ success: true, data, ...extra }, { status });
const fail = (message, status = 400) => Response.json({ success: false, error: message }, { status });
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const idOf = (value) => (typeof value === "string" && ObjectId.isValid(value) ? new ObjectId(value) : null);
const asId = (doc) => (doc?._id instanceof ObjectId ? doc._id.toHexString() : doc?._id);

function serialize(value) {
  if (value instanceof ObjectId) return value.toHexString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(serialize);
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, serialize(item)]));
  return value;
}

function sanitize(value, depth = 0) {
  if (depth > 12) throw new ApiError("Request data is nested too deeply.");
  if (Array.isArray(value)) return value.slice(0, 1000).map((item) => sanitize(item, depth + 1));
  if (isRecord(value)) {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (!key || key.startsWith("$") || key.includes(".") || ["__proto__", "prototype", "constructor"].includes(key)) {
        throw new ApiError("Request contains an invalid field name.");
      }
      result[key] = sanitize(item, depth + 1);
    }
    return result;
  }
  if (typeof value === "string" && value.length > 20000) throw new ApiError("A text field is too long.");
  return value;
}

async function readBody(request) {
  try {
    const body = await request.json();
    if (!isRecord(body)) throw new ApiError("A JSON object is required.");
    return sanitize(body);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("A valid JSON request body is required.");
  }
}

function pagination(url) {
  const page = Math.max(1, Math.min(100000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
  const pageSize = Math.max(1, Math.min(100, Number.parseInt(url.searchParams.get("page_size") || "20", 10) || 20));
  return { page, pageSize, skip: (page - 1) * pageSize };
}

function searchFilter(search, fields) {
  const text = String(search || "").trim().slice(0, 100);
  if (!text) return {};
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return { $or: fields.map((field) => ({ [field]: { $regex: escaped, $options: "i" } })) };
}

function filterBody(body, allowed) {
  return Object.fromEntries(Object.entries(body).filter(([key]) => allowed.has(key)));
}

function userView(user) {
  if (!user) return null;
  const result = { ...user };
  delete result.password;
  delete result.passwordHash;
  delete result.password_hash;
  return serialize(result);
}

function getIdQuery(value, customField) {
  const objectId = idOf(value);
  if (!objectId) return customField ? { [customField]: value } : null;
  return customField ? { $or: [{ _id: objectId }, { [customField]: value }] } : { _id: objectId };
}

function validateText(value, label, max = 200) {
  const text = String(value ?? "").trim();
  if (!text || text.length > max) throw new ApiError(`${label} is required and must be no more than ${max} characters.`);
  return text;
}

function positiveNumber(value, label, { integer = false, minimum = 0, maximum = 100000000 } = {}) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < minimum || number > maximum || (integer && !Number.isInteger(number))) {
    throw new ApiError(`${label} is invalid.`);
  }
  return number;
}

function validDate(value, label, optional = false) {
  if ((value === undefined || value === null || value === "") && optional) return null;
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) throw new ApiError(`${label} must be a valid date.`);
  return date;
}

function pagedResult(data, total, page, pageSize) {
  return ok(data.map(serialize), 200, { total, page, page_size: pageSize, total_pages: Math.ceil(total / pageSize) });
}

async function listResource(collection, request, filter, sort = { created_at: -1, createdAt: -1 }) {
  const url = new URL(request.url);
  const { page, pageSize, skip } = pagination(url);
  const total = await collection.countDocuments(filter);
  const data = await collection.find(filter).sort(sort).skip(skip).limit(pageSize).toArray();
  return pagedResult(data, total, page, pageSize);
}

async function dashboard(db) {
  const orders = db.collection("orders");
  const [totalUsers, totalOrders, totalProducts, totalReferrals, pendingOrders, revenue, recentOrders, recentReferrals] = await Promise.all([
    db.collection("users").countDocuments({}),
    orders.countDocuments({}),
    db.collection("products").countDocuments({ active: { $ne: false } }),
    db.collection("referrals").countDocuments({}),
    orders.countDocuments({ status: "pending" }),
    orders.aggregate([{ $match: { status: { $in: ["confirmed", "shipped", "delivered"] } } }, { $group: { _id: null, total: { $sum: "$cash_paid" } } }]).toArray(),
    orders.find({}).sort({ created_at: -1, createdAt: -1 }).limit(8).toArray(),
    db.collection("referrals").find({}).sort({ created_at: -1, createdAt: -1 }).limit(8).toArray(),
  ]);
  return ok({ total_users: totalUsers, total_orders: totalOrders, total_products: totalProducts, total_referrals: totalReferrals, total_revenue: revenue[0]?.total || 0, pending_orders: pendingOrders, recent_orders: recentOrders.map(serialize), recent_referrals: recentReferrals.map(serialize) });
}

async function usersRoute(db, request, parts) {
  const collection = db.collection("users");
  const method = request.method;
  if (parts.length === 1 && method === "GET") {
    const url = new URL(request.url);
    const filter = searchFilter(url.searchParams.get("search"), ["name", "email", "phone"]);
    const { page, pageSize, skip } = pagination(url);
    const total = await collection.countDocuments(filter);
    const users = await collection.find(filter, { projection: { password: 0, passwordHash: 0, password_hash: 0 } }).sort({ created_at: -1, createdAt: -1 }).skip(skip).limit(pageSize).toArray();
    return pagedResult(users, total, page, pageSize);
  }
  if (parts.length === 1 && method === "POST") {
    const body = await readBody(request);
    const name = validateText(body.name, "Name", 120);
    const email = validateText(body.email, "Email", 254).toLowerCase();
    const phone = validateText(body.phone, "Phone", 40);
    const password = String(body.password || "");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError("Enter a valid email address.");
    if (password.length < 12 || password.length > 256) throw new ApiError("A password of at least 12 characters is required.");
    if (await collection.findOne({ $or: [{ email }, { phone }] }, { projection: { _id: 1 } })) throw new ApiError("A user with this email or phone already exists.", 409);
    const user = { name, email, phone, password: await bcrypt.hash(password, 12), points: positiveNumber(body.points ?? 0, "Points", { integer: true }), referral_code: String(body.referral_code || "").trim(), created_at: new Date(), updated_at: new Date() };
    const result = await collection.insertOne(user);
    return ok(userView({ ...user, _id: result.insertedId }), 201);
  }
  if (parts.length === 3 && parts[2] === "addresses" && method === "GET") {
    const userId = parts[1];
    const query = idOf(userId);
    const orders = await db.collection("orders").find({ $or: [{ user_id: userId }, ...(query ? [{ user_id: query }] : [])] }, { projection: { address: 1, created_at: 1, createdAt: 1 } }).sort({ created_at: -1, createdAt: -1 }).limit(500).toArray();
    return ok(orders.map((order) => serialize(order.address)).filter(Boolean));
  }
  if (parts.length === 2) {
    const query = getIdQuery(parts[1]);
    if (!query) return fail("User not found.", 404);
    if (method === "GET") {
      const user = await collection.findOne(query, { projection: { password: 0, passwordHash: 0, password_hash: 0 } });
      return user ? ok(serialize(user)) : fail("User not found.", 404);
    }
    if (method === "PUT") {
      const body = await readBody(request);
      if (Object.hasOwn(body, "password")) throw new ApiError("Use the dedicated password flow to change passwords.");
      const fields = filterBody(body, new Set(["name", "email", "phone", "points", "referral_code"]));
      if (fields.name !== undefined) fields.name = validateText(fields.name, "Name", 120);
      if (fields.email !== undefined) {
        fields.email = validateText(fields.email, "Email", 254).toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email)) throw new ApiError("Enter a valid email address.");
      }
      if (fields.phone !== undefined) fields.phone = validateText(fields.phone, "Phone", 40);
      if (fields.points !== undefined) fields.points = positiveNumber(fields.points, "Points", { integer: true });
      fields.updated_at = new Date();
      const result = await collection.updateOne(query, { $set: fields });
      if (!result.matchedCount) return fail("User not found.", 404);
      return ok(userView(await collection.findOne(query, { projection: { password: 0, passwordHash: 0, password_hash: 0 } })));
    }
    if (method === "DELETE") {
      const result = await collection.deleteOne(query);
      return result.deletedCount ? ok({ deleted: true }) : fail("User not found.", 404);
    }
  }
  return fail("Method or user route not found.", 405);
}

const referralFields = new Set(["referrer_id", "referred_user", "referrer_points", "referee_points", "status"]);
const orderFields = new Set(["order_id", "user_id", "items", "address", "payment_method", "status", "cash_paid", "payment_status", "shipping", "coins_used", "earned_points"]);
const productFields = new Set(["id", "name", "brand", "category", "price", "unitPrice", "inStock", "description", "image", "sku", "barcode", "lowStockThreshold", "active"]);
const orderStatuses = new Set(["pending", "confirmed", "packed_and_ready", "shipped", "out_for_delivery", "delivered", "cancelled"]);

async function genericResource(db, request, parts, kind) {
  const collection = db.collection(kind);
  const fields = kind === "orders" ? orderFields : kind === "products" ? productFields : referralFields;
  const method = request.method;
  if (parts.length === 1 && method === "GET") {
    const url = new URL(request.url);
    const filter = {};
    const search = searchFilter(url.searchParams.get("search"), kind === "orders" ? ["order_id", "address.fullName", "address.phone"] : kind === "products" ? ["name", "brand", "category"] : ["referred_user.name", "referred_user.email", "referrer_id"]);
    Object.assign(filter, search);
    if (kind === "orders") {
      const status = url.searchParams.get("status");
      const paymentMethod = url.searchParams.get("payment_method");
      if (status) filter.status = status;
      if (paymentMethod) filter.payment_method = paymentMethod;
    }
    if (kind === "referrals") {
      const status = url.searchParams.get("status");
      if (status) filter.status = status;
    }
    if (kind === "products") {
      for (const key of ["category", "brand"]) if (url.searchParams.get(key)) filter[key] = url.searchParams.get(key);
      const inStock = url.searchParams.get("inStock");
      if (inStock === "true" || inStock === "false") filter.inStock = inStock === "true";
    }
    const { page, pageSize, skip } = pagination(url);
    const total = await collection.countDocuments(filter);
    const rows = await collection.find(filter).sort({ created_at: -1, createdAt: -1 }).skip(skip).limit(pageSize).toArray();
    const mapped = kind === "products" ? rows.map((product) => ({ ...product, id: product.id || asId(product), price: product.price ?? product.unitPrice ?? 0, inStock: product.inStock ?? true })) : rows;
    return pagedResult(mapped, total, page, pageSize);
  }
  if (parts.length === 1 && method === "POST") {
    const body = filterBody(await readBody(request), fields);
    if (kind === "products") {
      body.name = validateText(body.name, "Product name", 160);
      body.category = validateText(body.category, "Category", 100);
      const price = positiveNumber(body.price ?? body.unitPrice, "Price", { minimum: 0, maximum: 10000000 });
      body.price = price;
      body.unitPrice = price;
      body.inStock = body.inStock !== false;
      body.active = body.active !== false;
      if (body.sku) body.sku = validateText(body.sku, "SKU", 80).toUpperCase();
      if (body.barcode) body.barcode = validateText(body.barcode, "Barcode", 100);
    }
    if (kind === "orders") {
      if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 100) throw new ApiError("An order must include between 1 and 100 items.");
      if (body.status && !orderStatuses.has(body.status)) throw new ApiError("Unsupported order status.");
      body.status ||= "pending";
      body.cash_paid = positiveNumber(body.cash_paid ?? 0, "Cash paid", { maximum: 100000000 });
    }
    if (kind === "referrals") {
      body.referrer_id = validateText(body.referrer_id, "Referrer ID", 128);
      if (!isRecord(body.referred_user)) throw new ApiError("Referred user details are required.");
      body.status = validateText(body.status || "pending", "Status", 40);
      body.referrer_points = positiveNumber(body.referrer_points ?? 0, "Referrer points", { integer: true });
      body.referee_points = positiveNumber(body.referee_points ?? 0, "Referee points", { integer: true });
    }
    const now = new Date();
    const result = await collection.insertOne({ ...body, created_at: now, updated_at: now });
    return ok(serialize({ ...body, _id: result.insertedId, created_at: now, updated_at: now }), 201);
  }
  if (parts.length === 2) {
    const query = getIdQuery(parts[1], kind === "products" ? "id" : kind === "orders" ? "order_id" : null);
    if (!query) return fail(`${kind.slice(0, -1)} not found.`, 404);
    if (method === "GET") {
      const document = await collection.findOne(query);
      if (!document) return fail(`${kind.slice(0, -1)} not found.`, 404);
      if (kind === "products") return ok(serialize({ ...document, id: document.id || asId(document), price: document.price ?? document.unitPrice ?? 0, inStock: document.inStock ?? true }));
      return ok(serialize(document));
    }
    if (method === "PUT") {
      const body = filterBody(await readBody(request), fields);
      if (kind === "products") {
        if (body.name !== undefined) body.name = validateText(body.name, "Product name", 160);
        if (body.category !== undefined) body.category = validateText(body.category, "Category", 100);
        if (body.price !== undefined || body.unitPrice !== undefined) {
          const price = positiveNumber(body.price ?? body.unitPrice, "Price", { maximum: 10000000 });
          body.price = price;
          body.unitPrice = price;
        }
      }
      if (kind === "orders" && body.status !== undefined && !orderStatuses.has(body.status)) throw new ApiError("Unsupported order status.");
      if (kind === "orders" && body.cash_paid !== undefined) body.cash_paid = positiveNumber(body.cash_paid, "Cash paid", { maximum: 100000000 });
      body.updated_at = new Date();
      const result = await collection.updateOne(query, { $set: body });
      if (!result.matchedCount) return fail(`${kind.slice(0, -1)} not found.`, 404);
      return ok(serialize(await collection.findOne(query)));
    }
    if (method === "DELETE") {
      if (kind === "products") {
        const result = await collection.updateOne(query, { $set: { active: false, updated_at: new Date() } });
        return result.matchedCount ? ok({ deleted: true, archived: true }) : fail("Product not found.", 404);
      }
      const result = await collection.deleteOne(query);
      return result.deletedCount ? ok({ deleted: true }) : fail(`${kind.slice(0, -1)} not found.`, 404);
    }
  }
  if (kind === "orders" && parts.length === 3 && parts[2] === "status" && method === "PATCH") {
    const body = await readBody(request);
    const status = String(body.status || "");
    if (!orderStatuses.has(status)) throw new ApiError("Unsupported order status.");
    const query = getIdQuery(parts[1], "order_id");
    const result = await collection.updateOne(query, { $set: { status, status_changed_at: new Date(), updated_at: new Date() } });
    if (!result.matchedCount) return fail("Order not found.", 404);
    return ok(serialize(await collection.findOne(query)));
  }
  return fail("Method or resource route not found.", 405);
}

function inventoryCollection(db, type) {
  if (type === "supplements") return db.collection("supplement_inventory");
  if (type === "sports") return db.collection("sports_inventory");
  return null;
}

function validateInventory(body, type, current = {}) {
  const merged = { ...current, ...body };
  const pcs = positiveNumber(merged.pcs, "Stock quantity", { integer: true, maximum: 10000000 });
  const price = positiveNumber(merged.price, "Price", { maximum: 10000000 });
  const name = validateText(merged.name, "Name", 160);
  const distributor = validateText(merged.distributor, "Distributor", 160);
  const result = { ...merged, name, distributor, pcs, price, total: pcs * price, updated_at: new Date() };
  if (type === "supplements") {
    result.batch_code = validateText(merged.batch_code, "Batch code", 100);
    result.mfg_date = validDate(merged.mfg_date, "Manufacturing date");
    result.exp_date = validDate(merged.exp_date, "Expiry date");
    if (result.exp_date <= result.mfg_date) throw new ApiError("Expiry date must be after the manufacturing date.");
  } else {
    result.size = validateText(merged.size, "Size", 80);
  }
  delete result._id;
  return result;
}

async function inventoryRoute(db, request, parts) {
  const method = request.method;
  const url = new URL(request.url);
  if (parts.length === 2 && parts[1] === "dashboard" && method === "GET") {
    const [supplements, sports, bills] = await Promise.all([
      db.collection("supplement_inventory").find({}).sort({ exp_date: 1 }).limit(10000).toArray(),
      db.collection("sports_inventory").find({}).limit(10000).toArray(),
      db.collection("bills").countDocuments({}),
    ]);
    const supplementValue = supplements.reduce((sum, item) => sum + Number(item.total ?? (Number(item.pcs || 0) * Number(item.price || 0))), 0);
    const sportsValue = sports.reduce((sum, item) => sum + Number(item.total ?? (Number(item.pcs || 0) * Number(item.price || 0))), 0);
    return ok({ total_products: supplements.length + sports.length, total_value: supplementValue + sportsValue, total_supplements: supplements.length, total_sports: sports.length, near_expiry_products: supplements.filter((item) => item.pcs > 0).map(serialize), total_bills: bills });
  }
  if (parts.length === 2 && parts[1] === "total-products" && method === "GET") {
    const [supplements, sports] = await Promise.all([
      db.collection("supplement_inventory").find({}).sort({ created_at: -1 }).limit(10000).toArray(),
      db.collection("sports_inventory").find({}).sort({ created_at: -1 }).limit(10000).toArray(),
    ]);
    return ok({ supplements: supplements.map(serialize), sports: sports.map(serialize) });
  }
  if (parts.length === 2 && parts[1] === "near-expiry" && method === "GET") {
    const rows = await db.collection("supplement_inventory").find({ pcs: { $gt: 0 } }).sort({ exp_date: 1 }).limit(1000).toArray();
    return ok(rows.map(serialize));
  }
  if (parts.length === 2 && parts[1] === "bills") return billsRoute(db, request, parts.slice(2));
  if (parts.length >= 2 && ["supplements", "sports"].includes(parts[1])) {
    const type = parts[1];
    const collection = inventoryCollection(db, type);
    const itemId = parts[2];
    if (!itemId && method === "GET") {
      const filter = searchFilter(url.searchParams.get("search"), type === "supplements" ? ["name", "batch_code", "distributor"] : ["name", "size", "distributor"]);
      const { page, pageSize, skip } = pagination(url);
      const [total, totalValue, rows] = await Promise.all([
        collection.countDocuments(filter),
        collection.aggregate([{ $match: filter }, { $group: { _id: null, value: { $sum: "$total" } } }]).toArray(),
        collection.find(filter).sort({ created_at: -1 }).skip(skip).limit(pageSize).toArray(),
      ]);
      return Response.json({ success: true, data: rows.map(serialize), total, page, page_size: pageSize, total_pages: Math.ceil(total / pageSize), total_value: totalValue[0]?.value || 0 });
    }
    if (!itemId && method === "POST") {
      const body = await readBody(request);
      const document = validateInventory(body, type);
      if (type === "supplements" && await collection.findOne({ batch_code: document.batch_code }, { projection: { _id: 1 } })) throw new ApiError("A supplement with this batch code already exists.", 409);
      document.created_at = new Date();
      const result = await collection.insertOne(document);
      return ok(serialize({ ...document, _id: result.insertedId }), 201);
    }
    if (itemId) {
      const id = idOf(itemId);
      if (!id) return fail("Invalid inventory item ID.", 400);
      if (method === "GET") {
        const item = await collection.findOne({ _id: id });
        return item ? ok(serialize(item)) : fail("Inventory item not found.", 404);
      }
      if (method === "PUT") {
        const body = await readBody(request);
        const existing = await collection.findOne({ _id: id });
        if (!existing) return fail("Inventory item not found.", 404);
        const document = validateInventory(body, type, existing);
        const result = await collection.updateOne({ _id: id }, { $set: document });
        return result.matchedCount ? ok(serialize(await collection.findOne({ _id: id }))) : fail("Inventory item not found.", 404);
      }
      if (method === "DELETE") {
        const result = await collection.deleteOne({ _id: id });
        return result.deletedCount ? ok({ deleted: true }) : fail("Inventory item not found.", 404);
      }
    }
  }
  return fail("Inventory route not found.", 404);
}

async function getBill(db, query) {
  const bill = await db.collection("bills").findOne(query);
  if (!bill) return null;
  const items = await db.collection("bill_items").find({ bill_id: bill._id }).sort({ created_at: 1 }).toArray();
  return serialize({ ...bill, items });
}

async function billsRoute(db, request, parts) {
  const bills = db.collection("bills");
  const itemsCollection = db.collection("bill_items");
  if (parts.length === 0 && request.method === "GET") {
    const rows = await bills.find({}).sort({ created_at: -1 }).limit(5000).toArray();
    const items = rows.length ? await itemsCollection.find({ bill_id: { $in: rows.map((bill) => bill._id) } }).sort({ created_at: 1 }).toArray() : [];
    const byBill = new Map();
    for (const item of items) {
      const key = String(item.bill_id);
      if (!byBill.has(key)) byBill.set(key, []);
      byBill.get(key).push(item);
    }
    return ok(rows.map((bill) => serialize({ ...bill, items: byBill.get(String(bill._id)) || [] })));
  }
  if (parts.length === 0 && request.method === "POST") {
    const body = await readBody(request);
    const customerName = validateText(body.customer_name, "Customer name", 160);
    const customerPhone = validateText(body.customer_phone, "Customer phone", 60);
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > 100) throw new ApiError("A bill must contain between 1 and 100 items.");
    const prepared = body.items.map((item) => {
      if (!isRecord(item)) throw new ApiError("Each bill item must be an object.");
      const type = String(item.product_type || "");
      if (!inventoryCollection(db, type === "supplement" ? "supplements" : type === "sports" ? "sports" : "")) throw new ApiError("Product type must be supplement or sports.");
      const productId = idOf(String(item.product_id || ""));
      if (!productId) throw new ApiError("Each bill item must reference a valid inventory item.");
      const quantity = positiveNumber(item.quantity, "Quantity", { integer: true, minimum: 1, maximum: 100000 });
      const discount = positiveNumber(item.discount_percent ?? 0, "Discount", { maximum: 100 });
      return { type, productId, quantity, discount };
    });
    const session = db.client.startSession();
    const billId = new ObjectId();
    const now = new Date();
    let createdBill;
    try {
      await session.withTransaction(async () => {
        const savedItems = [];
        for (const line of prepared) {
          const collection = inventoryCollection(db, line.type === "supplement" ? "supplements" : "sports");
          const product = await collection.findOne({ _id: line.productId }, { session });
          if (!product) throw new ApiError("An inventory item in this bill was not found.", 404);
          if (Number(product.pcs) < line.quantity) throw new ApiError(`Not enough stock for ${product.name}.`, 409);
          const price = positiveNumber(product.price, "Inventory price", { maximum: 10000000 });
          const total = Math.round(price * line.quantity * (1 - line.discount / 100) * 100) / 100;
          const stockUpdate = await collection.updateOne({ _id: line.productId, pcs: { $gte: line.quantity } }, { $inc: { pcs: -line.quantity }, $set: { total: Math.max(0, (Number(product.pcs) - line.quantity) * price), updated_at: now } }, { session });
          if (!stockUpdate.modifiedCount) throw new ApiError(`Not enough stock for ${product.name}.`, 409);
          savedItems.push({ product_type: line.type, product_id: line.productId, name: String(product.name), quantity: line.quantity, price, discount_percent: line.discount, total, bill_id: billId, created_at: now });
        }
        const counterResult = await db.collection("counters").findOneAndUpdate({ _id: "bill-number" }, { $inc: { value: 1 } }, { upsert: true, returnDocument: "after", session });
        const counter = counterResult?.value || counterResult;
        const billNumber = `BILL-${String(counter?.value || 1).padStart(4, "0")}`;
        const totalAmount = Math.round(savedItems.reduce((sum, item) => sum + item.total, 0) * 100) / 100;
        createdBill = { _id: billId, bill_number: billNumber, customer_name: customerName, customer_phone: customerPhone, customer_address: String(body.customer_address || "").slice(0, 1000), total_amount: totalAmount, status: "completed", items_count: savedItems.length, created_at: now, updated_at: now };
        await bills.insertOne(createdBill, { session });
        if (savedItems.length) await itemsCollection.insertMany(savedItems, { session });
      });
    } finally {
      await session.endSession();
    }
    return ok(await getBill(db, { _id: billId }), 201);
  }
  if (parts.length === 1) {
    const id = idOf(parts[0]);
    if (!id) return fail("Invalid bill ID.", 400);
    if (request.method === "GET") {
      const bill = await getBill(db, { _id: id });
      return bill ? ok(bill) : fail("Bill not found.", 404);
    }
    if (request.method === "PUT") {
      const body = await readBody(request);
      if (body.action !== "complete") throw new ApiError("Only the complete action is supported.");
      const session = db.client.startSession();
      try {
        let missing = false;
        await session.withTransaction(async () => {
          const bill = await bills.findOne({ _id: id }, { session });
          if (!bill) { missing = true; return; }
          if (bill.status === "completed") throw new ApiError("Bill is already completed.", 409);
          const lines = await itemsCollection.find({ bill_id: id }, { session }).toArray();
          for (const line of lines) {
            const collection = inventoryCollection(db, line.product_type === "supplement" ? "supplements" : "sports");
            if (!collection) throw new ApiError("Bill contains an unsupported inventory type.");
            const productId = idOf(String(line.product_id));
            if (!productId) throw new ApiError("Bill contains an invalid inventory item.");
            const updated = await collection.updateOne({ _id: productId, pcs: { $gte: line.quantity } }, { $inc: { pcs: -line.quantity }, $set: { updated_at: new Date() } }, { session });
            if (!updated.modifiedCount) throw new ApiError(`Not enough stock to complete ${line.name}.`, 409);
          }
          await bills.updateOne({ _id: id, status: { $ne: "completed" } }, { $set: { status: "completed", updated_at: new Date() } }, { session });
        });
        if (missing) return fail("Bill not found.", 404);
      } finally {
        await session.endSession();
      }
      return ok(await getBill(db, { _id: id }));
    }
    if (request.method === "DELETE") {
      const bill = await bills.findOne({ _id: id });
      if (!bill) return fail("Bill not found.", 404);
      if (bill.status === "completed") throw new ApiError("Completed bills cannot be deleted.", 409);
      await itemsCollection.deleteMany({ bill_id: id });
      await bills.deleteOne({ _id: id, status: { $ne: "completed" } });
      return ok({ deleted: true });
    }
  }
  return fail("Bill route not found.", 404);
}

export async function handleAdminApi(request, path) {
  try {
    const parts = Array.isArray(path) ? path : [];
    if (parts.length === 1 && parts[0] === "test" && request.method === "POST") return Response.json({ ok: true });
    const identity = await currentIdentity();
    if (!identity || identity.role !== "SUPER_ADMIN") return fail("Unauthorized", 401);
    if (parts[0] === "dashboard" && parts.length === 1 && request.method === "GET") return dashboard(await database());
    const db = await database();
    if (parts[0] === "users") return usersRoute(db, request, parts);
    if (parts[0] === "referrals") return genericResource(db, request, parts, "referrals");
    if (parts[0] === "orders") return genericResource(db, request, parts, "orders");
    if (parts[0] === "products") return genericResource(db, request, parts, "products");
    if (parts[0] === "inventory") return inventoryRoute(db, request, parts);
    return fail("Admin API route not found.", 404);
  } catch (error) {
    if (error instanceof ApiError) return fail(error.message, error.status);
    if (error?.code === 11000) return fail("A record with that unique value already exists.", 409);
    console.error("Admin API request failed:", error);
    return fail("The admin API is temporarily unavailable.", 500);
  }
}
