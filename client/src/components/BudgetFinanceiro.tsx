import { useState, useEffect, useMemo, useCallback } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toast } from "sonner";
import { Pencil, Plus, Trash2, ChevronDown, ChevronRight, Lock, Unlock, Save, AlertCircle, FileText, TrendingUp, Download, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { exportBoletimPDF } from "@/lib/boletimPdf";
import type { BoletimData, BoletimItemRow, BoletimAdditiveSection } from "@/lib/boletimPdf";
import { useSaldoMedido } from "@/hooks/useBudgetProgress";

// ─── Tipos ───────────────────────────────────────────────────────────────────

interface BudgetItem {
  id: number;
  stageId: number | null;
  type: string;
  description: string;
  unit: string;
  quantity: string;
  materialCost: string;
  laborCost: string;
  equipmentCost: string;
  serviceCost: string;
  otherCost: string;
  unitCost: string;
  totalCost: string;
  order: number;
  aplicarEncargosSociais?: number;
  children?: BudgetItem[];
}

interface BudgetStage {
  id: number;
  budgetId: number;
  parentStageId: number | null;
  name: string;
  order: number;
  totalWithBdi: string;
  items: BudgetItem[];
}

interface MeasurementPeriod {
  id: number;
  budgetId: number;
  periodNumber: number;
  name: string;
  startDate: Date | string | null;
  endDate: Date | string | null;
  status: "open" | "closed";
  notes: string | null;
}

interface MeasurementItemData {
  id: number;
  periodId: number;
  budgetId: number;
  budgetItemId: number;
  percentMeasured: string;
  quantityMeasured: string;
  valueMeasured: string;
}

interface BudgetFinanceiroProps {
  budgetId: number;
  stages: BudgetStage[];
  bdiConfigs: Record<number, { applyBdiToMaterial: boolean; applyBdiToLabor: boolean; additionalIncrement: number; discount?: number; aplicarEncargosSociais?: boolean; includeMaterialOverride?: boolean; excludeMaterialOverride?: boolean }>;
  socialCharges: number;
  adminCentral: number;
  profit: number;
  taxes: number;
  risk: number;
  warranty: number;
  includeMaterial?: boolean;
  applyBdiToMaterialGlobal?: boolean;
  totalContratoWithBdi?: number;
  budgetTitle?: string;
  companySettings?: {
    companyName: string;
    cnpj: string;
    responsibleName: string;
    responsibleTitle: string;
    phone: string;
    email: string;
    logoUrl?: string | null;
  } | null;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const fmtBRL = (v: number) =>
  v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

const fmtPct = (v: number) =>
  v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + "%";

// ─── Sub-componente: Tabela de Medição do Orçamento Original ─────────────────

function OriginalBudgetTab({
  budgetId,
  stages,
  bdiConfigs,
  socialCharges,
  adminCentral,
  profit,
  taxes,
  risk,
  warranty,
  includeMaterial,
  selectedPeriodId,
  periods,
  onDirtyChange,
}: {
  budgetId: number;
  stages: BudgetStage[];
  bdiConfigs: BudgetFinanceiroProps["bdiConfigs"];
  socialCharges: number;
  adminCentral: number;
  profit: number;
  taxes: number;
  risk: number;
  warranty: number;
  includeMaterial: boolean;
  selectedPeriodId: number | null;
  periods: MeasurementPeriod[];
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [expandedStages, setExpandedStages] = useState<Set<number>>(new Set());
  const [editingValues, setEditingValues] = useState<Record<number, string>>({});
  const [pendingChanges, setPendingChanges] = useState<Set<number>>(new Set());
  const [isSaving, setIsSaving] = useState(false);

  // Avisa o componente pai (que controla o seletor de período) sempre que
  // houver edições digitadas mas ainda não salvas — usado pra bloquear troca
  // de período sem querer e perder o que foi digitado (% Medido some,
  // parecendo que "zerou" quando na verdade nunca chegou a ser salvo).
  useEffect(() => {
    onDirtyChange?.(pendingChanges.size > 0);
  }, [pendingChanges, onDirtyChange]);

  // Ao desmontar (ex.: trocar de aba pra Aditivos), garante que o aviso de
  // "não salvo" não fique preso ligado.
  useEffect(() => {
    return () => { onDirtyChange?.(false); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Reset edits when period changes
  useEffect(() => {
    setEditingValues({});
    setPendingChanges(new Set());
  }, [selectedPeriodId]);

  const { data: periodItems = [], refetch: refetchItems } = trpc.measurements.listItems.useQuery(
    { periodId: selectedPeriodId! },
    { enabled: !!selectedPeriodId }
  );

  const { data: allHistoricalItems = [], refetch: refetchAllItems } = trpc.measurements.listAllItemsForBudget.useQuery(
    { budgetId },
    { enabled: !!budgetId }
  );

  const batchUpsert = trpc.measurements.batchUpsertItems.useMutation({
    onSuccess: () => {
      refetchItems();
      refetchAllItems();
      setPendingChanges(new Set());
      toast.success("Medições salvas!");
    },
    onError: (e) => toast.error("Erro ao salvar medições: " + e.message),
  });

  const calcBDIMultiplier = useCallback((additionalBdi = 0, discount = 0) => {
    // Fórmula canônica (igual server/db.ts, routers.ts getStages, BudgetForm.tsx,
    // HierarchicalBudgetView.tsx): o incremento/desconto por item é somado/subtraído
    // do percentual de BDI (aditivo), não multiplicado pelo multiplicador inteiro.
    // A versão anterior aqui fazia baseBdi * (1+incremento%) * (1-desconto%), que dá
    // um resultado diferente do usado em todas as outras telas sempre que um item
    // tinha Incremento Adicional/Desconto configurado no Comp. BDI — fazendo o total
    // "Medições" divergir do "Resumo do Orçamento" pro mesmo item.
    const numerator = (1 + adminCentral / 100) * (1 + warranty / 100) * (1 + risk / 100);
    const denominator = 1 - profit / 100 - taxes / 100;
    const baseBDI = denominator > 0 ? (numerator / denominator - 1) : 0;
    const adjustedBDI = baseBDI + additionalBdi / 100 - discount / 100;
    return 1 + adjustedBDI;
  }, [adminCentral, warranty, risk, profit, taxes]);

  const calcItemTotalWithBdi = useCallback((item: BudgetItem): number => {
    const qty = Number(item.quantity);
    const rawMaterial = Number(item.materialCost);
    const labor = Number(item.laborCost);
    const equipment = Number(item.equipmentCost);
    const service = Number(item.serviceCost);
    const other = Number(item.otherCost);
    const config = bdiConfigs[item.id] || { applyBdiToMaterial: true, applyBdiToLabor: true, additionalIncrement: 0, discount: 0 };
    // aplicarEncargosSociais/includeMaterialOverride vivem em budget_items, não na config de BDI
    const material = Number((item as any).excludeMaterialOverride) === 1
      ? 0
      : (includeMaterial || Number((item as any).includeMaterialOverride) === 1) ? rawMaterial : 0;
    const aplicarEncargos = Number((item as any).aplicarEncargosSociais) !== 0;
    const bdiMult = calcBDIMultiplier(config.additionalIncrement, config.discount || 0);
    const laborWithCharges = labor * (1 + (aplicarEncargos ? socialCharges : 0) / 100);
    const matWithBdi = config.applyBdiToMaterial ? material * bdiMult : material;
    const laborWithBdi = config.applyBdiToLabor ? laborWithCharges * bdiMult : laborWithCharges;
    const eqWithBdi = equipment * bdiMult;
    const svcWithBdi = service * bdiMult;
    const othWithBdi = other * bdiMult;
    const totalLaborBucket = laborWithBdi + eqWithBdi + svcWithBdi + othWithBdi;
    // Ajuste Material (%) e Ajuste M.O. (%) (mesmos campos usados em Comp. BDI e
    // Resumo do Orçamento) faltavam por completo aqui — a tela de Medições somava
    // o item sem os ajustes manuais configurados, divergindo do valor real do
    // contrato sempre que um item tinha algum desses ajustes.
    const matAdjPct = Number((item as any).materialAdjustment) || 0;
    const laborAdjPct = Number((item as any).laborAdjustment) || 0;
    return (matWithBdi * (1 + matAdjPct / 100) + totalLaborBucket * (1 + laborAdjPct / 100)) * qty;
  }, [bdiConfigs, calcBDIMultiplier, socialCharges, includeMaterial]);

  const measurementMap = useMemo(() => {
    const map: Record<number, MeasurementItemData> = {};
    (periodItems as any[]).forEach((mi: any) => { map[mi.budgetItemId] = mi; });
    return map;
  }, [periodItems]);

  // historicalAccumMap: soma de percentMeasured (%) dos períodos ANTERIORES ao selecionado
  // Usar % em vez de R$ evita inconsistências quando o totalWithBdi muda (BDI, composição)
  const historicalAccumMap = useMemo(() => {
    const selectedPeriod = periods.find((p) => p.id === selectedPeriodId);
    const previousPeriodIds = new Set(
      periods
        .filter((p) => selectedPeriod && p.periodNumber < selectedPeriod.periodNumber)
        .map((p) => p.id)
    );
    const accumMap: Record<number, number> = {};
    (allHistoricalItems as any[]).forEach((mi: any) => {
      if (previousPeriodIds.has(mi.periodId)) {
        // Soma percentuais (0-100), não valores monetários
        accumMap[mi.budgetItemId] = (accumMap[mi.budgetItemId] || 0) + Number(mi.percentMeasured);
      }
    });
    // Garante que nenhum item ultrapasse 100% acumulado
    Object.keys(accumMap).forEach(k => {
      accumMap[Number(k)] = Math.min(100, accumMap[Number(k)]);
    });
    return accumMap;
  }, [allHistoricalItems, periods, selectedPeriodId]);

  const rootStages = useMemo(() => stages.filter(s => !s.parentStageId), [stages]);

  // Totais gerais — atualizam em tempo real com editingValues
  const periodTotals = useMemo(() => {
    let totalContrato = 0;
    let totalMedidoPeriodo = 0;
    let totalMedidoAcumulado = 0;
    const allItems: BudgetItem[] = [];
    const collectItems = (stageList: BudgetStage[]) => {
      stageList.forEach(stage => {
        stage.items.forEach(item => {
          if (item.type !== 'composite') allItems.push(item);
          if (item.children) item.children.forEach(c => allItems.push(c));
        });
        const subStages = stages.filter(s => s.parentStageId === stage.id);
        collectItems(subStages);
      });
    };
    collectItems(rootStages);
    allItems.forEach(item => {
      const total = calcItemTotalWithBdi(item);
      totalContrato += total;
      const mi = measurementMap[item.id];
      // Usa valor editado em tempo real se disponível, senão usa o salvo
      const pctStr = editingValues[item.id] ?? (mi ? String(mi.percentMeasured) : "0");
      const pctNum = Math.min(100, Math.max(0, Number(pctStr.replace(",", ".")) || 0));
      totalMedidoPeriodo += total * pctNum / 100;
      const prevPct = historicalAccumMap[item.id] || 0;
      const itemPctAcum = Math.min(100, prevPct + pctNum);
      totalMedidoAcumulado += total * itemPctAcum / 100;
    });
    return { totalContrato, totalMedidoPeriodo, totalMedidoAcumulado };
  }, [rootStages, stages, calcItemTotalWithBdi, measurementMap, historicalAccumMap, editingValues]);

  const handlePercentChange = (itemId: number, value: string) => {
    setEditingValues(prev => ({ ...prev, [itemId]: value }));
    setPendingChanges(prev => new Set(prev).add(itemId));
  };

  const handleSaveMeasurements = async () => {
    if (!selectedPeriodId) return;
    setIsSaving(true);
    try {
      const items: { budgetItemId: number; percentMeasured: string; quantityMeasured: string; valueMeasured: string }[] = [];
      const allItems: BudgetItem[] = [];
      const collectItems = (stageList: BudgetStage[]) => {
        stageList.forEach(stage => {
          stage.items.forEach(item => {
            if (item.type !== 'composite') allItems.push(item);
            if (item.children) item.children.forEach(c => allItems.push(c));
          });
          const subStages = stages.filter(s => s.parentStageId === stage.id);
          collectItems(subStages);
        });
      };
      collectItems(rootStages);
      allItems.forEach(item => {
        const pctStr = editingValues[item.id] ?? (measurementMap[item.id]?.percentMeasured ?? "0");
        const pct = Math.min(100, Math.max(0, Number(pctStr.replace(",", ".")) || 0));
        const totalWithBdi = calcItemTotalWithBdi(item);
        const valueMeasured = (totalWithBdi * pct / 100).toFixed(2);
        const qty = Number(item.quantity);
        const quantityMeasured = (qty * pct / 100).toFixed(4);
        if (pct > 0 || pendingChanges.has(item.id)) {
          items.push({
            budgetItemId: item.id,
            percentMeasured: pct.toFixed(4),
            quantityMeasured,
            valueMeasured,
          });
        }
      });
      await batchUpsert.mutateAsync({ periodId: selectedPeriodId, budgetId, items });
    } finally {
      setIsSaving(false);
    }
  };

  const renderItem = (item: BudgetItem, stageIndex: string, itemIndex: number, depth = 0): React.ReactElement => {
    const totalWithBdi = calcItemTotalWithBdi(item);
    const mi = measurementMap[item.id];
    const pctEditing = editingValues[item.id];
    const pctValue = pctEditing !== undefined ? pctEditing : (mi ? Number(mi.percentMeasured).toFixed(2) : "");
    const pctNum = Number((pctEditing ?? mi?.percentMeasured ?? "0").toString().replace(",", ".")) || 0;
    const valueMedido = totalWithBdi * pctNum / 100;
    const isPending = pendingChanges.has(item.id);
    // Acumulado em % (soma dos períodos anteriores) + % do período atual
    const prevAccumPct = historicalAccumMap[item.id] || 0;
    const pctAcum = Math.min(100, prevAccumPct + pctNum);
    // Valor acumulado e saldo calculados a partir do % acumulado (evita arredondamento com R$ histórico)
    const valueAcum = totalWithBdi * pctAcum / 100;
    const saldo = totalWithBdi * (1 - pctAcum / 100);
    const selectedPeriod = periods.find(p => p.id === selectedPeriodId);

    return (
      <tr key={item.id} className={cn("border-b border-gray-100 hover:bg-blue-50/30 transition-colors", depth > 0 && "bg-gray-50/50")}>
        <td className="px-2 py-1.5 text-xs text-gray-500 whitespace-nowrap" style={{ paddingLeft: `${8 + depth * 16}px` }}>
          {stageIndex}.{itemIndex + 1}
        </td>
        <td className="px-2 py-1.5 text-xs text-gray-800 max-w-[220px]">
          <div className="truncate" title={item.description}>{item.description}</div>
        </td>
        <td className="px-2 py-1.5 text-xs text-center text-gray-600">{item.unit}</td>
        <td className="px-2 py-1.5 text-xs text-right text-gray-700">
          {Number(item.quantity).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 3 })}
        </td>
        <td className="px-2 py-1.5 text-xs text-right text-gray-700">
          {fmtBRL(totalWithBdi / Number(item.quantity) || 0)}
        </td>
        <td className="px-2 py-1.5 text-xs text-right font-medium text-gray-900">
          {fmtBRL(totalWithBdi)}
        </td>
        {selectedPeriodId ? (
          <>
            <td className="px-1 py-1 text-xs text-center">
              <div className="flex items-center gap-0.5">
                <Input
                  type="number"
                  min="0"
                  max="100"
                  step="0.01"
                  value={pctValue}
                  onChange={e => handlePercentChange(item.id, e.target.value)}
                  disabled={selectedPeriod?.status === "closed"}
                  className={cn(
                    "h-6 w-16 text-xs text-right px-1 border",
                    isPending ? "border-amber-400 bg-amber-50" : "border-gray-200",
                    selectedPeriod?.status === "closed" && "opacity-50"
                  )}
                  placeholder="0,00"
                />
                <span className="text-gray-400 text-xs">%</span>
              </div>
            </td>
            <td className="px-2 py-1.5 text-xs text-right text-blue-700 font-medium">{fmtBRL(valueMedido)}</td>
            <td className="px-2 py-1.5 text-xs text-right text-gray-600">{fmtPct(pctAcum)}</td>
            <td className="px-2 py-1.5 text-xs text-right text-gray-700">{fmtBRL(valueAcum)}</td>
            <td className={cn("px-2 py-1.5 text-xs text-right font-medium", saldo > 0.01 ? "text-orange-600" : "text-green-600")}>
              {fmtBRL(saldo)}
            </td>
          </>
        ) : (
          <td colSpan={5} className="px-2 py-1.5 text-xs text-center text-gray-400 italic">
            Selecione um período
          </td>
        )}
      </tr>
    );
  };

  const renderStage = (stage: BudgetStage, stageIndex: number, depth = 0): React.ReactElement[] => {
    const isExpanded = expandedStages.has(stage.id);
    const subStages = stages.filter(s => s.parentStageId === stage.id);
    const prefix = `${stageIndex + 1}`;
    // Totais da etapa: ela própria + TODAS as sub-etapas (qualquer nível)
    const pctOf = (id: number) => {
      const mi = measurementMap[id];
      const pctStr = editingValues[id] ?? (mi ? String(mi.percentMeasured) : "0");
      return Math.min(100, Math.max(0, Number(pctStr.replace(",", ".")) || 0));
    };
    const sumStage = (st: BudgetStage): { total: number; med: number; acum: number } => {
      let total = 0, med = 0, acum = 0;
      const addLeaf = (it: BudgetItem) => {
        const t = calcItemTotalWithBdi(it);
        const pct = pctOf(it.id);
        total += t;
        med += t * pct / 100;
        acum += t * Math.min(100, (historicalAccumMap[it.id] || 0) + pct) / 100;
      };
      st.items.forEach(it => {
        if (it.type !== 'composite') addLeaf(it);
        (it.children || []).forEach(addLeaf);
      });
      stages.filter(x => x.parentStageId === st.id).forEach(sub => {
        const r = sumStage(sub);
        total += r.total; med += r.med; acum += r.acum;
      });
      return { total, med, acum };
    };
    const stageSums = sumStage(stage);
    const stageTotalWithBdi = stageSums.total;
    const stageMedidoPeriodo = stageSums.med;
    const stageValueAcum = stageSums.acum;
    const stageAcumulado = stageValueAcum;
    const stagePctAcum = stageTotalWithBdi > 0 ? (stageAcumulado / stageTotalWithBdi) * 100 : 0;

    const rows: React.ReactElement[] = [];
    rows.push(
      <tr
        key={`stage-${stage.id}`}
        className={cn(
          "cursor-pointer select-none border-b",
          depth === 0 ? "bg-slate-700 text-white hover:bg-slate-600" : "bg-slate-500 text-white hover:bg-slate-400"
        )}
        onClick={() => setExpandedStages(prev => { const next = new Set(prev); if (next.has(stage.id)) next.delete(stage.id); else next.add(stage.id); return next; })}
        style={{ paddingLeft: `${depth * 16}px` }}
      >
        <td className="px-2 py-2 text-xs font-bold" style={{ paddingLeft: `${8 + depth * 16}px` }}>
          {isExpanded ? <ChevronDown className="w-3 h-3 inline mr-1" /> : <ChevronRight className="w-3 h-3 inline mr-1" />}
          {stageIndex + 1}
        </td>
        <td className="px-2 py-2 text-xs font-bold" colSpan={4}>{stage.name}</td>
        <td className="px-2 py-2 text-xs font-bold text-right">{fmtBRL(stageTotalWithBdi)}</td>
        {selectedPeriodId ? (
          <>
            <td className="px-2 py-2 text-xs text-center bg-blue-900/50">—</td>
            <td className="px-2 py-2 text-xs text-right bg-blue-900/50">{fmtBRL(stageMedidoPeriodo)}</td>
            <td className="px-2 py-2 text-xs text-center bg-indigo-900/50">{fmtPct(stagePctAcum)}</td>
            <td className="px-2 py-2 text-xs text-right bg-indigo-900/50">{fmtBRL(stageAcumulado)}</td>
            <td className={cn("px-2 py-2 text-xs text-right font-bold bg-orange-900/50", stageTotalWithBdi - stageAcumulado > 0.01 ? "text-orange-200" : "text-green-200")}>
              {fmtBRL(stageTotalWithBdi - stageAcumulado)}
            </td>
          </>
        ) : (
          <td colSpan={5} />
        )}
      </tr>
    );

    if (isExpanded) {
      // Sub-etapas
      subStages.forEach((sub, si) => {
        rows.push(...renderStage(sub, si, depth + 1));
      });
      // Itens
      stage.items.forEach((item, ii) => {
        if (item.type === 'composite') {
          rows.push(
            <tr key={`composite-${item.id}`} className="bg-blue-50 border-b border-blue-100">
              <td className="px-2 py-1.5 text-xs text-blue-700 font-semibold" style={{ paddingLeft: `${8 + (depth + 1) * 16}px` }}>
                {prefix}.{ii + 1}
              </td>
              <td className="px-2 py-1.5 text-xs text-blue-800 font-semibold" colSpan={4}>{item.description}</td>
              <td className="px-2 py-1.5 text-xs text-right font-semibold text-blue-800">
                {fmtBRL((item.children || []).reduce((a, c) => a + calcItemTotalWithBdi(c), 0))}
              </td>
              {selectedPeriodId ? (() => {
                const kids = item.children || [];
                const tot = kids.reduce((a, c) => a + calcItemTotalWithBdi(c), 0);
                const med = kids.reduce((a, c) => a + calcItemTotalWithBdi(c) * pctOf(c.id) / 100, 0);
                const acum = kids.reduce((a, c) => a + calcItemTotalWithBdi(c) * Math.min(100, (historicalAccumMap[c.id] || 0) + pctOf(c.id)) / 100, 0);
                return (
                  <>
                    <td />
                    <td className="px-2 py-1.5 text-xs text-right font-semibold text-blue-800">{fmtBRL(med)}</td>
                    <td className="px-2 py-1.5 text-xs text-center font-semibold text-blue-800">{fmtPct(tot > 0 ? acum / tot * 100 : 0)}</td>
                    <td className="px-2 py-1.5 text-xs text-right font-semibold text-blue-800">{fmtBRL(acum)}</td>
                    <td className="px-2 py-1.5 text-xs text-right font-semibold text-blue-800">{fmtBRL(tot - acum)}</td>
                  </>
                );
              })() : <td colSpan={5} />}
            </tr>
          );
          item.children?.forEach((child, ci) => {
            rows.push(renderItem(child, `${prefix}.${ii + 1}`, ci, depth + 2));
          });
        } else {
          rows.push(renderItem(item, prefix, ii, depth + 1));
        }
      });
    }
    return rows;
  };

  return (
    <div className="space-y-3">
      {/* Resumo do período */}
      {selectedPeriodId && (
        <div className="grid grid-cols-3 gap-2 text-xs">
          <div className="bg-slate-100 rounded p-2 text-center">
            <div className="text-gray-500">Valor do Contrato</div>
            <div className="font-bold text-slate-800">{fmtBRL(periodTotals.totalContrato)}</div>
          </div>
          <div className="bg-blue-50 rounded p-2 text-center">
            <div className="text-gray-500">Medido no Período</div>
            <div className="font-bold text-blue-700">{fmtBRL(periodTotals.totalMedidoPeriodo)}</div>
          </div>
          <div className="bg-orange-50 rounded p-2 text-center">
            <div className="text-gray-500">Saldo a Medir</div>
            <div className="font-bold text-orange-700">{fmtBRL(periodTotals.totalContrato - periodTotals.totalMedidoAcumulado)}</div>
          </div>
        </div>
      )}

      {/* Botão salvar */}
      {pendingChanges.size > 0 && (
        <Button type="button" size="sm" className="h-8 text-xs gap-1 bg-blue-600 hover:bg-blue-700" onClick={handleSaveMeasurements} disabled={isSaving}>
          <Save className="w-3 h-3" /> {isSaving ? "Salvando..." : `Salvar Medições (${pendingChanges.size})`}
        </Button>
      )}

      {/* Tabela */}
      <div className="border rounded-lg overflow-x-auto">
        <table className="w-full text-xs border-collapse min-w-[900px]">
          <thead>
            <tr className="bg-slate-900 text-white">
              <th className="px-2 py-2 text-left font-semibold w-12">Item</th>
              <th className="px-2 py-2 text-left font-semibold">Descrição</th>
              <th className="px-2 py-2 text-center font-semibold w-12">UN</th>
              <th className="px-2 py-2 text-right font-semibold w-20">Qtde</th>
              <th className="px-2 py-2 text-right font-semibold w-24">VL Unit (c/BDI)</th>
              <th className="px-2 py-2 text-right font-semibold w-28">VL Total (c/BDI)</th>
              {selectedPeriodId ? (
                <>
                  <th className="px-2 py-2 text-center font-semibold w-24 bg-blue-800">% Medido</th>
                  <th className="px-2 py-2 text-right font-semibold w-28 bg-blue-800">Vl Medido</th>
                  <th className="px-2 py-2 text-center font-semibold w-20 bg-indigo-800">% Acum.</th>
                  <th className="px-2 py-2 text-right font-semibold w-28 bg-indigo-800">Vl Acum.</th>
                  <th className="px-2 py-2 text-right font-semibold w-28 bg-orange-800">Saldo</th>
                </>
              ) : (
                <th className="px-2 py-2 text-center font-semibold w-40 bg-slate-700" colSpan={5}>
                  ← Selecione um período para medir
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {rootStages.length === 0 ? (
              <tr>
                <td colSpan={11} className="px-4 py-8 text-center text-gray-400 text-sm">
                  <AlertCircle className="w-6 h-6 mx-auto mb-2 text-gray-300" />
                  Nenhuma etapa encontrada. Adicione etapas e composições na aba "Composições".
                </td>
              </tr>
            ) : (
              rootStages.map((stage, si) => renderStage(stage, si))
            )}
          </tbody>
          {selectedPeriodId && (
            <tfoot>
              <tr className="bg-slate-800 text-white font-bold">
                <td colSpan={5} className="px-2 py-2 text-xs text-right">TOTAL GERAL:</td>
                <td className="px-2 py-2 text-xs text-right">{fmtBRL(periodTotals.totalContrato)}</td>
                <td className="px-2 py-2 text-xs text-center bg-blue-900">—</td>
                <td className="px-2 py-2 text-xs text-right bg-blue-900">{fmtBRL(periodTotals.totalMedidoPeriodo)}</td>
                <td className="px-2 py-2 text-xs text-center bg-indigo-900">—</td>
                <td className="px-2 py-2 text-xs text-right bg-indigo-900">{fmtBRL(periodTotals.totalMedidoAcumulado)}</td>
                <td className="px-2 py-2 text-xs text-right bg-orange-900">
                  {fmtBRL(periodTotals.totalContrato - periodTotals.totalMedidoAcumulado)}
                </td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  );
}

// ─── Sub-componente: Tabela de Medição de um Aditivo ─────────────────────────

function AdditiveMeasurementTab({
  additiveId,
  additiveName,
  budgetParams,
  selectedPeriodId,
  periods,
  onDirtyChange,
}: {
  additiveId: number;
  additiveName: string;
  budgetParams: { socialCharges: number; adminCentral: number; profit: number; taxes: number; risk: number; warranty: number; applyBdiToMaterialGlobal?: boolean };
  selectedPeriodId: number | null;
  periods: MeasurementPeriod[];
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [expandedStages, setExpandedStages] = useState<Set<number>>(new Set());
  const [editingValues, setEditingValues] = useState<Record<number, string>>({});
  const [pendingChanges, setPendingChanges] = useState<Set<number>>(new Set());
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    setEditingValues({});
    setPendingChanges(new Set());
  }, [selectedPeriodId]);

  // Mesmo aviso de edições não salvas do OriginalBudgetTab, aqui pro
  // painel de medição de aditivos.
  useEffect(() => {
    onDirtyChange?.(pendingChanges.size > 0);
  }, [pendingChanges, onDirtyChange]);
  useEffect(() => {
    return () => { onDirtyChange?.(false); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Buscar etapas e itens do aditivo
  const { data: additiveStages = [] } = trpc.additives.getStages.useQuery(
    { additiveId },
    { enabled: !!additiveId }
  );

  // Buscar medições do período atual para este aditivo
  const { data: periodMeasurements = [], refetch: refetchMeasurements } = trpc.additives.listMeasurementItems.useQuery(
    { additiveId, periodId: selectedPeriodId! },
    { enabled: !!selectedPeriodId && !!additiveId }
  );

  // Buscar todas as medições históricas deste aditivo
  const { data: allHistoricalMeasurements = [], refetch: refetchAllMeasurements } = trpc.additives.listAllMeasurementItems.useQuery(
    { additiveId },
    { enabled: !!additiveId }
  );

  const batchUpsert = trpc.additives.batchUpsertMeasurementItems.useMutation({
    onSuccess: () => {
      refetchMeasurements();
      refetchAllMeasurements();
      setPendingChanges(new Set());
      toast.success("Medições do aditivo salvas!");
    },
    onError: (e) => toast.error("Erro ao salvar: " + e.message),
  });

  // Ratio "puro" de BDI (sem incremento/desconto embutido) — igual
  // additives.ts (recalcAdditiveTotals) e AditivosTab.tsx (calcBDIMultiplier),
  // que são a fonte de verdade do total gravado em
  // budget_additives.totalCostWithBdi. Incremento/desconto legado é aplicado
  // como fator multiplicativo SEPARADO no final (combinedMultiplier), não
  // embutido aqui — ver comentário em calcAdditiveItemTotal.
  const calcBDIMultiplier = useCallback((): number => {
    const { adminCentral, warranty, risk, profit, taxes } = budgetParams;
    const numerator = (1 + adminCentral / 100) * (1 + warranty / 100) * (1 + risk / 100);
    const denominator = 1 - profit / 100 - taxes / 100;
    return denominator > 0 ? numerator / denominator : 1;
  }, [budgetParams]);

  const calcAdditiveItemTotal = useCallback((item: any): number => {
    // Mesmo algoritmo de recalcAdditiveTotals (server/routers/additives.ts) e
    // calcItemBdiBreakdown (AditivosTab.tsx) — essa cópia daqui estava
    // divergente em dois pontos:
    // 1) faltava aplicar materialAdjustment/laborAdjustment (Ajuste Material/
    //    M.O. %), os campos que substituíram Incremento/Desconto na tela de
    //    edição do aditivo (ver tarefa "Aditivos: trocar Incremento/Desconto
    //    por Ajuste Material/M.O.").
    // 2) para aditivos, equipment/service/other entram no MESMO "balde" que
    //    mão de obra (recebem laborAdjustment e encargos sociais junto) — não
    //    são um balde separado como nos itens normais do orçamento. A versão
    //    anterior tratava como 5 baldes separados, igual item normal, o que
    //    está errado especificamente para aditivos.
    const qty = Number(item.quantity || 1);
    const rawMaterial = Number(item.materialCost || 0);
    const materialBase = Number(item.includeMaterial ?? 1) ? rawMaterial : 0;
    const rawLabor = Number(item.laborCost || 0);
    const nonLaborBase = Number(item.equipmentCost || 0)
      + Number(item.serviceCost || 0)
      + Number(item.otherCost || 0);
    const matAdjMultiplier = 1 + (Number(item.materialAdjustment) || 0) / 100;
    const labAdjMultiplier = 1 + (Number(item.laborAdjustment) || 0) / 100;
    const material = materialBase * matAdjMultiplier;
    const applyBdiToMaterial = budgetParams.applyBdiToMaterialGlobal === false ? 0 : Number(item.applyBdiToMaterial ?? 1);
    const applyBdiToLabor = Number(item.applyBdiToLabor ?? 1);
    const aplicarEncargos = Number(item.aplicarEncargosSociais ?? 1);
    // Encargos Sociais incidem SOMENTE sobre a mão de obra pura (rawLabor) —
    // mesma regra do orçamento normal. Equipamento/serviço/outros continuam no
    // mesmo balde de M.O. (recebem laborAdjustment junto), só não recebem encargos.
    // includeLabor = 0: M.O. por conta do cliente
    const laborOn = Number(item.includeLabor ?? 1) !== 0;
    const laborWithCharges = !laborOn ? 0 : ((rawLabor * (1 + (aplicarEncargos ? budgetParams.socialCharges : 0) / 100)) + nonLaborBase);
    const labor = laborWithCharges * labAdjMultiplier;
    const bdiMult = calcBDIMultiplier();
    const matFinal = applyBdiToMaterial ? material * bdiMult : material;
    const labFinal = applyBdiToLabor ? labor * bdiMult : labor;
    // Compat: incremento/desconto legado (pré-migração), fica neutro (1) se o
    // item nunca teve esses campos preenchidos.
    const combinedMultiplier = (1 + (Number(item.additionalIncrement) || 0) / 100) * (1 - (Number(item.discount) || 0) / 100);
    return (matFinal + labFinal) * combinedMultiplier * qty;
  }, [calcBDIMultiplier, budgetParams.socialCharges]);

  // Mapa de medições do período atual
  const measurementMap = useMemo(() => {
    const map: Record<number, any> = {};
    (periodMeasurements as any[]).forEach((m: any) => { map[m.additiveItemId] = m; });
    return map;
  }, [periodMeasurements]);

  // Mapa de acumulado histórico (períodos anteriores)
  const historicalAccumMap = useMemo(() => {
    const selectedPeriod = periods.find(p => p.id === selectedPeriodId);
    const previousPeriodIds = new Set(
      periods
        .filter(p => selectedPeriod && p.periodNumber < selectedPeriod.periodNumber)
        .map(p => p.id)
    );
    const accumMap: Record<number, number> = {};
    (allHistoricalMeasurements as any[]).forEach((m: any) => {
      if (previousPeriodIds.has(m.periodId)) {
        accumMap[m.additiveItemId] = (accumMap[m.additiveItemId] || 0) + Number(m.measuredValue);
      }
    });
    return accumMap;
  }, [allHistoricalMeasurements, periods, selectedPeriodId]);

  // Valor medido no período de um item, em tempo real: usa o % digitado (editingValues)
  // e, se não houver edição, o % salvo.
  const liveMeasuredValue = useCallback((item: any): number => {
    const m = measurementMap[item.id];
    const pctStr = editingValues[item.id] ?? (m?.measuredPercent != null ? String(m.measuredPercent) : "0");
    const pct = Math.min(100, Math.max(0, Number(String(pctStr).replace(",", ".")) || 0));
    return calcAdditiveItemTotal(item) * pct / 100;
  }, [measurementMap, editingValues, calcAdditiveItemTotal]);

  // Totais do aditivo
  const additiveTotals = useMemo(() => {
    let totalContrato = 0;
    let totalMedidoPeriodo = 0;
    let totalMedidoAcumulado = 0;
    const allItems: any[] = [];
    const collectItems = (stageList: any[]) => {
      stageList.forEach((stage: any) => {
        (stage.items || []).forEach((item: any) => allItems.push(item));
        collectItems(stage.children || []);
      });
    };
    collectItems(additiveStages as any[]);
    allItems.forEach(item => {
      const total = calcAdditiveItemTotal(item);
      totalContrato += total;
      // Valor do período em tempo real (usa o % digitado, ainda não salvo)
      totalMedidoPeriodo += liveMeasuredValue(item);
      totalMedidoAcumulado += (historicalAccumMap[item.id] || 0);
    });
    totalMedidoAcumulado += totalMedidoPeriodo;
    return { totalContrato, totalMedidoPeriodo, totalMedidoAcumulado };
  }, [additiveStages, calcAdditiveItemTotal, liveMeasuredValue, historicalAccumMap]);

  const handlePercentChange = (itemId: number, value: string) => {
    setEditingValues(prev => ({ ...prev, [itemId]: value }));
    setPendingChanges(prev => new Set(prev).add(itemId));
  };

  const handleSave = async () => {
    if (!selectedPeriodId) return;
    setIsSaving(true);
    try {
      const allItems: any[] = [];
      const collectItems = (stageList: any[]) => {
        stageList.forEach((stage: any) => {
          (stage.items || []).forEach((item: any) => allItems.push(item));
          collectItems(stage.children || []);
        });
      };
      collectItems(additiveStages as any[]);
      const items: { additiveItemId: number; measuredPercent: string; measuredValue: string }[] = [];
      allItems.forEach(item => {
        const pctStr = editingValues[item.id] ?? (measurementMap[item.id]?.measuredPercent?.toString() ?? "0");
        const pct = Math.min(100, Math.max(0, Number(pctStr.replace(",", ".")) || 0));
        const totalWithBdi = calcAdditiveItemTotal(item);
        const measuredValue = (totalWithBdi * pct / 100).toFixed(2);
        if (pct > 0 || pendingChanges.has(item.id)) {
          items.push({
            additiveItemId: item.id,
            measuredPercent: pct.toFixed(4),
            measuredValue,
          });
        }
      });
      await batchUpsert.mutateAsync({ additiveId, periodId: selectedPeriodId, items });
    } finally {
      setIsSaving(false);
    }
  };

  const renderAdditiveItem = (item: any, stagePrefix: string, itemIndex: number, depth = 0): React.ReactElement => {
    const totalWithBdi = calcAdditiveItemTotal(item);
    const m = measurementMap[item.id];
    const pctEditing = editingValues[item.id];
    const pctValue = pctEditing !== undefined ? pctEditing : (m ? Number(m.measuredPercent).toFixed(2) : "");
    const pctNum = Number((pctEditing ?? m?.measuredPercent ?? "0").toString().replace(",", ".")) || 0;
    const valueMedido = totalWithBdi * pctNum / 100;
    const isPending = pendingChanges.has(item.id);
    const prevAccum = historicalAccumMap[item.id] || 0;
    const valueAcum = prevAccum + valueMedido;
    const pctAcum = totalWithBdi > 0 ? (valueAcum / totalWithBdi) * 100 : 0;
    const saldo = totalWithBdi - valueAcum;
    const selectedPeriod = periods.find(p => p.id === selectedPeriodId);

    return (
      <tr key={item.id} className={cn("border-b border-gray-100 hover:bg-green-50/30 transition-colors", depth > 0 && "bg-gray-50/50")}>
        <td className="px-2 py-1.5 text-xs text-gray-500 whitespace-nowrap" style={{ paddingLeft: `${8 + depth * 16}px` }}>
          {stagePrefix}.{itemIndex + 1}
        </td>
        <td className="px-2 py-1.5 text-xs text-gray-800 max-w-[220px]">
          <div className="truncate" title={item.description}>{item.description}</div>
        </td>
        <td className="px-2 py-1.5 text-xs text-center text-gray-600">{item.unit}</td>
        <td className="px-2 py-1.5 text-xs text-right text-gray-700">
          {Number(item.quantity).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 3 })}
        </td>
        <td className="px-2 py-1.5 text-xs text-right text-gray-700">
          {fmtBRL(totalWithBdi / Number(item.quantity) || 0)}
        </td>
        <td className="px-2 py-1.5 text-xs text-right font-medium text-gray-900">
          {fmtBRL(totalWithBdi)}
        </td>
        {selectedPeriodId ? (
          <>
            <td className="px-1 py-1 text-xs text-center">
              <div className="flex items-center gap-0.5">
                <Input
                  type="number"
                  min="0"
                  max="100"
                  step="0.01"
                  value={pctValue}
                  onChange={e => handlePercentChange(item.id, e.target.value)}
                  disabled={selectedPeriod?.status === "closed"}
                  className={cn(
                    "h-6 w-16 text-xs text-right px-1 border",
                    isPending ? "border-amber-400 bg-amber-50" : "border-gray-200",
                    selectedPeriod?.status === "closed" && "opacity-50"
                  )}
                  placeholder="0,00"
                />
                <span className="text-gray-400 text-xs">%</span>
              </div>
            </td>
            <td className="px-2 py-1.5 text-xs text-right text-green-700 font-medium">{fmtBRL(valueMedido)}</td>
            <td className="px-2 py-1.5 text-xs text-right text-gray-600">{fmtPct(pctAcum)}</td>
            <td className="px-2 py-1.5 text-xs text-right text-gray-700">{fmtBRL(valueAcum)}</td>
            <td className={cn("px-2 py-1.5 text-xs text-right font-medium", saldo > 0.01 ? "text-orange-600" : "text-green-600")}>
              {fmtBRL(saldo)}
            </td>
          </>
        ) : (
          <td colSpan={5} className="px-2 py-1.5 text-xs text-center text-gray-400 italic">
            Selecione um período
          </td>
        )}
      </tr>
    );
  };

  const renderAdditiveStage = (stage: any, stageIndex: number, depth = 0): React.ReactElement[] => {
    const isExpanded = expandedStages.has(stage.id);
    const prefix = `${stageIndex + 1}`;
    // Todos os itens da etapa, incluindo sub-etapas em qualquer nível
    const stageAllItems: any[] = [];
    const gather = (s: any) => {
      (s.items || []).forEach((it: any) => stageAllItems.push(it));
      (s.children || []).forEach(gather);
    };
    gather(stage);
    const stageTotalWithBdi = stageAllItems.reduce((acc: number, item: any) => acc + calcAdditiveItemTotal(item), 0);
    let stageMedido = 0;
    let stageAccum = 0;
    stageAllItems.forEach((item: any) => {
      stageMedido += liveMeasuredValue(item);
      stageAccum += (historicalAccumMap[item.id] || 0);
    });
    const stageAcumulado = stageAccum + stageMedido;
    const stagePctAcum = stageTotalWithBdi > 0 ? (stageAcumulado / stageTotalWithBdi) * 100 : 0;

    const rows: React.ReactElement[] = [];
    rows.push(
      <tr
        key={`addstage-${stage.id}`}
        className={cn(
          "cursor-pointer select-none border-b",
          depth === 0 ? "bg-emerald-800 text-white hover:bg-emerald-700" : "bg-emerald-600 text-white hover:bg-emerald-500"
        )}
        onClick={() => setExpandedStages(prev => { const next = new Set(prev); if (next.has(stage.id)) next.delete(stage.id); else next.add(stage.id); return next; })}
      >
        <td className="px-2 py-2 text-xs font-bold" style={{ paddingLeft: `${8 + depth * 16}px` }}>
          {isExpanded ? <ChevronDown className="w-3 h-3 inline mr-1" /> : <ChevronRight className="w-3 h-3 inline mr-1" />}
          {stageIndex + 1}
        </td>
        <td className="px-2 py-2 text-xs font-bold" colSpan={4}>{stage.name}</td>
        <td className="px-2 py-2 text-xs font-bold text-right">{fmtBRL(stageTotalWithBdi)}</td>
        {selectedPeriodId ? (
          <>
            <td className="px-2 py-2 text-xs text-center bg-blue-900/50">—</td>
            <td className="px-2 py-2 text-xs text-right bg-blue-900/50">{fmtBRL(stageMedido)}</td>
            <td className="px-2 py-2 text-xs text-center bg-indigo-900/50">{fmtPct(stagePctAcum)}</td>
            <td className="px-2 py-2 text-xs text-right bg-indigo-900/50">{fmtBRL(stageAcumulado)}</td>
            <td className={cn("px-2 py-2 text-xs text-right font-bold bg-orange-900/50", stageTotalWithBdi - stageAcumulado > 0.01 ? "text-orange-200" : "text-green-200")}>
              {fmtBRL(stageTotalWithBdi - stageAcumulado)}
            </td>
          </>
        ) : <td colSpan={5} />}
      </tr>
    );

    if (isExpanded) {
      (stage.children || []).forEach((sub: any, si: number) => {
        rows.push(...renderAdditiveStage(sub, si, depth + 1));
      });
      (stage.items || []).forEach((item: any, ii: number) => {
        rows.push(renderAdditiveItem(item, prefix, ii, depth + 1));
      });
    }
    return rows;
  };

  if ((additiveStages as any[]).length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-12 text-gray-400 text-sm gap-2">
        <AlertCircle className="w-8 h-8 text-gray-300" />
        <p>Este aditivo não possui composições cadastradas.</p>
        <p className="text-xs">Adicione etapas e composições na aba "Aditivos".</p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* Resumo */}
      {selectedPeriodId && (
        <div className="grid grid-cols-3 gap-2 text-xs">
          <div className="bg-emerald-50 rounded p-2 text-center">
            <div className="text-gray-500">Valor do Aditivo</div>
            <div className="font-bold text-emerald-800">{fmtBRL(additiveTotals.totalContrato)}</div>
          </div>
          <div className="bg-blue-50 rounded p-2 text-center">
            <div className="text-gray-500">Medido no Período</div>
            <div className="font-bold text-blue-700">{fmtBRL(additiveTotals.totalMedidoPeriodo)}</div>
          </div>
          <div className="bg-orange-50 rounded p-2 text-center">
            <div className="text-gray-500">Saldo a Medir</div>
            <div className="font-bold text-orange-700">{fmtBRL(additiveTotals.totalContrato - additiveTotals.totalMedidoAcumulado)}</div>
          </div>
        </div>
      )}

      {/* Botão salvar */}
      {pendingChanges.size > 0 && (
        <Button type="button" size="sm" className="h-8 text-xs gap-1 bg-emerald-600 hover:bg-emerald-700" onClick={handleSave} disabled={isSaving}>
          <Save className="w-3 h-3" /> {isSaving ? "Salvando..." : `Salvar Medições do Aditivo (${pendingChanges.size})`}
        </Button>
      )}

      {/* Tabela */}
      <div className="border rounded-lg overflow-x-auto">
        <table className="w-full text-xs border-collapse min-w-[900px]">
          <thead>
            <tr className="bg-emerald-900 text-white">
              <th className="px-2 py-2 text-left font-semibold w-12">Item</th>
              <th className="px-2 py-2 text-left font-semibold">Descrição</th>
              <th className="px-2 py-2 text-center font-semibold w-12">UN</th>
              <th className="px-2 py-2 text-right font-semibold w-20">Qtde</th>
              <th className="px-2 py-2 text-right font-semibold w-24">VL Unit (c/BDI)</th>
              <th className="px-2 py-2 text-right font-semibold w-28">VL Total (c/BDI)</th>
              {selectedPeriodId ? (
                <>
                  <th className="px-2 py-2 text-center font-semibold w-24 bg-blue-800">% Medido</th>
                  <th className="px-2 py-2 text-right font-semibold w-28 bg-blue-800">Vl Medido</th>
                  <th className="px-2 py-2 text-center font-semibold w-20 bg-indigo-800">% Acum.</th>
                  <th className="px-2 py-2 text-right font-semibold w-28 bg-indigo-800">Vl Acum.</th>
                  <th className="px-2 py-2 text-right font-semibold w-28 bg-orange-800">Saldo</th>
                </>
              ) : (
                <th className="px-2 py-2 text-center font-semibold w-40 bg-emerald-800" colSpan={5}>
                  ← Selecione um período para medir
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {(additiveStages as any[]).map((stage: any, si: number) => renderAdditiveStage(stage, si))}
          </tbody>
          {selectedPeriodId && (
            <tfoot>
              <tr className="bg-emerald-900 text-white font-bold">
                <td colSpan={5} className="px-2 py-2 text-xs text-right">TOTAL DO ADITIVO:</td>
                <td className="px-2 py-2 text-xs text-right">{fmtBRL(additiveTotals.totalContrato)}</td>
                <td className="px-2 py-2 text-xs text-center bg-blue-900">—</td>
                <td className="px-2 py-2 text-xs text-right bg-blue-900">{fmtBRL(additiveTotals.totalMedidoPeriodo)}</td>
                <td className="px-2 py-2 text-xs text-center bg-indigo-900">—</td>
                <td className="px-2 py-2 text-xs text-right bg-indigo-900">{fmtBRL(additiveTotals.totalMedidoAcumulado)}</td>
                <td className="px-2 py-2 text-xs text-right bg-orange-900">
                  {fmtBRL(additiveTotals.totalContrato - additiveTotals.totalMedidoAcumulado)}
                </td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  );
}

// ─── Componente principal ─────────────────────────────────────────────────────

export function BudgetFinanceiro({
  budgetId,
  stages,
  bdiConfigs,
  socialCharges,
  adminCentral,
  profit,
  taxes,
  risk,
  warranty,
  includeMaterial = true,
  applyBdiToMaterialGlobal = true,
  totalContratoWithBdi,
  budgetTitle = "Orçamento",
  companySettings,
}: BudgetFinanceiroProps) {
  const [selectedPeriodId, setSelectedPeriodId] = useState<number | null>(null);
  const [activeTab, setActiveTab] = useState<"original" | number>("original");
  const [showNewPeriodDialog, setShowNewPeriodDialog] = useState(false);
  const [newPeriodForm, setNewPeriodForm] = useState({ name: "", startDate: "", endDate: "" });
  const [showEditPeriodDialog, setShowEditPeriodDialog] = useState(false);
  const [editPeriodForm, setEditPeriodForm] = useState({ name: "", startDate: "", endDate: "", notes: "" });
  const [isExportingPDF, setIsExportingPDF] = useState(false);
  // true quando a aba de medição atual (orçamento original ou aditivo) tem
  // % digitados que ainda não foram salvos com "Salvar Medições" — usado pra
  // avisar antes de trocar de período e evitar perder o que foi digitado
  // (o que parecia a 1ª medição "zerando" ao criar a 2ª).
  const [hasUnsavedMeasurements, setHasUnsavedMeasurements] = useState(false);
  const utils = trpc.useUtils();

  const confirmDiscardUnsavedMeasurements = () => {
    if (!hasUnsavedMeasurements) return true;
    return confirm(
      "Você tem % de medição digitados neste período que ainda não foram salvos.\n\n" +
      "Se continuar, esses valores digitados serão perdidos (o que já estava salvo antes continua intacto).\n\n" +
      "Clique em Cancelar e depois em \"Salvar Medições\" antes de trocar de período."
    );
  };

  // Queries
  const { data: periods = [], refetch: refetchPeriods } = trpc.measurements.listPeriods.useQuery(
    { budgetId },
    { enabled: !!budgetId }
  );

  // Aditivos aprovados do novo sistema
  const { data: budgetAdditives = [] } = trpc.additives.list.useQuery(
    { budgetId },
    { enabled: !!budgetId }
  );
  const approvedAdditives = (budgetAdditives as any[]).filter((a: any) => a.status === 'aprovado');

  // Mutations
  const createPeriod = trpc.measurements.createPeriod.useMutation({
    onSuccess: () => {
      refetchPeriods();
      setShowNewPeriodDialog(false);
      setNewPeriodForm({ name: "", startDate: "", endDate: "" });
      toast.success("Período criado com sucesso!");
    },
    onError: (e) => toast.error("Erro ao criar período: " + e.message),
  });

  const updatePeriod = trpc.measurements.updatePeriod.useMutation({
    onSuccess: () => { refetchPeriods(); setShowEditPeriodDialog(false); toast.success("Período atualizado!"); },
    onError: (e) => toast.error("Erro: " + e.message),
  });

  const deletePeriod = trpc.measurements.deletePeriod.useMutation({
    onSuccess: () => { refetchPeriods(); setSelectedPeriodId(null); toast.success("Período excluído!"); },
    onError: (e) => toast.error("Erro: " + e.message),
  });

  const selectedPeriod = (periods as MeasurementPeriod[]).find(p => p.id === selectedPeriodId);

  // Totais globais para o cabeçalho
  const approvedAdditivesTotal = useMemo(() => {
    return approvedAdditives.reduce((sum: number, a: any) => sum + Number(a.totalCostWithBdi || 0), 0);
  }, [approvedAdditives]);

  // Saldo medido / evolução da obra (só orçamento base, sem aditivos — soma de TODOS
  // os períodos já medidos, independente do período selecionado no seletor abaixo).
  // Cálculo compartilhado com BudgetDashboard (mesma fonte, mesmo número nos dois lugares).
  const saldoMedidoTotal = useSaldoMedido(budgetId, stages, bdiConfigs, {
    socialCharges,
    adminCentral,
    profit,
    taxes,
    risk,
    warranty,
    includeMaterial,
  });

  // Usar totalContratoWithBdi passado pelo BudgetForm (mesmo cálculo da aba Comp. BDI)
  // Fallback: recalcular localmente se a prop não for fornecida (compatibilidade)
  const baseContractTotalFallback = useMemo(() => {
    if (totalContratoWithBdi !== undefined) return totalContratoWithBdi;
    let total = 0;
    // Fórmula canônica (igual server/db.ts, getStages, BudgetForm.tsx) — a versão
    // anterior aqui era multiplicativa (baseBdi*(1+incr%)*(1-desc%)) em vez de
    // aditiva, e faltava materialAdjustment/laborAdjustment nos filhos e itens
    // simples. Isso só é usado como fallback quando totalContratoWithBdi não é
    // passado pelo componente pai, mas precisa bater com o resto mesmo assim.
    const calcBDI = (additionalBdi = 0, discount = 0) => {
      const numerator = (1 + adminCentral / 100) * (1 + warranty / 100) * (1 + risk / 100);
      const denominator = 1 - profit / 100 - taxes / 100;
      const baseBDI = denominator > 0 ? (numerator / denominator - 1) : 0;
      const adjustedBDI = baseBDI + additionalBdi / 100 - discount / 100;
      return 1 + adjustedBDI;
    };
    const rootStages = stages.filter(s => !s.parentStageId);
    const collectItems = (stageList: BudgetStage[]) => {
      stageList.forEach(stage => {
        stage.items.forEach(item => {
          if (item.type === 'composite') {
            (item.children || []).forEach(child => {
              const qty = Number(child.quantity);
              const labor = Number(child.laborCost);
              const config = bdiConfigs[child.id] || { applyBdiToMaterial: true, applyBdiToLabor: true, additionalIncrement: 0, discount: 0 };
              // aplicarEncargosSociais/includeMaterialOverride vivem em budget_items
              const material = Number((child as any).excludeMaterialOverride) === 1
                ? 0
                : (includeMaterial || Number((child as any).includeMaterialOverride) === 1) ? Number(child.materialCost) : 0;
              const bdiMult = calcBDI(config.additionalIncrement, config.discount || 0);
              const laborWithCharges = labor * (1 + (Number((child as any).aplicarEncargosSociais) !== 0 ? socialCharges : 0) / 100);
              const childMaterialAdj = Number((child as any).materialAdjustment) || 0;
              const childLaborAdj = Number((child as any).laborAdjustment) || 0;
              const matPart = config.applyBdiToMaterial ? material * bdiMult : material;
              const laborPart =
                (config.applyBdiToLabor ? laborWithCharges * bdiMult : laborWithCharges) +
                Number(child.equipmentCost) * bdiMult +
                Number(child.serviceCost) * bdiMult +
                Number(child.otherCost) * bdiMult;
              total += (matPart * (1 + childMaterialAdj / 100) + laborPart * (1 + childLaborAdj / 100)) * qty;
            });
          } else {
            const qty = Number(item.quantity);
            const labor = Number(item.laborCost);
            const config = bdiConfigs[item.id] || { applyBdiToMaterial: true, applyBdiToLabor: true, additionalIncrement: 0, discount: 0 };
            // aplicarEncargosSociais/includeMaterialOverride vivem em budget_items
            const material = Number((item as any).excludeMaterialOverride) === 1
              ? 0
              : (includeMaterial || Number((item as any).includeMaterialOverride) === 1) ? Number(item.materialCost) : 0;
            const bdiMult = calcBDI(config.additionalIncrement, config.discount || 0);
            const laborWithCharges = labor * (1 + (Number((item as any).aplicarEncargosSociais) !== 0 ? socialCharges : 0) / 100);
            const matAdjPct = Number((item as any).materialAdjustment) || 0;
            const laborAdjPct = Number((item as any).laborAdjustment) || 0;
            const matPart = config.applyBdiToMaterial ? material * bdiMult : material;
            const laborPart =
              (config.applyBdiToLabor ? laborWithCharges * bdiMult : laborWithCharges) +
              Number(item.equipmentCost) * bdiMult +
              Number(item.serviceCost) * bdiMult +
              Number(item.otherCost) * bdiMult;
            total += (matPart * (1 + matAdjPct / 100) + laborPart * (1 + laborAdjPct / 100)) * qty;
          }
        });
        const subStages = stages.filter(s => s.parentStageId === stage.id);
        collectItems(subStages);
      });
    };
    collectItems(rootStages);
    return total;
  }, [totalContratoWithBdi, stages, bdiConfigs, adminCentral, warranty, risk, profit, taxes, socialCharges, includeMaterial]);
  const baseContractTotal = baseContractTotalFallback;

  // ─── Exportar Boletim de Medição em PDF ─────────────────────────────────────
  const handleExportBoletimPDF = async () => {
    if (!selectedPeriodId) {
      toast.error("Selecione um período de medição antes de exportar o PDF.");
      return;
    }
    setIsExportingPDF(true);
    const toastId = toast.loading("Gerando Boletim de Medição em PDF...");
    try {
      // Buscar dados do servidor
      const serverData = await utils.measurements.getBoletimData.fetch({
        budgetId,
        periodId: selectedPeriodId,
      });

      // ── Parâmetros BDI ────────────────────────────────────────────────────
      const { socialCharges: sc, adminCentral: ac, profit: pr, taxes: tx, risk: rk, warranty: wa } = serverData.budget;
      // Fórmula canônica — igual server/db.ts, getStages, BudgetForm.tsx (mesmo
      // ajuste feito acima: era multiplicativa e faltava materialAdjustment/
      // laborAdjustment, o que fazia o PDF do Boletim de Medição sair com
      // valores diferentes do "Resumo do Orçamento" sempre que um item tinha
      // algum ajuste manual configurado no Comp. BDI).
      const calcBDIMult = (additionalBdi = 0, discount = 0) => {
        const num = (1 + ac / 100) * (1 + wa / 100) * (1 + rk / 100);
        const den = 1 - pr / 100 - tx / 100;
        const baseBDI = den > 0 ? (num / den - 1) : 0;
        const adjustedBDI = baseBDI + additionalBdi / 100 - discount / 100;
        return 1 + adjustedBDI;
      };

      const includeMat = serverData.budget.includeMaterial;
      const calcItemTotal = (item: any): number => {
        const qty = Number(item.quantity);
        const lab = Number(item.laborCost);
        const eq = Number(item.equipmentCost);
        const svc = Number(item.serviceCost);
        const oth = Number(item.otherCost);
        const cfg = bdiConfigs[item.id] || { applyBdiToMaterial: true, applyBdiToLabor: true, additionalIncrement: 0, discount: 0 };
        const globalMatBdiServer = Number((serverData.budget as any).applyBdiToMaterialGlobal ?? 1) !== 0;
        // aplicarEncargosSociais/includeMaterialOverride vivem em budget_items
        const mat = Number((item as any).excludeMaterialOverride) === 1
          ? 0
          : (includeMat || Number(item.includeMaterialOverride) === 1) ? Number(item.materialCost) : 0;
        const bdiMult = calcBDIMult(cfg.additionalIncrement, cfg.discount || 0);
        const laborWithCharges = lab * (1 + (Number(item.aplicarEncargosSociais) !== 0 ? sc : 0) / 100);
        const matB = (cfg.applyBdiToMaterial && globalMatBdiServer) ? mat * bdiMult : mat;
        const labB = cfg.applyBdiToLabor ? laborWithCharges * bdiMult : laborWithCharges;
        const laborBucket = labB + eq * bdiMult + svc * bdiMult + oth * bdiMult;
        const matAdjPct = Number(item.materialAdjustment) || 0;
        const laborAdjPct = Number(item.laborAdjustment) || 0;
        return (matB * (1 + matAdjPct / 100) + laborBucket * (1 + laborAdjPct / 100)) * qty;
      };

      // ── Mapas de medição ─────────────────────────────────────────────────
      const selectedPeriodData = serverData.selectedPeriod;

      // % medido no período selecionado por budgetItemId
      const periodMeasMap: Record<number, { percentMeasured: number; valueMeasured: number }> = {};
      serverData.allMeasurementItems.forEach((mi: any) => {
        if (Number(mi.periodId) === Number(selectedPeriodData.id)) {
          periodMeasMap[Number(mi.budgetItemId)] = {
            percentMeasured: Number(mi.percentMeasured),
            valueMeasured: Number(mi.valueMeasured),
          };
        }
      });

      // % acumulado de períodos ANTERIORES ao selecionado por budgetItemId
      const accumMap: Record<number, number> = {};
      serverData.allPeriods
        .filter(p => p.periodNumber < selectedPeriodData.periodNumber)
        .forEach(p => {
          serverData.allMeasurementItems.forEach((mi: any) => {
            if (Number(mi.periodId) === Number(p.id)) {
              const key = Number(mi.budgetItemId);
              accumMap[key] = Math.min(100, (accumMap[key] || 0) + Number(mi.percentMeasured));
            }
          });
        });

      // ── Construir linhas hierárquicas do orçamento original ───────────────
      // Função recursiva que processa etapas e seus filhos
      const buildRows = (stageList: BudgetStage[], depth: number, counterPrefix: string, startCounter = 0): BoletimItemRow[] => {
        const rows: BoletimItemRow[] = [];
        let stageCounter = startCounter + 1;
        stageList.forEach(stage => {
          const stageNum = counterPrefix ? `${counterPrefix}.${stageCounter}` : String(stageCounter);
          stageCounter++;

          // Calcular totais recursivamente para a etapa (inclui sub-etapas)
          const calcStageTotals = (s: BudgetStage): { total: number; medPeriodo: number; acumulado: number } => {
            let total = 0, medPeriodo = 0, acumulado = 0;
            s.items.forEach(item => {
              if (item.type === 'composite') {
                (item.children || []).forEach(child => {
                  const t = calcItemTotal(child);
                  total += t;
                  const mi = periodMeasMap[Number(child.id)];
                  medPeriodo += t * (mi ? Number(mi.percentMeasured) : 0) / 100;
                  const prevPct = accumMap[Number(child.id)] || 0;
                  const miPct = mi ? Number(mi.percentMeasured) : 0;
                  acumulado += t * Math.min(100, prevPct + miPct) / 100;
                });
              } else {
                const t = calcItemTotal(item);
                total += t;
                const mi = periodMeasMap[Number(item.id)];
                medPeriodo += t * (mi ? Number(mi.percentMeasured) : 0) / 100;
                const prevPct = accumMap[Number(item.id)] || 0;
                const miPct = mi ? Number(mi.percentMeasured) : 0;
                acumulado += t * Math.min(100, prevPct + miPct) / 100;
              }
            });
            // Incluir sub-etapas no total
            const subStages = stages.filter(ss => ss.parentStageId === s.id);
            subStages.forEach(sub => {
              const subTotals = calcStageTotals(sub);
              total += subTotals.total;
              medPeriodo += subTotals.medPeriodo;
              acumulado += subTotals.acumulado;
            });
            return { total, medPeriodo, acumulado };
          };

          const { total: stageTotalWithBdi, medPeriodo: stageMedidoPeriodo, acumulado: stageAcumulado } = calcStageTotals(stage);

          rows.push({
            itemNumber: stageNum,
            description: stage.name,
            unit: "", quantity: 0, unitCostWithBdi: 0,
            totalWithBdi: stageTotalWithBdi,
            percentMedidoPeriodo: stageTotalWithBdi > 0 ? (stageMedidoPeriodo / stageTotalWithBdi) * 100 : 0,
            valueMedidoPeriodo: stageMedidoPeriodo,
            percentAcumulado: stageTotalWithBdi > 0 ? (stageAcumulado / stageTotalWithBdi) * 100 : 0,
            valueAcumulado: stageAcumulado,
            saldo: stageTotalWithBdi - stageAcumulado,
            isStage: true,
            depth,
          });

          // Itens da etapa — SEMPRE listados, inclusive quando a etapa também tem
          // sub-etapas (antes eram omitidos e sumiam do PDF/total).
          const subStages = stages.filter(s2 => s2.parentStageId === stage.id);
          {
            let itemCounter = 1;
            stage.items.forEach(item => {
              if (item.type === 'composite') {
                (item.children || []).forEach(child => {
                  const t = calcItemTotal(child);
                  const mi = periodMeasMap[Number(child.id)];
                  const prevPct = accumMap[Number(child.id)] || 0;
                  const miPct = mi ? Number(mi.percentMeasured) : 0;
                  const accumPct = Math.min(100, prevPct + miPct);
                  rows.push({
                    itemNumber: `${stageNum}.${itemCounter++}`,
                    description: child.description,
                    unit: child.unit,
                    quantity: Number(child.quantity),
                    unitCostWithBdi: Number(child.quantity) > 0 ? t / Number(child.quantity) : 0,
                    totalWithBdi: t,
                    percentMedidoPeriodo: miPct,
                    valueMedidoPeriodo: t * miPct / 100,
                    percentAcumulado: accumPct,
                    valueAcumulado: t * accumPct / 100,
                    saldo: t - t * accumPct / 100,
                    isStage: false,
                    depth: depth + 1,
                  });
                });
              } else {
                const t = calcItemTotal(item);
                const mi = periodMeasMap[Number(item.id)];
                const prevPct = accumMap[Number(item.id)] || 0;
                const miPct = mi ? Number(mi.percentMeasured) : 0;
                const accumPct = Math.min(100, prevPct + miPct);
                rows.push({
                  itemNumber: `${stageNum}.${itemCounter++}`,
                  description: item.description,
                  unit: item.unit,
                  quantity: Number(item.quantity),
                  unitCostWithBdi: Number(item.quantity) > 0 ? t / Number(item.quantity) : 0,
                  totalWithBdi: t,
                  percentMedidoPeriodo: miPct,
                  valueMedidoPeriodo: t * miPct / 100,
                  percentAcumulado: accumPct,
                  valueAcumulado: t * accumPct / 100,
                  saldo: t - t * accumPct / 100,
                  isStage: false,
                  depth: depth + 1,
                });
              }
            });
            // Sub-etapas numeradas depois dos itens (evita número repetido)
            if (subStages.length > 0) {
              rows.push(...buildRows(subStages, depth + 1, stageNum, itemCounter - 1));
            }
          }
        });
        return rows;
      };

      const rootStagesList = stages.filter(s => !s.parentStageId);
      const itemRows = buildRows(rootStagesList, 0, "");

      // ── Totais do orçamento original ──────────────────────────────────────
      let totalContrato = 0;
      let totalMedidoPeriodo = 0;
      let totalMedidoAcumulado = 0;
      // Soma as etapas RAIZ (já incluem sub-etapas e itens de qualquer nível).
      itemRows.filter(r => r.isStage && r.depth === 0).forEach(r => {
        totalContrato += r.totalWithBdi;
        totalMedidoPeriodo += r.valueMedidoPeriodo;
        totalMedidoAcumulado += r.valueAcumulado;
      });

      // ── Histórico de períodos com totais ──────────────────────────────────
      const approvedAdditivesTotal = serverData.approvedAdditives.reduce((s: number, a: any) => s + (a.totalCostWithBdi || 0), 0);
      const totalContratoComAditivos = totalContrato + approvedAdditivesTotal;
      const itemTotalById: Record<number, number> = {};
      stages.forEach(st => st.items.forEach(it => {
        if (it.type === 'composite') (it.children || []).forEach(c => { itemTotalById[Number(c.id)] = calcItemTotal(c); });
        else itemTotalById[Number(it.id)] = calcItemTotal(it);
      }));
      let runningAccum = 0;
      // Histórico do boletim: só medições FECHADAS (abertas ainda não valem).
      const allPeriodsFormatted = serverData.allPeriods
        .filter(p => p.status === "closed")
        .sort((a, b) => a.periodNumber - b.periodNumber)
        .map(p => {
          // Valor = % medido × total ATUAL do item (igual à planilha), não o valor
          // gravado na época (que fica defasado se o BDI/composição mudou depois).
          let periodTotal = 0;
          serverData.allMeasurementItems.forEach((mi: any) => {
            if (Number(mi.periodId) === Number(p.id)) {
              periodTotal += (itemTotalById[Number(mi.budgetItemId)] || 0) * Number(mi.percentMeasured) / 100;
            }
          });
          runningAccum += periodTotal;
          return {
            periodNumber: p.periodNumber,
            name: p.name,
            startDate: p.startDate,
            endDate: p.endDate,
            status: p.status,
            totalMedidoPeriodo: periodTotal,
            totalMedidoAcumulado: runningAccum,
            percentAcumulado: totalContratoComAditivos > 0 ? (runningAccum / totalContratoComAditivos) * 100 : 0,
          };
        });

      // Montar seções de aditivos
      const additivesSections: BoletimAdditiveSection[] = [];
      for (const additive of serverData.approvedAdditives) {
        const addStages = serverData.additiveStagesAll.filter((s: any) => s.additiveId === additive.id);
        const addItems = serverData.additiveItemsAll.filter((i: any) => i.additiveId === additive.id);

        // Mapa de medições do aditivo no período selecionado
        const addMeasPeriod: Record<number, { measuredPercent: number; measuredValue: number }> = {};
        const addMeasAccum: Record<number, number> = {};
        serverData.additiveMeasurements.forEach((am: any) => {
          const amAdditiveId = am.additiveId || am.additiveid;
          const amAdditiveItemId = am.additiveItemId || am.additiveitemid;
          const amPeriodId = am.periodId || am.periodid;
          const amPeriodNumber = am.periodNumber || am.periodnumber;
          if (amAdditiveId !== additive.id) return;
          if (amPeriodId === selectedPeriodId) {
            addMeasPeriod[amAdditiveItemId] = {
              measuredPercent: parseFloat(am.measuredPercent || am.measuredpercent || "0"),
              measuredValue: parseFloat(am.measuredValue || am.measuredvalue || "0"),
            };
          }
          if (amPeriodNumber < selectedPeriodData.periodNumber) {
            addMeasAccum[amAdditiveItemId] = Math.min(100,
              (addMeasAccum[amAdditiveItemId] || 0) + parseFloat(am.measuredPercent || am.measuredpercent || "0")
            );
          }
        });

        // Calcular total do aditivo por item — mesmo algoritmo de
        // recalcAdditiveTotals (server/routers/additives.ts) e AditivosTab.tsx,
        // NÃO o mesmo modelo dos itens normais do orçamento: pra aditivos,
        // equipment/service/other entram no mesmo "balde" que mão de obra
        // (recebem laborAdjustment e encargos sociais junto), o BDI é a razão
        // pura (sem incremento/desconto embutido) e materialAdjustment/
        // laborAdjustment (Ajuste Material/M.O. %) precisam ser aplicados —
        // faltavam aqui, então o PDF do Boletim saía com o valor do aditivo
        // sem os ajustes manuais configurados na edição do aditivo.
        const additiveBdiRatio = (() => {
          const num = (1 + ac / 100) * (1 + wa / 100) * (1 + rk / 100);
          const den = 1 - pr / 100 - tx / 100;
          return den > 0 ? num / den : 1;
        })();
        const calcAddItemTotal = (item: any): number => {
          const qty = Number(item.quantity || 1);
          const materialBase = Number(item.includeMaterial ?? 1) ? Number(item.materialCost || item.materialcost || 0) : 0;
          const rawLabor = Number(item.laborCost || item.laborcost || 0);
          const nonLaborBase = Number(item.equipmentCost || item.equipmentcost || 0)
            + Number(item.serviceCost || item.servicecost || 0)
            + Number(item.otherCost || item.othercost || 0);
          const matAdjMultiplier = 1 + (Number(item.materialAdjustment ?? item.materialadjustment) || 0) / 100;
          const labAdjMultiplier = 1 + (Number(item.laborAdjustment ?? item.laboradjustment) || 0) / 100;
          const material = materialBase * matAdjMultiplier;
          const applyBdiMat = applyBdiToMaterialGlobal ? Number(item.applyBdiToMaterial ?? item.applybditomaterial ?? 1) : 0;
          const applyBdiLab = Number(item.applyBdiToLabor ?? item.applybditolabor ?? 1);
          const aplicarEnc = Number(item.aplicarEncargosSociais ?? item.aplicarencargossociais ?? 1);
          const addInc = Number(item.additionalIncrement || item.additionalincrement || 0);
          const disc = Number(item.discount || 0);
          // Encargos Sociais incidem SOMENTE sobre a mão de obra pura (rawLabor).
          const laborWithCharges = (rawLabor * (1 + (aplicarEnc ? sc : 0) / 100)) + nonLaborBase;
          const labor = laborWithCharges * labAdjMultiplier;
          const matFinal = applyBdiMat ? material * additiveBdiRatio : material;
          const labFinal = applyBdiLab ? labor * additiveBdiRatio : labor;
          const combinedMultiplier = (1 + addInc / 100) * (1 - disc / 100);
          return (matFinal + labFinal) * combinedMultiplier * qty;
        };

        // Montar hierarquia de etapas do aditivo
        const stageMap: Record<number, any> = {};
        const rootAddStages: any[] = [];
        addStages.forEach((s: any) => { stageMap[s.id] = { ...s, items: [], children: [] }; });
        addStages.forEach((s: any) => {
          if (s.parentStageId && stageMap[s.parentStageId]) stageMap[s.parentStageId].children.push(stageMap[s.id]);
          else rootAddStages.push(stageMap[s.id]);
        });
        addItems.forEach((item: any) => {
          const sid = item.stageId || item.stageid;
          if (sid && stageMap[sid]) stageMap[sid].items.push(item);
        });

        const addRows: BoletimItemRow[] = [];
        let addTotalMedidoPeriodo = 0;
        let addTotalAcumulado = 0;
        let addCounter = 1;

        const buildAddRows = (stageList: any[], depth: number, prefix: string) => {
          let sc2 = 1;
          stageList.forEach(stage => {
            const sNum = prefix ? `${prefix}.${sc2}` : String(sc2);
            sc2++;
            let stageTot = 0, stageMed = 0, stageAcc = 0;
            stage.items.forEach((item: any) => {
              const t = calcAddItemTotal(item);
              stageTot += t;
              const itemId = item.id;
              const mp = addMeasPeriod[itemId];
              if (mp) stageMed += mp.measuredValue;
              const prevPct = addMeasAccum[itemId] || 0;
              const miPct = mp ? mp.measuredPercent : 0;
              stageAcc += t * Math.min(100, prevPct + miPct) / 100;
            });
            if (stage.children.length > 0) {
              stage.children.forEach((child: any) => {
                child.items.forEach((item: any) => {
                  const t = calcAddItemTotal(item);
                  stageTot += t;
                  const itemId = item.id;
                  const mp = addMeasPeriod[itemId];
                  if (mp) stageMed += mp.measuredValue;
                  const prevPct = addMeasAccum[itemId] || 0;
                  const miPct = mp ? mp.measuredPercent : 0;
                  stageAcc += t * Math.min(100, prevPct + miPct) / 100;
                });
              });
            }
            addRows.push({
              itemNumber: sNum,
              description: stage.name,
              unit: "", quantity: 0, unitCostWithBdi: 0,
              totalWithBdi: stageTot,
              percentMedidoPeriodo: stageTot > 0 ? (stageMed / stageTot) * 100 : 0,
              valueMedidoPeriodo: stageMed,
              percentAcumulado: stageTot > 0 ? (stageAcc / stageTot) * 100 : 0,
              valueAcumulado: stageAcc,
              saldo: stageTot - stageAcc,
              isStage: true,
              depth,
            });
            if (stage.children.length > 0) {
              buildAddRows(stage.children, depth + 1, sNum);
            } else {
              let ic = 1;
              stage.items.forEach((item: any) => {
                const t = calcAddItemTotal(item);
                const itemId = item.id;
                const mp = addMeasPeriod[itemId];
                const prevPct = addMeasAccum[itemId] || 0;
                const miPct = mp ? mp.measuredPercent : 0;
                const accumPct = Math.min(100, prevPct + miPct);
                addTotalMedidoPeriodo += mp ? mp.measuredValue : 0;
                addTotalAcumulado += t * accumPct / 100;
                addRows.push({
                  itemNumber: `${sNum}.${ic++}`,
                  description: item.description || item.name || "",
                  unit: item.unit || "",
                  quantity: Number(item.quantity || 1),
                  unitCostWithBdi: Number(item.quantity || 1) > 0 ? t / Number(item.quantity || 1) : 0,
                  totalWithBdi: t,
                  percentMedidoPeriodo: miPct,
                  valueMedidoPeriodo: mp ? mp.measuredValue : 0,
                  percentAcumulado: accumPct,
                  valueAcumulado: t * accumPct / 100,
                  saldo: t - t * accumPct / 100,
                  isStage: false,
                  depth: depth + 1,
                });
              });
            }
          });
        };

        buildAddRows(rootAddStages, 0, "");
        additivesSections.push({
          additiveName: additive.name,
          additiveTotal: additive.totalCostWithBdi,
          items: addRows,
          totalMedidoPeriodo: addTotalMedidoPeriodo,
          totalMedidoAcumulado: addTotalAcumulado,
        });
      }

      // Montar BoletimData
      const boletimData: BoletimData = {
        budgetTitle,
        company: companySettings || serverData.company,
        client: serverData.client,
        projectName: serverData.projectName,
        selectedPeriod: {
          id: selectedPeriodData.id,
          name: selectedPeriodData.name,
          periodNumber: selectedPeriodData.periodNumber,
          startDate: selectedPeriodData.startDate,
          endDate: selectedPeriodData.endDate,
        },
        allPeriods: allPeriodsFormatted,
        totalContrato: baseContractTotal,
        totalMedidoPeriodo,
        totalMedidoAcumulado,
        totalAditivos: approvedAdditivesTotal,
        items: itemRows,
        additives: additivesSections,
      };

      await exportBoletimPDF(boletimData);
      toast.dismiss(toastId);
      toast.success("Boletim de Medição exportado com sucesso!");
    } catch (err: any) {
      toast.dismiss(toastId);
      toast.error("Erro ao gerar PDF: " + (err?.message || "Erro desconhecido"));
      console.error("[BoletimPDF] Erro:", err);
    } finally {
      setIsExportingPDF(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* ── Cabeçalho: Resumo financeiro ── */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="bg-slate-800 rounded-lg p-3 text-white">
          <div className="text-xs text-slate-300 mb-1">Valor do Contrato</div>
          <div className="text-base font-bold">{fmtBRL(baseContractTotal)}</div>
        </div>
        <div className="bg-blue-700 rounded-lg p-3 text-white">
          <div className="text-xs text-blue-200 mb-1">Saldo Medido</div>
          <div className="text-base font-bold">{fmtBRL(saldoMedidoTotal)}</div>
        </div>
        <div className="bg-orange-700 rounded-lg p-3 text-white">
          <div className="text-xs text-orange-200 mb-1">Saldo Residual (a medir)</div>
          <div className="text-base font-bold">{fmtBRL(Math.max(0, baseContractTotal - saldoMedidoTotal))}</div>
        </div>
        <div className="bg-emerald-700 rounded-lg p-3 text-white">
          <div className="text-xs text-emerald-200 mb-1">Evolução da Obra</div>
          <div className="text-base font-bold">
            {(baseContractTotal > 0 ? (saldoMedidoTotal / baseContractTotal) * 100 : 0).toFixed(1)}%
          </div>
          <div className="mt-1.5 h-1.5 w-full rounded-full bg-emerald-900/50 overflow-hidden">
            <div
              className="h-full bg-white/80 rounded-full"
              style={{ width: `${Math.min(100, Math.max(0, baseContractTotal > 0 ? (saldoMedidoTotal / baseContractTotal) * 100 : 0))}%` }}
            />
          </div>
        </div>
      </div>

      {/* ── Barra de ações: Período ── */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-2 flex-1 min-w-[200px]">
          <Label className="text-xs whitespace-nowrap font-semibold">Período de Medição:</Label>
          <Select
            value={selectedPeriodId?.toString() ?? ""}
            onValueChange={v => {
              const newId = v ? Number(v) : null;
              if (newId === selectedPeriodId) return;
              if (!confirmDiscardUnsavedMeasurements()) return;
              setHasUnsavedMeasurements(false);
              setSelectedPeriodId(newId);
            }}
          >
            <SelectTrigger className="h-8 text-xs flex-1">
              <SelectValue placeholder="Selecione um período..." />
            </SelectTrigger>
            <SelectContent>
              {(periods as MeasurementPeriod[]).map((p) => (
                <SelectItem key={p.id} value={p.id.toString()}>
                  <span className="flex items-center gap-2">
                    {p.status === "closed" ? <Lock className="w-3 h-3 text-gray-400" /> : <Unlock className="w-3 h-3 text-green-500" />}
                    {p.name}
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <Button type="button" size="sm" variant="outline" className="h-8 text-xs gap-1" onClick={() => setShowNewPeriodDialog(true)}>
          <Plus className="w-3 h-3" /> Novo Período
        </Button>

        {selectedPeriod?.status === "open" && (
          <Button type="button" size="sm" variant="outline" className="h-8 text-xs gap-1 text-amber-700 border-amber-300"
            onClick={() => updatePeriod.mutate({ id: selectedPeriod.id, status: "closed" })}>
            <Lock className="w-3 h-3" /> Fechar Período
          </Button>
        )}

        {selectedPeriod?.status === "closed" && (
          <Button type="button" size="sm" variant="outline" className="h-8 text-xs gap-1 text-green-700 border-green-300"
            onClick={() => updatePeriod.mutate({ id: selectedPeriod.id, status: "open" })}>
            <Unlock className="w-3 h-3" /> Reabrir Período
          </Button>
        )}

        {selectedPeriod && (
          <Button type="button" size="sm" variant="outline" className="h-8 text-xs gap-1"
            onClick={() => {
              const toIso = (v: any) => {
                if (!v) return "";
                if (typeof v === "string") return v.slice(0, 10);
                try { return new Date(v).toISOString().slice(0, 10); } catch { return ""; }
              };
              setEditPeriodForm({
                name: selectedPeriod.name || "",
                startDate: toIso((selectedPeriod as any).startDate),
                endDate: toIso((selectedPeriod as any).endDate),
                notes: (selectedPeriod as any).notes || "",
              });
              setShowEditPeriodDialog(true);
            }}>
            <Pencil className="w-3 h-3" /> Editar Período
          </Button>
        )}

        {selectedPeriod && (
          <Button type="button" size="sm" variant="outline" className="h-8 text-xs gap-1 text-red-600 border-red-200"
            onClick={() => { if (confirm("Excluir este período e todas as medições?")) deletePeriod.mutate({ id: selectedPeriod.id }); }}>
            <Trash2 className="w-3 h-3" /> Excluir Período
          </Button>
        )}

        {/* Botão Exportar Boletim PDF */}
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-8 text-xs gap-1 text-blue-700 border-blue-300 hover:bg-blue-50"
          disabled={!selectedPeriodId || isExportingPDF}
          onClick={handleExportBoletimPDF}
          title={!selectedPeriodId ? "Selecione um período para exportar" : "Exportar Boletim de Medição em PDF"}
        >
          {isExportingPDF ? (
            <><Loader2 className="w-3 h-3 animate-spin" /> Gerando PDF...</>
          ) : (
            <><Download className="w-3 h-3" /> Exportar Boletim PDF</>
          )}
        </Button>
      </div>

      {/* ── Aviso de período fechado ── */}
      {selectedPeriod?.status === "closed" && (
        <div className="flex items-center gap-2 bg-amber-50 border border-amber-200 rounded-md px-3 py-2 text-xs text-amber-800">
          <Lock className="w-3 h-3" />
          Este período está <strong>fechado</strong>. Reabra para editar as medições.
        </div>
      )}

      {/* ── Abas: Orçamento Original + Aditivos Aprovados ── */}
      <div className="border rounded-lg overflow-hidden">
        {/* Tab headers */}
        <div className="flex overflow-x-auto bg-slate-100 border-b">
          <button
            type="button"
            onClick={() => {
              if (activeTab === "original") return;
              if (!confirmDiscardUnsavedMeasurements()) return;
              setHasUnsavedMeasurements(false);
              setActiveTab("original");
            }}
            className={cn(
              "flex items-center gap-1.5 px-4 py-2.5 text-xs font-medium whitespace-nowrap border-r transition-colors",
              activeTab === "original"
                ? "bg-white text-slate-900 border-b-2 border-b-slate-700 -mb-px"
                : "text-slate-600 hover:bg-slate-200"
            )}
          >
            <FileText className="w-3 h-3" />
            Orçamento Original
          </button>
          {approvedAdditives.map((additive: any) => (
            <button
              key={additive.id}
              type="button"
              onClick={() => {
                if (activeTab === additive.id) return;
                if (!confirmDiscardUnsavedMeasurements()) return;
                setHasUnsavedMeasurements(false);
                setActiveTab(additive.id);
              }}
              className={cn(
                "flex items-center gap-1.5 px-4 py-2.5 text-xs font-medium whitespace-nowrap border-r transition-colors",
                activeTab === additive.id
                  ? "bg-white text-emerald-900 border-b-2 border-b-emerald-600 -mb-px"
                  : "text-slate-600 hover:bg-slate-200"
              )}
            >
              <TrendingUp className="w-3 h-3 text-emerald-600" />
              {additive.name}
              <span className="ml-1 text-xs bg-emerald-100 text-emerald-700 rounded px-1">
                {fmtBRL(Number(additive.totalCostWithBdi || 0))}
              </span>
            </button>
          ))}
          {approvedAdditives.length === 0 && (
            <div className="px-4 py-2.5 text-xs text-slate-400 italic">
              Nenhum aditivo aprovado — aprove um aditivo na aba "Aditivos" para medi-lo aqui
            </div>
          )}
        </div>

        {/* Tab content */}
        <div className="p-3">
          {activeTab === "original" ? (
            <OriginalBudgetTab
              budgetId={budgetId}
              stages={stages}
              bdiConfigs={bdiConfigs}
              socialCharges={socialCharges}
              adminCentral={adminCentral}
              profit={profit}
              taxes={taxes}
              risk={risk}
              warranty={warranty}
              includeMaterial={includeMaterial}
              selectedPeriodId={selectedPeriodId}
              periods={periods as MeasurementPeriod[]}
              onDirtyChange={setHasUnsavedMeasurements}
            />
          ) : (
            (() => {
              const additive = approvedAdditives.find((a: any) => a.id === activeTab);
              if (!additive) return null;
              return (
                <AdditiveMeasurementTab
                  key={additive.id}
                  additiveId={additive.id}
                  additiveName={additive.name}
                  budgetParams={{ socialCharges, adminCentral, profit, taxes, risk, warranty, applyBdiToMaterialGlobal }}
                  selectedPeriodId={selectedPeriodId}
                  periods={periods as MeasurementPeriod[]}
                  onDirtyChange={setHasUnsavedMeasurements}
                />
              );
            })()
          )}
        </div>
      </div>

      {/* ── Dialog: Editar Período (nome, datas e observações; as medições são mantidas) ── */}
      <Dialog open={showEditPeriodDialog} onOpenChange={setShowEditPeriodDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Editar Período de Medição</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label className="text-xs">Nome do Período *</Label>
              <Input
                value={editPeriodForm.name}
                onChange={e => setEditPeriodForm(f => ({ ...f, name: e.target.value }))}
                className="mt-1"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label className="text-xs">Data Início</Label>
                <Input type="date" value={editPeriodForm.startDate}
                  onChange={e => setEditPeriodForm(f => ({ ...f, startDate: e.target.value }))} className="mt-1" />
              </div>
              <div>
                <Label className="text-xs">Data Fim</Label>
                <Input type="date" value={editPeriodForm.endDate}
                  onChange={e => setEditPeriodForm(f => ({ ...f, endDate: e.target.value }))} className="mt-1" />
              </div>
            </div>
            <div>
              <Label className="text-xs">Observações</Label>
              <Input
                value={editPeriodForm.notes}
                onChange={e => setEditPeriodForm(f => ({ ...f, notes: e.target.value }))}
                className="mt-1"
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setShowEditPeriodDialog(false)}>Cancelar</Button>
            <Button
              type="button"
              disabled={!editPeriodForm.name.trim() || updatePeriod.isPending || !selectedPeriod}
              onClick={() => selectedPeriod && updatePeriod.mutate({
                id: selectedPeriod.id,
                name: editPeriodForm.name.trim(),
                startDate: editPeriodForm.startDate || null,
                endDate: editPeriodForm.endDate || null,
                notes: editPeriodForm.notes.trim() || null,
              })}
            >
              {updatePeriod.isPending ? "Salvando..." : "Salvar alterações"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Dialog: Novo Período ── */}
      <Dialog open={showNewPeriodDialog} onOpenChange={setShowNewPeriodDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Novo Período de Medição</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label className="text-xs">Nome do Período *</Label>
              <Input
                placeholder="Ex: Medição 01 - Janeiro/2026"
                value={newPeriodForm.name}
                onChange={e => setNewPeriodForm(f => ({ ...f, name: e.target.value }))}
                className="mt-1"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label className="text-xs">Data Início</Label>
                <Input type="date" value={newPeriodForm.startDate}
                  onChange={e => setNewPeriodForm(f => ({ ...f, startDate: e.target.value }))} className="mt-1" />
              </div>
              <div>
                <Label className="text-xs">Data Fim</Label>
                <Input type="date" value={newPeriodForm.endDate}
                  onChange={e => setNewPeriodForm(f => ({ ...f, endDate: e.target.value }))} className="mt-1" />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setShowNewPeriodDialog(false)}>Cancelar</Button>
            <Button type="button"
              onClick={() => createPeriod.mutate({ budgetId, name: newPeriodForm.name, startDate: newPeriodForm.startDate || undefined, endDate: newPeriodForm.endDate || undefined })}
              disabled={!newPeriodForm.name.trim() || createPeriod.isPending}
            >
              {createPeriod.isPending ? "Criando..." : "Criar Período"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
