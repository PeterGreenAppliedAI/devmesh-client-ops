import { it } from 'node:test';
import { contract } from './time-entry-edit.contract.ts';
import { readEntryEditForm } from '../src/time-forms.ts';

it('honors edit actions and resolves the timer end before validating minutes', () => contract({ readEntryEditForm }));
