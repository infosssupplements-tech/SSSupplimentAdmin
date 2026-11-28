"use client";

import { useMemo, useState } from "react";
import { CalendarDays, Clock3, FileText, History, Minus, Plus, Search, ShoppingBag, Trash2, UserRound } from "lucide-react";

const money = (amount) => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(amount) || 0);
const dayLabel = (value) => value ? new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric" }).format(new Date(value)) : "—";

export default function BillingWorkspace({ shopId, shops, products, batches, sales, salesData, salesError, salesLoading, salesFrom, salesTo, salesPage, setSalesFrom, setSalesTo, salesSearch, setSalesSearch, setSalesPage, onSaleComplete, onSelectSale, canDiscount }) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [customerAddress, setCustomerAddress] = useState("");
  const [cart, setCart] = useState([]);
  const [paymentMethod, setPaymentMethod] = useState("cash");
  const [idempotencyKey, setIdempotencyKey] = useState("");
  const [exporting, setExporting] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const activeShopId = shopId || shops.find((shop) => shop.active !== false)?._id || "";

  const stockByProduct = useMemo(() => {
    const now = Date.now();
    return batches.filter((batch) => batch.shopId === activeShopId && batch.active !== false && batch.expiryDate && new Date(batch.expiryDate).getTime() > now).sort((a, b) => new Date(a.expiryDate).getTime() - new Date(b.expiryDate).getTime()).reduce((stock, batch) => {
      const available = Math.max(0, Number(batch.availableQty) || 0);
      if (!available) return stock;
      const current = stock[batch.productId] || { quantity: 0, unitPrice: 0 };
      stock[batch.productId] = { quantity: current.quantity + available, unitPrice: current.unitPrice || Number(batch.unitPrice) || 0 };
      return stock;
    }, {});
  }, [activeShopId, batches]);

  const availableProducts = useMemo(() => products.filter((product) => {
    const productBatches = batches.filter((batch) => batch.shopId === activeShopId && batch.productId === product._id);
    const searchable = `${product.name} ${product.sku || ""} ${product.category || ""} ${product.brand || ""} ${product.flavor || ""} ${product.barcode || ""} ${productBatches.map((batch) => batch.batchNumber || "").join(" ")}`;
    return product.active !== false && stockByProduct[product._id]?.quantity > 0 && searchable.toLowerCase().includes(search.toLowerCase());
  }), [activeShopId, batches, products, search, stockByProduct]);
  const cartItems = cart.map((item) => {
    const product = products.find((entry) => entry._id === item.productId);
    const stock = stockByProduct[item.productId] || { quantity: 0, unitPrice: 0 };
    const eligibleBatches = batches.filter((batch) => batch.shopId === activeShopId && batch.productId === item.productId && batch.active !== false && Number(batch.availableQty) > 0 && batch.expiryDate && new Date(batch.expiryDate).getTime() > Date.now()).sort((a, b) => new Date(a.expiryDate).getTime() - new Date(b.expiryDate).getTime() || new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());
    let remaining = item.quantity;
    let lineSubtotal = 0;
    for (const batch of eligibleBatches) {
      if (!remaining) break;
      const take = Math.min(remaining, Number(batch.availableQty) || 0);
      lineSubtotal += (Number(batch.unitPrice) || Number(product?.unitPrice) || 0) * take;
      remaining -= take;
    }
    const unitPrice = item.quantity ? Math.round((lineSubtotal / item.quantity) * 100) / 100 : stock.unitPrice || Number(product?.unitPrice) || 0;
    const subtotal = Math.round(lineSubtotal * 100) / 100;
    const discountPercent = Number(item.discountPercent) || 0;
    const discountAmount = Math.round(subtotal * discountPercent) / 100;
    const discountPerUnit = Math.round(unitPrice * discountPercent) / 100;
    const discountedUnitPrice = Math.max(0, Math.round((unitPrice - discountPerUnit) * 100) / 100);
    return { ...item, product, stock, unitPrice, subtotal, discountInput: item.discountPercent, discountPercent, discountPerUnit, discountedUnitPrice, discountAmount, total: Math.max(0, subtotal - discountAmount) };
  }).filter((item) => item.product);
  const totalItems = cartItems.reduce((sum, item) => sum + item.quantity, 0);
  const subtotal = cartItems.reduce((sum, item) => sum + item.subtotal, 0);
  const discountAmount = cartItems.reduce((sum, item) => sum + item.discountAmount, 0);
  const total = Math.max(0, subtotal - discountAmount);

  function addProduct(productId) {
    setCart((current) => {
      const stock = stockByProduct[productId]?.quantity || 0;
      const found = current.find((item) => item.productId === productId);
      if (found) return current.map((item) => item.productId === productId ? { ...item, quantity: Math.min(stock, item.quantity + 1) } : item);
      return [...current, { productId, quantity: 1, discountPercent: 0 }];
    });
  }

  function changeQuantity(productId, delta) {
    setCart((current) => current.flatMap((item) => {
      if (item.productId !== productId) return [item];
      const quantity = Math.min(stockByProduct[productId]?.quantity || 0, item.quantity + delta);
      return quantity > 0 ? [{ ...item, quantity }] : [];
    }));
  }

  function changeDiscount(productId, value) {
    const discountPercent = value === "" ? "" : String(Math.round(Math.min(100, Math.max(0, Number(value) || 0)) * 100) / 100);
    setCart((current) => current.map((item) => item.productId === productId ? { ...item, discountPercent } : item));
  }

  function resetEmptyDiscount(productId) {
    setCart((current) => current.map((item) => item.productId === productId && item.discountPercent === "" ? { ...item, discountPercent: 0 } : item));
  }

  async function exportHistory() {
    setExporting(true);
    setHistoryError("");
    try {
      const params = new URLSearchParams({ export: "csv" });
      if (activeShopId) params.set("shopId", activeShopId);
      if (salesFrom) params.set("from", salesFrom);
      if (salesTo) params.set("to", salesTo);
      if (salesSearch.trim()) params.set("search", salesSearch.trim());
      const response = await fetch(`/api/sales?${params.toString()}`, { cache: "no-store" });
      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.error || "Could not export billing history.");
      }
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "billing-history.csv";
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (exportError) {
      setHistoryError(exportError.message);
    } finally {
      setExporting(false);
    }
  }

  async function createBill(event) {
    event.preventDefault();
    if (!activeShopId || !cartItems.length || !customerName.trim() || !customerPhone.trim() || busy) return;
    setBusy(true);
    setError("");
    const requestKey = idempotencyKey || globalThis.crypto.randomUUID();
    setIdempotencyKey(requestKey);
    try {
      const response = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "sale",
          shopId: activeShopId,
          items: cartItems.map(({ productId, quantity, discountPercent }) => ({ productId, quantity, discountPercent: Number(discountPercent) || 0 })),
          customerName,
          customerPhone,
          customerAddress,
          paymentMethod,
          idempotencyKey: requestKey,
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "The bill could not be created.");
      setCart([]);
      setCustomerName("");
      setCustomerPhone("");
      setCustomerAddress("");
      setPaymentMethod("cash");
      setIdempotencyKey("");
      setHistoryOpen(false);
      await onSaleComplete();
      onSelectSale({ ...result.sale, shopName: shops.find((shop) => shop._id === activeShopId)?.name || "Store" });
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  }

  return <section className="billing-workspace" aria-labelledby="billing-title">
    <div className="billing-heading">
      <div><h2 id="billing-title">Billing &amp; sales</h2><p>Create customer invoices and review completed sales.</p></div>
      <button className="outline-button" type="button" onClick={() => setHistoryOpen((open) => !open)} aria-expanded={historyOpen} aria-controls="billing-history">
        <History size={15} /> {historyOpen ? "Create a bill" : "Billing History"}
      </button>
    </div>

    {historyOpen ? <section className="surface-card table-card billing-history" id="billing-history" aria-label="Billing history">
      <div className="table-toolbar"><div><h2>Billing history</h2><p>Search completed invoices by customer, product, or invoice number.</p></div><div className="billing-history-actions"><span className="record-count">{salesData?.total ?? 0} invoices</span><button className="outline-button" type="button" onClick={exportHistory} disabled={exporting}>{exporting ? "Preparing…" : "Export CSV"}</button></div></div>
      {historyError && <p className="form-error billing-history-error" role="alert">{historyError}</p>}
      <div className="inventory-filters billing-date-filters">
        <label className="search-box billing-history-search"><Search size={16} /><input aria-label="Search billing history" placeholder="Invoice, customer, phone, product, or SKU…" value={salesSearch} onChange={(event) => { setSalesSearch(event.target.value); setSalesPage(1); }} /></label><label><CalendarDays size={14} /> From<input aria-label="Sales date from" type="date" value={salesFrom} onChange={(event) => { setSalesFrom(event.target.value); setSalesPage(1); }} /></label><label><CalendarDays size={14} /> To<input aria-label="Sales date to" type="date" value={salesTo} onChange={(event) => { setSalesTo(event.target.value); setSalesPage(1); }} /></label></div>
      {salesError && <p className="form-error" role="alert">{salesError.message}</p>}{salesLoading && <div className="loading-line" role="status">Loading bills…</div>}
      <div className="table-scroll"><table><thead><tr><th>INVOICE</th><th>DATE</th><th>CUSTOMER</th><th>SHOP</th><th>ITEMS</th><th>TOTAL</th><th></th></tr></thead><tbody>{sales.map((sale) => <tr key={sale._id}><td><strong>{sale.invoiceNumber}</strong></td><td>{dayLabel(sale.createdAt)}</td><td><strong>{sale.customerName || "Walk-in customer"}</strong><small>{sale.customerPhone || ""}</small></td><td>{sale.shopName}</td><td>{sale.items?.reduce((sum, item) => sum + Number(item.quantity || 0), 0) || sale.quantity || 1}</td><td>{money(sale.total)}</td><td><button className="row-action" type="button" onClick={() => onSelectSale(sale)}>View bill</button></td></tr>)}</tbody></table>{!sales.length && !salesLoading && <div className="billing-empty"><FileText size={22} /><strong>No bills in this date range</strong><span>Create a bill and it will be listed here.</span></div>}</div>
      {(salesData?.pageCount || 0) > 1 && <div className="pagination-controls"><button className="outline-button" type="button" disabled={salesPage <= 1} onClick={() => setSalesPage((page) => Math.max(1, page - 1))}>Previous</button><span>Page {salesData.page} of {salesData.pageCount}</span><button className="outline-button" type="button" disabled={salesPage >= salesData.pageCount} onClick={() => setSalesPage((page) => page + 1)}>Next</button></div>}
    </section> : <>
      <div className="billing-grid">
        <div className="billing-main-column">
          <section className="surface-card billing-card" aria-labelledby="customer-information-title">
            <div className="billing-card-heading"><UserRound size={17} /><h3 id="customer-information-title">Customer Information</h3></div>
            <div className="billing-customer-fields">
              <label>Customer name <span aria-hidden="true">*</span><input autoComplete="name" maxLength={120} required value={customerName} onChange={(event) => setCustomerName(event.target.value)} placeholder="Enter customer name" aria-invalid={Boolean(error && !customerName.trim())} /></label>
              <label>Phone number <span aria-hidden="true">*</span><input type="tel" autoComplete="tel" inputMode="tel" maxLength={40} required value={customerPhone} onChange={(event) => setCustomerPhone(event.target.value)} placeholder="e.g. +91 98765 43210" aria-invalid={Boolean(error && !customerPhone.trim())} /></label>
              <label className="billing-address-field">Address<textarea autoComplete="street-address" maxLength={500} rows={2} value={customerAddress} onChange={(event) => setCustomerAddress(event.target.value)} placeholder="Street, city, postal code (optional)" /></label>
            </div>
          </section>
          <section className="surface-card billing-card" aria-labelledby="select-products-title">
            <div className="billing-card-heading"><ShoppingBag size={17} /><h3 id="select-products-title">Select Products</h3></div>
            <label className="search-box billing-search"><Search size={16} /><input aria-label="Search available products" placeholder="Search products by name, SKU, category, or flavor…" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
            <div className="billing-product-list" aria-label="Available products">
              {availableProducts.map((product) => {
                const stock = stockByProduct[product._id];
                const inCart = cart.find((item) => item.productId === product._id)?.quantity || 0;
                return <article className="billing-product-row" key={product._id}>
                  <div className="billing-product-details"><strong>{product.name}</strong><small>{[product.sku, product.category, product.flavor, product.unitValue ? `${product.unitValue} ${product.unit || ""}`.trim() : ""].filter(Boolean).join(" · ") || "Available for sale"}</small><div><strong>{money(stock.unitPrice || product.unitPrice)}</strong><span className="billing-stock">{stock.quantity} in stock</span></div></div>
                  <button className="primary-button billing-add-button" type="button" onClick={() => addProduct(product._id)} disabled={inCart >= stock.quantity}><Plus size={15} />{inCart ? `Add (${inCart})` : "Add"}</button>
                </article>;
              })}
              {!availableProducts.length && <div className="billing-empty"><ShoppingBag size={22} /><strong>{search ? "No matching products" : "No available stock"}</strong><span>{search ? "Try another search term." : "Unexpired stock for this store will appear here."}</span></div>}
            </div>
          </section>
        </div>

        <aside className="surface-card billing-preview" aria-labelledby="bill-preview-title">
          <div className="billing-preview-heading"><h3 id="bill-preview-title">Bill Preview</h3><span>{activeShopId ? shops.find((shop) => shop._id === activeShopId)?.name : "Select a store"}</span></div>
          {cartItems.length ? <div className="billing-cart-list"><div className="billing-cart-columns" aria-hidden="true"><span>Product</span><span>Qty</span><span>Discount %</span><span>Total</span></div>{cartItems.map((item) => <div className="billing-cart-item" key={item.productId}><div className="billing-cart-product"><strong>{item.product.name}</strong><small>{money(item.unitPrice)}/pc</small>{item.discountPercent > 0 && <small className="billing-savings">Save {item.discountPercent}% · {money(item.discountedUnitPrice)}/pc after discount</small>}</div><div className="billing-quantity-control" aria-label={`${item.product.name} quantity`}><button type="button" aria-label={`Decrease ${item.product.name} quantity`} onClick={() => changeQuantity(item.productId, -1)}><Minus size={13} /></button><span>{item.quantity}</span><button type="button" aria-label={`Increase ${item.product.name} quantity`} disabled={item.quantity >= item.stock.quantity} onClick={() => changeQuantity(item.productId, 1)}><Plus size={13} /></button><button className="billing-remove" type="button" aria-label={`Remove ${item.product.name}`} onClick={() => setCart((current) => current.filter((line) => line.productId !== item.productId))}><Trash2 size={13} /></button></div><label className="billing-item-discount-control"><span className="sr-only">Discount percent for {item.product.name}</span><input aria-label={`Discount percent for ${item.product.name}`} type="number" min="0" max="100" step="0.01" value={item.discountInput} disabled={!canDiscount} onChange={(event) => changeDiscount(item.productId, event.target.value)} onBlur={() => resetEmptyDiscount(item.productId)} /><span aria-hidden="true">%</span></label><strong className="billing-line-total">{money(item.total)}</strong></div>)}</div> : <div className="billing-cart-empty"><ShoppingBag size={23} /><span>Add products to preview this bill.</span></div>}
          {cartItems.length > 0 && <div className="billing-edit-controls">
            {!canDiscount && <p className="billing-permission-note">Discounts require billing permission. The discount fields are read-only.</p>}
            <label>Payment method<select value={paymentMethod} onChange={(event) => setPaymentMethod(event.target.value)}><option value="cash">Cash</option><option value="upi">UPI</option><option value="card">Card</option><option value="bank">Bank transfer</option></select></label>
          </div>}
          <div className="billing-totals"><div><span>Items</span><strong>{totalItems}</strong></div><div><span>Subtotal</span><strong>{money(subtotal)}</strong></div>{discountAmount > 0 && <div><span>Discount</span><strong>−{money(discountAmount)}</strong></div>}<div className="billing-grand-total"><span>Grand total</span><strong>{money(total)}</strong></div></div>
          {error && <p className="form-error billing-submit-error" role="alert">{error}</p>}
          <button className="primary-button billing-submit" type="button" disabled={busy || !cartItems.length || !customerName.trim() || !customerPhone.trim() || !activeShopId} onClick={createBill}>{busy ? "Saving invoice…" : <><FileText size={16} /> Generate invoice</>}</button>
          {(!customerName.trim() || !customerPhone.trim() || !cartItems.length) && <p className="billing-payment-note">Add a customer name, phone number, and at least one product to generate an invoice.</p>}
          {!activeShopId && <p className="billing-shop-warning">Choose an active store before billing.</p>}
          {(cartItems.length > 0 || customerName || customerPhone || customerAddress) && <button className="billing-clear-button" type="button" onClick={() => { if (!window.confirm("Clear this bill and customer details?")) return; setCart([]); setCustomerName(""); setCustomerPhone(""); setCustomerAddress(""); setError(""); }}>Clear bill</button>}
        </aside>
      </div>
    </>}
  </section>;
}
