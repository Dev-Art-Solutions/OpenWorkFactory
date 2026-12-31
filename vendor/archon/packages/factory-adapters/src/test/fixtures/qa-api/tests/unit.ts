import { formatCents, total } from '../app';
import { assert, check, finish } from './junit';

await check('sums amounts', () => {
  assert(total([2500, 1000]) === 3500, `total was ${total([2500, 1000])}`);
});
await check('formats cents', () => {
  assert(formatCents(2550) === '25.50', `formatted ${formatCents(2550)}`);
});
finish('unit', 'qa-report/unit.xml');
