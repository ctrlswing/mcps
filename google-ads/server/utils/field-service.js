/**
 * Single wrapper around google-ads-api's internal GoogleAdsFieldService access.
 * Calls the field service directly with NO account routing (no customer_id, no login_customer_id).
 */

import { getCredentials, initializeGoogleAdsClient } from '../auth.js';

/**
 * Execute a SearchGoogleAdsFields query directly against GoogleAdsFieldService.
 *
 * @param {string} query - Field metadata GAQL query (e.g. "SELECT ... WHERE name LIKE 'campaign.%'")
 * @param {Object} [options]
 * @param {Object} [options.credentials] - Optional credential overrides
 * @returns {Promise<Array<Object>>} Array of GoogleAdsField records
 */
export async function searchGoogleAdsFields(query, { credentials } = {}) {
  const creds = getCredentials(credentials);
  const client = initializeGoogleAdsClient(creds);

  // Create a routeless customer handle (no customer_id, no login_customer_id)
  // so callHeaders contains no login-customer-id header.
  const fieldCustomer = client.Customer({
    customer_id: '',
    refresh_token: creds.refresh_token,
  });

  if (!fieldCustomer.googleAdsFields || typeof fieldCustomer.googleAdsFields.searchGoogleAdsFields !== 'function') {
    throw new Error('google-ads-api does not expose googleAdsFields.searchGoogleAdsFields');
  }

  try {
    const response = await fieldCustomer.googleAdsFields.searchGoogleAdsFields({ query });
    // google-gax returns [fieldsArray, nextPageRequest, rawResponse]
    if (Array.isArray(response)) {
      return Array.isArray(response[0]) ? response[0] : response;
    }
    if (Array.isArray(response?.results)) {
      return response.results;
    }
    return [];
  } catch (error) {
    if (typeof fieldCustomer.getGoogleAdsError === 'function') {
      throw fieldCustomer.getGoogleAdsError(error);
    }
    throw error;
  }
}
