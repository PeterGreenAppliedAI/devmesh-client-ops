import { it } from 'node:test';
import { contract } from './time-math.contract.ts';
import { timeHours, timeAmount } from '../src/time-math.ts';

it('rounds worked minutes and prices the resulting hours', () => contract({ timeHours, timeAmount }));
