import { BING_BASE_URLS, bingRequest } from '../http.js';
import { formatError, formatSuccess } from '../utils/response-format.js';
import {
  apiId,
  getAccountId,
  getCustomerId,
  validateEnum,
  validateRequired
} from '../utils/validation.js';

const ENTITIES = {
  campaigns: { key: 'Campaigns', parent: 'AccountId', normalize: normalizeCampaign },
  ad_groups: { key: 'AdGroups', parent: 'CampaignId', normalize: normalizeAdGroup },
  keywords: { key: 'Keywords', parent: 'AdGroupId', normalize: normalizeKeyword },
  ads: { key: 'Ads', parent: 'AdGroupId', normalize: normalizeAd },
};
export const ENTITY_OPTIONS = Object.keys(ENTITIES);

function normalizeCampaign(campaign) {
  return {
    id: String(campaign?.Id ?? ''),
    name: campaign?.Name ?? '',
    status: campaign?.Status ?? '',
    campaign_type: campaign?.CampaignType ?? '',
    budget_type: campaign?.BudgetType ?? '',
    daily_budget: campaign?.DailyBudget ?? null,
    bidding_scheme_type: campaign?.BiddingScheme?.Type ?? null
  };
}

function normalizeAdGroup(adGroup) {
  return {
    id: String(adGroup?.Id ?? ''),
    campaign_id: adGroup?.CampaignId ? String(adGroup.CampaignId) : null,
    name: adGroup?.Name ?? '',
    status: adGroup?.Status ?? '',
    cpc_bid_amount: adGroup?.CpcBid?.Amount ?? null
  };
}

function normalizeKeyword(keyword) {
  return {
    id: String(keyword?.Id ?? ''),
    text: keyword?.Text ?? '',
    match_type: keyword?.MatchType ?? '',
    status: keyword?.Status ?? '',
    editorial_status: keyword?.EditorialStatus ?? null,
    bid_amount: keyword?.Bid?.Amount ?? null
  };
}

function normalizeAd(ad) {
  const base = {
    id: String(ad?.Id ?? ''),
    type: ad?.Type ?? '',
    status: ad?.Status ?? '',
    editorial_status: ad?.EditorialStatus ?? null,
    final_urls: ad?.FinalUrls ?? []
  };

  for (const field of ['Headlines', 'Descriptions']) {
    if (!ad?.[field]) continue;
    base[field.toLowerCase()] = ad[field].map(item => ({
      text: item?.Asset?.Text ?? item?.Text ?? '',
      editorial_status: item?.EditorialStatus ?? null
    }));
  }

  if (ad?.TitlePart1) base.title_part_1 = ad.TitlePart1;
  if (ad?.TitlePart2) base.title_part_2 = ad.TitlePart2;
  if (ad?.TitlePart3) base.title_part_3 = ad.TitlePart3;
  if (ad?.Text) base.text = ad.Text;
  if (ad?.TextPart2) base.text_part_2 = ad.TextPart2;

  if (ad?.Path1) base.path_1 = ad.Path1;
  if (ad?.Path2) base.path_2 = ad.Path2;
  if (ad?.Domain) base.domain = ad.Domain;

  return base;
}

// Allow reporting clients to retain native fields such as full bidding schemes.
export async function queryEntities(params = {}, { request = bingRequest } = {}) {
  validateRequired(params, ['entity']);
  validateEnum(params.entity, ENTITY_OPTIONS, 'entity');
  const accountId = getAccountId(params);
  const customerId = getCustomerId(params);
  const { key, parent } = ENTITIES[params.entity];
  const url = `${BING_BASE_URLS.campaignManagement}/${key}/QueryBy${parent}`;
  const body = {};
  if (params.entity === 'campaigns') {
    body.AccountId = apiId(accountId, 'account_id');
    body.CampaignType = params.campaign_type || 'Search,Shopping,DynamicSearchAds,Audience,PerformanceMax';
    body.ReturnAdditionalFields = 'BidStrategyId';
  } else {
    const field = parent === 'CampaignId' ? 'campaign_id' : 'ad_group_id';
    validateRequired(params, [field]);
    body[parent] = apiId(params[field], field);
    if (params.entity === 'ads') {
      body.AdTypes = ['AppInstall', 'DynamicSearch', 'ExpandedText', 'Hotel', 'Product', 'ResponsiveAd', 'ResponsiveSearch'];
    }
  }
  const response = await request(url, body, { accountId, customerId });
  return { accountId, customerId, data: response?.[key] ?? [] };
}

export async function query(params = {}, dependencies = {}) {
  try {
    const { accountId, customerId, data } = await queryEntities(params, dependencies);
    const records = data.map(ENTITIES[params.entity].normalize);

    return formatSuccess({
      summary: `Found ${records.length} ${params.entity.replace('_', ' ')} in account ${accountId}`,
      data: records,
      metadata: {
        entity: params.entity,
        accountId,
        customerId,
        totalRecords: records.length
      }
    });
  } catch (error) {
    return formatError(error);
  }
}
