import { it } from 'node:test';
import { contract } from './time-precision.contract.ts';
import { formatTimeHours, timeAmount } from '../src/time-math.ts';

it('preserves hour hundredths and representable dollar amounts at large values', () => {
  contract({ formatTimeHours, timeAmount });
});
