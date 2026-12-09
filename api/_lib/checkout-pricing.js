import { validateCouponRecord } from './coupon-validation.js';
import { ensureCouponsTable } from '../coupons.js';
import { getCustomizationPricing } from './customization-pricing.js';

export class CheckoutQuoteError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CheckoutQuoteError';
  }
}

function parseJson(value, fallback) {
  if (typeof value !== 'string') return value || fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function getCustomizationCharge(customization, pricing) {
  if (!customization) return 0;
  const type = typeof customization.type === 'string' ? customization.type : '';
  const typeCharge = Number(pricing[type] ?? 0);
  const selectedSize = typeof customization.selectedSize === 'string'
    ? customization.selectedSize
    : '';
  const sizeCharge = selectedSize.toLowerCase().includes('custom')
    ? Number(pricing['Custom Size'] ?? 0)
    : 0;
  if (!Number.isFinite(typeCharge) || typeCharge < 0 ||
      !Number.isFinite(sizeCharge) || sizeCharge < 0) {
    throw new CheckoutQuoteError('The current customization price is invalid.');
  }
  return typeCharge + sizeCharge;
}

export async function calculateCheckoutQuote(pool, {
  items,
  couponCode = '',
  source = 'WEB',
  customerType = 'B2C',
  shippingState = ''
}) {
  if (!pool) throw new Error('Order database is unavailable.');
  if (!Array.isArray(items) || items.length === 0 || items.length > 100) {
    throw new CheckoutQuoteError('Cart items are missing or invalid.');
  }

  const normalizedItems = items.map(item => ({
    productId: String(item.productId || item.id || ''),
    quantity: Number(item.quantity),
    variantId: item.variantId ? String(item.variantId) : '',
    customization: item.customization && typeof item.customization === 'object'
      ? {
          type: typeof item.customization.type === 'string' ? item.customization.type : '',
          selectedSize: typeof item.customization.selectedSize === 'string'
            ? item.customization.selectedSize
            : ''
        }
      : null
  }));
  if (normalizedItems.some(item =>
    !item.productId || !Number.isInteger(item.quantity) || item.quantity < 1
  )) {
    throw new CheckoutQuoteError('Each cart item must have a product and valid quantity.');
  }

  const quantities = new Map();
  for (const item of normalizedItems) {
    quantities.set(item.productId, (quantities.get(item.productId) || 0) + item.quantity);
  }
  const ids = [...quantities.keys()];
  const placeholders = ids.map(() => '?').join(',');
  const [rows] = await pool.query(
    `SELECT id, name, retail_price, stock, moq, gst_rate, hsn_code, wholesale_tiers, variants, specifications
     FROM products WHERE id IN (${placeholders})`,
    ids
  );
  const products = new Map(rows.map(product => [String(product.id), product]));
  if (products.size !== ids.length) {
    throw new CheckoutQuoteError('A cart product is no longer available. Refresh your cart and retry.');
  }

  const lineItems = [];
  const customizationPricing = await getCustomizationPricing(pool);
  let subtotal = 0;
  let totalTax = 0;
  for (const item of normalizedItems) {
    const product = products.get(item.productId);
    const quantity = quantities.get(item.productId);
    if (Number(product.stock) < quantity) {
      throw new CheckoutQuoteError(`${product.name} does not have enough confirmed stock.`);
    }
    if (item.quantity < Number(product.moq || 1)) {
      throw new CheckoutQuoteError(`${product.name} requires a minimum order of ${product.moq} units.`);
    }
    const specifications = parseJson(product.specifications, {});
    if (specifications['Source Price Status'] === 'Approximate - verify before sale') {
      throw new CheckoutQuoteError(`${product.name} needs a verified price before online checkout.`);
    }

    const tiers = parseJson(product.wholesale_tiers, []);
    const tier = Array.isArray(tiers)
      ? tiers
          .filter(candidate =>
            item.quantity >= Number(candidate.minQty || 1) &&
            (candidate.maxQty == null || item.quantity <= Number(candidate.maxQty))
          )
          .sort((a, b) => Number(b.minQty || 1) - Number(a.minQty || 1))[0]
      : null;
    let unitPrice = Number(tier?.pricePerUnit ?? product.retail_price);
    if (item.variantId) {
      const variants = parseJson(product.variants, []);
      const variant = Array.isArray(variants)
        ? variants.find(candidate => String(candidate.id) === item.variantId)
        : null;
      if (!variant) {
        throw new CheckoutQuoteError(`A selected option for ${product.name} is unavailable.`);
      }
      unitPrice += Number(variant.priceDelta || 0);
    }
    unitPrice += getCustomizationCharge(item.customization, customizationPricing);
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      throw new CheckoutQuoteError(`The current price for ${product.name} is invalid.`);
    }
    unitPrice = Number(unitPrice.toFixed(2));
    const lineTotal = Number((unitPrice * item.quantity).toFixed(2));
    subtotal += lineTotal;
    const gstRate = Number(product.gst_rate ?? 0);
    if (!Number.isFinite(gstRate) || gstRate < 0) {
      throw new CheckoutQuoteError(`The GST rate for ${product.name} is invalid.`);
    }
    totalTax += lineTotal * gstRate / 100;
    lineItems.push({
      productId: item.productId,
      quantity: item.quantity,
      unitPrice,
      totalPrice: lineTotal,
      gstRate,
      hsnCode: product.hsn_code || '',
      productName: product.name
    });
  }

  subtotal = Number(subtotal.toFixed(2));
  totalTax = Number(totalTax.toFixed(2));
  let discount = 0;
  const cleanCoupon = String(couponCode || '').trim().toUpperCase();
  if (cleanCoupon) {
    await ensureCouponsTable(pool);
    const [couponRows] = await pool.query(
      'SELECT * FROM coupons WHERE UPPER(code) = ? LIMIT 1',
      [cleanCoupon]
    );
    const validation = validateCouponRecord(couponRows[0], {
      subtotal,
      platform: source === 'FLUTTER_APP' ? 'APP' : 'WEB',
      customerType
    });
    if (!validation.valid) throw new CheckoutQuoteError(validation.message);
    discount = validation.discount;
  }
  const shippingCharge = 0;
  const totalAmount = Math.max(
    0,
    Math.round(subtotal + totalTax + shippingCharge - discount)
  );
  const isGujarat = String(shippingState).trim().toLowerCase().includes('gujarat');
  const taxBreakdown = {
    cgst: isGujarat ? totalTax / 2 : 0,
    sgst: isGujarat ? totalTax / 2 : 0,
    igst: isGujarat ? 0 : totalTax,
    totalTax
  };

  return {
    items: lineItems,
    subtotal,
    discount,
    couponCode: cleanCoupon || null,
    shippingCharge,
    taxBreakdown,
    totalAmount
  };
}
