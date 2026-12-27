// Exercise launch, the day-six stockout, late outliers and the 357.5 Chaos per Divine rounding boundary.
import { buildRates } from '../src/domain/faustus.ts'

for (const [day, seed] of [[0, 1], [6, 1], [40, 1], [97, 9], [110, 1]]) {
  const rates = buildRates(Date.UTC(2026, 11, 27 + day, 12), () => day, seed, { historyHours: 0 })
  console.log(JSON.stringify(rates))
}
