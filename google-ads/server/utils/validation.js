/**
 * Normalize and validate a Google Ads customer ID.
 * Accepts dashes and spaces (e.g. "123-456-7890" or "123 456 7890") and requires exactly 10 digits.
 * @param {string} value - Raw customer ID
 * @param {string} [fieldName='customer_id'] - Field name for error messages
 * @returns {string} 10-digit customer ID without punctuation
 * @throws {Error} If not a valid 10-digit customer ID
 */
export function normalizeCustomerId(value, fieldName = 'customer_id') {
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${fieldName}: must be a 10-digit string (dashes or spaces allowed)`);
  }

  const cleaned = value.replace(/[-\s]/g, '');
  if (!/^\d{10}$/.test(cleaned)) {
    throw new Error(
      `Invalid ${fieldName}: must contain exactly 10 digits (dashes or spaces allowed), got "${value}"`
    );
  }

  return cleaned;
}

/**
 * Get customer ID from params or environment, with validation
 * Consolidates the common pattern used across all tools
 * @param {Object} params - Parameters object with optional customer_id
 * @returns {string} Valid 10-digit customer ID
 * @throws {Error} If no customer ID is available or format is invalid
 */
export function getCustomerId(params = {}) {
  const hasParam = params && params.customer_id !== undefined && params.customer_id !== null && params.customer_id !== '';
  const rawCustomerId = hasParam ? params.customer_id : process.env.GOOGLE_ADS_DEFAULT_CUSTOMER_ID;
  if (!rawCustomerId) {
    throw new Error('customer_id parameter or GOOGLE_ADS_DEFAULT_CUSTOMER_ID environment variable required');
  }
  return normalizeCustomerId(rawCustomerId, hasParam ? 'customer_id' : 'GOOGLE_ADS_DEFAULT_CUSTOMER_ID');
}

// An unrecognized explicit setting must never silently enable writes.
export function readOnlyEnabled(value = process.env.GOOGLE_ADS_READ_ONLY) {
  return value !== undefined && !['false', '0', 'no', 'off'].includes(value.trim().toLowerCase());
}

export function getMutationContext(params, { apply = false } = {}) {
  const allowed = ['customer_id', 'login_customer_id', 'operations', 'partial_failure'];
  if (apply) allowed.push('token');
  if (!params || typeof params !== 'object' || Object.keys(params).some(key => !allowed.includes(key))) {
    throw new Error(`Invalid parameters. Expected only ${allowed.join(', ')}.`);
  }
  if (params.customer_id !== undefined) normalizeCustomerId(params.customer_id);
  if (params.login_customer_id !== undefined) normalizeCustomerId(params.login_customer_id, 'login_customer_id');
  const { partial_failure: partialFailure = false } = params;
  if (typeof partialFailure !== 'boolean') throw new Error('partial_failure must be a JSON boolean');
  return { customerId: getCustomerId(params), partialFailure };
}
