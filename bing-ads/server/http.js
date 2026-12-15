import { getAccessToken, refreshAccessToken } from './auth.js';

export const BING_BASE_URLS = {
  campaignManagement: 'https://campaign.api.bingads.microsoft.com/CampaignManagement/v13',
  reporting: 'https://reporting.api.bingads.microsoft.com/Reporting/v13',
  customerManagement: 'https://clientcenter.api.bingads.microsoft.com/CustomerManagement/v13',
  contentApi: 'https://content.api.bingads.microsoft.com/shopping/v9.1/bmc'
};

function buildHeaders({
  token,
  accountId,
  customerId,
  includeContextHeaders = true,
  tokenHeader = 'Authorization'
}) {
  const authValue = tokenHeader === 'AuthenticationToken'
    ? token
    : `Bearer ${token}`;

  const headers = {
    [tokenHeader]: authValue,
    DeveloperToken: process.env.BING_ADS_DEVELOPER_TOKEN,
    'Content-Type': 'application/json'
  };

  if (includeContextHeaders) {
    if (accountId) {
      headers.CustomerAccountId = String(accountId);
    }
    if (customerId) {
      headers.CustomerId = String(customerId);
    }
  }

  return headers;
}

async function parseResponse(response) {
  const contentType = response.headers.get('content-type') || '';

  if (contentType.includes('application/json')) {
    return response.json();
  }

  if (contentType.includes('application/zip') || contentType.includes('application/octet-stream')) {
    return response.arrayBuffer();
  }

  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function bingRequest(url, body, options = {}) {
  return executeRequest(url, body, { ...options, tokenHeader: 'Authorization' });
}

export function contentRequest(url, body, options = {}) {
  return executeRequest(url, body, {
    method: 'GET', ...options, includeContextHeaders: false, tokenHeader: 'AuthenticationToken'
  });
}

async function executeRequest(
  url,
  body,
  {
    method = 'POST',
    accountId,
    customerId,
    includeContextHeaders = true,
    retryUnauthorized = true,
    retryThrottled = true,
    tokenHeader = 'Authorization'
  } = {}
) {
  const data = body == null || typeof body === 'string' ? body ?? undefined : JSON.stringify(body);
  for (;;) {
    const token = await getAccessToken();
    const headers = buildHeaders({ token, accountId, customerId, includeContextHeaders, tokenHeader });
    const options = { method, headers, redirect: 'error', signal: AbortSignal.timeout(60_000) };
    if (data !== undefined) options.body = data;
    const response = await fetch(url, options);
    let payload;
    try { payload = await parseResponse(response); }
    catch { throw new Error(`Invalid Bing Ads API response (${response.status})`); }

    const error = payload?.Errors?.[0] || payload?.OperationErrors?.[0] || payload?.BatchErrors?.[0];
    if (response.ok && !payload?.Errors?.length && !payload?.OperationErrors?.length && !payload?.BatchErrors?.length) {
      return payload;
    }

    if (response.status === 401 && retryUnauthorized) {
      retryUnauthorized = false;
      await refreshAccessToken();
      continue;
    }
    if (Number(error?.Code) === 117 && retryThrottled) {
      retryThrottled = false;
      await sleep(60_000);
      continue;
    }
    const message = error?.Message || payload?.error?.message || payload?.message
      || (typeof payload === 'string' && payload) || 'Unknown Bing Ads API error';
    throw new Error(`Bing Ads API request failed (${response.status}): ${message}`);
  }
}
