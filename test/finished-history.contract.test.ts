import { it } from 'node:test';
import { contract } from './finished-history.contract.ts';
import { groupFinished } from '../src/finished-history.ts';

it('groups finished records by calendar weeks, months and missing dates', () => contract({ groupFinished }));
