export type ModuleUsagePeriod = 'today' | 'month' | 'previousMonth' | 'all';

export interface ModuleUsageEntry {
  /** Identifiant du module appelant (ex. « hermes », « home_assistant », « core »). */
  module: string;
  /** Libellé lisible du module dans l’administration. */
  label?: string;
  /** Modèle utilisé lors de l’appel. */
  model: string;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Coût estimé en dollars US selon la grille tarifaire du modèle. */
  estimatedCostUsd: number;
}

export interface ModuleUsageView {
  period: ModuleUsagePeriod;
  totalTokens: number;
  totalCostUsd: number;
  pricingUpdatedAt: number | null;
  modules: ModuleUsageEntry[];
}
