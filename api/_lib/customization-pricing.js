import fs from 'fs';
import path from 'path';

export const DEFAULT_CUSTOMIZATION_PRICING = {
  'No Customization': 0,
  'Only Logo': 12,
  'Only Design': 22,
  'Design & Logo': 32,
  'Embroidery Branding': 42,
  'Custom Weave & GSM': 55,
  'Custom Size': 20
};

const CREATE_PRICING_TABLE = `
  CREATE TABLE IF NOT EXISTS app_customization_pricing (
    id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
    pricing JSON NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`;

export function normalizeCustomizationPricing(pricing, base = DEFAULT_CUSTOMIZATION_PRICING) {
  if (!pricing || typeof pricing !== 'object' || Array.isArray(pricing)) {
    throw new TypeError('Customization pricing must be an object.');
  }
  const unknownKeys = Object.keys(pricing).filter(key => !Object.prototype.hasOwnProperty.call(
    DEFAULT_CUSTOMIZATION_PRICING,
    key
  ));
  if (unknownKeys.length) {
    throw new TypeError(`Unknown customization pricing option: ${unknownKeys[0]}`);
  }

  const normalized = {};
  for (const [key, defaultValue] of Object.entries(DEFAULT_CUSTOMIZATION_PRICING)) {
    const value = Object.prototype.hasOwnProperty.call(pricing, key)
      ? pricing[key]
      : base?.[key] ?? defaultValue;
    const amount = typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : NaN;
    if (!Number.isFinite(amount) || amount < 0) {
      throw new TypeError(`Customization price for "${key}" must be a non-negative number.`);
    }
    normalized[key] = amount;
  }
  return normalized;
}

function readFallbackCustomizationPricing() {
  try {
    const configPath = path.join(process.cwd(), 'public', 'app-config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return normalizeCustomizationPricing(config.customizationPricing || {});
  } catch (error) {
    if (error.code === 'ENOENT') return { ...DEFAULT_CUSTOMIZATION_PRICING };
    throw new Error(`Fallback customization pricing could not be loaded: ${error.message}`);
  }
}

async function ensureCustomizationPricingTable(pool) {
  await pool.query(CREATE_PRICING_TABLE);
}

export async function getCustomizationPricing(pool) {
  if (!pool) return readFallbackCustomizationPricing();

  await ensureCustomizationPricingTable(pool);
  const [rows] = await pool.query(
    'SELECT pricing FROM app_customization_pricing WHERE id = 1 LIMIT 1'
  );
  if (!rows.length) return readFallbackCustomizationPricing();

  const storedPricing = rows[0].pricing;
  let parsedPricing = storedPricing;
  if (typeof storedPricing === 'string') {
    try {
      parsedPricing = JSON.parse(storedPricing);
    } catch (error) {
      throw new Error(`Stored customization pricing is invalid JSON: ${error.message}`);
    }
  }
  return normalizeCustomizationPricing(parsedPricing);
}

export async function saveCustomizationPricing(pool, pricing) {
  if (!pool) throw new Error('Customization pricing database is unavailable.');
  const normalized = normalizeCustomizationPricing(pricing);
  await ensureCustomizationPricingTable(pool);
  await pool.query(
    `INSERT INTO app_customization_pricing (id, pricing)
     VALUES (1, ?)
     ON DUPLICATE KEY UPDATE pricing = VALUES(pricing)`,
    [JSON.stringify(normalized)]
  );
  return normalized;
}
