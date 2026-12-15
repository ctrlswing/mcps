import { BING_BASE_URLS } from '../http.js';
import { apiId, validateArray, validateId, validateOneOf } from './validation.js';

const METHODS = { create: 'POST', update: 'PUT', remove: 'DELETE' };
const ACTION_KEYS = Object.keys(METHODS);
const ENTITY_CONFIG = {
  campaigns: { collection: 'Campaigns', ids: 'CampaignIds', batchLimit: 100 },
  ad_groups: { collection: 'AdGroups', ids: 'AdGroupIds', parentField: 'campaign_id', parentApiKey: 'CampaignId', batchLimit: 1000 },
  keywords: { collection: 'Keywords', ids: 'KeywordIds', parentField: 'ad_group_id', parentApiKey: 'AdGroupId', batchLimit: 1000 },
  ads: { collection: 'Ads', ids: 'AdIds', parentField: 'ad_group_id', parentApiKey: 'AdGroupId', batchLimit: 50 },
  negative_keywords: { collection: 'EntityNegativeKeywords', parentField: 'entity_id', batchLimit: 20000 }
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
  const shoppingCreate = action === 'create' && body.CampaignType === 'Shopping';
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

// Group as we validate. No request is sent until the entire input is valid.
function prepareOperations(ops, accountId) {
  validateArray(ops, 'operations');
  const errors = [];
  const groups = new Map();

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
    if (op.entity === 'negative_keywords' && action === 'update') {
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

    if (errors.length) continue;
    const parentId = computeParentId(op, body, config, accountId);
    const key = `${op.entity}|${action}|${parentId}`;
    if (!groups.has(key)) groups.set(key, { entity: op.entity, action, parentId, items: [] });
    const { items } = groups.get(key);
    if (items.length >= config.batchLimit) {
      errors.push({ index: i, message: `Batch limit exceeded for ${op.entity} ${action}: max ${config.batchLimit} per request` });
    } else {
      items.push({ index: i, body });
    }
  }
  return { errors, groups: [...groups.values()] };
}

export function validateOperations(ops, accountId) {
  return prepareOperations(ops, accountId).errors;
}

export function groupOperations(ops, accountId) {
  const { errors, groups } = prepareOperations(ops, accountId);
  if (errors.length) throw new Error(errors[0].message);
  return groups;
}

/**
 * Build the API request (url, method, body) for a group of operations.
 */
export function buildApiRequest(group, accountId) {
  const { entity, action, items } = group;
  const config = ENTITY_CONFIG[entity];
  const url = `${BING_BASE_URLS.campaignManagement}/${config.collection}`;
  const method = METHODS[action];

  if (entity === 'negative_keywords') {
    return { url, method, body: buildNegativeKeywordBody(group) };
  }

  const body = entity === 'campaigns'
    ? { AccountId: apiId(accountId, 'account_id') }
    : { [config.parentApiKey]: apiId(items[0].body[config.parentField], config.parentField) };
  if (action === 'remove') {
    body[config.ids] = items.map(item => apiId(item.body.Id, 'Id'));
  } else {
    body[config.collection] = items.map(item => {
      if (entity === 'campaigns') return transformCampaignForApi(item.body);
      const cleaned = { ...item.body };
      delete cleaned[config.parentField];
      return entity === 'ads' ? transformAdForApi(cleaned) : cleaned;
    });
  }
  return { url, method, body };
}

function transformAdForApi(ad) {
  ad.Type ||= ad.AdType || 'ResponsiveSearch';
  delete ad.AdType;
  for (const field of ['Headlines', 'Descriptions']) {
    const alias = field.toLowerCase();
    const values = ad[alias] ?? ad[field];
    if (!Array.isArray(values)) continue;
    ad[field] = values.map(item => typeof item === 'string'
      ? { Asset: { Type: 'TextAsset', Text: item } }
      : item);
    delete ad[alias];
  }
  for (const [alias, field] of [['final_urls', 'FinalUrls'], ['path_1', 'Path1'], ['path_2', 'Path2']]) {
    if (ad[alias] === undefined) continue;
    ad[field] ??= ad[alias];
    delete ad[alias];
  }
  return ad;
}

function buildNegativeKeywordBody({ action, items }) {
  // Both actions expect NegativeKeywords. NegativeKeywordIds is a response field.
  const { entity_id, entity_type } = items[0].body;
  return {
    EntityNegativeKeywords: [{
      EntityId: apiId(entity_id, 'entity_id'),
      EntityType: entity_type,
      NegativeKeywords: items.map(({ body }) => action === 'create'
        ? { Text: body.Text, MatchType: body.MatchType }
        : { Id: apiId(body.Id, 'Id') })
    }]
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

  const ids = negative ? response.NegativeKeywordIds?.[0]?.Ids : response[ENTITY_CONFIG[entity].ids];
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
  const { errors, groups } = prepareOperations(ops, accountId);
  if (errors.length) return { valid: false, errors };
  const requests = groups.map(group => ({
    entity: group.entity,
    action: group.action,
    operationCount: group.items.length,
    indices: group.items.map(item => item.index),
    ...buildApiRequest(group, accountId)
  }));
  return { valid: true, requests };
}
