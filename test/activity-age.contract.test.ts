import { it } from 'node:test';
import { contract } from './activity-age.contract.ts';
import { activityAge } from '../src/activity-age.ts';

it('formats elapsed activity time using the supplied request clock', () => contract({ activityAge }));
