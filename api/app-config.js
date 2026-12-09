import { getDbPool } from '../database/db.js';
import fs from 'fs';
import path from 'path';
import { requireAdminSession } from './_lib/admin-session.js';
import { ensureCouponsTable } from './coupons.js';
import {
  getCustomizationPricing,
  normalizeCustomizationPricing,
  saveCustomizationPricing
} from './_lib/customization-pricing.js';

// Helper to read current public/app-config.json safely
function readFallbackConfig() {
  try {
    const configPath = path.join(process.cwd(), 'public', 'app-config.json');
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, 'utf8');
      return JSON.parse(raw);
    }
  } catch (e) {
    console.warn('Fallback config read failed:', e.message);
  }
  return null;
}

// Helper to save to public/app-config.json safely
function saveFallbackConfig(newConfig) {
  try {
    const configPath = path.join(process.cwd(), 'public', 'app-config.json');
    fs.writeFileSync(configPath, JSON.stringify(newConfig, null, 2), 'utf8');
    return true;
  } catch (e) {
    console.warn('Fallback config write skipped (read-only environment):', e.message);
    return false;
  }
}

function getUnexpiredNotifications(notifications) {
  const now = Date.now();
  const cutoff = now - 7 * 24 * 60 * 60 * 1000;
  return (Array.isArray(notifications) ? notifications : []).filter(notification => {
    const timestamp = Date.parse(
      notification.timestamp || notification.createdAt || notification.created_at || ''
    );
    return notification.isSent !== false && notification.is_sent !== 0 &&
      Number.isFinite(timestamp) && timestamp <= now && timestamp >= cutoff;
  });
}

export default async function handler(req, res) {
  // Set CORS headers so Flutter mobile app or any web client can query
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,POST,PUT');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization'
  );

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  // Handle database connectivity test directly to conserve serverless function slots
  
  // ----------------------------------------------------
  // DELHIVERY PINCODE SERVICEABILITY & COD CHECK
  // ----------------------------------------------------
  if (req.url && (req.url.includes('action=pincode') || req.url.includes('check_pincode='))) {
    try {
      const urlObj = new URL(req.url, 'http://localhost:5173');
      const pin = urlObj.searchParams.get('pincode') || urlObj.searchParams.get('check_pincode') || '';
      const cleanPin = pin.replace(/\D/g, '');

      if (!cleanPin || cleanPin.length !== 6) {
        return res.status(400).json({
          success: false,
          serviceable: false,
          error: 'Please provide a valid 6-digit Indian postal code.'
        });
      }

      const delhiveryToken = process.env.DELHIVERY_API_TOKEN;
      if (!delhiveryToken) {
        return res.status(503).json({
          success: false,
          serviceable: null,
          verificationAvailable: false,
          error: 'Live delivery verification is not configured.'
        });
      }
      const dUrl = 'https://track.delhivery.com/c/api/pin-codes/json/?filter_codes=' + cleanPin;

      const dRes = await fetch(dUrl, {
        headers: {
          'Authorization': 'Token ' + delhiveryToken,
          'Accept': 'application/json'
        }
      });

      if (dRes.ok) {
        const dData = await dRes.json();
        const codeList = dData?.delivery_codes || [];
        const match = codeList.find(c => c.postal_code?.pin == cleanPin);

        if (match && match.postal_code) {
          const pc = match.postal_code;
          const codAvailable = pc.cod === 'Y' || pc.cash === 'Y';
          const prepaidAvailable = pc.pre_paid === 'Y';
          const district = pc.district || pc.city || '';
          let state = pc.state_code || '';
          let city = pc.city || district;

          // Surat Postal Code Guarantee (395xxx / 394xxx are Surat, Gujarat)
          if (cleanPin.startsWith('395') || cleanPin.startsWith('394')) {
            city = 'Surat';
            state = 'GJ';
          }

          const estDays = '5-7 working days total';

          return res.status(200).json({
            success: true,
            serviceable: true,
            pincode: cleanPin,
            city: city,
            state: state === 'GJ' ? 'Gujarat' : state,
            district: cleanPin.startsWith('395') || cleanPin.startsWith('394') ? 'Surat' : district,
            codAvailable: codAvailable,
            prepaidAvailable: prepaidAvailable,
            pickupAvailable: pc.pickup === 'Y',
            estimatedDays: estDays,
            courierPartner: 'Delhivery Surface Express',
            message: codAvailable
              ? 'Delivery & Cash on Delivery (COD) available for ' + city + ' (' + cleanPin + ').'
              : 'Prepaid Delivery available. (Cash on Delivery not serviceable for this pincode).'
          });
        }
      }

      if (dRes.ok) {
        return res.status(200).json({
          success: true,
          serviceable: false,
          verificationAvailable: true,
          pincode: cleanPin,
          codAvailable: false,
          prepaidAvailable: false,
          message: `Delivery serviceability could not be confirmed for pincode ${cleanPin}.`
        });
      }

      return res.status(502).json({
        success: false,
        serviceable: null,
        verificationAvailable: false,
        pincode: cleanPin,
        error: 'Live delivery verification is temporarily unavailable.'
      });
    } catch (dErr) {
      console.warn('Delhivery check error:', dErr.message);
      const urlObj = new URL(req.url, 'http://localhost:5173');
      const cleanPin = (urlObj.searchParams.get('pincode') || urlObj.searchParams.get('check_pincode') || '').replace(/\D/g, '');
      return res.status(502).json({
        success: false,
        serviceable: null,
        verificationAvailable: false,
        pincode: cleanPin,
        error: 'Live delivery verification is temporarily unavailable.'
      });
    }
  }

  // ----------------------------------------------------
  // DELHIVERY SHIPMENT BOOKING & AWB GENERATION
  // ----------------------------------------------------
  if (req.url && req.url.includes('action=delhivery-waybill')) {
    try {
      return res.status(503).json({
        success: false,
        error: 'Carrier shipment booking is not configured. No waybill was generated.'
      });
    } catch (awbErr) {
      console.warn('Delhivery waybill error:', awbErr.message);
      return res.status(500).json({ success: false, error: 'Shipment booking failed.' });
    }
  }

  // ----------------------------------------------------
  // DELHIVERY LIVE TRACKING STATUS
  // ----------------------------------------------------
  if (req.url && req.url.includes('action=delhivery-track')) {
    try {
      const urlObj = new URL(req.url, 'http://localhost:5173');
      const waybill = urlObj.searchParams.get('waybill') || urlObj.searchParams.get('awb') || '';
      const delhiveryToken = process.env.DELHIVERY_API_TOKEN;

      if (!waybill) {
        return res.status(400).json({ success: false, error: 'Waybill number is required.' });
      }
      if (!delhiveryToken) {
        return res.status(503).json({ success: false, error: 'Live shipment tracking is not configured.' });
      }

      const trackUrl = 'https://track.delhivery.com/api/v1/packages/json/?waybill=' + waybill;
      const tRes = await fetch(trackUrl, {
        headers: {
          'Authorization': 'Token ' + delhiveryToken,
          'Accept': 'application/json'
        }
      });

      if (tRes.ok) {
        const tData = await tRes.json();
        return res.status(200).json({
          success: true,
          waybill: waybill,
          data: tData
        });
      }

      return res.status(502).json({ success: false, error: 'The carrier could not verify this waybill.' });
    } catch (trackErr) {
      console.warn('Delhivery tracking error:', trackErr.message);
      return res.status(502).json({ success: false, error: 'Live shipment tracking is temporarily unavailable.' });
    }
  }

  if (req.url && (req.url.includes('check_db=true') || req.url.includes('action=db-status'))) {
    const { testDbConnection } = await import('../database/db.js');
    const result = await testDbConnection();
    return res.status(200).json(result);
  }



  const pool = getDbPool();

  // ----------------------------------------------------
  // POST Handler: Admin Broadcasts or Banner Sync
  // ----------------------------------------------------
  if (req.method === 'POST') {
    const admin = await requireAdminSession(req, res);
    if (!admin) return;
    let body = req.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch (e) {
        body = {};
      }
    }
    body = body || {};

    const action = body.action || (body.title ? 'send_notification' : 'sync_config');

    // 1. Send / Broadcast Mobile App Notification
    if (action === 'send_notification') {
      const notif = body.notification || body;
      const allowedTypes = new Set(['ORDER', 'OFFER', 'SYSTEM', 'PRICE_DROP']);
      const type = String(notif.type || 'SYSTEM').toUpperCase();
      const title = String(notif.title || '').trim();
      const message = String(notif.message || '').trim();
      if (!title || !message || !allowedTypes.has(type)) {
        return res.status(400).json({ success: false, error: 'A title, message, and valid notification type are required.' });
      }
      const notifId = notif.id || `notif-${Date.now()}`;
      const targetCategory = notif.targetCategory || notif.target_category || 'All';
      const timestamp = new Date().toISOString();

      let dbSaved = false;

      // Save to MySQL if available
      if (pool) {
        try {
          await pool.query(
            `INSERT INTO app_notifications (id, title, message, target_category, type, is_sent)
             VALUES (?, ?, ?, ?, ?, 1)
             ON DUPLICATE KEY UPDATE title=VALUES(title), message=VALUES(message), type=VALUES(type)`,
            [notifId, title, message, targetCategory, type]
          );
          dbSaved = true;
        } catch (dbErr) {
          console.warn('MySQL notification insert warning:', dbErr.message);
        }
      }

      if (process.env.NODE_ENV === 'production' && !dbSaved) {
        return res.status(503).json({ success: false, error: 'The notification could not be saved to the database.' });
      }

      // Also persist to public/app-config.json
      const currentConfig = readFallbackConfig() || {};
      const existingNotifs = getUnexpiredNotifications(currentConfig.notifications);
      const updatedNotifs = [
        {
          id: notifId,
          title,
          message,
          timestamp,
          targetCategory,
          type,
          isSent: true
        },
        ...existingNotifs.filter(n => n.id !== notifId)
      ].slice(0, 15);

      currentConfig.notifications = updatedNotifs;
      currentConfig.lastSyncedAt = new Date().toISOString();
      saveFallbackConfig(currentConfig);

      return res.status(200).json({
        success: true,
        message: dbSaved
          ? 'Notification saved to MySQL and the mobile app inbox.'
          : 'Notification saved to the mobile app inbox configuration.',
        dbSaved,
        notification: {
          id: notifId,
          title,
          message,
          timestamp,
          targetCategory,
          type,
          isSent: true
        }
      });
    }

    // 2. Sync Banners to Database and App Config
    if (action === 'sync_banners' && Array.isArray(body.banners)) {
      let dbSaved = false;
      if (pool) {
        try {
          for (const b of body.banners) {
            await pool.query(
              `INSERT INTO app_banners 
               (id, category, title, subtitle, tag, badge, tagline, cta, cta_link, image, mobile_image, visibility, show_text_overlay, gradient_from, gradient_via, gradient_to, accent_color, icon_name, badge_icon, is_active, display_order)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON DUPLICATE KEY UPDATE 
                 category=VALUES(category), title=VALUES(title), subtitle=VALUES(subtitle),
                 tag=VALUES(tag), badge=VALUES(badge), tagline=VALUES(tagline),
                 cta=VALUES(cta), cta_link=VALUES(cta_link), image=VALUES(image),
                 mobile_image=VALUES(mobile_image), visibility=VALUES(visibility),
                 show_text_overlay=VALUES(show_text_overlay),
                 gradient_from=VALUES(gradient_from), gradient_via=VALUES(gradient_via), gradient_to=VALUES(gradient_to),
                 accent_color=VALUES(accent_color), icon_name=VALUES(icon_name), badge_icon=VALUES(badge_icon),
                 is_active=VALUES(is_active), display_order=VALUES(display_order)`,
              [
                b.id,
                b.category || '',
                b.title || '',
                b.subtitle || '',
                b.tag || '',
                b.badge || '',
                b.tagline || '',
                b.cta || '',
                b.ctaLink || '/catalog',
                b.image || '',
                b.mobileImage || '',
                b.visibility || 'ALL',
                b.showTextOverlay !== false ? 1 : 0,
                b.gradientFrom || '#0F172A',
                b.gradientVia || null,
                b.gradientTo || '#334155',
                b.accentColor || '#F59E0B',
                b.iconName || 'kitchen',
                b.badgeIcon || 'star',
                b.isActive !== false ? 1 : 0,
                b.displayOrder || 1
              ]
            );
          }
          dbSaved = true;
        } catch (dbErr) {
          console.warn('MySQL banner sync warning:', dbErr.message);
        }
      }

      if (process.env.NODE_ENV === 'production' && !dbSaved) {
        return res.status(503).json({ success: false, error: 'Banners could not be saved to the database.' });
      }

      const currentConfig = readFallbackConfig() || {};
      currentConfig.banners = body.banners;
      currentConfig.lastSyncedAt = new Date().toISOString();
      saveFallbackConfig(currentConfig);

      return res.status(200).json({
        success: true,
        message: 'Banners synced successfully across database and Flutter app.',
        dbSaved
      });
    }

    // 3. Full Config Sync
    if (action === 'sync_config' && body.config) {
      if (process.env.NODE_ENV === 'production') {
        return res.status(503).json({ success: false, error: 'Full app configuration does not have durable database storage yet.' });
      }
      const currentConfig = readFallbackConfig() || {};
      const merged = { ...currentConfig, ...body.config, lastSyncedAt: new Date().toISOString() };
      saveFallbackConfig(merged);

      return res.status(200).json({
        success: true,
        message: 'Mobile app configuration synced successfully.',
        data: merged
      });
    }

    // 4. Update Bundle Offer Configuration (Frequently Bought Together)
    if (action === 'update_bundle_offer' && body.bundleOffer) {
      if (process.env.NODE_ENV === 'production') {
        return res.status(503).json({ success: false, error: 'Bundle configuration does not have durable database storage yet.' });
      }
      const currentConfig = readFallbackConfig() || {};
      currentConfig.bundleOffer = {
        ...currentConfig.bundleOffer,
        ...body.bundleOffer
      };
      currentConfig.lastSyncedAt = new Date().toISOString();
      saveFallbackConfig(currentConfig);

      return res.status(200).json({
        success: true,
        message: 'Mill Saver Bundle configuration updated successfully!',
        data: currentConfig.bundleOffer
      });
    }

    // 5. Customization Pricing Sync & Configuration
    if (action === 'update_customization_pricing') {
      const pricing = body.customizationPricing || body.pricing;
      if (!pool && process.env.NODE_ENV === 'production') {
        return res.status(503).json({
          success: false,
          error: 'Customization pricing cannot be saved because the database is unavailable.'
        });
      }

      let currentPricing;
      try {
        currentPricing = await getCustomizationPricing(pool);
      } catch (error) {
        console.error('Customization pricing could not be loaded before save:', error);
        return res.status(503).json({
          success: false,
          error: 'Current customization pricing could not be loaded.'
        });
      }

      let normalizedPricing;
      try {
        normalizedPricing = normalizeCustomizationPricing(pricing, currentPricing);
      } catch (error) {
        return res.status(400).json({ success: false, error: error.message });
      }

      try {
        if (pool) await saveCustomizationPricing(pool, normalizedPricing);
      } catch (error) {
        console.error('Customization pricing database save failed:', error);
        return res.status(503).json({
          success: false,
          error: 'Customization pricing could not be saved to the database.'
        });
      }

      const currentConfig = readFallbackConfig() || {};
      currentConfig.customizationPricing = normalizedPricing;
      currentConfig.lastSyncedAt = new Date().toISOString();
      const fallbackSaved = saveFallbackConfig(currentConfig);
      if (!pool && !fallbackSaved) {
        return res.status(503).json({
          success: false,
          error: 'Customization pricing could not be saved.'
        });
      }

      return res.status(200).json({
        success: true,
        message: 'Customization pricing updated and synced across Website & Mobile App!',
        data: normalizedPricing
      });
    }
  }

  // ----------------------------------------------------
  // GET Handler: Retrieve Live Config for Flutter & Web
  // ----------------------------------------------------
  if (pool) {
    try {
      const requestUrl = new URL(req.url || '/', 'http://localhost');
      const platform = requestUrl.searchParams.get('platform');
      if (platform === 'website' || platform === 'shared') {
        const visibilityFilter = platform === 'shared'
          ? "(visibility = 'ALL' OR visibility IS NULL)"
          : "(visibility = 'WEB_ONLY' OR visibility = 'ALL' OR visibility IS NULL)";
        const [websiteBanners] = await pool.query(
          `SELECT * FROM app_banners WHERE is_active = 1 AND ${visibilityFilter} ORDER BY display_order ASC`
        );
        return res.status(200).json({
          success: true,
          source: 'MYSQL_DATABASE',
          data: {
            banners: websiteBanners.map(b => ({
              id: b.id,
              category: b.category,
              title: b.title,
              subtitle: b.subtitle,
              tag: b.tag,
              badge: b.badge || '',
              tagline: b.tagline || '',
              cta: b.cta,
              ctaLink: b.cta_link || '/catalog',
              image: b.image,
              mobileImage: b.mobile_image || b.image,
              visibility: b.visibility,
              showTextOverlay: Boolean(b.show_text_overlay),
              gradientFrom: b.gradient_from,
              gradientVia: b.gradient_via,
              gradientTo: b.gradient_to,
              accentColor: b.accent_color,
              iconName: b.icon_name,
              badgeIcon: b.badge_icon,
              isActive: Boolean(b.is_active),
              displayOrder: b.display_order
            }))
          }
        });
      }

      const [banners] = await pool.query('SELECT * FROM app_banners WHERE is_active = 1 ORDER BY display_order ASC');
      const [categories] = await pool.query('SELECT * FROM categories ORDER BY display_order ASC');
      const [settingsRows] = await pool.query('SELECT * FROM app_settings LIMIT 1');
      const [notifications] = await pool.query(
        'SELECT * FROM app_notifications WHERE is_sent = 1 AND created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 7 DAY) ORDER BY created_at DESC LIMIT 15'
      );

      const settings = settingsRows[0] || {};

      const formattedBanners = banners.map(b => ({
        id: b.id,
        category: b.category,
        title: b.title,
        subtitle: b.subtitle,
        tag: b.tag,
        badge: b.badge || '',
        tagline: b.tagline || '',
        cta: b.cta,
        ctaLink: b.cta_link || '/catalog',
        image: b.image,
        mobileImage: b.mobile_image || '',
        visibility: b.visibility || 'ALL',
        showTextOverlay: b.show_text_overlay == null ? true : Boolean(b.show_text_overlay),
        gradientFrom: b.gradient_from,
        gradientVia: b.gradient_via,
        gradientTo: b.gradient_to,
        accentColor: b.accent_color,
        iconName: b.icon_name,
        badgeIcon: b.badge_icon,
        isActive: Boolean(b.is_active),
        displayOrder: b.display_order
      }));

      const formattedCategories = categories.map(c => ({
        id: c.id,
        name: c.name,
        color: c.theme_color,
        iconName: c.icon_name,
        image: c.image,
        productCountText: c.product_count_text,
        isFeaturedInApp: Boolean(c.is_featured_in_app),
        displayOrder: c.display_order
      }));

      const formattedNotifications = notifications.map(n => ({
        id: n.id,
        title: n.title,
        message: n.message,
        targetCategory: n.target_category || 'All',
        type: n.type || 'OFFER',
        timestamp: n.created_at ? new Date(n.created_at).toISOString() : new Date().toISOString(),
        isSent: Boolean(n.is_sent)
      }));

      let formattedCoupons = [];
      let couponsLoadedFromDatabase = false;
      try {
        await ensureCouponsTable(pool);
        // Only return active public 1-Click coupons for the mobile app.
        const [couponsRows] = await pool.query(
          "SELECT * FROM coupons WHERE is_active = 1 AND (valid_until IS NULL OR valid_until >= UTC_TIMESTAMP()) AND (usage_limit IS NULL OR used_count < usage_limit) AND is_featured = 1 AND (suggestion_mode IS NULL OR suggestion_mode != 'SECRET_MANUAL_ONLY') AND (target_platform IS NULL OR target_platform != 'WEB_ONLY') ORDER BY created_at DESC"
        );
        if (Array.isArray(couponsRows)) {
          couponsLoadedFromDatabase = true;
          formattedCoupons = couponsRows.map(c => ({
            id: c.id,
            code: c.code,
            title: c.title,
            description: c.description || '',
            discountType: c.discount_type,
            discountValue: Number(c.discount_value),
            minOrderValue: Number(c.min_order_value || 0),
            maxDiscountAmount: c.max_discount_amount ? Number(c.max_discount_amount) : undefined,
            validUntil: c.valid_until ? new Date(c.valid_until).toISOString() : undefined,
            isActive: Boolean(c.is_active),
            isFeatured: true,
            applicableFor: c.applicable_for || 'ALL',
            usageLimit: c.usage_limit == null ? undefined : Number(c.usage_limit),
            usedCount: Number(c.used_count || 0),
            targetPlatform: c.target_platform || 'ALL'
          }));
        }
      } catch (coupErr) {
        console.warn('Mobile app coupon sync failed:', coupErr.message);
      }

      const rawFallbackCoupons = readFallbackConfig()?.coupons || [];
      const fallbackCoupons = rawFallbackCoupons.filter(
        c => c.isActive && c.isFeatured !== false && c.suggestionMode !== 'SECRET_MANUAL_ONLY' && c.targetPlatform !== 'WEB_ONLY'
      );
      let customizationPricing;
      try {
        customizationPricing = await getCustomizationPricing(pool);
      } catch (error) {
        console.error('MySQL customization pricing load failed:', error);
        return res.status(503).json({
          success: false,
          error: 'Customization pricing is temporarily unavailable.'
        });
      }

      return res.status(200).json({
        success: true,
        source: 'MYSQL_DATABASE',
        data: {
          appName: settings.app_name || 'Mahalaxmi Enterprise',
          appVersion: settings.app_version || '1.0.3+4',
          minSupportedVersion: settings.min_supported_version || '1.0.0',
          maintenanceMode: Boolean(settings.maintenance_mode),
          maintenanceMessage: settings.maintenance_message,
          supportPhone: settings.support_phone,
          supportEmail: settings.support_email,
          whatsappNumber: settings.whatsapp_number,
          flashSaleActive: Boolean(settings.flash_sale_active),
          flashSaleTag: settings.flash_sale_tag,
          catalogDownloadUrl: settings.catalog_download_url,
          gstNotice: settings.gst_notice,
          lastSyncedAt: new Date().toISOString(),
          banners: formattedBanners.length > 0
            ? formattedBanners.filter(b => b.visibility !== 'WEB_ONLY')
            : (readFallbackConfig()?.banners || []).filter(b => b.visibility !== 'WEB_ONLY'),
          categories: formattedCategories.length > 0 ? formattedCategories : (readFallbackConfig()?.categories || []),
          notifications: formattedNotifications,
          coupons: couponsLoadedFromDatabase ? formattedCoupons : fallbackCoupons,
          bundleOffer: readFallbackConfig()?.bundleOffer || {
            enabled: true,
            title: "Frequently Bought Together • Mill Saver Bundle",
            subtitle: "Customers frequently combine these complementary mill-grade essentials",
            badgeText: "Extra 15% Bundle Discount Applied",
            discountPercentage: 15,
            minItemsForDiscount: 2,
            savingsNote: "You save ₹{savings} ({discount}% off combo)",
            bundleMaxProducts: 3
          },
          customizationPricing
        }
      });
    } catch (e) {
      console.warn('MySQL query error, serving fallback store:', e.message);
    }
  }

  // Fallback to local config file if MySQL is offline or not configured
  const fallback = readFallbackConfig() || {
    appName: 'Mahalaxmi Enterprise',
    appVersion: '1.0.3+4',
    banners: [],
    categories: [],
    notifications: [],
    bundleOffer: {
      enabled: true,
      title: "Frequently Bought Together • Mill Saver Bundle",
      subtitle: "Customers frequently combine these complementary mill-grade essentials",
      badgeText: "Extra 15% Bundle Discount Applied",
      discountPercentage: 15,
      minItemsForDiscount: 2,
      savingsNote: "You save ₹{savings} ({discount}% off combo)",
      bundleMaxProducts: 3
    }
  };
  fallback.customizationPricing = await getCustomizationPricing(null);

  if (new URL(req.url || '/', 'http://localhost').searchParams.get('platform') === 'shared') {
    fallback.banners = (fallback.banners || []).filter(
      banner => banner.isActive !== false &&
        (!banner.visibility || banner.visibility.toUpperCase() === 'ALL')
    );
    return res.status(200).json({
      success: true,
      source: 'CACHED_STORE',
      data: { banners: fallback.banners }
    });
  }

  return res.status(200).json({
    success: true,
    source: 'CACHED_STORE',
    data: fallback
  });
}
