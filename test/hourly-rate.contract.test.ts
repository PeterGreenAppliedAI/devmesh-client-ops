import { it } from 'node:test';
import { contract } from './hourly-rate.contract.ts';
import { resolveHourlyRate } from '../src/hourly-rate.ts';

it('selects the hourly rate and identifies its owner', () => contract({ resolveHourlyRate }));
