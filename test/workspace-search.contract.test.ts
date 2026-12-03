import { it } from 'node:test';
import { selectWorkspaceSearch } from '../src/workspace-search.ts';
import { contract } from './workspace-search.contract.ts';

it('selects ranked, scoped workspace results from the current snapshot', () => contract({ selectWorkspaceSearch }));
