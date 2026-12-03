import { it } from 'node:test';
import { selectDueTasks } from '../src/dashboard.ts';
import { contract } from './due-tasks.contract.ts';

it('selects the complete ordered Due groups for the reference day and both filters', () => {
  contract({ selectDueTasks });
});
