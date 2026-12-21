import { it } from 'node:test';
import { contract } from './manual-correction.contract.ts';
import { readNewEntryForm } from '../src/time-forms.ts';

it('requires an explicit visible manual engagement and preserves submitted pricing and correction strings', () => contract({ readNewEntryForm }));
