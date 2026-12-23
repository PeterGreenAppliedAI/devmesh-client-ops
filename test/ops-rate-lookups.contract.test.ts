import { it } from 'node:test';
import { contract } from './ops-rate-lookups.contract.ts';
import { lookupClient, lookupEngagement } from '../src/ops-lookups.ts';

it('reports stored and applicable hourly rates in both hierarchy lookups', () => contract({ lookupClient, lookupEngagement }));
