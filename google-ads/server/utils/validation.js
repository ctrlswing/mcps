// Mutation keywords to block for read-only safety
const MUTATION_KEYWORDS = ['create', 'update', 'remove', 'mutate', 'delete'];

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

/**
 * Check query for mutation keywords and block if found
 * @param {string} query - GAQL query string
 * @throws {Error} If query contains mutation keywords
 */
export function blockMutations(query) {
  const lowerQuery = query.toLowerCase();

  for (const keyword of MUTATION_KEYWORDS) {
    if (lowerQuery.includes(keyword)) {
      throw new Error(
        `Mutation operations not allowed in query tool. Query contains: "${keyword}". ` +
        `Use the mutate tool for write operations.`
      );
    }
  }
}
