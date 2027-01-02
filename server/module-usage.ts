import type { DatabaseSync } from 'node:sqlite';
import type {
  ModuleUsageEntry,
  ModuleUsagePeriod,
  ModuleUsageView,
} from '../shared/module-usage.js';

export const moduleUsageMigration = `CREATE TABLE IF NOT EXISTS module_usage_days (
    day TEXT NOT NULL CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    module TEXT NOT NULL CHECK (length(module) BETWEEN 1 AND 64),
    model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 128),
    prompt_tokens INTEGER NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
    cached_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cached_tokens >= 0),
    completion_tokens INTEGER NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
    estimated_cost_usd REAL NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
    PRIMARY KEY (day, module, model)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_module_usage_days_day ON module_usage_days(day);
  CREATE TABLE IF NOT EXISTS module_usage_pricing (
    model TEXT PRIMARY KEY CHECK (length(model) BETWEEN 1 AND 128),
    input REAL NOT NULL CHECK (input >= 0),
    cached REAL NOT NULL CHECK (cached >= 0),
    output REAL NOT NULL CHECK (output >= 0),
    audio_input REAL,
    audio_output REAL,
    updated_at INTEGER NOT NULL
  ) STRICT;`;

export interface ModelRate {
  input: number;
  cached: number;
  output: number;
  audioInput?: number;
  audioOutput?: number;
}

/** Tarifs par million de jetons en $ US (entrée standard, entrée en cache, sortie). */
const DEFAULT_MODEL_PRICING_PER_1M: Record<string, ModelRate> = {
  // OpenAI
  'gpt-4o-mini-tts': { input: 0.6, cached: 0.6, output: 12.0 },
  'voxtral-mini-tts-3': { input: 0.1, cached: 0.1, output: 7.89 },
  'grok-tts': { input: 0.0, cached: 0.0, output: 2.21 },
  'gpt-4o-mini': { input: 0.15, cached: 0.075, output: 0.6 },
  'gpt-4o': { input: 2.5, cached: 1.25, output: 10.0 },
  'gpt-6-sol': { input: 2.0, cached: 0.2, output: 10.0 },
  'gpt-4.1-nano': { input: 0.1, cached: 0.025, output: 0.4 },
  'gpt-4.1-mini': { input: 0.4, cached: 0.1, output: 1.6 },
  'gpt-4.1': { input: 2.0, cached: 0.5, output: 8.0 },
  'o4-mini': { input: 1.1, cached: 0.275, output: 4.4 },
  'o3-mini': { input: 1.1, cached: 0.55, output: 4.4 },
  'gpt-live-1': { input: 4.0, cached: 0.4, output: 16.0, audioInput: 32.0, audioOutput: 64.0 },
  'gpt-live-1.1': { input: 4.0, cached: 0.4, output: 16.0, audioInput: 32.0, audioOutput: 64.0 },
  'gpt-realtime': { input: 4.0, cached: 0.4, output: 16.0, audioInput: 32.0, audioOutput: 64.0 },
  // Mistral
  'mistral-small-2603': { input: 0.1, cached: 0.05, output: 0.3 },
  'mistral-small': { input: 0.1, cached: 0.05, output: 0.3 },
  'mistral-medium': { input: 0.4, cached: 0.2, output: 2.0 },
  'mistral-large': { input: 2.0, cached: 1.0, output: 6.0 },
  // xAI
  'grok-voice-3.0': { input: 2.0, cached: 0.5, output: 10.0 },
  'grok-3-mini': { input: 0.3, cached: 0.075, output: 0.5 },
  'grok-3': { input: 3.0, cached: 0.75, output: 15.0 },
};

function customPricing(): Record<string, ModelRate> {
  const raw = process.env.CORNELIUS_MODEL_PRICING;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const valid: Record<string, ModelRate> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v === 'object') {
        const r = v as Record<string, unknown>;
        if (typeof r.input === 'number' && typeof r.output === 'number') {
          valid[k.toLowerCase()] = {
            input: Math.max(0, r.input),
            cached: typeof r.cached === 'number' ? Math.max(0, r.cached) : Math.max(0, r.input),
            output: Math.max(0, r.output),
          };
        }
      }
    }
    return valid;
  } catch {
    return {};
  }
}

export interface ModuleUsageRecord {
  module: string;
  model: string;
  promptTokens: number;
  cachedTokens?: number;
  completionTokens: number;
  audioInputTokens?: number;
  audioOutputTokens?: number;
  audioSeconds?: number;
  customCostUsd?: number;
}

export function extractModuleName(toolNames: readonly string[]): string {
  for (const name of toolNames) {
    const sep = name.indexOf('__');
    if (sep > 0) {
      const prefix = name
        .slice(0, sep)
        .toLowerCase()
        .replace(/[^a-z0-9_-]/gu, '_');
      const action = name.slice(sep + 2).toLowerCase();
      if (!prefix || prefix === 'ui') continue;
      if (prefix === 'home_assistant' || prefix === 'ha') {
        if (action.includes('read')) return 'home_assistant:read';
        if (action.includes('climate')) return 'home_assistant:climate';
        if (action.includes('media')) return 'home_assistant:media';
        return 'home_assistant:control';
      }
      return prefix.slice(0, 64);
    }
  }
  return 'core:delegation';
}

export function estimateWithRate(
  rates: ModelRate,
  promptTokens: number,
  cachedTokens: number,
  completionTokens: number,
  audioInputTokens = 0,
  audioOutputTokens = 0,
): number {
  const safePrompt = Math.max(0, promptTokens);
  const safeAudioIn = Math.min(Math.max(0, audioInputTokens), safePrompt);
  const textPrompt = Math.max(0, safePrompt - safeAudioIn);
  const safeCached = Math.min(Math.max(0, cachedTokens), textPrompt);
  const uncachedText = Math.max(0, textPrompt - safeCached);

  const safeCompletion = Math.max(0, completionTokens);
  const safeAudioOut = Math.min(Math.max(0, audioOutputTokens), safeCompletion);
  const textCompletion = Math.max(0, safeCompletion - safeAudioOut);

  const audioInRate = rates.audioInput ?? rates.input;
  const audioOutRate = rates.audioOutput ?? rates.output;
  const cost =
    (uncachedText * rates.input +
      safeCached * rates.cached +
      safeAudioIn * audioInRate +
      textCompletion * rates.output +
      safeAudioOut * audioOutRate) /
    1_000_000;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

export function estimateTokenCostUsd(
  model: string,
  promptTokens: number,
  cachedTokens: number,
  completionTokens: number,
  audioInputTokens = 0,
  audioOutputTokens = 0,
): number {
  const normalized = model.toLowerCase().trim();
  const safePrompt = Math.max(0, promptTokens);

  const overrides = customPricing();
  const overrideKey = Object.keys(overrides)
    .sort((a, b) => b.length - a.length)
    .find((candidate) => normalized.startsWith(candidate));
  if (overrideKey) {
    return estimateWithRate(
      overrides[overrideKey]!,
      promptTokens,
      cachedTokens,
      completionTokens,
      audioInputTokens,
      audioOutputTokens,
    );
  }

  // Tarification spécifique gpt-6-luna / gpt-5.6-luna (paliers texte <= 272k / > 272k + flux audio Live)
  if (normalized.startsWith('gpt-6-luna') || normalized.startsWith('gpt-5.6-luna')) {
    const longContext = safePrompt > 272_000;
    return estimateWithRate(
      longContext
        ? { input: 0.2, cached: 0.02, output: 0.75, audioInput: 2.5, audioOutput: 10.0 }
        : { input: 0.1, cached: 0.01, output: 0.5, audioInput: 2.5, audioOutput: 10.0 },
      promptTokens,
      cachedTokens,
      completionTokens,
      audioInputTokens,
      audioOutputTokens,
    );
  }

  const key = Object.keys(DEFAULT_MODEL_PRICING_PER_1M)
    .sort((a, b) => b.length - a.length)
    .find((candidate) => normalized.startsWith(candidate));
  if (!key) return 0;
  return estimateWithRate(
    DEFAULT_MODEL_PRICING_PER_1M[key]!,
    promptTokens,
    cachedTokens,
    completionTokens,
    audioInputTokens,
    audioOutputTokens,
  );
}

function dayIn(ms: number, _timeZone: string): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export class ModuleUsage {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number,
    private readonly timeZone: () => string,
    private readonly onError?: (error: unknown) => void,
    private readonly onSync?: (
      moduleName: string,
      dayTotalTokens: number,
      dayTotalCostUsd: number,
    ) => Promise<void>,
  ) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS module_usage_pricing (
      model TEXT PRIMARY KEY CHECK (length(model) BETWEEN 1 AND 128),
      input REAL NOT NULL CHECK (input >= 0),
      cached REAL NOT NULL CHECK (cached >= 0),
      output REAL NOT NULL CHECK (output >= 0),
      audio_input REAL,
      audio_output REAL,
      updated_at INTEGER NOT NULL
    ) STRICT;`);
    try { this.db.exec('ALTER TABLE module_usage_pricing ADD COLUMN audio_input REAL'); } catch {}
    try { this.db.exec('ALTER TABLE module_usage_pricing ADD COLUMN audio_output REAL'); } catch {}
  }

  private storedRateFor(model: string): ModelRate | null {
    const normalized = model.toLowerCase().trim();
    const rows = this.db
      .prepare('SELECT model, input, cached, output, audio_input, audio_output FROM module_usage_pricing')
      .all() as Array<{
        model: string;
        input: number;
        cached: number;
        output: number;
        audio_input: number | null;
        audio_output: number | null;
      }>;
    const match = rows
      .sort((a, b) => b.model.length - a.model.length)
      .find((row) => normalized.startsWith(row.model));
    if (!match) return null;
    return {
      input: Number(match.input),
      cached: Number(match.cached),
      output: Number(match.output),
      ...(match.audio_input !== null ? { audioInput: Number(match.audio_input) } : {}),
      ...(match.audio_output !== null ? { audioOutput: Number(match.audio_output) } : {}),
    };
  }

  async syncPricingFromCatalog(
    catalogUrl = 'https://openrouter.ai/api/v1/models',
  ): Promise<{ updated: number }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await fetch(catalogUrl, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { data?: Array<{ id?: string; pricing?: Record<string, unknown> }> };
      const list = Array.isArray(body?.data) ? body.data : [];
      const allowedPrefixes = ['gpt-', 'o3-', 'o4-', 'mistral-', 'voxtral-', 'grok-'];
      const upsert = this.db.prepare(
        `INSERT INTO module_usage_pricing (model, input, cached, output, audio_input, audio_output, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (model) DO UPDATE SET
           input = excluded.input,
           cached = excluded.cached,
           output = excluded.output,
           audio_input = excluded.audio_input,
           audio_output = excluded.audio_output,
           updated_at = excluded.updated_at`,
      );
      const nowMs = this.now();
      let updated = 0;

      for (const item of list) {
        const rawId = typeof item?.id === 'string' ? item.id.toLowerCase().trim() : '';
        const cleanKey = rawId.replace(/^(openai|mistralai|mistral|x-ai|xai)\//u, '');
        if (!cleanKey || !allowedPrefixes.some((p) => cleanKey.startsWith(p)) || cleanKey.includes(':')) continue;

        const pricing = item?.pricing ?? {};
        const inTok = Number(pricing.prompt);
        const outTok = Number(pricing.completion);
        if (!Number.isFinite(inTok) || !Number.isFinite(outTok) || inTok < 0 || outTok < 0) continue;

        const cacheTok = Number(pricing.input_cache_read);
        const audioInTok = Number(pricing.audio ?? pricing.input_audio);
        const inputPer1M = Math.round(inTok * 1_000_000 * 10_000) / 10_000;
        const outputPer1M = Math.round(outTok * 1_000_000 * 10_000) / 10_000;
        const cachedPer1M =
          Number.isFinite(cacheTok) && cacheTok >= 0
            ? Math.round(cacheTok * 1_000_000 * 10_000) / 10_000
            : inputPer1M;
        const audioInPer1M =
          Number.isFinite(audioInTok) && audioInTok > 0
            ? Math.round(audioInTok * 1_000_000 * 10_000) / 10_000
            : null;

        upsert.run(cleanKey, inputPer1M, cachedPer1M, outputPer1M, audioInPer1M, null, nowMs);
        updated++;
      }

      const corneliusModels: Array<[string, number, number, number, number | null, number | null]> = [
        ['gpt-6-luna', 0.1, 0.01, 0.5, 2.5, 10.0],
        ['gpt-5.6-luna', 0.1, 0.01, 0.5, 2.5, 10.0],
        ['gpt-6-sol', 2.0, 0.2, 10.0, null, null],
        ['gpt-live-1', 4.0, 0.4, 16.0, 65.0, 130.0],
        ['gpt-live-1.1', 4.0, 0.4, 16.0, 65.0, 130.0],
        ['gpt-4o-mini-tts', 0.6, 0.6, 12.0, null, null],
        ['voxtral-mini-tts-3', 0.1, 0.1, 7.89, null, null],
        ['grok-tts', 0.0, 0.0, 2.21, null, null],
        ['mistral-small-2603', 0.1, 0.05, 0.3, 15.0, 30.0],
        ['grok-voice-3.0', 2.0, 0.5, 10.0, 30.0, 60.0],
      ];
      for (const [m, i, c, o, ai, ao] of corneliusModels) {
        upsert.run(m, i, c, o, ai, ao, nowMs);
        updated++;
      }

      return { updated };
    } finally {
      clearTimeout(timer);
    }
  }

  record(input: ModuleUsageRecord): { dayTotalTokens: number; dayTotalCostUsd: number } {
    const prompt = Math.max(0, Math.round(input.promptTokens));
    const cached = Math.min(prompt, Math.max(0, Math.round(input.cachedTokens ?? 0)));
    const completion = Math.max(0, Math.round(input.completionTokens));
    const audioSeconds = Math.max(0, Number(input.audioSeconds ?? 0));
    const effectivePrompt = prompt > 0 ? prompt : Math.round(audioSeconds * 20);
    const effectiveCompletion = completion > 0 ? completion : Math.round(audioSeconds * 10);
    const rawAudioIn = Math.max(0, Math.round(input.audioInputTokens ?? 0));
    const rawAudioOut = Math.max(0, Math.round(input.audioOutputTokens ?? 0));
    const audioIn = Math.min(
      effectivePrompt,
      rawAudioIn > 0 ? rawAudioIn : (prompt === 0 && audioSeconds > 0 ? effectivePrompt : 0),
    );
    const audioOut = Math.min(
      effectiveCompletion,
      rawAudioOut > 0 ? rawAudioOut : (completion === 0 && audioSeconds > 0 ? effectiveCompletion : 0),
    );
    if (effectivePrompt === 0 && effectiveCompletion === 0 && audioSeconds === 0)
      return { dayTotalTokens: 0, dayTotalCostUsd: 0 };

    const moduleName = (input.module.trim() || 'core').slice(0, 64);
    const modelName = (input.model.trim() || 'inconnu').slice(0, 128);
    const livePerMinute = Number(process.env.CORNELIUS_LIVE_PER_MINUTE ?? 0.05);
    const storedRate = this.storedRateFor(modelName);
    const cost =
      typeof input.customCostUsd === 'number'
        ? Math.round(Math.max(0, input.customCostUsd) * 1_000_000) / 1_000_000
        : audioSeconds > 0 && prompt === 0 && completion === 0
          ? Math.round((audioSeconds / 60) * livePerMinute * 1_000_000) / 1_000_000
          : storedRate
            ? estimateWithRate(
                storedRate,
                effectivePrompt,
                cached,
                effectiveCompletion,
                audioIn,
                audioOut,
              )
            : estimateTokenCostUsd(
                modelName,
                effectivePrompt,
                cached,
                effectiveCompletion,
                audioIn,
                audioOut,
              );
    const day = dayIn(this.now(), this.timeZone());

    try {
      this.db
        .prepare(
          `INSERT INTO module_usage_days (
            day, module, model, prompt_tokens, cached_tokens, completion_tokens, estimated_cost_usd
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (day, module, model) DO UPDATE SET
            prompt_tokens = prompt_tokens + excluded.prompt_tokens,
            cached_tokens = cached_tokens + excluded.cached_tokens,
            completion_tokens = completion_tokens + excluded.completion_tokens,
            estimated_cost_usd = estimated_cost_usd + excluded.estimated_cost_usd`,
        )
        .run(day, moduleName, modelName, effectivePrompt, cached, effectiveCompletion, cost);

      const totals = this.db
        .prepare(
          `SELECT COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS tokens,
                  COALESCE(SUM(estimated_cost_usd), 0) AS cost
           FROM module_usage_days WHERE module = ?`,
        )
        .get(moduleName);

      const result = {
        dayTotalTokens: Number(totals?.tokens ?? 0),
        dayTotalCostUsd: Number(totals?.cost ?? 0),
      };
      if (this.onSync) void this.onSync(moduleName, result.dayTotalTokens, result.dayTotalCostUsd);
      else void syncModuleUsageToSupervisor(moduleName, result.dayTotalTokens, result.dayTotalCostUsd);
      return result;
    } catch (error) {
      this.onError?.(error);
      return { dayTotalTokens: 0, dayTotalCostUsd: 0 };
    }
  }

  async syncAll(): Promise<void> {
    if (!this.onSync) return;
    const rows = this.db
      .prepare(
        `SELECT module,
                COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS tokens,
                COALESCE(SUM(estimated_cost_usd), 0) AS cost
         FROM module_usage_days GROUP BY module`,
      )
      .all() as Array<{ module: string; tokens: number; cost: number }>;
    for (const row of rows) {
      await this.onSync(row.module, Number(row.tokens ?? 0), Number(row.cost ?? 0)).catch(() => {});
    }
  }

  view(period: ModuleUsagePeriod = 'month'): ModuleUsageView {
    const today = dayIn(this.now(), this.timeZone());
    const currentMonth = today.slice(0, 7);
    const [year, monthNumber] = currentMonth.split('-').map(Number) as [number, number];
    const previousMonth =
      monthNumber === 1
        ? `${year - 1}-12`
        : `${year}-${String(monthNumber - 1).padStart(2, '0')}`;

    const queryByWhere = (whereClause: string, param?: string) => {
      const sql = `SELECT module, model,
        SUM(prompt_tokens) AS prompt_tokens,
        SUM(cached_tokens) AS cached_tokens,
        SUM(completion_tokens) AS completion_tokens,
        SUM(prompt_tokens + completion_tokens) AS total_tokens,
        SUM(estimated_cost_usd) AS estimated_cost_usd
       FROM module_usage_days ${whereClause}
       GROUP BY module, model
       ORDER BY estimated_cost_usd DESC, total_tokens DESC`;
      const stmt = this.db.prepare(sql);
      return (param !== undefined ? stmt.all(param) : stmt.all()) as Array<Record<string, unknown>>;
    };

    const rows =
      period === 'today'
        ? queryByWhere('WHERE day = ?', today)
        : period === 'month'
          ? queryByWhere('WHERE substr(day, 1, 7) = ?', currentMonth)
          : period === 'previousMonth'
            ? queryByWhere('WHERE substr(day, 1, 7) = ?', previousMonth)
            : queryByWhere('');

    const modules: ModuleUsageEntry[] = rows.map((row) => ({
      module: String(row.module),
      model: String(row.model),
      promptTokens: Number(row.prompt_tokens ?? 0),
      cachedTokens: Number(row.cached_tokens ?? 0),
      completionTokens: Number(row.completion_tokens ?? 0),
      totalTokens: Number(row.total_tokens ?? 0),
      estimatedCostUsd: Math.round(Number(row.estimated_cost_usd ?? 0) * 10_000) / 10_000,
    }));

    const totalTokens = modules.reduce((acc, item) => acc + item.totalTokens, 0);
    const totalCostUsd =
      Math.round(modules.reduce((acc, item) => acc + item.estimatedCostUsd, 0) * 10_000) / 10_000;

    const latestRow = this.db
      .prepare('SELECT MAX(updated_at) AS updated_at FROM module_usage_pricing')
      .get() as { updated_at: number | null } | undefined;
    const pricingUpdatedAt =
      latestRow?.updated_at !== null && latestRow?.updated_at !== undefined
        ? Number(latestRow.updated_at)
        : null;

    return { period, totalTokens, totalCostUsd, pricingUpdatedAt, modules };
  }
}

export async function syncModuleUsageToSupervisor(
  moduleName: string,
  dayTotalTokens: number,
  dayTotalCostUsd: number,
  token = process.env.SUPERVISOR_TOKEN,
  baseUrl = 'http://supervisor/core/api/states',
): Promise<void> {
  if (!token || !baseUrl) return;
  const safeId = moduleName.replace(/[^a-z0-9_]/gu, '_');
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  await Promise.allSettled([
    fetch(`${baseUrl}/sensor.cornelius_tokens_${safeId}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        state: dayTotalTokens,
        attributes: {
          friendly_name: `Cornelius Jetons (${moduleName})`,
          unit_of_measurement: 'tokens',
          state_class: 'total_increasing',
          icon: 'mdi:counter',
        },
      }),
    }),
    fetch(`${baseUrl}/sensor.cornelius_cost_${safeId}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        state: Math.round(dayTotalCostUsd * 10_000) / 10_000,
        attributes: {
          friendly_name: `Cornelius Coût (${moduleName})`,
          unit_of_measurement: '$',
          state_class: 'total_increasing',
          icon: 'mdi:currency-usd',
        },
      }),
    }),
  ]);
}
