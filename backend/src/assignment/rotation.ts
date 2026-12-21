interface Candidate {
  id: number;
  assignmentPercent: number;
}

export interface RotationCursor {
  lastUserId: number | null;
  balances: Record<number, { percent: number; balance: number }>;
}

/** Кандидаты с ненулевой занятостью, по возрастанию ID. */
export function nextAssignment<T extends Candidate>(
  candidates: T[],
  cursor: RotationCursor,
) {
  if (!candidates.length) return null;

  const { lastUserId, balances: previous } = cursor;
  const start = candidates.findIndex((c) => lastUserId === null || c.id > lastUserId);
  const first = start === -1 ? 0 : start;
  const balances: RotationCursor['balances'] = {};
  if (candidates.every((c) => c.assignmentPercent === candidates[0].assignmentPercent)) {
    // При равной занятости продолжаем прежний круг, в том числе после смены состава.
    return { assignee: candidates[first], balances };
  }

  // Остатки относятся только к прежним долям: при смене состава или
  // процентов начинаем расчёт заново, сохраняя порядок обхода по ID.
  const unchanged = Object.keys(previous).length === candidates.length &&
    candidates.every((c) => previous[c.id]?.percent === c.assignmentPercent);
  const total = candidates.reduce((sum, c) => sum + c.assignmentPercent, 0);
  const fullCount = candidates.filter((c) => c.assignmentPercent === 100).length;
  // 50% — половина обычной доли 1/N. Остаток поровну получают работающие
  // на 100%. Умножаем все веса на их число, чтобы делить без округления.
  // Если таких нет, используем сами проценты как веса.
  const extra = 100 * candidates.length - total;
  const orderWeight = fullCount ? 100 * candidates.length * fullCount : total;

  // Плавный взвешенный round-robin: начисляем каждому его долю этого заказа,
  // выдаём один целый заказ тому, кому больше всего недодали. При равенстве
  // начинаем после последнего получателя.
  let assignee = candidates[first];
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[(first + i) % candidates.length];
    const { id, assignmentPercent: percent } = candidate;
    const weight = percent * (fullCount || 1) + (percent === 100 ? extra : 0);
    const balance = (unchanged ? previous[id].balance : 0) + weight;
    balances[id] = { percent, balance };
    if (balance > balances[assignee.id].balance) assignee = candidate;
  }
  balances[assignee.id].balance -= orderWeight;
  return { assignee, balances };
}
