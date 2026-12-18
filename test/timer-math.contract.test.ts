import { it } from 'node:test';
import { contract } from './timer-math.contract.ts';
import { activeMilliseconds, stopMinutes } from '../src/timer-math.ts';

it('subtracts pauses intersecting the chosen session end', () => contract({ activeMilliseconds, stopMinutes }));
