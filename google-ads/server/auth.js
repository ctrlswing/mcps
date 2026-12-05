import { GoogleAdsApi } from 'google-ads-api';
import { normalizeCustomerId } from './utils/validation.js';

// Required environment variables for OAuth 2.0 authentication.
// Note: Google sunset Google Ads API developer tokens on September 9, 2026;
// GOOGLE_ADS_DEVELOPER_TOKEN is optional and kept only for legacy configs.
const REQUIRED_ENV_VARS = [
  'GOOGLE_ADS_CLIENT_ID',
  'GOOGLE_ADS_CLIENT_SECRET',
  'GOOGLE_ADS_REFRESH_TOKEN',
];

/**
 * Validate all required environment variables are present
 * @returns {{ valid: boolean, missing: string[] }}
 */
export function validateEnvironment() {
  const missing = REQUIRED_ENV_VARS.filter(varName => !process.env[varName]);

  return {
    valid: missing.length === 0,
    missing
  };
}

let cachedClient = null;

/**
 * Initialize and return Google Ads API client
 * Caches client instance for reuse
 * @returns {GoogleAdsApi}
 * @throws {Error} If environment variables are missing or invalid
 */
export function initializeGoogleAdsClient() {
  if (cachedClient) {
    return cachedClient;
  }

  // Validate environment first
  const { valid, missing } = validateEnvironment();
  if (!valid) {
    throw new Error(
      `Missing required environment variables: ${missing.join(', ')}\n` +
      `Please set these variables before starting the server.`
    );
  }

  // Initialize Google Ads client
  try {
    // Pass empty string when developer token is omitted so google-ads-api's
    // callHeaders never puts `undefined` into gRPC metadata.
    cachedClient = new GoogleAdsApi({
      client_id: process.env.GOOGLE_ADS_CLIENT_ID,
      client_secret: process.env.GOOGLE_ADS_CLIENT_SECRET,
      developer_token: process.env.GOOGLE_ADS_DEVELOPER_TOKEN || '',
    });

    return cachedClient;
  } catch (error) {
    throw new Error(`Failed to initialize Google Ads client: ${error.message}`);
  }
}

/**
 * Get authenticated customer client for a specific account
 * @param {string} customerId - Google Ads account ID (without dashes)
 * @param {string} [loginCustomerId] - MCC account ID to authenticate through (overrides env var)
 * @returns {Customer}
 */
export function getCustomerClient(customerId, loginCustomerId) {
  const client = initializeGoogleAdsClient();
  const normalizedCustomerId = normalizeCustomerId(customerId, 'customer_id');
  const rawLoginId = loginCustomerId || process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID;
  const normalizedLoginId = rawLoginId
    ? normalizeCustomerId(rawLoginId, loginCustomerId ? 'login_customer_id' : 'GOOGLE_ADS_LOGIN_CUSTOMER_ID')
    : undefined;

  return client.Customer({
    customer_id: normalizedCustomerId,
    refresh_token: process.env.GOOGLE_ADS_REFRESH_TOKEN,
    login_customer_id: normalizedLoginId,
  });
}
