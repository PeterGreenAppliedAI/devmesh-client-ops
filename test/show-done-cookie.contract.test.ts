import { it } from 'node:test';
import { contract } from './show-done-cookie.contract.ts';
import { readHistoryPreferences } from '../src/history-preferences.ts';

it('enables Show done only for one literal cookie and preserves the independent Show closed choice', () => contract({ readHistoryPreferences }));
