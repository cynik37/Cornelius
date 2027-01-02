import { useEffect, useRef, useState } from 'react';
import type { SessionState } from '../../../shared/types';
import type { ModuleUsageEntry, ModuleUsagePeriod, ModuleUsageView } from '../../../shared/module-usage';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';

const PERIODS: { id: ModuleUsagePeriod; label: string }[] = [
  { id: 'today', label: 'Aujourd’hui' },
  { id: 'month', label: 'Ce mois-ci' },
  { id: 'previousMonth', label: 'Le mois dernier' },
  { id: 'all', label: 'Tout' },
];

interface GroupedRow extends ModuleUsageEntry {
  isParent?: boolean;
  isSubItem?: boolean;
  displayLabel: string;
}

function buildDisplayRows(rows: ModuleUsageEntry[]): GroupedRow[] {
  const parents = new Map<string, GroupedRow>();
  const children = new Map<string, GroupedRow[]>();
  const standalone: GroupedRow[] = [];

  for (const row of rows) {
    const sep = row.module.indexOf(':');
    if (sep > 0) {
      const parentKey = row.module.slice(0, sep);
      const subLabel = (row.label || row.module).replace(/^[^(]+\(([^)]+)\)$/u, '$1');
      const parentName = (row.label || row.module).replace(/\s*\([^)]+\)$/u, '');

      let parent = parents.get(parentKey);
      if (!parent) {
        parent = {
          ...row,
          module: parentKey,
          model: '',
          displayLabel: parentName,
          promptTokens: 0,
          cachedTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          estimatedCostUsd: 0,
          isParent: true,
        };
        parents.set(parentKey, parent);
      }
      parent.promptTokens += row.promptTokens;
      parent.cachedTokens += row.cachedTokens;
      parent.completionTokens += row.completionTokens;
      parent.totalTokens += row.totalTokens;
      parent.estimatedCostUsd =
        Math.round((parent.estimatedCostUsd + row.estimatedCostUsd) * 10_000) / 10_000;

      const list = children.get(parentKey) ?? [];
      list.push({ ...row, displayLabel: subLabel, isSubItem: true });
      children.set(parentKey, list);
    } else {
      standalone.push({ ...row, displayLabel: row.label || row.module });
    }
  }

  const topLevel: GroupedRow[] = [...standalone, ...parents.values()].sort(
    (a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.totalTokens - a.totalTokens,
  );

  const result: GroupedRow[] = [];
  for (const item of topLevel) {
    result.push(item);
    if (item.isParent) {
      const subs = children.get(item.module) ?? [];
      subs.sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.totalTokens - a.totalTokens);
      result.push(...subs);
    }
  }
  return result;
}

const fmtCost = (val: number) =>
  val.toLocaleString('fr-FR', { minimumFractionDigits: 4, maximumFractionDigits: 4 });

export function ModuleUsageCard({ phase }: { phase: SessionState['phase'] }) {
  const [period, setPeriod] = useState<ModuleUsagePeriod>('month');
  const [data, setData] = useState<ModuleUsageView | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showTemporaryMessage = (msg: string) => {
    setSyncMessage(msg);
    if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
    syncTimerRef.current = setTimeout(() => setSyncMessage(null), 4000);
  };

  useEffect(() => () => {
    if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
  }, []);

  const load = async (selected: ModuleUsagePeriod) => {
    setLoading(true);
    try {
      const res = await fetch(`/api/admin/module-usage?period=${selected}`);
      if (res.ok) setData((await res.json()) as ModuleUsageView);
    } finally {
      setLoading(false);
    }
  };

  const syncPricing = async () => {
    setSyncing(true);
    setSyncMessage(null);
    try {
      const res = await fetch('/api/admin/module-usage/sync-pricing', { method: 'POST' });
      if (res.ok) {
        const body = (await res.json()) as { updated: number };
        showTemporaryMessage(`${body.updated} tarifs IA mis à jour pour les prochains appels.`);
      } else {
        showTemporaryMessage('Actualisation impossible.');
      }
    } catch {
      showTemporaryMessage('Actualisation impossible.');
    } finally {
      setSyncing(false);
    }
  };

  useEffect(() => {
    void load(period);
  }, [period]);

  const previousPhase = useRef(phase);
  useEffect(() => {
    if (phase === 'idle' && previousPhase.current !== 'idle') void load(period);
    previousPhase.current = phase;
  }, [phase, period]);

  const rows = data ? buildDisplayRows(data.modules) : [];

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle>Consommation par module</CardTitle>
            <CardDescription>
              Ventilation des jetons et estimation indicative du coût par module ou outil appelé.
              {data?.pricingUpdatedAt ? (
                <span className="block text-xs">
                  Tarifs actualisés le{' '}
                  {new Date(data.pricingUpdatedAt).toLocaleString('fr-FR', {
                    day: '2-digit',
                    month: '2-digit',
                    year: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                  .
                </span>
              ) : (
                <span className="block text-xs">Grille tarifaire intégrée par défaut.</span>
              )}
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void syncPricing()}
              disabled={syncing}
              className="cursor-pointer rounded-lg border px-2.5 py-1 text-xs font-medium text-muted-foreground transition hover:text-foreground disabled:opacity-50"
            >
              {syncing ? 'Actualisation…' : 'Actualiser les tarifs'}
            </button>
            <div className="inline-flex rounded-lg border p-0.5">
              {PERIODS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setPeriod(p.id)}
                  className={`cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition ${
                    period === p.id
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {syncMessage && <p className="text-xs text-muted-foreground">{syncMessage}</p>}
        {loading && !data ? (
          <p className="text-sm text-muted-foreground">Lecture de la consommation…</p>
        ) : !data || rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Aucune consommation enregistrée sur cette période.
          </p>
        ) : (
          <>
            <div className="flex justify-between border-b pb-2 text-sm font-medium">
              <span>Total sur la période</span>
              <span>
                {data.totalTokens.toLocaleString('fr-FR')} jetons · environ{' '}
                {fmtCost(data.totalCostUsd)} $
              </span>
            </div>
            <div className="space-y-1.5">
              {rows.map((row) => (
                <div
                  key={`${row.module}-${row.model}-${row.isParent ? 'parent' : 'item'}`}
                  className={`flex flex-wrap justify-between gap-2 ${
                    row.isSubItem ? 'pl-4 text-xs' : 'text-sm'
                  }`}
                >
                  <span>
                    {row.isSubItem ? (
                      <span className="text-muted-foreground">
                        ↳ {row.displayLabel} ({row.model})
                      </span>
                    ) : (
                      <>
                        <strong className="font-medium">{row.displayLabel}</strong>
                        {row.model && (
                          <>
                            {' '}
                            <span className="text-xs text-muted-foreground">({row.model})</span>
                          </>
                        )}
                      </>
                    )}
                  </span>
                  <span className="text-muted-foreground">
                    {row.totalTokens.toLocaleString('fr-FR')} jetons (entrée{' '}
                    {row.promptTokens.toLocaleString('fr-FR')}, sortie{' '}
                    {row.completionTokens.toLocaleString('fr-FR')}) · environ{' '}
                    {fmtCost(row.estimatedCostUsd)} $
                  </span>
                </div>
              ))}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
