import { BING_BASE_URLS } from '../http.js';
import { apiId, validateArray, validateId, validateOneOf } from './validation.js';

const ACTION_KEYS = ['create', 'update', 'remove'];
const SHOPPING_CAMPAIGN_TYPE = 'Shopping';

const ENTITY_CONFIG = {
  campaigns: {
    actions: {
      create: { method: 'POST', url: `${BING_BASE_URLS.campaignManagement}/Campaigns` },
      update: { method: 'PUT', url: `${BING_BASE_URLS.campaignManagement}/Campaigns` },
      remove: { method: 'DELETE', url: `${BING_BASE_URLS.campaignManagement}/Campaigns` }
    },
    parentField: null, // uses accountId from context
    batchLimit: 100,
    idArrayKey: 'CampaignIds',
    bodyCollectionKey: 'Campaigns',
    deleteIdsKey: 'CampaignIds'
  },
  ad_groups: {
    actions: {
      create: { method: 'POST', url: `${BING_BASE_URLS.campaignManagement}/AdGroups` },
      update: { method: 'PUT', url: `${BING_BASE_URLS.campaignManagement}/AdGroups` },
      remove: { method: 'DELETE', url: `${BING_BASE_URLS.campaignManagement}/AdGroups` }
    },
    parentField: 'campaign_id',
    parentApiKey: 'CampaignId',
    batchLimit: 1000,
    idArrayKey: 'AdGroupIds',
    bodyCollectionKey: 'AdGroups',
    deleteIdsKey: 'AdGroupIds'
  },
  keywords: {
    actions: {
      create: { method: 'POST', url: `${BING_BASE_URLS.campaignManagement}/Keywords` },
      update: { method: 'PUT', url: `${BING_BASE_URLS.campaignManagement}/Keywords` },
      remove: { method: 'DELETE', url: `${BING_BASE_URLS.campaignManagement}/Keywords` }
    },
    parentField: 'ad_group_id',
    parentApiKey: 'AdGroupId',
    batchLimit: 1000,
    idArrayKey: 'KeywordIds',
    bodyCollectionKey: 'Keywords',
    deleteIdsKey: 'KeywordIds'
  },
  ads: {
    actions: {
      create: { method: 'POST', url: `${BING_BASE_URLS.campaignManagement}/Ads` },
      update: { method: 'PUT', url: `${BING_BASE_URLS.campaignManagement}/Ads` },
      remove: { method: 'DELETE', url: `${BING_BASE_URLS.campaignManagement}/Ads` }
    },
    parentField: 'ad_group_id',
    parentApiKey: 'AdGroupId',
    batchLimit: 50,
    idArrayKey: 'AdIds',
    bodyCollectionKey: 'Ads',
    deleteIdsKey: 'AdIds'
  },
  negative_keywords: {
    actions: {
      create: { method: 'POST', url: `${BING_BASE_URLS.campaignManagement}/EntityNegativeKeywords` },
      remove: { method: 'DELETE', url: `${BING_BASE_URLS.campaignManagement}/EntityNegativeKeywords` }
    },
    parentField: 'entity_id',
    batchLimit: 20000
  }
};

const SUPPORTED_ENTITIES = Object.keys(ENTITY_CONFIG);

function isPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeBiddingSchemeType(type) {
  if (typeof type !== 'string' || type.length === 0) {
    return type;
  }

  return type.endsWith('BiddingScheme')
    ? type.slice(0, -'BiddingScheme'.length)
    : type;
}

function normalizeSettingType(type) {
  if (typeof type !== 'string' || type.length === 0) {
    return type;
  }

  if (type === 'Shopping') {
    return 'ShoppingSetting';
  }

  return type.endsWith('Setting') ? type : `${type}Setting`;
}

function getShoppingSetting(settings) {
  if (!Array.isArray(settings)) {
    return null;
  }

  return settings.find((setting) => {
    if (!isPlainObject(setting)) {
      return false;
    }

    const normalizedType = normalizeSettingType(setting.Type);
    return normalizedType === 'ShoppingSetting';
  }) || null;
}

function shoppingPriority(value) {
  if (typeof value !== 'string') return value;
  const label = value.trim().toLowerCase();
  const named = ['low', 'medium', 'high'].indexOf(label);
  if (named !== -1) return named;
  return /^[0-4]$/.test(label) ? Number(label) : NaN;
}

function validateCampaignBody(body, action, index, errors) {
  const shoppingSetting = getShoppingSetting(body.Settings);
  const shoppingCreate = action === 'create' && body.CampaignType === SHOPPING_CAMPAIGN_TYPE;
  if (shoppingCreate && !shoppingSetting) {
    errors.push({
      index,
      message: 'Shopping campaign operations require Settings with a ShoppingSetting object'
    });
    return;
  }

  if (!shoppingSetting) return;
  if (shoppingCreate || shoppingSetting.StoreId !== undefined) {
    try { validateId(shoppingSetting.StoreId, 'ShoppingSetting.StoreId'); }
    catch (error) { errors.push({ index, message: error.message }); }
  }
  if (shoppingCreate || shoppingSetting.Priority !== undefined) {
    const priority = shoppingPriority(shoppingSetting.Priority);
    const allowed = body.CampaignType === 'PerformanceMax' ? [4]
      : body.SubType === 'ShoppingSmartAds' ? [3]
      : shoppingCreate ? [0, 1, 2] : [0, 1, 2, 3, 4];
    if (!allowed.includes(priority)) {
      errors.push({ index, message: `Invalid ShoppingSetting.Priority. Expected ${allowed.join(', ')} for this campaign type.` });
    }
  }
}

function transformCampaignForApi(campaign) {
  const transformed = { ...campaign };

  if (isPlainObject(transformed.BiddingScheme)) {
    transformed.BiddingScheme = { ...transformed.BiddingScheme };
    transformed.BiddingScheme.Type = normalizeBiddingSchemeType(transformed.BiddingScheme.Type);
  }

  if (Array.isArray(transformed.Settings)) {
    transformed.Settings = transformed.Settings.map((setting) => {
      if (!isPlainObject(setting)) {
        return setting;
      }

      const Type = normalizeSettingType(setting.Type);
      const result = { ...setting, Type };
      if (Type === 'ShoppingSetting' && setting.Priority !== undefined) {
        result.Priority = shoppingPriority(setting.Priority);
      }
      return result;
    });
  }

  return transformed;
}

/**
 * Extract the action type from an operation object.
 */
export function getActionType(op) {
  return validateOneOf(op, ACTION_KEYS, 'operation');
}

function computeParentId(op, body, config, accountId) {
  if (op.entity === 'negative_keywords') {
    return `${body.entity_type}:${body.entity_id}`;
  }
  if (config.parentField) {
    return String(body[config.parentField]);
  }
  return String(accountId);
}

/**
 * Validate all operations and return errors (if any).
 */
export function validateOperations(ops, accountId) {
  validateArray(ops, 'operations');

  const errors = [];

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];

    if (!isPlainObject(op) || !op.entity) {
      errors.push({ index: i, message: 'Missing required field: entity' });
      continue;
    }

    if (!SUPPORTED_ENTITIES.includes(op.entity)) {
      errors.push({ index: i, message: `Unsupported entity: ${op.entity}. Supported: ${SUPPORTED_ENTITIES.join(', ')}` });
      continue;
    }

    let action;
    try {
      action = getActionType(op);
    } catch (e) {
      errors.push({ index: i, message: e.message });
      continue;
    }

    const config = ENTITY_CONFIG[op.entity];
    if (!config.actions[action]) {
      errors.push({ index: i, message: `Action "${action}" not supported for entity "${op.entity}"` });
      continue;
    }

    const body = op[action];
    if (!isPlainObject(body) || Object.keys(body).length === 0) {
      errors.push({ index: i, message: `"${action}" must be a non-empty object` });
      continue;
    }

    const checkId = (field) => {
      try { validateId(body[field], field); }
      catch (error) { errors.push({ index: i, message: error.message }); }
    };
    if (config.parentField) checkId(config.parentField);
    if (op.entity === 'negative_keywords') {
      if (!['Campaign', 'AdGroup'].includes(body.entity_type)) {
        errors.push({ index: i, message: 'negative_keywords require entity_type Campaign or AdGroup' });
      }
      if (action === 'create' && (typeof body.Text !== 'string' || !body.Text.trim()
        || !['Phrase', 'Exact'].includes(body.MatchType))) {
        errors.push({ index: i, message: 'Negative keywords require Text and MatchType Phrase or Exact' });
      }
    }

    if (action === 'update' || action === 'remove') {
      if (body.Id === undefined) errors.push({ index: i, message: `"${action}" requires Id field` });
      else checkId('Id');
    }

    if (op.entity === 'campaigns') {
      validateCampaignBody(body, action, i, errors);
    }
  }

  // Enforce batch limits per (entity, action, parentId) group
  if (errors.length === 0) {
    const counts = new Map();
    for (const op of ops) {
      const action = getActionType(op);
      const body = op[action];
      const config = ENTITY_CONFIG[op.entity];
      const parentId = computeParentId(op, body, config, accountId);

      const key = `${op.entity}|${action}|${parentId}`;
      counts.set(key, (counts.get(key) || 0) + 1);

      if (counts.get(key) > config.batchLimit) {
        errors.push({ index: ops.indexOf(op), message: `Batch limit exceeded for ${op.entity} ${action}: max ${config.batchLimit} per request` });
        break;
      }
    }
  }

  return errors;
}

/**
 * Group operations by (entity, action, parentId) for batching into API calls.
 * Returns array of groups, each with: entity, action, parentId, items (with original indices).
 */
export function groupOperations(ops, accountId) {
  const groupMap = new Map();

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const action = getActionType(op);
    const body = op[action];
    const config = ENTITY_CONFIG[op.entity];
    const parentId = computeParentId(op, body, config, accountId);

    const key = `${op.entity}|${action}|${parentId}`;
    if (!groupMap.has(key)) {
      groupMap.set(key, {
        entity: op.entity,
        action,
        parentId,
        items: []
      });
    }

    groupMap.get(key).items.push({ index: i, body });
  }

  return Array.from(groupMap.values());
}

/**
 * Build the API request (url, method, body) for a group of operations.
 */
export function buildApiRequest(group, accountId) {
  const { entity, action, items } = group;
  const config = ENTITY_CONFIG[entity];
  const endpoint = config.actions[action];

  if (entity === 'negative_keywords') {
    return buildNegativeKeywordRequest(group, endpoint);
  }

  if (action === 'remove') {
    return buildDeleteRequest(group, accountId, config, endpoint);
  }

  return buildCreateUpdateRequest(group, accountId, config, endpoint);
}

function transformAdForApi(ad) {
  const transformed = { ...ad };

  // Ensure Type field is set for the API
  if (!transformed.Type && transformed.AdType) {
    transformed.Type = transformed.AdType;
    delete transformed.AdType;
  }
  if (!transformed.Type) {
    transformed.Type = 'ResponsiveSearch';
  }

  // Transform headlines array of strings into AssetLink format
  if (transformed.headlines && Array.isArray(transformed.headlines)) {
    transformed.Headlines = transformed.headlines.map((text) => ({
      Asset: { Type: 'TextAsset', Text: text }
    }));
    delete transformed.headlines;
  } else if (transformed.Headlines && Array.isArray(transformed.Headlines)) {
    // Check if already in correct format or needs transformation
    if (typeof transformed.Headlines[0] === 'string') {
      transformed.Headlines = transformed.Headlines.map((text) => ({
        Asset: { Type: 'TextAsset', Text: text }
      }));
    }
  }

  // Transform descriptions array of strings into AssetLink format
  if (transformed.descriptions && Array.isArray(transformed.descriptions)) {
    transformed.Descriptions = transformed.descriptions.map((text) => ({
      Asset: { Type: 'TextAsset', Text: text }
    }));
    delete transformed.descriptions;
  } else if (transformed.Descriptions && Array.isArray(transformed.Descriptions)) {
    if (typeof transformed.Descriptions[0] === 'string') {
      transformed.Descriptions = transformed.Descriptions.map((text) => ({
        Asset: { Type: 'TextAsset', Text: text }
      }));
    }
  }

  // Normalize final_urls to FinalUrls
  if (transformed.final_urls && !transformed.FinalUrls) {
    transformed.FinalUrls = transformed.final_urls;
    delete transformed.final_urls;
  }

  // Normalize path fields
  if (transformed.path_1 && !transformed.Path1) {
    transformed.Path1 = transformed.path_1;
    delete transformed.path_1;
  }
  if (transformed.path_2 && !transformed.Path2) {
    transformed.Path2 = transformed.path_2;
    delete transformed.path_2;
  }

  return transformed;
}

// Seed a request body with the account or parent entity key expected by the API.
function seedParentKey(entity, items, config, accountId) {
  if (entity === 'campaigns') {
    return { AccountId: apiId(accountId, 'account_id') };
  }
  return { [config.parentApiKey]: apiId(items[0].body[config.parentField], config.parentField) };
}

function buildCreateUpdateRequest(group, accountId, config, endpoint) {
  const { entity, items } = group;

  const entities = items.map(({ body }) => {
    const cleaned = { ...body };
    // Strip parent field — it's sent as a top-level key
    if (config.parentField) {
      delete cleaned[config.parentField];
    }
    // Transform ad objects into the format the Bing Ads REST API expects
    if (entity === 'ads') {
      return transformAdForApi(cleaned);
    }
    if (entity === 'campaigns') {
      return transformCampaignForApi(cleaned);
    }
    return cleaned;
  });

  const requestBody = seedParentKey(entity, items, config, accountId);
  requestBody[config.bodyCollectionKey] = entities;

  return {
    url: endpoint.url,
    method: endpoint.method,
    body: requestBody
  };
}

function buildDeleteRequest(group, accountId, config, endpoint) {
  const { entity, items } = group;

  const ids = items.map(({ body }) => apiId(body.Id, 'Id'));
  const requestBody = seedParentKey(entity, items, config, accountId);
  requestBody[config.deleteIdsKey] = ids;

  return {
    url: endpoint.url,
    method: endpoint.method,
    body: requestBody
  };
}

function buildNegativeKeywordRequest(group, endpoint) {
  const { action, items } = group;

  // Microsoft accepts one campaign/ad group per request. Both actions use
  // NegativeKeywords objects. NegativeKeywordIds is a response field only.
  const { entity_id, entity_type } = items[0].body;
  return {
    url: endpoint.url,
    method: endpoint.method,
    body: {
      EntityNegativeKeywords: [{
        EntityId: apiId(entity_id, 'entity_id'),
        EntityType: entity_type,
        NegativeKeywords: items.map(({ body }) => action === 'create'
          ? { Text: body.Text, MatchType: body.MatchType }
          : { Id: apiId(body.Id, 'Id') })
      }]
    }
  };
}

function failed(index, error) {
  return {
    index, success: false,
    error: {
      code: error?.Code ?? 0,
      message: error?.Message || 'Microsoft did not confirm this operation. Check live state before retrying.',
      error_code: error?.ErrorCode || 'UnconfirmedResult'
    }
  };
}

/** Map Microsoft batch positions back to the original input order. */
export function normalizeResponse(response, entity, action, indices) {
  if (!isPlainObject(response)) return indices.map(index => failed(index));
  const topError = response.Errors?.[0] || response.OperationErrors?.[0] || response.BatchErrors?.[0];
  if (topError) return indices.map(index => failed(index, topError));

  const negative = entity === 'negative_keywords';
  const errors = [...(response.PartialErrors || [])];
  if (negative) {
    for (const parent of response.NestedPartialErrors || []) {
      if (!parent) continue;
      if (!parent.BatchErrors?.length || parent.Code || parent.ErrorCode) {
        return indices.map(index => failed(index, parent));
      }
      errors.push(...parent.BatchErrors);
    }
  }
  const errorsByIndex = new Map();
  for (const error of errors) {
    if (error == null) continue;
    const position = error.Index;
    if (!Number.isInteger(position) || position < 0 || position >= indices.length) {
      return indices.map(index => failed(index, error));
    }
    errorsByIndex.set(position, error);
  }

  const ids = negative ? response.NegativeKeywordIds?.[0]?.Ids : response[ENTITY_CONFIG[entity].idArrayKey];
  return indices.map((index, position) => {
    if (errorsByIndex.has(position)) return failed(index, errorsByIndex.get(position));
    if (action === 'create') {
      if (!Array.isArray(ids)) return failed(index);
      try { return { index, success: true, id: validateId(ids[position], 'created Id') }; }
      catch { return failed(index); }
    }
    // The documented update/delete response has a nullable error list.
    if (!Object.hasOwn(response, 'PartialErrors') && !(negative && Object.hasOwn(response, 'NestedPartialErrors'))) {
      return failed(index);
    }
    return { index, success: true };
  });
}

/**
 * Build a dry-run preview of what would be sent.
 */
export function buildRequestPreview(ops, accountId) {
  const validationErrors = validateOperations(ops, accountId);
  if (validationErrors.length > 0) {
    return { valid: false, errors: validationErrors };
  }

  const groups = groupOperations(ops, accountId);
  const requests = groups.map((group) => {
    const apiRequest = buildApiRequest(group, accountId);
    return {
      entity: group.entity,
      action: group.action,
      operationCount: group.items.length,
      indices: group.items.map((item) => item.index),
      url: apiRequest.url,
      method: apiRequest.method,
      body: apiRequest.body
    };
  });

  return { valid: true, requests };
}
