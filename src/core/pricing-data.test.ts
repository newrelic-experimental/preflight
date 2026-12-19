import { DEFAULT_PRICING_TABLE } from './pricing-data.js';
import { resolveModelPricing } from './pricing.js';

describe('DEFAULT_PRICING_TABLE', () => {
  describe('Anthropic models', () => {
    it('has claude-opus-4-7 (current gen) with correct rates', () => {
      const p = DEFAULT_PRICING_TABLE['claude-opus-4-7'];
      expect(p).toBeDefined();
      expect(p.inputPerMTok).toBe(5);
      expect(p.outputPerMTok).toBe(25);
      expect(p.thinkingPerMTok).toBe(25);
      expect(p.cacheReadPerMTok).toBe(0.5);
      expect(p.cacheCreationPerMTok).toBe(6.25);
      expect(p.contextWindow).toBe(1_000_000);
    });

    it('has claude-sonnet-4-6 (current gen) with correct rates', () => {
      const p = DEFAULT_PRICING_TABLE['claude-sonnet-4-6'];
      expect(p).toBeDefined();
      expect(p.inputPerMTok).toBe(3);
      expect(p.outputPerMTok).toBe(15);
      expect(p.thinkingPerMTok).toBe(15);
      expect(p.cacheReadPerMTok).toBe(0.3);
      expect(p.cacheCreationPerMTok).toBe(3.75);
      expect(p.contextWindow).toBe(1_000_000);
    });

    it('has claude-haiku-4-5-20251001 with correct rates', () => {
      const p = DEFAULT_PRICING_TABLE['claude-haiku-4-5-20251001'];
      expect(p).toBeDefined();
      expect(p.inputPerMTok).toBe(1);
      expect(p.outputPerMTok).toBe(5);
      expect(p.thinkingPerMTok).toBe(5);
      expect(p.cacheReadPerMTok).toBe(0.1);
      expect(p.cacheCreationPerMTok).toBe(1.25);
      expect(p.contextWindow).toBe(200_000);
    });

    it('has claude-haiku-5-5 with prompt-length tiered rates', () => {
      expect(DEFAULT_PRICING_TABLE['claude-haiku-5-5']).toEqual({
        inputPerMTok: 0.1,
        outputPerMTok: 0.5,
        thinkingPerMTok: 0.5,
        cacheReadPerMTok: 0.01,
        cacheCreationPerMTok: 0.125,
        cacheCreation1hPerMTok: 0.2,
        contextWindow: 1_000_000,
        tierThreshold: 100_000,
        tierInputPerMTok: 0.5,
        tierOutputPerMTok: 2.5,
        tierThinkingPerMTok: 2.5,
        tierCacheReadPerMTok: 0.05,
        tierCacheCreationPerMTok: 0.625,
        tierCacheCreation1hPerMTok: 1,
      });
    });

    it('prices Bedrock claude-haiku-5-5 with the same 100k flat tier as first-party', () => {
      const first = DEFAULT_PRICING_TABLE['claude-haiku-5-5'];
      const global = DEFAULT_PRICING_TABLE['global.anthropic.claude-haiku-5-5'];
      const geo = DEFAULT_PRICING_TABLE['anthropic.claude-haiku-5-5'];
      expect(global).toEqual(first);
      expect(geo.tierThreshold).toBe(100_000);
      expect(geo.tierInputPerMTok).toBeCloseTo(first.tierInputPerMTok! * 1.1, 5);
      expect(geo.tierOutputPerMTok).toBeCloseTo(first.tierOutputPerMTok! * 1.1, 5);
      expect(geo.tierThinkingPerMTok).toBeCloseTo(first.tierThinkingPerMTok! * 1.1, 5);
      expect(geo.tierCacheReadPerMTok).toBeCloseTo(first.tierCacheReadPerMTok! * 1.1, 5);
      expect(geo.tierCacheCreationPerMTok).toBeCloseTo(first.tierCacheCreationPerMTok! * 1.1, 5);
      expect(geo.cacheCreation1hPerMTok).toBeCloseTo(first.cacheCreation1hPerMTok! * 1.1, 5);
      expect(geo.tierCacheCreation1hPerMTok).toBeCloseTo(
        first.tierCacheCreation1hPerMTok! * 1.1,
        5,
      );
    });

    it('has claude-sonnet-4-20250514 with correct rates', () => {
      const p = DEFAULT_PRICING_TABLE['claude-sonnet-4-20250514'];
      expect(p).toBeDefined();
      expect(p.inputPerMTok).toBe(3);
      expect(p.outputPerMTok).toBe(15);
      expect(p.thinkingPerMTok).toBe(15);
      expect(p.cacheReadPerMTok).toBe(0.3);
      expect(p.cacheCreationPerMTok).toBe(3.75);
      expect(p.contextWindow).toBe(200_000);
    });

    it('has claude-opus-4-20250514 with correct rates', () => {
      const p = DEFAULT_PRICING_TABLE['claude-opus-4-20250514'];
      expect(p).toBeDefined();
      expect(p.inputPerMTok).toBe(15);
      expect(p.outputPerMTok).toBe(75);
    });

    it('prices claude-fable-5-2 and claude-mythos-5-2 at $8/$40 with the standard cache multipliers', () => {
      for (const model of ['claude-fable-5-2', 'claude-mythos-5-2']) {
        expect(DEFAULT_PRICING_TABLE[model]).toEqual({
          inputPerMTok: 8,
          outputPerMTok: 40,
          thinkingPerMTok: 40,
          cacheReadPerMTok: 0.2,
          cacheCreationPerMTok: 10,
          cacheCreation1hPerMTok: 16,
          contextWindow: 1_000_000,
        });
      }
    });

    it('has claude-haiku-3-5-20241022', () => {
      expect(DEFAULT_PRICING_TABLE['claude-haiku-3-5-20241022']).toBeDefined();
    });
  });

  describe('Google Gemini models', () => {
    it('prices the Gemini 4 generation, with argon billing at the Carbon rate it routes to', () => {
      const carbon = DEFAULT_PRICING_TABLE['gemini-4-carbon'];
      expect(carbon).toEqual({
        inputPerMTok: 4,
        cacheReadPerMTok: 0.2,
        outputPerMTok: 20,
        thinkingPerMTok: 20,
        contextWindow: 1_000_000,
      });
      expect(DEFAULT_PRICING_TABLE['gemini-4-argon']).toEqual(carbon);
      expect(DEFAULT_PRICING_TABLE['gemini-4-neon']).toMatchObject({
        inputPerMTok: 3,
        cacheReadPerMTok: 0.15,
        outputPerMTok: 15,
        thinkingPerMTok: 15,
      });
      for (const model of ['gemini-helium', 'gemini-4-hydrogen']) {
        expect(DEFAULT_PRICING_TABLE[model]).toMatchObject({
          inputPerMTok: 1.5,
          cacheReadPerMTok: 0.075,
          outputPerMTok: 7.5,
          thinkingPerMTok: 7.5,
        });
      }
    });

    it('has gemini-robotics-er-2-preview with introductory rates', () => {
      expect(DEFAULT_PRICING_TABLE['gemini-robotics-er-2-preview']).toEqual({
        inputPerMTok: 1,
        cacheReadPerMTok: 0.1,
        outputPerMTok: 5,
        thinkingPerMTok: 5,
        contextWindow: 131_072,
      });
    });

    it('has gemini-robotics-er-2-streaming-preview with introductory rates', () => {
      expect(DEFAULT_PRICING_TABLE['gemini-robotics-er-2-streaming-preview']).toEqual({
        inputPerMTok: 1,
        outputPerMTok: 5,
        thinkingPerMTok: 5,
        contextWindow: 131_072,
      });
    });

    it('resolves gemini-3.1-pro-preview-customtools to the 3.1 Pro Preview rates', () => {
      expect(resolveModelPricing('gemini-3.1-pro-preview-customtools')).toEqual(
        DEFAULT_PRICING_TABLE['gemini-3.1-pro-preview'],
      );
    });

    it('has gemini-2.5-pro with tiered pricing', () => {
      const p = DEFAULT_PRICING_TABLE['gemini-2.5-pro'];
      expect(p).toBeDefined();
      expect(p.tierThreshold).toBe(200_000);
      expect(p.tierInputPerMTok).toBeDefined();
      expect(p.contextWindow).toBe(1_000_000);
    });

    it('has gemini-2.5-flash with flat pricing (no tiers) at May 2026 rates', () => {
      const p = DEFAULT_PRICING_TABLE['gemini-2.5-flash'];
      expect(p).toBeDefined();
      expect(p.inputPerMTok).toBe(0.3);
      expect(p.outputPerMTok).toBe(2.5);
      expect(p.thinkingPerMTok).toBe(2.5);
      // No tiers — Gemini 2.5 Flash switched to flat pricing in 2026
      expect(p.tierThreshold).toBeUndefined();
      expect(p.tierInputPerMTok).toBeUndefined();
    });

    it('has gemini-2.5-flash-lite', () => {
      const p = DEFAULT_PRICING_TABLE['gemini-2.5-flash-lite'];
      expect(p).toBeDefined();
      expect(p.inputPerMTok).toBe(0.1);
      expect(p.outputPerMTok).toBe(0.4);
    });

    it('has gemini-3.1-pro-preview with tiered pricing', () => {
      const p = DEFAULT_PRICING_TABLE['gemini-3.1-pro-preview'];
      expect(p).toBeDefined();
      expect(p.inputPerMTok).toBe(2);
      expect(p.outputPerMTok).toBe(12);
      expect(p.tierThreshold).toBe(200_000);
      expect(p.tierInputPerMTok).toBe(4);
      expect(p.contextWindow).toBe(1_000_000);
    });

    it('has gemini-2.0-flash', () => {
      expect(DEFAULT_PRICING_TABLE['gemini-2.0-flash']).toBeDefined();
    });
  });

  describe('OpenAI models', () => {
    it('has gpt-5.5 with correct rates and flat long-context tier', () => {
      const p = DEFAULT_PRICING_TABLE['gpt-5.5'];
      expect(p).toBeDefined();
      expect(p.inputPerMTok).toBe(5);
      expect(p.outputPerMTok).toBe(30);
      expect(p.cacheReadPerMTok).toBe(0.5);
      expect(p.contextWindow).toBe(1_050_000);
      expect(p.tierThreshold).toBe(272_000);
      // 'flat' is the default (tierMode omitted) — OpenAI bills the entire
      // request at tier rates once inputTokens > threshold, output included.
      expect(p.tierMode).toBeUndefined();
      expect(p.tierInputPerMTok).toBe(10);
      expect(p.tierOutputPerMTok).toBe(45);
    });

    it('has gpt-5.4 with correct rates and flat long-context tier', () => {
      const p = DEFAULT_PRICING_TABLE['gpt-5.4'];
      expect(p).toBeDefined();
      expect(p.inputPerMTok).toBe(2.5);
      expect(p.outputPerMTok).toBe(15);
      expect(p.cacheReadPerMTok).toBe(0.25);
      expect(p.contextWindow).toBe(1_050_000);
      expect(p.tierThreshold).toBe(272_000);
      expect(p.tierMode).toBeUndefined();
      expect(p.tierInputPerMTok).toBe(5);
      expect(p.tierOutputPerMTok).toBe(22.5);
    });

    it('has gpt-5 as its own real entry, not aliased to gpt-5.5/5.6', () => {
      const p = DEFAULT_PRICING_TABLE['gpt-5'];
      expect(p).toBeDefined();
      expect(p.inputPerMTok).toBe(1.25);
      expect(p.outputPerMTok).toBe(10);
      expect(p.contextWindow).toBe(400_000);
    });

    it('has the gpt-5.6 family (Sol/Terra/Luna) with correct rates and flat long-context tier', () => {
      const sol = DEFAULT_PRICING_TABLE['gpt-5.6-sol'];
      expect(sol).toBeDefined();
      expect(sol.inputPerMTok).toBe(5);
      expect(sol.outputPerMTok).toBe(30);
      expect(sol.contextWindow).toBe(1_050_000);
      expect(sol.tierThreshold).toBe(272_000);
      expect(sol.cacheReadPerMTok).toBe(0.5);
      expect(sol.tierInputPerMTok).toBe(10);
      expect(sol.tierOutputPerMTok).toBe(45);
      expect(sol.tierCacheReadPerMTok).toBe(1);

      expect(DEFAULT_PRICING_TABLE['gpt-5.6-terra']).toBeDefined();
      expect(DEFAULT_PRICING_TABLE['gpt-5.6-luna']).toBeDefined();
    });

    it('prices GPT-6.3/6.2 Astra, GPT-6.2 Sol and GPT-6.1 Terra with the flat >272k tier', () => {
      const rates: Record<string, [number, number, number]> = {
        'gpt-6.3-astra': [8, 40, 0.4],
        'gpt-6.2-astra': [8, 40, 0.4],
        'gpt-6.2-sol': [2, 10, 0.1],
        'gpt-6.1-terra': [1, 5, 0.05],
      };
      for (const [model, [input, output, cacheRead]] of Object.entries(rates)) {
        const p = DEFAULT_PRICING_TABLE[model];
        expect(p).toMatchObject({
          inputPerMTok: input,
          outputPerMTok: output,
          cacheReadPerMTok: cacheRead,
          contextWindow: 1_050_000,
          tierThreshold: 272_000,
          tierInputPerMTok: input * 2,
          tierOutputPerMTok: output * 1.5,
          tierCacheReadPerMTok: cacheRead * 2,
        });
      }
    });

    it('bills long-context cached input at 2x the base cached rate on gpt-5.4/5.5/5.6', () => {
      for (const model of ['gpt-5.4', 'gpt-5.5', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']) {
        const p = DEFAULT_PRICING_TABLE[model];
        expect([model, p.tierCacheReadPerMTok]).toEqual([model, p.cacheReadPerMTok! * 2]);
      }
    });

    it('has gpt-5.4-mini and gpt-5.4-nano', () => {
      expect(DEFAULT_PRICING_TABLE['gpt-5.4-mini']).toBeDefined();
      expect(DEFAULT_PRICING_TABLE['gpt-5.4-nano']).toBeDefined();
    });

    it('has gpt-4o with correct rates', () => {
      const p = DEFAULT_PRICING_TABLE['gpt-4o'];
      expect(p).toBeDefined();
      expect(p.inputPerMTok).toBe(2.5);
      expect(p.outputPerMTok).toBe(10);
      expect(p.contextWindow).toBe(128_000);
    });

    it('has gpt-4o-mini', () => {
      const p = DEFAULT_PRICING_TABLE['gpt-4o-mini'];
      expect(p).toBeDefined();
      expect(p.inputPerMTok).toBe(0.15);
      expect(p.outputPerMTok).toBe(0.6);
    });

    it('has o1 — no separate thinkingPerMTok (reasoning billed via outputTokens)', () => {
      const p = DEFAULT_PRICING_TABLE['o1'];
      expect(p).toBeDefined();
      expect(p.inputPerMTok).toBe(15);
      expect(p.outputPerMTok).toBe(60);
      // thinkingPerMTok intentionally absent: OpenAI includes reasoning tokens
      // in completion_tokens at outputPerMTok — a separate thinkingPerMTok would
      // double-bill.
      expect(p.thinkingPerMTok).toBeUndefined();
    });

    it('has o3 at its current repriced rate — no separate thinkingPerMTok (reasoning billed via outputTokens)', () => {
      const p = DEFAULT_PRICING_TABLE['o3'];
      expect(p).toBeDefined();
      // Repriced down from its April 2025 launch rate ($10/$40).
      expect(p.inputPerMTok).toBe(2);
      expect(p.outputPerMTok).toBe(8);
      expect(p.cacheReadPerMTok).toBe(0.5);
      expect(p.thinkingPerMTok).toBeUndefined();
    });

    it('has o4-mini', () => {
      expect(DEFAULT_PRICING_TABLE['o4-mini']).toBeDefined();
    });

    it('has gpt-4-turbo', () => {
      const p = DEFAULT_PRICING_TABLE['gpt-4-turbo'];
      expect(p).toBeDefined();
      expect(p.inputPerMTok).toBe(10);
    });

    it('has gpt-3.5-turbo', () => {
      expect(DEFAULT_PRICING_TABLE['gpt-3.5-turbo']).toBeDefined();
    });

    it.each([
      ['gpt-5.5-pro', 30, 180, undefined, 1_050_000],
      ['gpt-5.4-pro', 30, 180, undefined, 1_050_000],
      ['gpt-5.2', 1.75, 14, 0.175, 400_000],
      ['gpt-5.2-pro', 21, 168, undefined, 400_000],
      ['gpt-5.1', 1.25, 10, 0.125, 400_000],
      ['gpt-5-nano', 0.05, 0.4, 0.005, 400_000],
      ['gpt-5-pro', 15, 120, undefined, 400_000],
      ['gpt-5.6-cyber', 12.5, 75, 1.25, 400_000],
      ['gpt-4.1', 2, 8, 0.5, 1_047_576],
      ['gpt-4.1-mini', 0.4, 1.6, 0.1, 1_047_576],
      ['gpt-4.1-nano', 0.1, 0.4, 0.025, 1_047_576],
      ['o1-pro', 150, 600, undefined, 200_000],
      ['o3-pro', 20, 80, undefined, 200_000],
      ['gpt-4o-2024-05-13', 5, 15, undefined, 128_000],
      ['gpt-4-0613', 30, 60, undefined, 8_192],
      ['gpt-3.5-turbo-instruct', 1.5, 2, undefined, 4_096],
    ])('has %s catalog-gap entry with vendor rates', (key, input, output, cacheRead, ctx) => {
      const p = DEFAULT_PRICING_TABLE[key];
      expect(p.inputPerMTok).toBe(input);
      expect(p.outputPerMTok).toBe(output);
      expect(p.cacheReadPerMTok).toBe(cacheRead);
      expect(p.contextWindow).toBe(ctx);
    });

    it.each(['gpt-5.5-pro', 'gpt-5.4-pro'])('%s re-prices the full request above 272k', (key) => {
      const p = DEFAULT_PRICING_TABLE[key];
      expect(p.tierThreshold).toBe(272_000);
      expect(p.tierInputPerMTok).toBe(60);
      expect(p.tierOutputPerMTok).toBe(270);
      expect(p.tierMode).toBeUndefined();
    });

    it('all OpenAI entries have required fields', () => {
      const openaiModels = [
        'gpt-4o',
        'gpt-4o-mini',
        'gpt-4o-2024-11-20',
        'gpt-4o-2024-08-06',
        'gpt-4o-mini-2024-07-18',
        'o1',
        'o1-mini',
        'o1-preview',
        'o3',
        'o3-mini',
        'o4-mini',
        'gpt-4-turbo',
        'gpt-3.5-turbo',
      ];
      for (const model of openaiModels) {
        const p = DEFAULT_PRICING_TABLE[model];
        expect(p).toBeDefined();
        expect(typeof p.inputPerMTok).toBe('number');
        expect(typeof p.outputPerMTok).toBe('number');
        expect(typeof p.contextWindow).toBe('number');
      }
    });
  });

  describe('Mistral and MAI-Code models', () => {
    it('prices mistral-large-latest at the Mistral Large 4 rates it routes to', () => {
      expect(DEFAULT_PRICING_TABLE['mistral-large-latest']).toEqual(
        DEFAULT_PRICING_TABLE['mistral-large-4'],
      );
      expect(DEFAULT_PRICING_TABLE['mistral-large-4']).toMatchObject({
        inputPerMTok: 0.7,
        outputPerMTok: 2.1,
        contextWindow: 1_000_000,
      });
    });

    it('prices mai-code-2 and mai-code-2-flash at their promotional rates', () => {
      expect(DEFAULT_PRICING_TABLE['mai-code-2']).toMatchObject({
        inputPerMTok: 0.5,
        cacheReadPerMTok: 0.025,
        outputPerMTok: 2.5,
      });
      expect(DEFAULT_PRICING_TABLE['mai-code-2-flash']).toMatchObject({
        inputPerMTok: 0.05,
        cacheReadPerMTok: 0.005,
        outputPerMTok: 0.25,
      });
    });
  });

  describe('Cohere models', () => {
    it('has command-a-plus-05-2026 with published rates', () => {
      expect(DEFAULT_PRICING_TABLE['command-a-plus-05-2026']).toEqual({
        inputPerMTok: 2.5,
        outputPerMTok: 10,
        contextWindow: 128_000,
      });
    });
  });

  describe('AWS Bedrock models', () => {
    // Bare `anthropic.*` keys price the Geo/In-region tier; `global.anthropic.*`
    // keys price the ~10%-cheaper Global tier. Every current-gen pair should
    // be internally consistent: bare = global * 1.1 on every rate field.
    it('prices bare anthropic.* keys at 1.1x their global.anthropic.* counterpart', () => {
      const currentGenModels = [
        'anthropic.claude-sonnet-5',
        'anthropic.claude-sonnet-5-5',
        'anthropic.claude-opus-5-5',
        'anthropic.claude-fable-5',
        'anthropic.claude-opus-5',
        'anthropic.claude-opus-4-8',
        'anthropic.claude-opus-4-7',
        'anthropic.claude-sonnet-4-6',
        'anthropic.claude-haiku-4-5-20251001-v1:0',
        'anthropic.claude-opus-4-6-v1',
        'anthropic.claude-opus-4-5-20251101-v1:0',
        'anthropic.claude-sonnet-4-5-20250929-v1:0',
        'anthropic.claude-haiku-5-5',
        'anthropic.claude-fable-5-1',
        'anthropic.claude-mythos-5-1',
        'anthropic.claude-fable-5-2',
        'anthropic.claude-mythos-5-2',
      ];
      for (const model of currentGenModels) {
        const geo = DEFAULT_PRICING_TABLE[model];
        const global = DEFAULT_PRICING_TABLE[`global.${model}`];
        expect(geo).toBeDefined();
        expect(global).toBeDefined();
        expect(geo.inputPerMTok).toBeCloseTo(global.inputPerMTok * 1.1, 5);
        expect(geo.outputPerMTok).toBeCloseTo(global.outputPerMTok * 1.1, 5);
        expect(geo.cacheReadPerMTok).toBeCloseTo(global.cacheReadPerMTok! * 1.1, 5);
        expect(geo.cacheCreationPerMTok).toBeCloseTo(global.cacheCreationPerMTok! * 1.1, 5);
        expect(geo.cacheCreation1hPerMTok).toBeCloseTo(global.cacheCreation1hPerMTok! * 1.1, 5);
        expect(geo.contextWindow).toBe(global.contextWindow);
      }
    });

    it('prices legacy Bedrock Claude 3.5 Sonnet v1, 2.x and Instant from the AWS page', () => {
      const rates: Record<string, [number, number]> = {
        'anthropic.claude-3-5-sonnet-20240620-v1:0': [3, 15],
        'anthropic.claude-v2:1': [8, 24],
        'anthropic.claude-v2': [8, 24],
        'anthropic.claude-instant-v1': [0.8, 2.4],
      };
      for (const [key, [input, output]] of Object.entries(rates)) {
        const p = resolveModelPricing(key);
        expect([key, p?.inputPerMTok, p?.outputPerMTok]).toEqual([key, input, output]);
      }
    });

    it('prices every Bedrock Claude 1h cache write at 2x input, and leaves it unset on legacy models', () => {
      const bedrockClaude = Object.entries(DEFAULT_PRICING_TABLE).filter(([key]) =>
        /^(global\.)?anthropic\.claude-/.test(key),
      );
      for (const [key, p] of bedrockClaude) {
        if (p.cacheCreation1hPerMTok !== undefined) {
          expect([key, p.cacheCreation1hPerMTok]).toEqual([key, p.inputPerMTok * 2]);
        }
      }
      for (const key of [
        'anthropic.claude-sonnet-4-20250514-v1:0',
        'anthropic.claude-opus-4-20250514-v1:0',
        'anthropic.claude-opus-4-1-20250805-v1:0',
        'anthropic.claude-3-7-sonnet-20250219-v1:0',
      ]) {
        expect(DEFAULT_PRICING_TABLE[key].cacheCreation1hPerMTok).toBeUndefined();
      }
    });

    it('has Mythos and legacy Claude geo rates matching the AWS pricing page', () => {
      const mythos = DEFAULT_PRICING_TABLE['anthropic.claude-mythos-preview'];
      expect([
        mythos.inputPerMTok,
        mythos.outputPerMTok,
        mythos.cacheCreationPerMTok,
        mythos.cacheReadPerMTok,
      ]).toEqual([27.5, 137.5, 34.375, 2.75]);
      const opus41 = DEFAULT_PRICING_TABLE['anthropic.claude-opus-4-1-20250805-v1:0'];
      expect([
        opus41.inputPerMTok,
        opus41.outputPerMTok,
        opus41.cacheCreationPerMTok,
        opus41.cacheReadPerMTok,
      ]).toEqual([15, 75, 18.75, 1.5]);
      const haiku3 = DEFAULT_PRICING_TABLE['anthropic.claude-3-haiku-20240307-v1:0'];
      expect([haiku3.inputPerMTok, haiku3.outputPerMTok, haiku3.cacheReadPerMTok]).toEqual([
        0.25,
        1.25,
        undefined,
      ]);
    });

    it('has claude-sonnet-5 Geo/In-region rate confirmed exactly against AWS pricing data', () => {
      const p = DEFAULT_PRICING_TABLE['anthropic.claude-sonnet-5'];
      expect(p.inputPerMTok).toBe(2.2);
      expect(p.outputPerMTok).toBe(11);
      expect(p.cacheReadPerMTok).toBe(0.22);
      expect(p.cacheCreationPerMTok).toBe(2.75);
    });

    it('has claude-sonnet-5 Global tier matching Anthropic direct-API pricing (Bedrock parity)', () => {
      const bedrockGlobal = DEFAULT_PRICING_TABLE['global.anthropic.claude-sonnet-5'];
      const directApi = DEFAULT_PRICING_TABLE['claude-sonnet-5'];
      expect(bedrockGlobal.inputPerMTok).toBe(directApi.inputPerMTok);
      expect(bedrockGlobal.outputPerMTok).toBe(directApi.outputPerMTok);
    });
  });

  describe('table structure', () => {
    it('all entries have positive inputPerMTok and outputPerMTok', () => {
      for (const [model, p] of Object.entries(DEFAULT_PRICING_TABLE)) {
        expect(p.inputPerMTok).toBeGreaterThan(0);
        expect(p.outputPerMTok).toBeGreaterThan(0);
        expect(p.contextWindow).toBeGreaterThan(0);
        expect(model).toBeTruthy();
      }
    });

    it('contains entries from all three providers', () => {
      const keys = Object.keys(DEFAULT_PRICING_TABLE);
      const hasAnthropic = keys.some((k) => k.startsWith('claude-'));
      const hasGemini = keys.some((k) => k.startsWith('gemini-'));
      const hasOpenAI = keys.some((k) => k.startsWith('gpt-') || k.startsWith('o'));
      expect(hasAnthropic).toBe(true);
      expect(hasGemini).toBe(true);
      expect(hasOpenAI).toBe(true);
    });
  });
});
