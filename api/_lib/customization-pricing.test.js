import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_CUSTOMIZATION_PRICING,
  getCustomizationPricing,
  normalizeCustomizationPricing,
  saveCustomizationPricing
} from './customization-pricing.js';

test('customization pricing accepts only finite non-negative known prices', () => {
  assert.deepEqual(normalizeCustomizationPricing({ 'Only Logo': 15 }), {
    ...DEFAULT_CUSTOMIZATION_PRICING,
    'Only Logo': 15
  });
  assert.throws(
    () => normalizeCustomizationPricing({ 'Only Logo': -1 }),
    /non-negative number/
  );
  assert.throws(
    () => normalizeCustomizationPricing({ 'Unknown Option': 10 }),
    /Unknown customization pricing option/
  );
});

test('customization pricing reads and writes the shared database record', async () => {
  let storedPricing = null;
  const pool = {
    query: async (sql, params = []) => {
      if (sql.includes('SELECT pricing')) {
        return [storedPricing ? [{ pricing: storedPricing }] : []];
      }
      if (sql.includes('INSERT INTO app_customization_pricing')) {
        storedPricing = params[0];
      }
      return [{ affectedRows: 1 }];
    }
  };

  const saved = await saveCustomizationPricing(pool, { 'Only Logo': 18 });
  const loaded = await getCustomizationPricing(pool);

  assert.equal(saved['Only Logo'], 18);
  assert.equal(loaded['Only Logo'], 18);
  assert.equal(loaded['Custom Size'], DEFAULT_CUSTOMIZATION_PRICING['Custom Size']);
});
