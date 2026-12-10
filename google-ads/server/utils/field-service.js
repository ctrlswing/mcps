/**
 * Single wrapper around google-ads-api's internal GoogleAdsFieldService access.
 * Calls the field service directly with NO account routing (no customer_id, no login_customer_id)
 * and paginates explicitly via snake_case page_token / next_page_token (working around
 * google-ads-node's camelCase PageDescriptor mismatch with protobuf snake_case responses).
 */

import { getCredentials, initializeGoogleAdsClient } from '../auth.js';

const MAX_FIELD_SERVICE_PAGES = 100;

/**
 * Extract results array and next page token from a google-gax / protobuf SearchGoogleAdsFields response.
 * With autoPaginate: false, google-gax returns [resultsArray, nextPageRequest, rawResponse].
 * @param {any} response
 * @returns {{ results: Array<Object>, nextPageToken: string | null }}
 */
export function extractFieldServicePage(response) {
  let results = [];
  let rawResponse = null;
  let nextReq = null;

  if (Array.isArray(response)) {
    results = Array.isArray(response[0]) ? response[0] : [];
    nextReq = response[1] || null;
    rawResponse = response[2] || null;
    if (results.length === 0 && Array.isArray(rawResponse?.results)) {
      results = rawResponse.results;
    }
  } else if (response && typeof response === 'object') {
    rawResponse = response;
    if (Array.isArray(response.results)) {
      results = response.results;
    }
  }

  const nextPageToken =
    rawResponse?.next_page_token ||
    rawResponse?.nextPageToken ||
    nextReq?.page_token ||
    nextReq?.pageToken ||
    null;

  return {
    results,
    nextPageToken: typeof nextPageToken === 'string' && nextPageToken.length > 0 ? nextPageToken : null,
  };
}

/**
 * Execute a SearchGoogleAdsFields query directly against GoogleAdsFieldService,
 * following all pagination pages until next_page_token is empty.
 *
 * @param {string} query - Field metadata GAQL query (e.g. "SELECT ... WHERE name LIKE 'campaign.%'")
 * @param {Object} [options]
 * @param {Object} [options.credentials] - Optional credential overrides
 * @param {Object} [options._fieldCustomer] - Optional Customer handle override for testing
 * @param {number} [options._maxPages=100] - Safety cap on pagination rounds
 * @returns {Promise<Array<Object>>} Complete array of GoogleAdsField records across all pages
 */
export async function searchGoogleAdsFields(
  query,
  { credentials, _fieldCustomer, _maxPages = MAX_FIELD_SERVICE_PAGES } = {}
) {
  let fieldCustomer = _fieldCustomer;
  if (!fieldCustomer) {
    const creds = getCredentials(credentials);
    const client = initializeGoogleAdsClient(creds);

    // Create a routeless customer handle (no customer_id, no login_customer_id)
    // so callHeaders contains no login-customer-id header.
    fieldCustomer = client.Customer({
      customer_id: '',
      refresh_token: creds.refresh_token,
    });
  }

  // Prefer loading GoogleAdsFieldServiceClient directly so we can pass { autoPaginate: false }
  // and inspect rawResponse.next_page_token (google-gax drops rawResponse when autoPaginate is true,
  // and its PageDescriptor expects camelCase nextPageToken instead of protobuf next_page_token).
  let searchPage;
  if (typeof fieldCustomer.loadService === 'function') {
    const service = await fieldCustomer.loadService('GoogleAdsFieldServiceClient');
    const headers = fieldCustomer.callHeaders || {};
    searchPage = (request) =>
      service.searchGoogleAdsFields(request, {
        autoPaginate: false,
        otherArgs: { headers },
      });
  } else if (fieldCustomer.googleAdsFields && typeof fieldCustomer.googleAdsFields.searchGoogleAdsFields === 'function') {
    searchPage = (request) => fieldCustomer.googleAdsFields.searchGoogleAdsFields(request);
  } else {
    throw new Error('google-ads-api does not expose GoogleAdsFieldServiceClient or googleAdsFields.searchGoogleAdsFields');
  }

  try {
    const allResults = [];
    let pageToken = null;
    const seenTokens = new Set();

    for (let page = 0; page < _maxPages; page++) {
      const request = pageToken ? { query, page_token: pageToken } : { query };
      const response = await searchPage(request);
      const { results, nextPageToken } = extractFieldServicePage(response);
      allResults.push(...results);

      if (!nextPageToken) {
        return allResults;
      }
      if (seenTokens.has(nextPageToken)) {
        throw new Error('GoogleAdsFieldService pagination returned a repeated next_page_token');
      }
      seenTokens.add(nextPageToken);
      pageToken = nextPageToken;
    }

    throw new Error(`GoogleAdsFieldService pagination exceeded safety limit of ${_maxPages} pages`);
  } catch (error) {
    if (typeof fieldCustomer.getGoogleAdsError === 'function') {
      throw fieldCustomer.getGoogleAdsError(error);
    }
    throw error;
  }
}
