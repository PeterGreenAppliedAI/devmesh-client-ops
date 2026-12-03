import { it } from 'node:test';
import { contract } from './workspace-lists.contract.ts';
import { selectWorkspaceRecords } from '../src/workspace-lists.ts';

it('selects complete visible workspace collections in display order', () => contract({ selectWorkspaceRecords }));
