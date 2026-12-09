import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateCheckoutQuote, CheckoutQuoteError } from './checkout-pricing.js';

test('checkout quote exposes stale product and stock issues as safe cart errors', async () => {
  const missingProductPool = {
    query: async sql => sql.includes('SELECT pricing')
      ? [[]]
      : [[]]
  };
  await assert.rejects(
    calculateCheckoutQuote(missingProductPool, {
      items: [{ productId: 'missing-product', quantity: 1 }]
    }),
    error => error instanceof CheckoutQuoteError &&
      error.message.includes('no longer available')
  );

  const outOfStockPool = {
    query: async sql => sql.includes('SELECT pricing')
      ? [[]]
      : [[{
          id: 'product-1',
          name: 'Test product',
          retail_price: 10,
          stock: 0,
          moq: 1
        }]]
  };
  await assert.rejects(
    calculateCheckoutQuote(outOfStockPool, {
      items: [{ productId: 'product-1', quantity: 1 }]
    }),
    error => error instanceof CheckoutQuoteError &&
      error.message.includes('confirmed stock')
  );
});

test('checkout quote includes server-configured customization charges', async () => {
  const pool = {
    query: async sql => sql.includes('SELECT pricing')
      ? [[{ pricing: JSON.stringify({ 'Only Logo': 12 }) }]]
      : [[{
          id: 'product-1',
          name: 'Cotton saree cover',
          retail_price: 65,
          stock: 100,
          moq: 50,
          gst_rate: 5,
          hsn_code: '6305',
          wholesale_tiers: JSON.stringify([{ minQty: 50, maxQty: 99, pricePerUnit: 65 }]),
          variants: '[]',
          specifications: '{}'
        }]]
  };

  const quote = await calculateCheckoutQuote(pool, {
    items: [{
      productId: 'product-1',
      quantity: 50,
      customization: { type: 'Only Logo', selectedSize: 'Standard' }
    }]
  });

  assert.equal(quote.items[0].unitPrice, 77);
  assert.equal(quote.items[0].totalPrice, 3850);
  assert.equal(quote.subtotal, 3850);
  assert.equal(quote.totalAmount, 4043);
});

test('checkout quote applies updated Admin customization and custom-size prices', async () => {
  const pool = {
    query: async sql => sql.includes('SELECT pricing')
      ? [[{ pricing: JSON.stringify({ 'Only Logo': 18, 'Custom Size': 30 }) }]]
      : [[{
          id: 'product-1',
          name: 'Cotton saree cover',
          retail_price: 65,
          stock: 100,
          moq: 50,
          gst_rate: 5,
          hsn_code: '6305',
          wholesale_tiers: JSON.stringify([{ minQty: 50, maxQty: 99, pricePerUnit: 65 }]),
          variants: '[]',
          specifications: '{}'
        }]]
  };

  const quote = await calculateCheckoutQuote(pool, {
    items: [{
      productId: 'product-1',
      quantity: 50,
      customization: { type: 'Only Logo', selectedSize: 'Custom Size' }
    }]
  });

  assert.equal(quote.items[0].unitPrice, 113);
  assert.equal(quote.subtotal, 5650);
  assert.equal(quote.totalAmount, 5933);
});
