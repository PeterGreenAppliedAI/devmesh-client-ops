import { it } from 'node:test';
import { contract } from './time-limits.contract.ts';
import { rateBounds, requireEntryRate, requireEntryMinutes } from '../src/time-limits.ts';

it('limits newly entered rates and worked minutes while preserving unchanged values', () => {
  contract({ rateBounds, requireEntryRate, requireEntryMinutes });
});
