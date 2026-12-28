import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  GUIDE_PATH_IDS,
  GUIDE_PATH_META,
  classifyActionableError,
  computeCalloutPosition,
  guideStorageKey,
  isFreshAccountForGuide,
  parseGuidePathParam,
  parsePersistedGuideState,
  resolveActiveStepIndex,
  resolveGuideSteps,
  type GuideAnchorId,
  type GuideSignals,
} from '../web/src/lib/guide';

function emptySignals(): GuideSignals {
  return {
    hasProvider: false,
    firstProviderId: null,
    hasConsumer: false,
    hasTrustedHost: false,
    hasBalanceOrDeposit: false,
    hasRequest: false,
    hasPublicListing: false,
    keyBackedUp: false,
    connectConfigured: false,
    marketVerified: false,
  };
}

function collectTsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...collectTsxFiles(full));
    else if (name.endsWith('.tsx')) out.push(full);
  }
  return out;
}

describe('interactive guide state machine', () => {
  it('progresses Path A (BYOK) end-to-end across routes and auto-completes from live signals', () => {
    const s0 = emptySignals();
    const stepsAtMarket = resolveGuideSteps('byok', '/market', s0);
    expect(stepsAtMarket).toHaveLength(3);
    expect(resolveActiveStepIndex(stepsAtMarket)).toBe(0);
    expect(stepsAtMarket[0].activeAnchor).toBe('nav-providers');
    expect(stepsAtMarket[0].onTargetPage).toBe(false);

    const stepsAtProviders = resolveGuideSteps('byok', '/providers', s0);
    expect(stepsAtProviders[0].activeAnchor).toBe('btn-new-provider');
    expect(stepsAtProviders[0].onTargetPage).toBe(true);

    const s1: GuideSignals = { ...s0, hasProvider: true, firstProviderId: 'prov-1' };
    const afterProvider = resolveGuideSteps('byok', '/providers', s1);
    expect(afterProvider[0].completed).toBe(true);
    expect(resolveActiveStepIndex(afterProvider)).toBe(1);
    expect(afterProvider[1].activeAnchor).toBe('nav-consumers');

    const s2: GuideSignals = { ...s1, hasConsumer: true };
    const atPlayground = resolveGuideSteps('byok', '/playground', s2);
    expect(resolveActiveStepIndex(atPlayground)).toBe(2);
    expect(atPlayground[2].onTargetPage).toBe(true);
    expect(atPlayground[2].activeAnchor).toBe('btn-playground-send');

    const atConnect = resolveGuideSteps('byok', '/connect', s2);
    expect(atConnect[2].onTargetPage).toBe(true);
    expect(atConnect[2].activeAnchor).toBe('connect-tabs');

    const s3ByRequest = resolveGuideSteps('byok', '/playground', { ...s2, hasRequest: true });
    expect(resolveActiveStepIndex(s3ByRequest)).toBe(-1);

    const s3ByConnect = resolveGuideSteps('byok', '/connect', { ...s2, connectConfigured: true });
    expect(resolveActiveStepIndex(s3ByConnect)).toBe(-1);
  });

  it('progresses Path B (Buy on P2P Market) through backup -> trust -> fund -> consumer -> run', () => {
    const s0 = emptySignals();
    const step0 = resolveGuideSteps('buy', '/market', s0);
    expect(step0).toHaveLength(5);
    expect(resolveActiveStepIndex(step0)).toBe(0);
    expect(step0[0].activeAnchor).toBe('identity-trigger');
    expect(step0[0].onTargetPage).toBe(true);

    const s1 = { ...s0, keyBackedUp: true };
    expect(resolveActiveStepIndex(resolveGuideSteps('buy', '/market', s1))).toBe(1);
    expect(resolveGuideSteps('buy', '/provenance', s1)[1].activeAnchor).toBe('provenance-trust');

    const s2 = { ...s1, hasTrustedHost: true };
    expect(resolveActiveStepIndex(resolveGuideSteps('buy', '/provenance', s2))).toBe(2);
    expect(resolveGuideSteps('buy', '/funds', s2)[2].activeAnchor).toBe('funds-deposit');

    const s3 = { ...s2, hasBalanceOrDeposit: true };
    expect(resolveActiveStepIndex(resolveGuideSteps('buy', '/funds', s3))).toBe(3);
    expect(resolveGuideSteps('buy', '/consumers', s3)[3].activeAnchor).toBe('btn-new-consumer');

    const s4 = { ...s3, hasConsumer: true };
    expect(resolveActiveStepIndex(resolveGuideSteps('buy', '/consumers', s4))).toBe(4);
    expect(resolveGuideSteps('buy', '/playground', s4)[4].activeAnchor).toBe('btn-playground-send');

    const s5 = { ...s4, hasRequest: true };
    expect(resolveActiveStepIndex(resolveGuideSteps('buy', '/playground', s5))).toBe(-1);
  });

  it('progresses Path C (Sell spare quota) with dynamic provider models route', () => {
    const s0 = emptySignals();
    expect(resolveGuideSteps('sell', '/market', s0)).toHaveLength(4);

    const s2: GuideSignals = { ...s0, keyBackedUp: true, hasProvider: true, firstProviderId: 'prov-abc' };
    const atProviders = resolveGuideSteps('sell', '/providers', s2);
    expect(resolveActiveStepIndex(atProviders)).toBe(2);
    expect(atProviders[2].route).toBe('/providers/prov-abc/models');
    expect(atProviders[2].activeAnchor).toBe('btn-provider-models');

    const atProviderModels = resolveGuideSteps('sell', '/providers/prov-abc/models', s2);
    expect(atProviderModels[2].activeAnchor).toBe('btn-list-model');

    const s3: GuideSignals = { ...s2, hasPublicListing: true };
    const atMarket = resolveGuideSteps('sell', '/market', s3);
    expect(resolveActiveStepIndex(atMarket)).toBe(3);
    expect(atMarket[3].activeAnchor).toBe('market-listings');

    const s4: GuideSignals = { ...s3, marketVerified: true };
    expect(resolveActiveStepIndex(resolveGuideSteps('sell', '/market', s4))).toBe(-1);
  });

  it('keeps path metadata counts aligned with resolved step counts', () => {
    const s0 = emptySignals();
    for (const id of GUIDE_PATH_IDS) {
      expect(resolveGuideSteps(id, '/market', s0)).toHaveLength(GUIDE_PATH_META[id].stepCount);
    }
  });

  it('parses URL params, persisted state, and fresh-account checks safely', () => {
    expect(parseGuidePathParam('byok')).toBe('byok');
    expect(parseGuidePathParam('buy')).toBe('buy');
    expect(parseGuidePathParam('sell')).toBe('sell');
    expect(parseGuidePathParam('unknown')).toBeNull();
    expect(parseGuidePathParam(null)).toBeNull();

    expect(guideStorageKey('Addr123')).toBe('norm.guide.v1.Addr123');
    expect(parsePersistedGuideState(null)).toBeNull();
    expect(parsePersistedGuideState('{bad json')).toBeNull();

    // active 但无 path 时应安全降级到 picker。
    const degraded = parsePersistedGuideState(JSON.stringify({ path: null, status: 'active' }));
    expect(degraded?.status).toBe('picker');

    expect(isFreshAccountForGuide({ providers: 0, requests: 0, recharge_nanos: 0 })).toBe(true);
    expect(isFreshAccountForGuide({ providers: 1, requests: 0, recharge_nanos: 0 })).toBe(false);
    expect(isFreshAccountForGuide({ providers: 0, requests: 2, recharge_nanos: 0 })).toBe(false);
    expect(isFreshAccountForGuide({ providers: 0, requests: 0, recharge_nanos: 100 })).toBe(false);
  });

  it('computes callout positions within viewport bounds and flips when clipped', () => {
    const viewport = { width: 1280, height: 800 };
    const callout = { width: 260, height: 60 };

    // 侧栏元素偏左：优先放右侧
    const navPos = computeCalloutPosition(
      { top: 180, left: 16, width: 220, height: 32 },
      callout,
      viewport,
      'right',
    );
    expect(navPos.placement).toBe('right');
    expect(navPos.left).toBe(16 + 220 + 12);

    // 贴近底部边缘且偏好 bottom：自动翻到 top
    const bottomClipped = computeCalloutPosition(
      { top: 750, left: 600, width: 120, height: 36 },
      callout,
      viewport,
      'bottom',
    );
    expect(bottomClipped.placement).toBe('top');
    expect(bottomClipped.top).toBeLessThan(750);
    expect(bottomClipped.left).toBeGreaterThanOrEqual(12);
    expect(bottomClipped.left + callout.width).toBeLessThanOrEqual(viewport.width - 12);
  });

  it('classifies actionable Playground errors for inline quick fixes', () => {
    expect(classifyActionableError('403 model_untrusted: host not in whitelist')).toBe('untrusted');
    expect(classifyActionableError('402 insufficient_balance')).toBe('balance');
    expect(classifyActionableError('500 internal error')).toBeNull();
    expect(classifyActionableError(null)).toBeNull();
  });

  it('guarantees every GuideAnchorId is wired in web/src TSX markup', () => {
    const allAnchors: GuideAnchorId[] = [
      'mobile-menu-toggle',
      'identity-trigger',
      'nav-providers',
      'nav-consumers',
      'nav-connect',
      'nav-playground',
      'nav-funds',
      'nav-provenance',
      'nav-market',
      'btn-new-provider',
      'btn-provider-models',
      'btn-list-model',
      'btn-new-consumer',
      'connect-tabs',
      'btn-playground-send',
      'funds-deposit',
      'provenance-trust',
      'market-listings',
    ];

    const tsxSource = collectTsxFiles(join(process.cwd(), 'web', 'src'))
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n');

    for (const anchor of allAnchors) {
      const wired =
        tsxSource.includes(`data-guide="${anchor}"`) ||
        tsxSource.includes(`'${anchor}'`) ||
        tsxSource.includes(`dataGuide="${anchor}"`);
      expect(wired, `Missing data-guide anchor in TSX: ${anchor}`).toBe(true);
    }
  });
});
