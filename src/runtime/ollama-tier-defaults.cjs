'use strict';

function parameterBillions(value) {
  const match = /(?:^|[^0-9.])(\d+(?:\.\d+)?)\s*([bm])(?=$|[^a-z0-9.])/i.exec(String(value ?? ''));
  if (!match) return null;
  const amount = Number(match[1]);
  return Number.isFinite(amount) && amount > 0 ? amount / (match[2].toLowerCase() === 'm' ? 1000 : 1) : null;
}

function pickOllamaDefaults(models = [], assigned = {}) {
  const rows = [...new Map(models.filter((row) => typeof row?.name === 'string' && row.name.trim()).map((row) => [row.name.trim(), {
    name: row.name.trim(),
    parameters: parameterBillions(row.parameters) ?? parameterBillions(row.name),
    size: Number(row.size) > 0 ? Number(row.size) : null,
  }])).values()];
  const known = rows.filter((row) => row.parameters !== null);
  const sized = rows.filter((row) => row.size !== null);
  const bySize = (a, b) => (a.size ?? Infinity) - (b.size ?? Infinity) || a.name.localeCompare(b.name);
  // Do not rank a model as largest because its size could not be parsed.
  // If all parameter sizes are unknown, disk size is only a fallback estimate.
  const ranked = known.length ? [...known].sort((a, b) => a.parameters - b.parameters || bySize(a, b))
    : sized.length ? [...sized].sort(bySize) : [...rows].sort(bySize).slice(0, 1);
  const installed = new Set(rows.map((row) => row.name));
  const prefer = (name, fallback) => installed.has(name) ? name : (fallback ?? '');
  return {
    fast: prefer(assigned.fast, ranked[0]?.name),
    smart: prefer(assigned.smart, ranked[Math.floor((ranked.length - 1) / 2)]?.name || ranked[0]?.name),
    superSmart: prefer(assigned.superSmart, ranked.at(-1)?.name),
  };
}

module.exports = { parameterBillions, pickOllamaDefaults };
