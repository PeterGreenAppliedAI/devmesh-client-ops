import { it } from 'node:test';
import { contract } from './draft-minutes.contract.ts';
import { readEntryEditForm } from '../src/time-forms.ts';

it('requires valid editable Minutes before draft confirmation and preserves changed-end corrections', () => contract({ readEntryEditForm }));
