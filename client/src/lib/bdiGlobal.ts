// Chave geral "Aplicar BDI no material" do orçamento (budgets.applyBdiToMaterialGlobal).
// Quando DESLIGADA (ex.: o cliente compra o material com faturamento direto), nenhum
// material recebe BDI. Em vez de mexer em dezenas de cálculos, devolvemos um mapa de
// configurações de BDI por item que, com a chave desligada, sempre responde
// applyBdiToMaterial = false (inclusive para itens sem configuração salva). O valor
// salvo por item NÃO é alterado: religar a chave volta tudo como estava.
type Cfg = { applyBdiToMaterial: boolean; applyBdiToLabor: boolean; additionalIncrement: number; [k: string]: any };

export function withGlobalMaterialBdi<T extends Record<number, Cfg>>(configs: T, globalOn: boolean): T {
  if (globalOn) return configs;
  return new Proxy(configs, {
    get(target, prop, receiver) {
      if (typeof prop === "symbol") return Reflect.get(target, prop, receiver);
      const base = (target as any)[prop] ?? { applyBdiToMaterial: true, applyBdiToLabor: true, additionalIncrement: 0, discount: 0 };
      return { ...base, applyBdiToMaterial: false };
    },
  }) as T;
}
