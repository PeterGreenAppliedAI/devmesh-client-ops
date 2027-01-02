import { it } from 'node:test';
import { contract } from './activity-detail.contract.ts';
import { parseActivityEvent } from '../src/activity.ts';

it('reads legacy activity and validates bounded edit detail by record family', () => contract({ parseActivityEvent }));
