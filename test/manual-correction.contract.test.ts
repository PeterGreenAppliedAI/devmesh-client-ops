import { it } from 'node:test';
import { contract } from './manual-correction.contract.ts';
import { readNewEntryForm } from '../src/time-forms.ts';

it('preserves unresolved manual placement before validation and prices explicit replacements', () => contract({ readNewEntryForm }));
